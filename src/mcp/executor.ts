import { assertOutboundUrlAllowed, type SsrfOptions } from '../security/ssrf.js';
import { redactSecrets } from '../security/redact.js';
import type {
  AuthConfig,
  NormalizedTool,
  ToolExecutionResult,
  UpstreamAuthMap,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024; // 256 KB
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const MAX_REDIRECT_HOPS = 3;
const RETRYABLE_METHODS = new Set(['GET', 'HEAD']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRUNCATION_SUFFIX = '\n...[truncated]';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoCrlf(value: string, label: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Invalid newline character in ${label}`);
  }
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0) {
    return { text: '', truncated: text.length > 0 };
  }
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  if (maxChars <= TRUNCATION_SUFFIX.length) {
    return { text: text.slice(0, maxChars), truncated: true };
  }
  return {
    text: text.slice(0, maxChars - TRUNCATION_SUFFIX.length) + TRUNCATION_SUFFIX,
    truncated: true,
  };
}

async function readResponseWithCap(
  res: Response,
  maxBytes: number,
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) {
    const raw = await res.text();
    return truncateText(raw, maxChars);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let byteCapped = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - totalBytes;
      if (remaining <= 0) {
        byteCapped = true;
        await reader.cancel().catch(() => {});
        break;
      }

      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        byteCapped = true;
        await reader.cancel().catch(() => {});
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(merged);
  if (byteCapped) {
    const withSuffix = `${decoded}${TRUNCATION_SUFFIX}`;
    const finalResult = truncateText(withSuffix, maxChars);
    return { text: finalResult.text, truncated: true };
  }

  return truncateText(decoded, maxChars);
}

interface AuthResolution {
  headers: Record<string, string>;
  secrets: string[];
  error?: ToolExecutionResult;
}

function resolveNamespaceAuth(opts: {
  namespace: string;
  authConfig: AuthConfig;
  decryptedServiceSecret?: string;
  upstreamAuth?: UpstreamAuthMap;
}): AuthResolution {
  const { namespace, authConfig, decryptedServiceSecret, upstreamAuth } = opts;

  switch (authConfig.type) {
    case 'none':
      return { headers: {}, secrets: [] };

    case 'service_secret': {
      const secret = decryptedServiceSecret?.trim();
      if (!secret) {
        return {
          headers: {},
          secrets: [],
          error: {
            ok: false,
            errorCode: 'missing_upstream_auth',
            outputText: `Missing configured service secret for namespace "${namespace}"`,
          },
        };
      }
      const headerName = authConfig.headerName?.trim() || 'Authorization';
      const scheme =
        authConfig.scheme !== undefined
          ? authConfig.scheme.trim()
          : headerName.toLowerCase() === 'authorization'
            ? 'Bearer'
            : '';
      const value = scheme ? `${scheme} ${secret}` : secret;
      return {
        headers: { [headerName]: value },
        secrets: [secret],
      };
    }

    case 'forward_user_token': {
      // Strictly read ONLY upstreamAuth[namespace] to prevent cross-namespace token leakage
      const nsEntry =
        upstreamAuth && Object.prototype.hasOwnProperty.call(upstreamAuth, namespace)
          ? upstreamAuth[namespace]
          : undefined;
      const token = nsEntry?.bearerToken?.trim();
      if (!token) {
        return {
          headers: {},
          secrets: [],
          error: {
            ok: false,
            errorCode: 'missing_upstream_auth',
            outputText: `Missing upstream bearer token for namespace "${namespace}"`,
          },
        };
      }
      const headerName = authConfig.headerName?.trim() || 'Authorization';
      const scheme = authConfig.scheme !== undefined ? authConfig.scheme.trim() : 'Bearer';
      const value = scheme ? `${scheme} ${token}` : token;
      return {
        headers: { [headerName]: value },
        secrets: [token],
      };
    }

    case 'forward_headers': {
      const nsEntry =
        upstreamAuth && Object.prototype.hasOwnProperty.call(upstreamAuth, namespace)
          ? upstreamAuth[namespace]
          : undefined;
      const allowed = authConfig.allowedHeaders ?? [];
      const sourceHeaders = nsEntry?.headers ?? {};

      // Case-insensitive lookup over caller-supplied headers for this namespace only
      const lowerToEntry = new Map<string, { value: string }>();
      for (const [k, v] of Object.entries(sourceHeaders)) {
        if (typeof v === 'string') {
          lowerToEntry.set(k.toLowerCase(), { value: v });
        }
      }

      const forwarded: Record<string, string> = {};
      for (const allowedName of allowed) {
        const hit = lowerToEntry.get(allowedName.toLowerCase());
        if (hit !== undefined) {
          assertNoCrlf(hit.value, `forwarded header "${allowedName}"`);
          forwarded[allowedName] = hit.value;
        }
      }

      if (allowed.length > 0 && Object.keys(forwarded).length === 0) {
        return {
          headers: {},
          secrets: [],
          error: {
            ok: false,
            errorCode: 'missing_upstream_auth',
            outputText: `Missing required upstream headers for namespace "${namespace}"`,
          },
        };
      }

      return { headers: forwarded, secrets: [] };
    }
  }
}

function buildRequestParts(
  tool: NormalizedTool,
  args: Record<string, unknown>,
  authHeaders: Record<string, string>,
): { url: URL; method: string; headers: Headers; body?: string } {
  const binding = tool.httpBinding!;
  const method = binding.method.toUpperCase();

  // 1. Substitute path parameters
  let renderedUrl = binding.urlTemplate;
  const pathParams = binding.params.filter((p) => p.in === 'path');
  for (const param of pathParams) {
    const val = args[param.name];
    const strVal = val === undefined || val === null ? '' : String(val);
    if (strVal === '') {
      throw new Error(`Missing required path parameter: ${param.name}`);
    }
    if (strVal === '.' || strVal === '..') {
      throw new Error(`Invalid path parameter "${param.name}": path traversal segment not allowed`);
    }
    renderedUrl = renderedUrl.replaceAll(
      `{${param.name}}`,
      encodeURIComponent(strVal),
    );
  }

  const leftoverPlaceholder = renderedUrl.match(/\{([^}]+)\}/);
  if (leftoverPlaceholder) {
    throw new Error(`Missing path parameter for template placeholder: ${leftoverPlaceholder[1]}`);
  }

  const url = new URL(renderedUrl);

  // 2. Query parameters
  for (const param of binding.params) {
    if (param.in !== 'query') continue;
    const val = args[param.name];
    if (val === undefined || val === null) {
      if (param.required) {
        throw new Error(`Missing required query parameter: ${param.name}`);
      }
      continue;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        url.searchParams.append(param.name, String(item));
      }
    } else if (typeof val === 'object') {
      url.searchParams.set(param.name, JSON.stringify(val));
    } else {
      url.searchParams.set(param.name, String(val));
    }
  }

  // 3. Non-auth headers from tool args
  const headers = new Headers();
  const authHeaderLower = new Set(Object.keys(authHeaders).map((h) => h.toLowerCase()));
  for (const param of binding.params) {
    if (param.in !== 'header') continue;
    const val = args[param.name];
    if (val === undefined || val === null) {
      if (param.required) {
        throw new Error(`Missing required header parameter: ${param.name}`);
      }
      continue;
    }
    const lowerName = param.name.toLowerCase();
    // Prevent tool args from overriding auth headers or host/content-length
    if (authHeaderLower.has(lowerName) || lowerName === 'authorization' || lowerName === 'host') {
      continue;
    }
    const strVal = String(val);
    assertNoCrlf(strVal, `header "${param.name}"`);
    headers.set(param.name, strVal);
  }

  // Apply auth headers last so they always take precedence
  for (const [k, v] of Object.entries(authHeaders)) {
    headers.set(k, v);
  }

  // 4. JSON body (never sent on GET/HEAD)
  let body: string | undefined;
  const bodyParam = binding.params.find((p) => p.in === 'body');
  if (bodyParam && method !== 'GET' && method !== 'HEAD') {
    const rawBody = args[bodyParam.name];
    if (rawBody === undefined) {
      if (bodyParam.required) {
        throw new Error(`Missing required request body parameter: ${bodyParam.name}`);
      }
    } else {
      body = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json');
      }
    }
  }

  return { url, method, headers, body };
}

/**
 * Executes an API-to-MCP HTTP tool with strict namespace-scoped auth, SSRF & manual
 * redirect checks, bounded GET/HEAD retry, byte/char response caps, and secret redaction.
 */
export async function executeHttpTool(opts: {
  tool: NormalizedTool;
  args: Record<string, unknown>;
  authConfig: AuthConfig;
  decryptedServiceSecret?: string;
  upstreamAuth?: UpstreamAuthMap;
  ssrf: SsrfOptions;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxOutputChars?: number;
  fetchFn?: typeof fetch;
}): Promise<ToolExecutionResult> {
  if (!opts.tool.httpBinding) {
    return {
      ok: false,
      errorCode: 'invalid_args',
      outputText: `Tool "${opts.tool.name}" does not have an HTTP binding`,
    };
  }

  if (!isPlainObject(opts.args)) {
    return {
      ok: false,
      errorCode: 'invalid_args',
      outputText: 'Tool arguments must be a JSON object',
    };
  }

  let authRes: AuthResolution;
  try {
    authRes = resolveNamespaceAuth({
      namespace: opts.tool.namespace,
      authConfig: opts.authConfig,
      decryptedServiceSecret: opts.decryptedServiceSecret,
      upstreamAuth: opts.upstreamAuth,
    });
  } catch (err) {
    const fallbackSecrets = opts.decryptedServiceSecret ? [opts.decryptedServiceSecret] : [];
    return {
      ok: false,
      errorCode: 'invalid_args',
      outputText: redactSecrets(
        err instanceof Error ? err.message : String(err),
        fallbackSecrets,
      ),
    };
  }
  if (authRes.error) {
    return authRes.error;
  }

  let initialUrl: URL;
  let method: string;
  let headers: Headers;
  let body: string | undefined;
  try {
    ({ url: initialUrl, method, headers, body } = buildRequestParts(
      opts.tool,
      opts.args,
      authRes.headers,
    ));
  } catch (err) {
    return {
      ok: false,
      errorCode: 'invalid_args',
      outputText: redactSecrets(
        err instanceof Error ? err.message : String(err),
        authRes.secrets,
      ),
    };
  }

  try {
    await assertOutboundUrlAllowed(initialUrl.toString(), opts.ssrf);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'ssrf_blocked',
      outputText: redactSecrets(
        err instanceof Error ? err.message : String(err),
        authRes.secrets,
      ),
    };
  }

  const fetchImpl = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const canRetry = RETRYABLE_METHODS.has(method);
  const maxAttempts = canRetry ? 2 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let currentUrl = initialUrl.toString();
      let currentOrigin = initialUrl.origin;
      let currentHeaders = new Headers(headers);
      let currentMethod = method;
      let currentBody = body;
      let response: Response | undefined;

      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        const res = await fetchImpl(currentUrl, {
          method: currentMethod,
          headers: currentHeaders,
          ...(currentBody !== undefined ? { body: currentBody } : {}),
          redirect: 'manual',
          signal: controller.signal,
        });

        if (!REDIRECT_STATUSES.has(res.status)) {
          response = res;
          break;
        }

        await res.body?.cancel().catch(() => {});
        const location = res.headers.get('location');
        if (!location) {
          return {
            ok: false,
            statusCode: res.status,
            errorCode: 'ssrf_blocked',
            outputText: 'Upstream returned redirect response without a Location header',
          };
        }

        let nextUrlObj: URL;
        try {
          nextUrlObj = new URL(location, currentUrl);
          await assertOutboundUrlAllowed(nextUrlObj.toString(), opts.ssrf);
        } catch (err) {
          return {
            ok: false,
            statusCode: res.status,
            errorCode: 'ssrf_blocked',
            outputText: redactSecrets(
              err instanceof Error ? err.message : String(err),
              authRes.secrets,
            ),
          };
        }

        if (hop === MAX_REDIRECT_HOPS) {
          return {
            ok: false,
            statusCode: res.status,
            errorCode: 'http_error',
            outputText: `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`,
          };
        }

        // Only follow redirects automatically for safe idempotent methods
        if (!RETRYABLE_METHODS.has(currentMethod)) {
          return {
            ok: false,
            statusCode: res.status,
            errorCode: 'http_error',
            outputText: `Upstream returned unexpected redirect (${res.status}) for ${currentMethod} request`,
          };
        }

        // Strip injected auth headers if redirect crosses origins
        if (nextUrlObj.origin !== currentOrigin) {
          const stripped = new Headers(currentHeaders);
          stripped.delete('authorization');
          for (const authHdr of Object.keys(authRes.headers)) {
            stripped.delete(authHdr);
          }
          currentHeaders = stripped;
        }

        currentUrl = nextUrlObj.toString();
        currentOrigin = nextUrlObj.origin;
        currentMethod = res.status === 303 ? 'GET' : currentMethod;
        if (currentMethod === 'GET' || currentMethod === 'HEAD') {
          currentBody = undefined;
        }
      }

      if (!response) {
        return {
          ok: false,
          errorCode: 'http_error',
          outputText: 'No HTTP response received',
        };
      }

      // Retry once on 5xx for GET/HEAD
      if (response.status >= 500 && canRetry && attempt < maxAttempts) {
        await response.body?.cancel().catch(() => {});
        continue;
      }

      const { text: bodyText, truncated } = await readResponseWithCap(
        response,
        maxResponseBytes,
        maxOutputChars,
      );

      if (response.status >= 400) {
        const errorText = bodyText
          ? `HTTP ${response.status}: ${bodyText}`
          : `HTTP ${response.status} ${response.statusText}`.trim();
        const cappedErr = truncateText(redactSecrets(errorText, authRes.secrets), maxOutputChars);
        return {
          ok: false,
          statusCode: response.status,
          errorCode: 'http_error',
          outputText: cappedErr.text,
          ...(truncated || cappedErr.truncated ? { truncated: true } : {}),
        };
      }

      return {
        ok: true,
        statusCode: response.status,
        outputText: redactSecrets(bodyText, authRes.secrets),
        ...(truncated ? { truncated: true } : {}),
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (isAbort) {
        return {
          ok: false,
          errorCode: 'timeout',
          outputText: `Upstream HTTP request timed out after ${timeoutMs}ms`,
        };
      }

      if (canRetry && attempt < maxAttempts) {
        continue;
      }

      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        errorCode: 'network_error',
        outputText: redactSecrets(msg, authRes.secrets),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    errorCode: 'network_error',
    outputText: 'Upstream HTTP request failed',
  };
}
