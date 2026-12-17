import { redactSecrets } from '../../security/redact.js';
import { assertOutboundUrlAllowed, type SsrfOptions } from '../../security/ssrf.js';
import type { ChatRequest, ChatUsage, ContentBlock } from '../types.js';

const WIRE_TOOL_NAME_MAX_LEN = 64;
const VALID_WIRE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_PROVIDER_REDIRECT_HOPS = 3;

export interface WireToolNameMapper {
  toWire(canonicalName: string): string;
  fromWire(wireName: string): string;
}

/**
 * Builds a reversible per-request tool name mapper translating dotted/non-wire
 * Aimian tool names (e.g. `taskflow.listTasks`) to `^[a-zA-Z0-9_-]{1,64}$`
 * and restoring canonical names from provider responses.
 */
export function createWireToolNameMapper(request: ChatRequest): WireToolNameMapper {
  const canonicalToWire = new Map<string, string>();
  const wireToCanonical = new Map<string, string>();

  const candidates: string[] = [];
  const seenCandidates = new Set<string>();
  const collect = (name: string | undefined): void => {
    if (name && !seenCandidates.has(name)) {
      seenCandidates.add(name);
      candidates.push(name);
    }
  };

  for (const tool of request.tools ?? []) {
    collect(tool.name);
  }
  for (const msg of request.messages) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        collect(tc.name);
      }
    }
    if (msg.role === 'tool' && msg.toolName) {
      collect(msg.toolName);
    }
  }

  const registerWireName = (canonicalName: string): string => {
    const existing = canonicalToWire.get(canonicalName);
    if (existing !== undefined) {
      return existing;
    }

    const sanitized = canonicalName.replace(/[^a-zA-Z0-9_-]/g, '__') || 'tool';
    const base = sanitized.slice(0, WIRE_TOOL_NAME_MAX_LEN);
    let wireName = base;
    let counter = 2;
    while (wireToCanonical.has(wireName)) {
      const suffix = `_${counter}`;
      const maxBase = Math.max(1, WIRE_TOOL_NAME_MAX_LEN - suffix.length);
      wireName = `${base.slice(0, maxBase)}${suffix}`;
      counter += 1;
    }

    canonicalToWire.set(canonicalName, wireName);
    wireToCanonical.set(wireName, canonicalName);
    return wireName;
  };

  for (const name of candidates) {
    if (VALID_WIRE_TOOL_NAME_RE.test(name) && !wireToCanonical.has(name)) {
      canonicalToWire.set(name, name);
      wireToCanonical.set(name, name);
    }
  }

  for (const name of candidates) {
    registerWireName(name);
  }

  return {
    toWire(canonicalName: string): string {
      return registerWireName(canonicalName);
    },
    fromWire(wireName: string): string {
      return wireToCanonical.get(wireName) ?? wireName;
    },
  };
}

function resolveInputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Wraps `fetch` with outbound SSRF checks (`assertOutboundUrlAllowed`) and manual
 * redirect handling that rejects cross-origin/disallowed redirects and validates
 * same-origin redirect hops.
 */
export function createSsrfSafeFetch(
  ssrf: SsrfOptions,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const initialRawUrl = resolveInputUrl(input);
    let currentUrl = (await assertOutboundUrlAllowed(initialRawUrl, ssrf)).toString();
    let currentOrigin = new URL(currentUrl).origin;
    let currentInit: RequestInit = { ...init, redirect: 'manual' };

    for (let hop = 0; hop <= MAX_PROVIDER_REDIRECT_HOPS; hop += 1) {
      const target =
        hop === 0 && typeof input !== 'string' && !(input instanceof URL)
          ? input
          : currentUrl;
      const response = await baseFetch(target, currentInit);

      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }

      await response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Provider returned redirect (${response.status}) without Location header`);
      }

      const nextUrl = new URL(location, currentUrl);
      await assertOutboundUrlAllowed(nextUrl.toString(), ssrf);

      if (nextUrl.origin !== currentOrigin) {
        throw new Error(
          `Provider redirect blocked: cross-origin redirect from ${currentOrigin} to ${nextUrl.origin}`,
        );
      }

      if (hop === MAX_PROVIDER_REDIRECT_HOPS) {
        throw new Error(`Provider exceeded maximum redirect hops (${MAX_PROVIDER_REDIRECT_HOPS})`);
      }

      currentUrl = nextUrl.toString();
      currentOrigin = nextUrl.origin;
      if (response.status === 303) {
        const { body: _omitBody, ...restInit } = currentInit;
        currentInit = { ...restInit, method: 'GET', redirect: 'manual' };
      }
    }

    throw new Error('Provider exceeded maximum redirect hops');
  };
}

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

export interface FetchTimeoutHandle {
  response: Response;
  clearTimeout: () => void;
}

/**
 * Performs a fetch with an AbortController timeout, returning `{ response, clearTimeout }`
 * so callers keep the abort timer active across response body and SSE stream reads
 * and clear it in `finally`. Ensures any error text has `apiKey` masked before throwing.
 */
export async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  apiKey: string,
): Promise<FetchTimeoutHandle> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Provider request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const clear = (): void => {
    clearTimeout(timer);
  };

  try {
    const response = await fetchFn(url, { ...init, signal: controller.signal });
    return { response, clearTimeout: clear };
  } catch (err) {
    clear();
    throw new Error(redactErrorMessage(err, apiKey));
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
