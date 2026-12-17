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
  fetchWithTimeout,
  joinTextBlocks,
  parseSseStream,
  redactErrorMessage,
  stripTrailingSlash,
  throwOnHttpError,
  type FetchTimeoutHandle,
} from './utils.js';

type GeminiPart =
  | { text: string }
  | { thoughtSignature?: string; functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

function formatToolResponsePayload(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    return { result: text };
  }
}

function toGeminiContents(messages: ChatMessage[], sendSignatures: boolean): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: GeminiContent[];
} {
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];

  const pushContent = (role: 'user' | 'model', parts: GeminiPart[]): void => {
    if (parts.length === 0) {
      return;
    }
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
      return;
    }
    contents.push({ role, parts });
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
      pushContent('user', [
        {
          functionResponse: {
            name: msg.toolName ?? msg.toolCallId ?? 'tool',
            response: formatToolResponsePayload(joinTextBlocks(msg.content)),
          },
        },
      ]);
      continue;
    }

    if (msg.role === 'assistant') {
      const parts: GeminiPart[] = [];
      const text = joinTextBlocks(msg.content);
      if (text.length > 0) {
        parts.push({ text });
      }
      for (const tc of msg.toolCalls ?? []) {
        parts.push({
          ...(sendSignatures && tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          functionCall: {
            name: tc.name,
            args: tc.arguments ?? {},
          },
        });
      }
      if (parts.length === 0) {
        parts.push({ text: '' });
      }
      pushContent('model', parts);
      continue;
    }

    const text = joinTextBlocks(msg.content);
    pushContent('user', [{ text }]);
  }

  return {
    ...(systemParts.length > 0 ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } } : {}),
    contents,
  };
}

function buildGeminiBody(cfg: ChatAdapterConfig, request: ChatRequest): Record<string, unknown> {
  const { systemInstruction, contents } = toGeminiContents(request.messages, cfg.options?.geminiThoughtSignature !== false);

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: request.maxTokens,
  };
  if (!cfg.options?.noTemperature && request.temperature !== undefined) {
    generationConfig.temperature = request.temperature;
  }
  if (request.jsonMode && !cfg.options?.noJsonMode) {
    generationConfig.responseMimeType = 'application/json';
  }

  const body: Record<string, unknown> = {
    ...(cfg.options?.extraBody ?? {}),
    contents,
    generationConfig,
  };

  if (systemInstruction) {
    body.systemInstruction = systemInstruction;
  }
  if (request.tools && request.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        })),
      },
    ];
  }

  return body;
}

interface GeminiCandidatePayload {
  finishReason?: string;
  content?: {
    parts?: Array<{
      text?: string;
      thought?: boolean;
      thoughtSignature?: string;
      functionCall?: {
        id?: string;
        name?: string;
        args?: Record<string, unknown>;
      };
    }>;
  };
}

interface GeminiResponsePayload {
  candidates?: GeminiCandidatePayload[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

function mapGeminiFunctionCall(
  fc: { id?: string; name?: string; args?: Record<string, unknown> } | undefined,
  fallbackIndex: number,
  thoughtSignature?: string,
): ToolCall | null {
  if (!fc?.name) {
    return null;
  }
  return {
    id: fc.id ?? `gem_tc_${fallbackIndex}`,
    name: fc.name,
    ...(thoughtSignature ? { thoughtSignature } : {}),
    arguments: fc.args && typeof fc.args === 'object' ? fc.args : {},
  };
}

/**
 * Creates a ChatProvider for the native Gemini `generateContent` API.
 */
export function createGeminiChatProvider(cfg: ChatAdapterConfig): ChatProvider {
  const cleanText = (text: string): string => (cfg.options?.stripChinese ? stripChinese(text) : text);

  const send = async (request: ChatRequest, stream: boolean): Promise<FetchTimeoutHandle> => {
    const fetchFn = cfg.fetchFn ?? fetch;
    const model = request.model ?? cfg.defaultModel;
    const base = stripTrailingSlash(cfg.baseUrl);
    const url = stream
      ? `${base}/models/${model}:streamGenerateContent?alt=sse`
      : `${base}/models/${model}:generateContent`;

    const handle = await fetchWithTimeout(
      fetchFn,
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': cfg.apiKey,
        },
        body: JSON.stringify(buildGeminiBody(cfg, request)),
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
    id: cfg.id ?? 'gemini',
    label: cfg.label ?? `Gemini (${cfg.defaultModel})`,

    async complete(request: ChatRequest): Promise<ChatResponse> {
      const { response, clearTimeout } = await send(request, false);
      let data: GeminiResponsePayload;

      try {
        data = (await response.json()) as GeminiResponsePayload;
      } catch (err) {
        throw new Error(redactErrorMessage(err, cfg.apiKey));
      } finally {
        clearTimeout();
      }

      const candidate = data.candidates?.[0];
      const textParts: string[] = [];
      const toolCalls: ToolCall[] = [];

      for (const part of candidate?.content?.parts ?? []) {
        if (typeof part.text === 'string' && !part.thought) {
          textParts.push(cleanText(part.text));
        }
        const toolCall = mapGeminiFunctionCall(part.functionCall, toolCalls.length, cfg.options?.geminiThoughtSignature === false ? undefined : part.thoughtSignature);
        if (toolCall) {
          toolCalls.push(toolCall);
        }
      }

      const usage = buildUsage(
        data.usageMetadata?.promptTokenCount,
        data.usageMetadata?.candidatesTokenCount,
        data.usageMetadata?.totalTokenCount,
      );

      return {
        content: textParts.join(''),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(candidate?.finishReason ? { finishReason: candidate.finishReason } : {}),
        ...(usage ? { usage } : {}),
        model: request.model ?? cfg.defaultModel,
      };
    },

    async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
      const { response, clearTimeout } = await send(request, true);
      let fullText = '';
      let finishReason: string | undefined;
      let usage: ChatResponse['usage'];
      const toolCalls: ToolCall[] = [];
      const model = request.model ?? cfg.defaultModel;

      try {
        for await (const frame of parseSseStream(response.body)) {
          let payload: GeminiResponsePayload;
          try {
            payload = JSON.parse(frame.data) as GeminiResponsePayload;
          } catch {
            continue;
          }

          if (payload.usageMetadata) {
            usage = buildUsage(
              payload.usageMetadata.promptTokenCount,
              payload.usageMetadata.candidatesTokenCount,
              payload.usageMetadata.totalTokenCount,
            );
          }

          const candidate = payload.candidates?.[0];
          if (candidate?.finishReason) {
            finishReason = candidate.finishReason;
          }

          for (const part of candidate?.content?.parts ?? []) {
            if (typeof part.text === 'string' && !part.thought) {
              const text = cleanText(part.text);
              if (text.length > 0) {
                fullText += text;
                yield { type: 'text_delta', text };
              }
            }
            const toolCall = mapGeminiFunctionCall(part.functionCall, toolCalls.length, cfg.options?.geminiThoughtSignature === false ? undefined : part.thoughtSignature);
            if (toolCall) {
              toolCalls.push(toolCall);
              yield { type: 'tool_call', toolCall };
            }
          }
        }
      } catch (err) {
        throw new Error(redactErrorMessage(err, cfg.apiKey));
      } finally {
        clearTimeout();
      }

      yield {
        type: 'done',
        response: {
          content: fullText,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          ...(finishReason ? { finishReason } : {}),
          ...(usage ? { usage } : {}),
          model,
        },
      };
    },
  };
}
