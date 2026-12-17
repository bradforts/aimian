import { describe, it, expect, vi } from 'vitest';
import { createGeminiDecision2Provider } from '../../src/providers/decision/geminiDecision2.js';
import { createLlmDecisionFallbackProvider } from '../../src/providers/decision/llmFallback.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { encryptSecret } from '../../src/security/crypto.js';
import type { ChatProvider } from '../../src/providers/types.js';
import type { ProviderDoc } from '../../src/storage/types.js';

const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeProviderDoc(overrides: Partial<ProviderDoc> = {}): ProviderDoc {
  return {
    id: 'prov-1',
    name: 'TestProvider',
    ownerAppId: null,
    role: 'decision',
    adapter: 'gemini-decision-2',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-decision-2',
    encryptedApiKey: encryptSecret('gem-secret-key-999', ENC_KEY),
    isDefault: true,
    options: {},
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('DecisionProviders & ProviderRegistry', () => {
  it('gemini-decision-2 sends exact /v1beta/decisions wire format and opens 60s circuit breaker on failure', async () => {
    let clock = 1_000;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              idle: { type: 'noul', noul: 0.99 },
              intent: { type: 'choice', choice: 'casual', confidence: 0.96 },
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response('upstream error with gem-key', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              idle: { type: 'noul', noul: 0.12 },
            },
          }),
          { status: 200 },
        ),
      );

    const dec = createGeminiDecision2Provider({ apiKey: 'gem-key', fetchFn: fetchMock, now: () => clock });
    const ok = await dec.decide({
      input: 'สวัสดีครับ',
      questions: {
        idle: { type: 'noul', instructions: 'Is this small talk?' },
        intent: { type: 'choice', instructions: 'Classify intent', criteria: { casual: 'chat', work: 'task' } },
      },
    });

    expect(fetchMock.mock.calls[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('gem-key');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).model).toBe('gemini-decision-2');
    expect(ok.provider).toBe('gemini-decision-2');
    expect(ok.model).toBe('gemini-decision-2');
    expect(ok.answers.idle).toEqual({ type: 'noul', noul: 0.99 });
    expect(ok.answers.intent).toEqual({ type: 'choice', choice: 'casual', confidence: 0.96 });

    try {
      await dec.decide({ input: 'x', questions: { idle: { type: 'noul', instructions: 'q' } } });
      expect.fail('Expected failure');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain('gem-key');
      expect(msg).toContain('***');
    }

    clock += 10_000;
    await expect(
      dec.decide({ input: 'x', questions: { idle: { type: 'noul', instructions: 'q' } } }),
    ).rejects.toThrow(/circuit/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After 60s cooldown, circuit closes/half-opens and succeeds again
    clock += 50_000;
    const recovered = await dec.decide({ input: 'y', questions: { idle: { type: 'noul', instructions: 'q' } } });
    expect(recovered.answers.idle).toEqual({ type: 'noul', noul: 0.12 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gemini-decision-2 validates choice criteria, confidence [0,1], noul [0,1], and masks key on fetch errors', async () => {
    const badChoiceFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          answers: {
            intent: { type: 'choice', choice: 'invalid_key', confidence: 0.9 },
          },
        }),
        { status: 200 },
      ),
    );

    const dec1 = createGeminiDecision2Provider({ apiKey: 'secret-abc', fetchFn: badChoiceFetch });
    await expect(
      dec1.decide({
        input: 'hi',
        questions: {
          intent: { type: 'choice', instructions: 'pick', criteria: { a: 'A', b: 'B' } },
        },
      }),
    ).rejects.toThrow(/invalid choice/i);

    const badRangeFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          answers: {
            idle: { type: 'noul', noul: 1.5 },
          },
        }),
        { status: 200 },
      ),
    );

    const dec2 = createGeminiDecision2Provider({ apiKey: 'secret-abc', fetchFn: badRangeFetch });
    await expect(
      dec2.decide({
        input: 'hi',
        questions: { idle: { type: 'noul', instructions: 'idle?' } },
      }),
    ).rejects.toThrow(/\[0,\s*1\]|between 0 and 1/i);

    const networkErrFetch = vi.fn().mockRejectedValueOnce(new Error('network error for secret-abc'));
    const dec3 = createGeminiDecision2Provider({
      apiKey: 'secret-abc',
      baseUrl: 'https://custom.example/v1beta/',
      fetchFn: networkErrFetch,
    });
    try {
      await dec3.decide({ input: 'hi', questions: { idle: { type: 'noul', instructions: 'idle?' } } });
      expect.fail('Expected network error');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain('secret-abc');
      expect(msg).toContain('***');
    }
    expect(networkErrFetch.mock.calls[0][0]).toBe('https://custom.example/v1beta/decisions');
  });

  it('llm-decision-fallback converts choice and noul questions into exact DecisionAnswer shape', async () => {
    const fakeChat: ChatProvider = {
      id: 'c1',
      label: 'fake',
      complete: vi.fn().mockResolvedValue({
        content: JSON.stringify({
          answers: {
            idle: { type: 'noul', noul: 0.1 },
            route: { type: 'choice', choice: 'work', confidence: 0.92 },
          },
        }),
        model: 'gpt-4o-mini',
      }),
      stream: async function* () {},
    };

    const fallback = createLlmDecisionFallbackProvider(fakeChat, 'fast-model');
    const res = await fallback.decide({
      input: 'สร้างงานใหม่',
      questions: {
        idle: { type: 'noul', instructions: 'idle?' },
        route: { type: 'choice', instructions: 'route', criteria: { work: 'work', casual: 'casual' } },
      },
    });

    expect(res.provider).toBe('llm-decision-fallback');
    expect(res.model).toBe('gpt-4o-mini');
    expect(res.answers.idle).toEqual({ type: 'noul', noul: 0.1 });
    expect(res.answers.route).toEqual({ type: 'choice', choice: 'work', confidence: 0.92 });
    expect(fakeChat.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'fast-model',
        temperature: 0,
        jsonMode: true,
      }),
    );
  });

  it('llm-decision-fallback handles fenced JSON and rejects invalid choice/confidence', async () => {
    const fencedChat: ChatProvider = {
      id: 'c2',
      label: 'fenced',
      complete: vi
        .fn()
        .mockResolvedValueOnce({
          content: '```json\n{"answers":{"idle":{"type":"noul","noul":0.5}}}\n```',
        })
        .mockResolvedValueOnce({
          content: JSON.stringify({
            answers: { route: { type: 'choice', choice: 'unknown', confidence: 0.8 } },
          }),
        }),
      stream: async function* () {},
    };

    const fallback = createLlmDecisionFallbackProvider(fencedChat);
    const ok = await fallback.decide({
      input: 'test',
      questions: { idle: { type: 'noul', instructions: 'idle?' } },
    });
    expect(ok.answers.idle).toEqual({ type: 'noul', noul: 0.5 });

    await expect(
      fallback.decide({
        input: 'test',
        questions: {
          route: { type: 'choice', instructions: 'pick', criteria: { a: 'A', b: 'B' } },
        },
      }),
    ).rejects.toThrow(/invalid choice/i);
  });

  it('ProviderRegistry decrypts stored keys and resolves built-in and custom registered adapters', () => {
    const reg = new ProviderRegistry(ENC_KEY);
    reg.registerChatAdapter('custom-proto', () => ({
      id: 'x',
      label: 'Custom',
      complete: vi.fn(),
      stream: async function* () {},
    }));

    const customProvider = reg.getChatProvider(
      makeProviderDoc({
        id: 'p1',
        name: 'MyCustom',
        role: 'chat',
        adapter: 'custom-proto',
        baseUrl: 'https://x.example',
        defaultModel: 'm1',
        encryptedApiKey: encryptSecret('k1', ENC_KEY),
      }),
    );
    expect(customProvider.label).toBe('Custom');

    const openaiProvider = reg.getChatProvider(
      makeProviderDoc({
        id: 'p-oai',
        name: 'OpenAI',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4.1-mini',
        encryptedApiKey: encryptSecret('sk-test', ENC_KEY),
      }),
    );
    expect(openaiProvider.id).toBe('p-oai');

    const anthropicProvider = reg.getChatProvider(
      makeProviderDoc({
        id: 'p-ant',
        name: 'Anthropic',
        role: 'chat',
        adapter: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        defaultModel: 'claude-3-5-haiku-latest',
        encryptedApiKey: encryptSecret('ant-test', ENC_KEY),
      }),
    );
    expect(anthropicProvider.id).toBe('p-ant');

    const geminiChat = reg.getChatProvider(
      makeProviderDoc({
        id: 'p-gem',
        name: 'Gemini',
        role: 'chat',
        adapter: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        defaultModel: 'gemini-2.5-flash',
        encryptedApiKey: encryptSecret('gem-chat', ENC_KEY),
      }),
    );
    expect(geminiChat.id).toBe('p-gem');

    reg.registerDecisionAdapter('custom-dec', (cfg) => ({
      id: cfg.id,
      label: `CustomDec:${cfg.apiKey}`,
      decide: vi.fn(),
    }));
    const customDec = reg.getDecisionProvider(
      makeProviderDoc({
        id: 'd-custom',
        adapter: 'custom-dec',
        encryptedApiKey: encryptSecret('dec-secret', ENC_KEY),
      }),
    );
    expect(customDec.label).toBe('CustomDec:dec-secret');
  });

  it('ProviderRegistry caches DecisionProvider by (doc.id, updatedAt) so circuit breaker persists and invalidates on update', async () => {
    const reg = new ProviderRegistry(ENC_KEY);
    const t1 = new Date('2026-01-01T00:00:00.000Z');
    const t2 = new Date('2026-01-01T00:05:00.000Z');

    const docV1 = makeProviderDoc({ id: 'dec-cached', updatedAt: t1 });
    const d1a = reg.getDecisionProvider(docV1);
    const d1b = reg.getDecisionProvider({ ...docV1 });
    expect(d1a).toBe(d1b);

    const docV2 = makeProviderDoc({ id: 'dec-cached', updatedAt: t2 });
    const d2 = reg.getDecisionProvider(docV2);
    expect(d2).not.toBe(d1a);

    const fallbackDoc = makeProviderDoc({
      id: 'dec-fallback',
      adapter: 'llm-decision-fallback',
      defaultModel: 'fast-fallback',
      encryptedApiKey: '',
    });
    expect(() => reg.getDecisionProvider(fallbackDoc)).toThrow(/fallback/i);

    const chatMock: ChatProvider = {
      id: 'chat-fb',
      label: 'ChatFB',
      complete: vi.fn().mockResolvedValue({
        content: JSON.stringify({ answers: { idle: { type: 'noul', noul: 0.25 } } }),
      }),
      stream: async function* () {},
    };
    const fbProvider = reg.getDecisionProvider(fallbackDoc, chatMock);
    const fbResult = await fbProvider.decide({
      input: 'hello',
      questions: { idle: { type: 'noul', instructions: 'idle?' } },
    });
    expect(fbResult.answers.idle).toEqual({ type: 'noul', noul: 0.25 });

    expect(() =>
      reg.getChatProvider(makeProviderDoc({ role: 'chat', adapter: 'non-existent' })),
    ).toThrow(/unknown chat adapter/i);
    expect(() =>
      reg.getDecisionProvider(makeProviderDoc({ role: 'decision', adapter: 'non-existent' })),
    ).toThrow(/unknown decision adapter/i);
  });

  it('ProviderRegistry preserves gemini-decision-2 cache & circuit breaker when fallbackChat is resolved per request via getChatProvider', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('upstream down', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const reg = new ProviderRegistry(ENC_KEY);
      const t1 = new Date('2026-01-01T00:00:00.000Z');
      const t2 = new Date('2026-01-01T00:01:00.000Z');

      const chatDoc = makeProviderDoc({
        id: 'chat-for-fb',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4.1-mini',
        encryptedApiKey: encryptSecret('sk-chat', ENC_KEY),
        updatedAt: t1,
      });

      const geminiDecisionDoc = makeProviderDoc({
        id: 'dec-gem-with-fb',
        role: 'decision',
        adapter: 'gemini-decision-2',
        updatedAt: t1,
      });

      const chatA = reg.getChatProvider(chatDoc);
      const chatB = reg.getChatProvider({ ...chatDoc });
      expect(chatA).toBe(chatB);

      const dec1 = reg.getDecisionProvider(geminiDecisionDoc, reg.getChatProvider(chatDoc));
      const dec2 = reg.getDecisionProvider(
        { ...geminiDecisionDoc },
        reg.getChatProvider({ ...chatDoc }),
      );
      expect(dec1).toBe(dec2);

      // Even if a distinct ChatProvider instance is passed for an updated chatDoc or inline object,
      // gemini-decision-2 does not depend on fallbackChat so its cache & circuit breaker persist.
      const chatUpdated = reg.getChatProvider({ ...chatDoc, updatedAt: t2 });
      expect(chatUpdated).not.toBe(chatA);
      const dec3 = reg.getDecisionProvider(geminiDecisionDoc, chatUpdated);
      expect(dec3).toBe(dec1);

      await expect(
        dec1.decide({ input: 'hi', questions: { idle: { type: 'noul', instructions: 'q' } } }),
      ).rejects.toThrow(/503/);

      const decAfterFailure = reg.getDecisionProvider(
        geminiDecisionDoc,
        reg.getChatProvider(chatDoc),
      );
      expect(decAfterFailure).toBe(dec1);
      await expect(
        decAfterFailure.decide({
          input: 'hi',
          questions: { idle: { type: 'noul', instructions: 'q' } },
        }),
      ).rejects.toThrow(/circuit/i);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ProviderRegistry forwards custom fetchFn to chat and gemini-decision-2 adapters, and gemini-decision-2 aborts slow body reads', async () => {
    const ssrfBlockingFetch: typeof fetch = vi.fn().mockImplementation(async (url) => {
      if (String(url).includes('169.254.169.254')) {
        throw new Error('SSRF blocked: metadata IP');
      }
      const stalledStream = new ReadableStream<Uint8Array>({
        start() {},
      });
      return new Response(stalledStream, { status: 200 });
    });

    const reg = new ProviderRegistry(ENC_KEY, { fetchFn: ssrfBlockingFetch });
    const chatProv = reg.getChatProvider(
      makeProviderDoc({
        id: 'chat-ssrf',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: 'http://169.254.169.254/v1',
        defaultModel: 'gpt-4o-mini',
      }),
    );
    await expect(
      chatProv.complete({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        maxTokens: 16,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/SSRF blocked/i);

    const decSsrf = reg.getDecisionProvider(
      makeProviderDoc({
        id: 'dec-ssrf',
        role: 'decision',
        adapter: 'gemini-decision-2',
        baseUrl: 'http://169.254.169.254/v1beta',
      }),
    );
    await expect(
      decSsrf.decide({ input: 'hi', questions: { q: { type: 'noul', instructions: 'test' } } }),
    ).rejects.toThrow(/SSRF blocked/i);

    // Timeout remains armed during gemini-decision-2 response.json() read
    const slowBodyFetch: typeof fetch = async (_url, init) => {
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(init.signal?.reason ?? new Error('aborted'));
          });
        },
      });
      return new Response(stalled, { status: 200 });
    };
    const decSlow = createGeminiDecision2Provider({
      apiKey: 'secret-gem',
      timeoutMs: 25,
      fetchFn: slowBodyFetch,
    });
    await expect(
      decSlow.decide({ input: 'hi', questions: { q: { type: 'noul', instructions: 'test' } } }),
    ).rejects.toThrow(/timed out/i);
  });
});
