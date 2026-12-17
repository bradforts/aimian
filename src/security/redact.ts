export const PINO_REDACT_PATHS: string[] = [
  'req.headers["x-aimian-api-key"]',
  'req.headers.authorization',
  'req.headers["x-goog-api-key"]',
  'req.body.apiKey',
  'req.body.upstreamAuth',
  'req.body.secret',
  'headers["x-aimian-api-key"]',
  'headers.authorization',
  'headers["x-goog-api-key"]',
  'apiKey',
  'upstreamAuth',
];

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
