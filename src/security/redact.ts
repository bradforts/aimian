export const PINO_REDACT_PATHS: string[] = [
  'req.headers["x-aimian-api-key"]',
  'req.headers.authorization',
  'req.headers["x-goog-api-key"]',
  'req.headers.cookie',
  'req.body.apiKey',
  'req.body.upstreamAuth',
  'req.body.secret',
  'req.body.serviceSecret',
  'req.body.authToken',
  'req.body.password',
  'headers["x-aimian-api-key"]',
  'headers.authorization',
  'headers["x-goog-api-key"]',
  'headers.cookie',
  'apiKey',
  'upstreamAuth',
  'serviceSecret',
  'authToken',
  'password',
  'passwordHash',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Replaces every non-empty secret value found in `text` with `***`.
 */
export function redactSecrets(text: string, secrets: string[]): string {
  const uniqueSecrets = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length > 0))].sort(
    (a, b) => b.length - a.length,
  );

  let output = text;
  for (const secret of uniqueSecrets) {
    if (output.includes(secret)) {
      output = output.split(secret).join('***');
    }
  }
  return output;
}

/**
 * Recursively redacts secret substrings within strings, arrays, and plain objects.
 */
export function redactUnknown(
  value: unknown,
  secrets: string[],
  seen = new WeakSet<object>(),
): unknown {
  if (secrets.length === 0) {
    return value;
  }
  if (typeof value === 'string') {
    return redactSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    return value.map((item) => redactUnknown(item, secrets, seen));
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactUnknown(v, secrets, seen);
    }
    return out;
  }
  return value;
}
