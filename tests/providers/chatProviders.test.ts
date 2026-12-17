import { describe, it, expect, vi } from 'vitest';
import { createOpenAiCompatProvider, stripChinese } from '../../src/providers/chat/openaiCompat.js';
import { createAnthropicProvider } from '../../src/providers/chat/anthropic.js';
import { createGeminiChatProvider } from '../../src/providers/chat/gemini.js';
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

  it('gemini adapter maps native generateContent functionCall responses and streams SSE chunks', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ functionCall: { name: 'taskflow__list', args: { owner: 'Gavin' } } }] } }],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          sseStream([
            'data: {"candidates":[{"content":{"parts":[{"text":"Found it"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"taskflow__done","args":{"ok":true}}}]},"finishReason":"STOP"}]}\n\n',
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
});
