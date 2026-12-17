import { redactSecrets } from '../../security/redact.js';
import type { ChatUsage, ContentBlock } from '../types.js';

export function buildUsage(
  promptTokens?: number,
  completionTokens?: number,
  totalTokens?: number,
): ChatUsage | undefined {
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  const computedTotal =
    totalTokens ??
    (promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined);

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(computedTotal !== undefined ? { totalTokens: computedTotal } : {}),
  };
}

export class ProviderHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ProviderHttpError';
    this.status = status;
  }
}

export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function joinTextBlocks(content: ContentBlock[], separator = '\n'): string {
  return content
    .filter((block) => block.type === 'text' && block.text.length > 0)
    .map((block) => block.text)
    .join(separator);
}

export function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function redactErrorMessage(err: unknown, apiKey: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw, [apiKey]);
}

/**
 * Performs a fetch with an AbortController timeout and ensures any error text
 * has `apiKey` masked before throwing.
 */
export async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  apiKey: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Provider request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    throw new Error(redactErrorMessage(err, apiKey));
  } finally {
    clearTimeout(timer);
  }
}

export async function throwOnHttpError(response: Response, apiKey: string): Promise<void> {
  if (response.ok) {
    return;
  }
  let bodyText = '';
  try {
    bodyText = await response.text();
  } catch {
    bodyText = response.statusText;
  }
  const safeBody = redactSecrets(bodyText, [apiKey]);
  throw new ProviderHttpError(response.status, `Provider HTTP ${response.status}: ${safeBody}`);
}

export interface SseEvent {
  event?: string;
  data: string;
}

/**
 * Incrementally parses a Server-Sent Events stream into `{ event, data }` frames.
 */
export async function* parseSseStream(body: ReadableStream<Uint8Array> | null): AsyncIterable<SseEvent> {
  if (!body) {
    return;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SseEvent | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return null;
    }
    const frame: SseEvent = {
      ...(currentEvent ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    };
    currentEvent = undefined;
    dataLines = [];
    return frame;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let lineEnd = buffer.indexOf('\n');
      while (lineEnd !== -1) {
        const rawLine = buffer.slice(0, lineEnd).replace(/\r$/, '');
        buffer = buffer.slice(lineEnd + 1);

        if (rawLine === '') {
          const frame = flushEvent();
          if (frame) {
            yield frame;
          }
        } else if (rawLine.startsWith('event:')) {
          currentEvent = rawLine.slice('event:'.length).trim();
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice('data:'.length).trimStart());
        }

        lineEnd = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine === '') {
          const frame = flushEvent();
          if (frame) {
            yield frame;
          }
        } else if (rawLine.startsWith('event:')) {
          currentEvent = rawLine.slice('event:'.length).trim();
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice('data:'.length).trimStart());
        }
      }
    }

    const trailing = flushEvent();
    if (trailing) {
      yield trailing;
    }
  } finally {
    reader.releaseLock();
  }
}
