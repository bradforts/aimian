import type {
  ChatAdapterConfig,
  ChatChunk,
  ChatMessage,
  ChatProvider,
  ChatRequest,
  ChatResponse,
  ToolCall,
} from '../types.js';
import {
  buildUsage,
  createWireToolNameMapper,
  fetchWithTimeout,
  joinTextBlocks,
  parseSseStream,
  redactErrorMessage,
  safeParseJsonObject,
  stripTrailingSlash,
  throwOnHttpError,
  type FetchTimeoutHandle,
  type WireToolNameMapper,
} from './utils.js';

const CHINESE_CHAR_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]+/g;

/**
 * Removes CJK Hanzi characters that certain multilingual models emit into Thai/English text.
 */
export function stripChinese(text: string): string {
  return text.replace(CHINESE_CHAR_REGEX, '');
}

interface OpenAiToolCallPayload {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAiMessagePayload {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAiToolCallPayload[];
  tool_call_id?: string;
}

function toOpenAiMessages(
  messages: ChatMessage[],
  includeTools: boolean,
  toWire: (name: string) => string,
): OpenAiMessagePayload[] {
  if (!includeTools) {
    return messages.map((msg) => {
      if (msg.role === 'tool') {
        const label = msg.toolName ? toWire(msg.toolName) : (msg.toolCallId ?? 'tool');
        return {
          role: 'user',
          content: `[Tool Result (${label})]: ${joinTextBlocks(msg.content)}`,
        };
      }
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        const text = joinTextBlocks(msg.content);
        const callSummary = msg.toolCalls
          .map((tc) => `[Tool Call: ${toWire(tc.name)}(${JSON.stringify(tc.arguments ?? {})})]`)
          .join('\n');
        return {
          role: 'assistant',
          content: [text, callSummary].filter((s) => s.length > 0).join('\n'),
        };
      }
      return {
        role: msg.role === 'assistant' || msg.role === 'system' ? msg.role : 'user',
        content: joinTextBlocks(msg.content),
      };
    });
  }

  return messages.map((msg) => {
    const text = joinTextBlocks(msg.content);
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: msg.toolCallId ?? '',
        content: text,
      };
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: text.length > 0 ? text : null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: toWire(tc.name),
            arguments: JSON.stringify(tc.arguments ?? {}),
          },
        })),
      };
    }
    return {
      role: msg.role,
      content: text,
    };
  });
}

function buildPayload(
  cfg: ChatAdapterConfig,
  request: ChatRequest,
  opts: { useJsonMode: boolean; useTools: boolean; stream: boolean },
  mapper: WireToolNameMapper,
): Record<string, unknown> {
  const model = request.model ?? cfg.defaultModel;
  const body: Record<string, unknown> = {
    ...(cfg.options?.extraBody ?? {}),
    model,
    messages: toOpenAiMessages(request.messages, opts.useTools, mapper.toWire),
    max_tokens: request.maxTokens,
    ...(opts.stream ? { stream: true } : {}),
  };

  if (!cfg.options?.noTemperature && request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (opts.useJsonMode) {
    body.response_format = { type: 'json_object' };
  }
  if (opts.useTools && request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((t) => ({
      type: 'function',
      function: {
        name: mapper.toWire(t.name),
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
  }

  return body;
}

async function postWith400Fallback(
  cfg: ChatAdapterConfig,
  request: ChatRequest,
  stream: boolean,
  mapper: WireToolNameMapper,
): Promise<FetchTimeoutHandle> {
  const fetchFn = cfg.fetchFn ?? fetch;
  const url = `${stripTrailingSlash(cfg.baseUrl)}/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
  };

  const wantJsonMode = Boolean(request.jsonMode && !cfg.options?.noJsonMode);
  const wantTools = Boolean(request.tools && request.tools.length > 0);

  const attempts: Array<{ useJsonMode: boolean; useTools: boolean }> = [
    { useJsonMode: wantJsonMode, useTools: wantTools },
  ];
  if (wantJsonMode) {
    attempts.push({ useJsonMode: false, useTools: wantTools });
  }
  if (wantTools) {
    attempts.push({ useJsonMode: false, useTools: false });
  }

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const body = buildPayload(cfg, request, { ...attempt, stream }, mapper);
    const handle = await fetchWithTimeout(
      fetchFn,
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      },
      request.timeoutMs,
      cfg.apiKey,
    );

    if (handle.response.status === 400 && i < attempts.length - 1) {
      try {
        await handle.response.body?.cancel().catch(() => {});
      } finally {
        handle.clearTimeout();
      }
      continue;
    }

    try {
      await throwOnHttpError(handle.response, cfg.apiKey);
      return handle;
    } catch (err) {
      handle.clearTimeout();
      throw err;
    }
  }

  throw new Error('Unreachable');
}

function extractOpenAiContent(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === 'object' && part !== null && 'text' in part) {
          const text = (part as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * Creates a ChatProvider for OpenAI-compatible `/chat/completions` endpoints.
 */
export function createOpenAiCompatProvider(cfg: ChatAdapterConfig): ChatProvider {
  const cleanText = (text: string): string => (cfg.options?.stripChinese ? stripChinese(text) : text);

  return {
    id: cfg.id ?? 'openai-compat',
    label: cfg.label ?? `OpenAI-Compatible (${cfg.defaultModel})`,

    async complete(request: ChatRequest): Promise<ChatResponse> {
      const mapper = createWireToolNameMapper(request);
      const { response, clearTimeout } = await postWith400Fallback(cfg, request, false, mapper);
      let data: {
        model?: string;
        choices?: Array<{
          finish_reason?: string;
          message?: {
            content?: unknown;
            tool_calls?: OpenAiToolCallPayload[];
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      try {
        data = (await response.json()) as typeof data;
      } catch (err) {
        throw new Error(redactErrorMessage(err, cfg.apiKey));
      } finally {
        clearTimeout();
      }

      const choice = data.choices?.[0];
      const content = cleanText(extractOpenAiContent(choice?.message?.content));
      const toolCalls: ToolCall[] | undefined = choice?.message?.tool_calls?.map((tc, idx) => ({
        id: tc.id ?? `call_${idx}`,
        name: mapper.fromWire(tc.function?.name ?? ''),
        arguments: safeParseJsonObject(tc.function?.arguments ?? ''),
      }));

      const usage = buildUsage(
        data.usage?.prompt_tokens,
        data.usage?.completion_tokens,
        data.usage?.total_tokens,
      );

      return {
        content,
        ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
        ...(choice?.finish_reason ? { finishReason: choice.finish_reason } : {}),
        ...(usage ? { usage } : {}),
        model: data.model ?? request.model ?? cfg.defaultModel,
      };
    },

    async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
      const mapper = createWireToolNameMapper(request);
      const { response, clearTimeout } = await postWith400Fallback(cfg, request, true, mapper);
      let fullText = '';
      let finishReason: string | undefined;
      let model = request.model ?? cfg.defaultModel;
      let usage: ChatResponse['usage'];

      const pendingTools = new Map<number, { id: string; name: string; rawArgs: string }>();

      try {
        for await (const frame of parseSseStream(response.body)) {
          if (frame.data === '[DONE]') {
            break;
          }
          let parsed: {
            model?: string;
            choices?: Array<{
              finish_reason?: string;
              delta?: {
                content?: string;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: {
                    name?: string;
                    arguments?: string;
                  };
                }>;
              };
            }>;
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              total_tokens?: number;
            };
          };

          try {
            parsed = JSON.parse(frame.data) as typeof parsed;
          } catch {
            continue;
          }

          if (parsed.model) {
            model = parsed.model;
          }
          if (parsed.usage) {
            usage = buildUsage(
              parsed.usage.prompt_tokens,
              parsed.usage.completion_tokens,
              parsed.usage.total_tokens,
            );
          }

          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) {
            finishReason = choice.finish_reason;
          }
          const delta = choice?.delta;
          if (!delta) {
            continue;
          }

          if (typeof delta.content === 'string' && delta.content.length > 0) {
            const text = cleanText(delta.content);
            if (text.length > 0) {
              fullText += text;
              yield { type: 'text_delta', text };
            }
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tcDelta of delta.tool_calls) {
              const index = tcDelta.index ?? 0;
              const existing = pendingTools.get(index) ?? {
                id: tcDelta.id ?? `call_${index}`,
                name: '',
                rawArgs: '',
              };
              if (tcDelta.id) {
                existing.id = tcDelta.id;
              }
              if (tcDelta.function?.name) {
                existing.name += tcDelta.function.name;
              }
              if (tcDelta.function?.arguments) {
                existing.rawArgs += tcDelta.function.arguments;
              }
              pendingTools.set(index, existing);
            }
          }
        }
      } catch (err) {
        throw new Error(redactErrorMessage(err, cfg.apiKey));
      } finally {
        clearTimeout();
      }

      const finalizedToolCalls: ToolCall[] = [];
      for (const [, entry] of [...pendingTools.entries()].sort((a, b) => a[0] - b[0])) {
        const toolCall: ToolCall = {
          id: entry.id,
          name: mapper.fromWire(entry.name),
          arguments: safeParseJsonObject(entry.rawArgs),
        };
        finalizedToolCalls.push(toolCall);
        yield { type: 'tool_call', toolCall };
      }

      yield {
        type: 'done',
        response: {
          content: fullText,
          ...(finalizedToolCalls.length > 0 ? { toolCalls: finalizedToolCalls } : {}),
          ...(finishReason ? { finishReason } : {}),
          ...(usage ? { usage } : {}),
          model,
        },
      };
    },
  };
}
