import { describe, it, expect } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { encryptSecret, decryptSecret, generateApiKey, hashApiKey } from '../../src/security/crypto.js';
import { assertOutboundUrlAllowed } from '../../src/security/ssrf.js';
import { redactSecrets, redactUnknown, PINO_REDACT_PATHS } from '../../src/security/redact.js';

describe('security primitives', () => {
  it('encrypts and decrypts secrets with AES-256-GCM and rejects tampered ciphertext', () => {
    const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const enc = encryptSecret('sk-secret-value', key);
    expect(enc).not.toContain('sk-secret-value');
    expect(enc.startsWith('v1:')).toBe(true);
    expect(decryptSecret(enc, key)).toBe('sk-secret-value');
    expect(() => decryptSecret(enc.slice(0, -2) + 'ff', key)).toThrow();
    expect(() => decryptSecret('v1:bad', key)).toThrow();
    expect(() => encryptSecret('abc', 'short')).toThrow();
  });

  it('hashes API keys deterministically with SHA-256', () => {
    const generated = generateApiKey();
    expect(generated.plaintext.startsWith('aim_')).toBe(true);
    expect(generated.prefix.startsWith('aim_')).toBe(true);
    expect(generated.hash).toHaveLength(64);
    expect(hashApiKey(generated.plaintext)).toBe(generated.hash);
  });

  it('blocks private, loopback, metadata, and IPv6-mapped IPv4 addresses while allowing public HTTPS and allowlisted hosts', async () => {
    const opts = {
      allowlistOrigins: ['http://taskflow:3000'],
      domainAllowlist: [],
      domainDenylist: ['evil.example.com'],
      lookup: async (host: string) => {
        if (host === 'api.public.example') return ['93.184.216.34'];
        if (host === 'rebinding.example') return ['::ffff:127.0.0.1'];
        if (host === 'metadata.example') return ['169.254.169.254'];
        if (host === 'cgnat.example') return ['100.64.0.1'];
        if (host === 'zero.example') return ['0.0.0.0'];
        if (host === 'ula.example') return ['fd12:3456:789a::1'];
        if (host === 'link6.example') return ['fe80::1'];
        if (host === 'loop6.example') return ['::1'];
        if (host === 'taskflow') return ['172.18.0.5'];
        return ['93.184.216.34'];
      },
    };
    await expect(assertOutboundUrlAllowed('https://api.public.example/v1/items', opts)).resolves.toBeInstanceOf(URL);
    await expect(assertOutboundUrlAllowed('http://taskflow:3000/api/tasks', opts)).resolves.toBeInstanceOf(URL);
    // Different port on same host must not bypass allowlistOrigins
    await expect(assertOutboundUrlAllowed('http://taskflow:8080/api/tasks', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('https://rebinding.example/x', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('https://metadata.example/latest', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('https://cgnat.example/x', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('https://zero.example/x', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('https://ula.example/x', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('https://link6.example/x', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('https://loop6.example/x', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('https://evil.example.com/a', opts)).rejects.toThrow(/denied/i);
    // Raw literal IP hostnames
    await expect(assertOutboundUrlAllowed('http://127.0.0.1/admin', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('http://169.254.169.254/latest/meta-data', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('http://[::1]/admin', opts)).rejects.toThrow(/ssrf/i);
    await expect(assertOutboundUrlAllowed('http://[::ffff:127.0.0.1]/admin', opts)).rejects.toThrow(/ssrf/i);
    // Disallowed scheme
    await expect(assertOutboundUrlAllowed('file:///etc/passwd', opts)).rejects.toThrow();
  });

  it('enforces domainAllowlist when non-empty', async () => {
    const opts = {
      allowlistOrigins: [],
      domainAllowlist: ['allowed.example'],
      domainDenylist: [],
      lookup: async () => ['93.184.216.34'],
    };
    await expect(assertOutboundUrlAllowed('https://allowed.example/v1', opts)).resolves.toBeInstanceOf(URL);
    await expect(assertOutboundUrlAllowed('https://sub.allowed.example/v1', opts)).resolves.toBeInstanceOf(URL);
    await expect(assertOutboundUrlAllowed('https://other.example/v1', opts)).rejects.toThrow(/allowlist/i);
  });

  it('redacts known secret values from strings and parses default env flags safely', () => {
    expect(redactSecrets('failed with key sk-12345 in header', ['sk-12345'])).toBe('failed with key *** in header');
    expect(redactSecrets('tok a+b.c$1', ['', 'a+b.c$1'])).toBe('tok ***');
    expect(PINO_REDACT_PATHS).toContain('req.headers["x-aimian-api-key"]');
    expect(PINO_REDACT_PATHS).toContain('req.headers.authorization');
    expect(PINO_REDACT_PATHS).toContain('req.headers["x-goog-api-key"]');
    expect(PINO_REDACT_PATHS).toContain('req.body.serviceSecret');
    expect(PINO_REDACT_PATHS).toContain('req.body.authToken');
    expect(PINO_REDACT_PATHS).toContain('serviceSecret');
    expect(PINO_REDACT_PATHS).toContain('authToken');

    const nullProtoObj = Object.create(null) as Record<string, unknown>;
    nullProtoObj.msg = 'leaked tok-xyz here';
    const createdDate = new Date('2026-01-01T00:00:00.000Z');
    const redacted = redactUnknown(
      {
        arr: ['a tok-xyz b', 42],
        nested: nullProtoObj,
        when: createdDate,
      },
      ['tok-xyz'],
    ) as { arr: unknown[]; nested: Record<string, unknown>; when: Date };
    expect(redacted.arr).toEqual(['a *** b', 42]);
    expect(redacted.nested.msg).toBe('leaked *** here');
    expect(redacted.when).toBe(createdDate);

    const cfg = loadConfig({
      AIMIAN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      AIMIAN_BOOTSTRAP_ADMIN_KEY: 'aim_bootstrap_test',
    });
    expect(cfg.port).toBe(4000);
    expect(cfg.mongodbDb).toBe('aimian');
    expect(cfg.exposeMcpServer).toBe(false);
    expect(cfg.allowStdioMcp).toBe(false);
    expect(cfg.corsOrigins).toEqual([]);
    expect(cfg.outboundAllowlist).toEqual([]);

    const customCfg = loadConfig({
      PORT: '4500',
      MONGODB_URI: 'mongodb://mongo:27017',
      MONGODB_DB: 'aimian_prod',
      AIMIAN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      AIMIAN_BOOTSTRAP_ADMIN_KEY: 'aim_bootstrap_test',
      AIMIAN_CORS_ORIGINS: 'https://a.example, https://b.example ',
      AIMIAN_OUTBOUND_ALLOWLIST: 'http://taskflow:3000',
      AIMIAN_OUTBOUND_DOMAIN_ALLOWLIST: 'api.example.com',
      AIMIAN_OUTBOUND_DOMAIN_DENYLIST: 'evil.example.com',
      AIMIAN_EXPOSE_MCP_SERVER: 'true',
      AIMIAN_ALLOW_STDIO_MCP: 'true',
      AIMIAN_STDIO_MCP_CONFIG: '/etc/aimian/stdio.json',
    });
    expect(customCfg.port).toBe(4500);
    expect(customCfg.corsOrigins).toEqual(['https://a.example', 'https://b.example']);
    expect(customCfg.exposeMcpServer).toBe(true);
    expect(customCfg.allowStdioMcp).toBe(true);
    expect(customCfg.stdioMcpConfig).toBe('/etc/aimian/stdio.json');
  });
});
