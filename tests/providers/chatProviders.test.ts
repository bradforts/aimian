import { describe, it, expect, vi } from 'vitest';
import { createOpenAiCompatProvider, stripChinese } from '../../src/providers/chat/openaiCompat.js';
import { createAnthropicProvider } from '../../src/providers/chat/anthropic.js';
import { createGeminiChatProvider } from '../../src/providers/chat/gemini.js';
import { createSsrfSafeFetch } from '../../src/providers/chat/utils.js';
import type { ChatChunk } from '../../src/providers/types.js';

function sseStream(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of events) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function collectChunks(iter: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of iter) {
    out.push(chunk);
  }
  return out;
}

describe('ChatProviders', () => {
  it('openai-compat retries 400 by dropping json_object then tools, strips Chinese when enabled, and masks API key in errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('json_object unsupported', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'สวัสดี你好ครับ' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 },
        ),
      );
    const provider = createOpenAiCompatProvider({
      baseUrl: 'https://api.deepseek.com',
      defaultModel: 'deepseek-chat',
      apiKey: 'sk-secret',
      options: { stripChinese: true },
      fetchFn: fetchMock,
    });
    const res = await provider.complete({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      jsonMode: true,
      maxTokens: 512,
      timeoutMs: 5000,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.content).toBe('สวัสดีครับ');
    expect(stripChinese('งาน完成แล้ว')).toBe('งานแล้ว');

    const failFetch = vi.fn().mockResolvedValueOnce(new Response('invalid key sk-secret', { status: 401 }));
    const failProvider = createOpenAiCompatProvider({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
      apiKey: 'sk-secret',
      fetchFn: failFetch,
    });
    await expect(
      failProvider.complete({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        maxTokens: 100,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/\*\*\*/);
  });

  it('openai-compat drops response_format first then tools on consecutive 400s and flattens tool history', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('response_format unsupported', { status: 400 }))
      .mockResolvedValueOnce(new Response('tools unsupported', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Done without tools' }, finish_reason: 'stop' }],
          }),
          { status: 200 },
        ),
      );

    const provider = createOpenAiCompatProvider({
      baseUrl: 'https://custom.llm.example/v1',
      defaultModel: 'local-model',
      apiKey: 'sk-local',
      fetchFn: fetchMock,
    });

    const res = await provider.complete({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'check' }] },
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ id: 'tc1', name: 'taskflow.list', arguments: { status: 'open' } }],
        },
        { role: 'tool', toolCallId: 'tc1', toolName: 'taskflow.list', content: [{ type: 'text', text: '[]' }] },
      ],
      tools: [{ name: 'taskflow.list', description: 'List', inputSchema: { type: 'object', properties: {} } }],
      jsonMode: true,
      maxTokens: 256,
      timeoutMs: 5000,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const call1 = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const call2 = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    const call3 = JSON.parse(String(fetchMock.mock.calls[2][1]?.body));

    expect(call1.response_format).toEqual({ type: 'json_object' });
    expect(call1.tools).toHaveLength(1);

    expect(call2.response_format).toBeUndefined();
    expect(call2.tools).toHaveLength(1);

    expect(call3.response_format).toBeUndefined();
    expect(call3.tools).toBeUndefined();
    expect(call3.messages.some((m: { role: string }) => m.role === 'tool')).toBe(false);
    expect(res.content).toBe('Done without tools');
  });

  it('openai-compat streams text deltas and tool calls over SSE', async () => {
    const body = sseStream([
      'data: {"choices":[{"delta":{"content":"สวัสดี"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"你好ครับ"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","function":{"name":"taskflow.list","arguments":"{\\"status\\":\\"to"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"do\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const provider = createOpenAiCompatProvider({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
      apiKey: 'sk-stream',
      options: { stripChinese: true },
      fetchFn: fetchMock,
    });

    const chunks = await collectChunks(
      provider.stream({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        maxTokens: 256,
        timeoutMs: 5000,
      }),
    );

    const textDeltas = chunks.filter((c) => c.type === 'text_delta').map((c) => c.text);
    const toolCalls = chunks.filter((c) => c.type === 'tool_call').map((c) => c.toolCall);
    const done = chunks.find((c) => c.type === 'done');

    expect(textDeltas.join('')).toBe('สวัสดีครับ');
    expect(toolCalls).toEqual([{ id: 'tc_1', name: 'taskflow.list', arguments: { status: 'todo' } }]);
    expect(done?.type === 'done' && done.response?.content).toBe('สวัสดีครับ');
  });

  it('anthropic adapter maps native /v1/messages tool_use and omits temperature when noTemperature is set', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [
            { type: 'text', text: 'Checking' },
            { type: 'tool_use', id: 'tu_1', name: 'taskflow__list', input: { status: 'todo' } },
          ],
          usage: { input_tokens: 20, output_tokens: 10 },
        }),
        { status: 200 },
      ),
    );
    const provider = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-5',
      apiKey: 'sk-ant',
      options: { noTemperature: true },
      fetchFn: fetchMock,
    });
    const res = await provider.complete({
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys' }] },
        { role: 'user', content: [{ type: 'text', text: 'list' }] },
      ],
      tools: [{ name: 'taskflow__list', description: 'List', inputSchema: { type: 'object', properties: {} } }],
      temperature: 0.5,
      maxTokens: 512,
      timeoutMs: 5000,
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.temperature).toBeUndefined();
    expect(body.system).toBe('sys');
    expect(res.toolCalls).toEqual([{ id: 'tu_1', name: 'taskflow__list', arguments: { status: 'todo' } }]);
  });

  it('anthropic adapter streams text_delta and tool_use blocks and redacts apiKey on failure', async () => {
    const body = sseStream([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":12}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"world"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_9","name":"crm__get","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"id\\":\\"42\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":8}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockResolvedValueOnce(new Response('bad key sk-ant-secret', { status: 401 }));

    const provider = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-5',
      apiKey: 'sk-ant-secret',
      fetchFn: fetchMock,
    });

    const chunks = await collectChunks(
      provider.stream({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
        maxTokens: 256,
        timeoutMs: 5000,
      }),
    );

    expect(chunks.filter((c) => c.type === 'text_delta').map((c) => c.text).join('')).toBe('Hello world');
    expect(chunks.filter((c) => c.type === 'tool_call').map((c) => c.toolCall)).toEqual([
      { id: 'tu_9', name: 'crm__get', arguments: { id: '42' } },
    ]);

    await expect(
      provider.complete({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'fail' }] }],
        maxTokens: 100,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/\*\*\*/);
  });

  it.each([undefined, true, false])('Gemini signature round trip with option %s', async enabled => {
    const fetchFn = vi.fn().mockImplementation(async () => Response.json({
      candidates: [{ content: { parts: [
        { functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'opaque-token' },
        { functionCall: { name: 'other', args: {} } },
      ] } }],
    }));
    const provider = createGeminiChatProvider({
      apiKey: 'mock', baseUrl: 'https://example.test', defaultModel: 'gemini',
      options: { geminiThoughtSignature: enabled }, fetchFn,
    });
    const params = { maxTokens: 50, timeoutMs: 5000 };
    const first = await provider.complete({ ...params, messages: [] });
    const expected = enabled === false ? undefined : 'opaque-token';
    expect(first.toolCalls?.[0].thoughtSignature).toBe(expected);
    await provider.complete({ ...params, messages: [{
      role: 'assistant', content: [], toolCalls: first.toolCalls!.map((call, i) =>
        i === 0 ? { ...call, thoughtSignature: 'opaque-token' } : call),
    }] });
    const parts = JSON.parse(fetchFn.mock.calls[1][1].body).contents[0].parts;
    expect(parts[0].thoughtSignature).toBe(expected);
    expect(parts[1]).not.toHaveProperty('thoughtSignature');
  });

  it('gemini adapter maps native generateContent functionCall responses and streams SSE chunks', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ thoughtSignature: 'sig', functionCall: { name: 'taskflow__list', args: { owner: 'Gavin' } } }] } }],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          sseStream([
            'data: {"candidates":[{"content":{"parts":[{"text":"Found it"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"thoughtSignature":"stream-sig","functionCall":{"name":"taskflow__done","args":{"ok":true}}}]},"finishReason":"STOP"}]}\n\n',
          ]),
          { status: 200 },
        ),
      );
    const provider = createGeminiChatProvider({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: 'gemini-2.5-flash',
      apiKey: 'gem-key',
      fetchFn: fetchMock,
    });
    const res = await provider.complete({
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'be brief' }] },
        { role: 'user', content: [{ type: 'text', text: 'find' }] },
      ],
      tools: [{ name: 'taskflow__list', description: 'List', inputSchema: { type: 'object', properties: {} } }],
      maxTokens: 512,
      timeoutMs: 5000,
    });
    expect(res.toolCalls?.[0].thoughtSignature).toBe('sig');
    expect(res.toolCalls?.[0].name).toBe('taskflow__list');
    expect(res.toolCalls?.[0].arguments).toEqual({ owner: 'Gavin' });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );

    const chunks = await collectChunks(
      provider.stream({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'stream' }] }],
        maxTokens: 256,
        timeoutMs: 5000,
      }),
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(chunks.filter((c) => c.type === 'text_delta').map((c) => c.text).join('')).toBe('Found it');
    expect(chunks.filter((c) => c.type === 'tool_call').map((c) => c.toolCall)[0]).toMatchObject({
      thoughtSignature: 'stream-sig',
      name: 'taskflow__done',
      arguments: { ok: true },
    });
  });

  it('supports request.model overrides and multi-turn tool_result / functionResponse mapping', async () => {
    const antFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), { status: 200 }),
    );
    const ant = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-5',
      apiKey: 'sk-ant',
      fetchFn: antFetch,
    });
    await ant.complete({
      model: 'claude-opus-4-5',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'check' }] },
        { role: 'assistant', content: [], toolCalls: [{ id: 't1', name: 'fn', arguments: { a: 1 } }] },
        { role: 'tool', toolCallId: 't1', toolName: 'fn', content: [{ type: 'text', text: '{"ok":true}' }] },
      ],
      maxTokens: 128,
      timeoutMs: 5000,
    });
    const antBody = JSON.parse(String(antFetch.mock.calls[0][1]?.body));
    expect(antBody.model).toBe('claude-opus-4-5');
    expect(antBody.messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't1', content: '{"ok":true}' }],
    });

    const gemFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'done' }] } }] }), { status: 200 }),
    );
    const gem = createGeminiChatProvider({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: 'gemini-2.5-flash',
      apiKey: 'gem-key',
      fetchFn: gemFetch,
    });
    await gem.complete({
      model: 'gemini-2.5-pro',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'check' }] },
        { role: 'assistant', content: [], toolCalls: [{ id: 't1', name: 'fn', arguments: { a: 1 } }] },
        { role: 'tool', toolCallId: 't1', toolName: 'fn', content: [{ type: 'text', text: '{"ok":true}' }] },
      ],
      jsonMode: true,
      maxTokens: 128,
      timeoutMs: 5000,
    });
    expect(gemFetch.mock.calls[0][0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
    );
    const gemBody = JSON.parse(String(gemFetch.mock.calls[0][1]?.body));
    expect(gemBody.generationConfig.responseMimeType).toBe('application/json');
    expect(gemBody.contents[2]).toEqual({
      role: 'user',
      parts: [{ functionResponse: { name: 'fn', response: { ok: true } } }],
    });
  });

  it('translates dotted/non-wire tool names reversibly for openai-compat and anthropic (complete and stream) with collision & 64-char safety', async () => {
    const longDottedA = `taskflow.${'a'.repeat(60)}_1`;
    const longDottedB = `taskflow.${'a'.repeat(60)}_2`;

    const openaiFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'c1', type: 'function', function: { name: 'taskflow__listTasks', arguments: '{"status":"open"}' } },
                    { id: 'c2', type: 'function', function: { name: 'a__b_2', arguments: '{}' } },
                    { id: 'c3', type: 'function', function: { name: 'a__b', arguments: '{}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          sseStream([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"s1","function":{"name":"taskflow__","arguments":"{}"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"listTasks"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ]),
          { status: 200 },
        ),
      );

    const openai = createOpenAiCompatProvider({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
      apiKey: 'sk-wire',
      fetchFn: openaiFetch,
    });

    const tools = [
      { name: 'taskflow.listTasks', description: 'List', inputSchema: { type: 'object', properties: {} } },
      { name: 'a.b', description: 'Dot', inputSchema: { type: 'object', properties: {} } },
      { name: 'a__b', description: 'Underscore', inputSchema: { type: 'object', properties: {} } },
      { name: longDottedA, description: 'Long A', inputSchema: { type: 'object', properties: {} } },
      { name: longDottedB, description: 'Long B', inputSchema: { type: 'object', properties: {} } },
    ];
    const messages = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'run' }] },
      {
        role: 'assistant' as const,
        content: [],
        toolCalls: [{ id: 'prev_1', name: 'taskflow.listTasks', arguments: {} }],
      },
      {
        role: 'tool' as const,
        toolCallId: 'prev_1',
        toolName: 'taskflow.listTasks',
        content: [{ type: 'text' as const, text: '[]' }],
      },
    ];

    const oaiRes = await openai.complete({ messages, tools, maxTokens: 128, timeoutMs: 5000 });
    const oaiWireBody = JSON.parse(String(openaiFetch.mock.calls[0][1]?.body));
    const oaiWireToolNames = (oaiWireBody.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);

    expect(oaiWireToolNames.every((n) => /^[a-zA-Z0-9_-]{1,64}$/.test(n))).toBe(true);
    expect(new Set(oaiWireToolNames).size).toBe(tools.length);
    expect(oaiWireToolNames[0]).toBe('taskflow__listTasks');
    expect(oaiWireToolNames[1]).toBe('a__b_2');
    expect(oaiWireToolNames[2]).toBe('a__b');
    expect(oaiWireBody.messages[1].tool_calls[0].function.name).toBe('taskflow__listTasks');

    expect(oaiRes.toolCalls?.map((t) => t.name)).toEqual(['taskflow.listTasks', 'a.b', 'a__b']);

    const oaiStreamChunks = await collectChunks(openai.stream({ messages, tools, maxTokens: 128, timeoutMs: 5000 }));
    const oaiStreamDone = oaiStreamChunks.find((c) => c.type === 'done');
    expect(oaiStreamDone?.type === 'done' && oaiStreamDone.response?.toolCalls?.[0].name).toBe('taskflow.listTasks');

    // Anthropic complete & stream
    const antFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            content: [{ type: 'tool_use', id: 'tu_1', name: 'taskflow__listTasks', input: { status: 'open' } }],
            stop_reason: 'tool_use',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          sseStream([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_2","name":"taskflow__listTasks","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"ok\\":true}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
          ]),
          { status: 200 },
        ),
      );

    const ant = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-5',
      apiKey: 'sk-ant',
      fetchFn: antFetch,
    });

    const antRes = await ant.complete({
      messages,
      tools: [tools[0]!],
      maxTokens: 128,
      timeoutMs: 5000,
    });
    const antWireBody = JSON.parse(String(antFetch.mock.calls[0][1]?.body));
    expect(antWireBody.tools[0].name).toBe('taskflow__listTasks');
    expect(antWireBody.messages[1].content[0].name).toBe('taskflow__listTasks');
    expect(antRes.toolCalls).toEqual([{ id: 'tu_1', name: 'taskflow.listTasks', arguments: { status: 'open' } }]);

    const antStreamChunks = await collectChunks(
      ant.stream({ messages, tools: [tools[0]!], maxTokens: 128, timeoutMs: 5000 }),
    );
    const antStreamDone = antStreamChunks.find((c) => c.type === 'done');
    expect(antStreamDone?.type === 'done' && antStreamDone.response?.toolCalls?.[0].name).toBe('taskflow.listTasks');
  });

  it('keeps timeout AbortController armed across response.json() and SSE reads, and cancels discarded 400 response bodies', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const bad400Body = { cancel: cancelSpy } as unknown as ReadableStream<Uint8Array>;
    const resp400 = {
      status: 400,
      ok: false,
      statusText: 'Bad Request',
      body: bad400Body,
    } as unknown as Response;

    const retryFetch = vi
      .fn()
      .mockResolvedValueOnce(resp400)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }),
      );

    const retryProvider = createOpenAiCompatProvider({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
      apiKey: 'sk-test',
      fetchFn: retryFetch,
    });
    const retryRes = await retryProvider.complete({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      jsonMode: true,
      maxTokens: 64,
      timeoutMs: 5000,
    });
    expect(retryRes.content).toBe('ok');
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // Body JSON read stalls past timeoutMs -> AbortController signal aborts while reading body
    const slowBodyFetch: typeof fetch = async (_url, init) => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(init.signal?.reason ?? new Error('aborted'));
          });
        },
      });
      return new Response(stalledStream, { status: 200 });
    };
    const slowProvider = createOpenAiCompatProvider({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
      apiKey: 'sk-slow-secret',
      fetchFn: slowBodyFetch,
    });
    await expect(
      slowProvider.complete({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        maxTokens: 64,
        timeoutMs: 25,
      }),
    ).rejects.toThrow(/timed out/i);

    // SSE stream stalls past timeoutMs -> AbortController signal aborts mid-stream
    const slowStreamProvider = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-5',
      apiKey: 'sk-slow-ant',
      fetchFn: slowBodyFetch,
    });
    await expect(
      collectChunks(
        slowStreamProvider.stream({
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          maxTokens: 64,
          timeoutMs: 25,
        }),
      ),
    ).rejects.toThrow(/timed out/i);
  });

  it('createSsrfSafeFetch blocks private targets and disallowed/cross-origin redirects while allowing allowlisted origins and same-origin hops', async () => {
    const ssrf = {
      allowlistOrigins: ['http://internal-llm.local:8080'],
      domainAllowlist: [],
      domainDenylist: [],
      lookup: async (host: string) =>
        host === 'public.llm.example' || host === 'evil.example' ? ['93.184.216.34'] : ['127.0.0.1'],
    };

    const innerFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const safeFetch = createSsrfSafeFetch(ssrf, innerFetch);

    await expect(safeFetch('http://169.254.169.254/v1/chat/completions')).rejects.toThrow(/ssrf/i);
    expect(innerFetch).not.toHaveBeenCalled();

    // Allowlisted origin succeeds with redirect: 'manual'
    await expect(safeFetch('http://internal-llm.local:8080/v1/chat/completions')).resolves.toBeInstanceOf(Response);
    expect(innerFetch.mock.calls[0][1]?.redirect).toBe('manual');

    // Disallowed internal redirect target is rejected
    const ssrfRedirFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } }));
    await expect(createSsrfSafeFetch(ssrf, ssrfRedirFetch)('https://public.llm.example/v1/chat')).rejects.toThrow(
      /ssrf/i,
    );

    // Cross-origin redirect to another public host is rejected
    const crossFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://evil.example/leak' } }));
    await expect(createSsrfSafeFetch(ssrf, crossFetch)('https://public.llm.example/v1/chat')).rejects.toThrow(
      /cross-origin/i,
    );

    // Same-origin redirect succeeds
    const sameOriginFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/v2/chat' } }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    const res = await createSsrfSafeFetch(ssrf, sameOriginFetch)('https://public.llm.example/v1/chat', {
      method: 'POST',
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(sameOriginFetch).toHaveBeenCalledTimes(2);
    expect(sameOriginFetch.mock.calls[1][0]).toBe('https://public.llm.example/v2/chat');
  });
});
