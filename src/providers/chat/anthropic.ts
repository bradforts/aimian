import type {
  ChatAdapterConfig,
  ChatChunk,
  ChatMessage,
  ChatProvider,
  ChatRequest,
  ChatResponse,
  ToolCall,
} from '../types.js';
import { stripChinese } from './openaiCompat.js';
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

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface AnthropicMessagePayload {
  role: 'user' | 'assistant';
  content: AnthropicBlock[];
}

function toAnthropicMessages(
  messages: ChatMessage[],
  toWire: (name: string) => string,
): {
  system?: string;
  messages: AnthropicMessagePayload[];
} {
  const systemParts: string[] = [];
  const translated: AnthropicMessagePayload[] = [];

  const pushMessage = (role: 'user' | 'assistant', blocks: AnthropicBlock[]): void => {
    if (blocks.length === 0) {
      return;
    }
    const prev = translated[translated.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
      return;
    }
    translated.push({ role, content: blocks });
  };

  for (const msg of messages) {
    if (msg.role === 'system') {
      const text = joinTextBlocks(msg.content);
      if (text.length > 0) {
        systemParts.push(text);
      }
      continue;
    }

    if (msg.role === 'tool') {
      pushMessage('user', [
        {
          type: 'tool_result',
          tool_use_id: msg.toolCallId ?? '',
          content: joinTextBlocks(msg.content),
        },
      ]);
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: AnthropicBlock[] = [];
      const text = joinTextBlocks(msg.content);
      if (text.length > 0) {
        blocks.push({ type: 'text', text });
      }
      for (const tc of msg.toolCalls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: toWire(tc.name),
          input: tc.arguments ?? {},
        });
      }
      if (blocks.length === 0) {
        blocks.push({ type: 'text', text: '' });
      }
      pushMessage('assistant', blocks);
      continue;
    }

    const textBlocks: AnthropicBlock[] = msg.content.map((b) => ({ type: 'text', text: b.text }));
    pushMessage('user', textBlocks.length > 0 ? textBlocks : [{ type: 'text', text: '' }]);
  }

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    messages: translated,
  };
}

function buildAnthropicBody(
  cfg: ChatAdapterConfig,
  request: ChatRequest,
  stream: boolean,
  mapper: WireToolNameMapper,
): Record<string, unknown> {
  const { system, messages } = toAnthropicMessages(request.messages, mapper.toWire);
  const body: Record<string, unknown> = {
    ...(cfg.options?.extraBody ?? {}),
    model: request.model ?? cfg.defaultModel,
    max_tokens: request.maxTokens,
    messages,
    ...(stream ? { stream: true } : {}),
  };

  if (system) {
    body.system = system;
  }
  if (!cfg.options?.noTemperature && request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((t) => ({
      name: mapper.toWire(t.name),
      description: t.description,
      input_schema: t.inputSchema,
    }));
  }

  return body;
}

function resolveMessagesUrl(baseUrl: string): string {
  const clean = stripTrailingSlash(baseUrl);
  return clean.endsWith('/v1') ? `${clean}/messages` : `${clean}/v1/messages`;
}

/**
 * Creates a ChatProvider for the native Anthropic Messages API (`/v1/messages`).
 */
export function createAnthropicProvider(cfg: ChatAdapterConfig): ChatProvider {
  const cleanText = (text: string): string => (cfg.options?.stripChinese ? stripChinese(text) : text);

  const send = async (
    request: ChatRequest,
    stream: boolean,
    mapper: WireToolNameMapper,
  ): Promise<FetchTimeoutHandle> => {
    const fetchFn = cfg.fetchFn ?? fetch;
    const handle = await fetchWithTimeout(
      fetchFn,
      resolveMessagesUrl(cfg.baseUrl),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(buildAnthropicBody(cfg, request, stream, mapper)),
      },
      request.timeoutMs,
      cfg.apiKey,
    );
    try {
      await throwOnHttpError(handle.response, cfg.apiKey);
      return handle;
    } catch (err) {
      handle.clearTimeout();
      throw err;
    }
  };

  return {
    id: cfg.id ?? 'anthropic',
    label: cfg.label ?? `Anthropic (${cfg.defaultModel})`,

    async complete(request: ChatRequest): Promise<ChatResponse> {
      const mapper = createWireToolNameMapper(request);
      const { response, clearTimeout } = await send(request, false, mapper);
      let data: {
        model?: string;
        stop_reason?: string;
        content?: Array<{
          type?: string;
          text?: string;
          id?: string;
          name?: string;
          input?: Record<string, unknown>;
        }>;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
        };
      };

      try {
        data = (await response.json()) as typeof data;
      } catch (err) {
        throw new Error(redactErrorMessage(err, cfg.apiKey));
      } finally {
        clearTimeout();
      }

      const textParts: string[] = [];
      const toolCalls: ToolCall[] = [];

      for (const block of data.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(cleanText(block.text));
        } else if (block.type === 'tool_use' && block.name) {
          toolCalls.push({
            id: block.id ?? `tu_${toolCalls.length}`,
            name: mapper.fromWire(block.name),
            arguments: block.input && typeof block.input === 'object' ? block.input : {},
          });
        }
      }

      const usage = buildUsage(data.usage?.input_tokens, data.usage?.output_tokens);

      return {
        content: textParts.join(''),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(data.stop_reason ? { finishReason: data.stop_reason } : {}),
        ...(usage ? { usage } : {}),
        model: data.model ?? request.model ?? cfg.defaultModel,
      };
    },

    async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
      const mapper = createWireToolNameMapper(request);
      const { response, clearTimeout } = await send(request, true, mapper);
      let fullText = '';
      let finishReason: string | undefined;
      let model = request.model ?? cfg.defaultModel;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;

      const activeToolBlocks = new Map<number, { id: string; name: string; rawJson: string }>();
      const finalizedToolCalls: ToolCall[] = [];

      try {
        for await (const frame of parseSseStream(response.body)) {
          let payload: {
            type?: string;
            index?: number;
            message?: { model?: string; usage?: { input_tokens?: number } };
            content_block?: {
              type?: string;
              id?: string;
              name?: string;
              input?: Record<string, unknown>;
            };
            delta?: {
              type?: string;
              text?: string;
              partial_json?: string;
              stop_reason?: string;
            };
            usage?: { output_tokens?: number };
            error?: { message?: string };
          };

          try {
            payload = JSON.parse(frame.data) as typeof payload;
          } catch {
            continue;
          }

          const eventType = payload.type ?? frame.event;
          if (eventType === 'error') {
            throw new Error(payload.error?.message ?? 'Anthropic stream error');
          }
          if (eventType === 'message_start') {
            if (payload.message?.model) {
              model = payload.message.model;
            }
            if (payload.message?.usage?.input_tokens !== undefined) {
              inputTokens = payload.message.usage.input_tokens;
            }
          } else if (eventType === 'content_block_start') {
            const idx = payload.index ?? 0;
            if (payload.content_block?.type === 'tool_use' && payload.content_block.name) {
              activeToolBlocks.set(idx, {
                id: payload.content_block.id ?? `tu_${idx}`,
                name: payload.content_block.name,
                rawJson: '',
              });
            }
          } else if (eventType === 'content_block_delta') {
            const idx = payload.index ?? 0;
            if (payload.delta?.type === 'text_delta' && typeof payload.delta.text === 'string') {
              const text = cleanText(payload.delta.text);
              if (text.length > 0) {
                fullText += text;
                yield { type: 'text_delta', text };
              }
            } else if (
              payload.delta?.type === 'input_json_delta' &&
              typeof payload.delta.partial_json === 'string'
            ) {
              const entry = activeToolBlocks.get(idx);
              if (entry) {
                entry.rawJson += payload.delta.partial_json;
              }
            }
          } else if (eventType === 'content_block_stop') {
            const idx = payload.index ?? 0;
            const entry = activeToolBlocks.get(idx);
            if (entry) {
              activeToolBlocks.delete(idx);
              const toolCall: ToolCall = {
                id: entry.id,
                name: mapper.fromWire(entry.name),
                arguments: safeParseJsonObject(entry.rawJson),
              };
              finalizedToolCalls.push(toolCall);
              yield { type: 'tool_call', toolCall };
            }
          } else if (eventType === 'message_delta') {
            if (payload.delta?.stop_reason) {
              finishReason = payload.delta.stop_reason;
            }
            if (payload.usage?.output_tokens !== undefined) {
              outputTokens = payload.usage.output_tokens;
            }
          }
        }
      } catch (err) {
        throw new Error(redactErrorMessage(err, cfg.apiKey));
      } finally {
        clearTimeout();
      }

      const usage = buildUsage(inputTokens, outputTokens);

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
