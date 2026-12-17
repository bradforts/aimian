import { z } from 'zod';

export interface AimianConfig {
  port: number;
  mongodbUri: string;
  mongodbDb: string;
  encryptionKey: string;
  bootstrapAdminKey: string;
  adminEmail?: string;
  adminPassword?: string;
  corsOrigins: string[];
  outboundAllowlist: string[];
  outboundDomainAllowlist: string[];
  outboundDomainDenylist: string[];
  exposeMcpServer: boolean;
  allowStdioMcp: boolean;
  stdioMcpConfig?: string;
}

function parseCommaList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

const booleanStringSchema = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((val) => val === 'true' || val === '1');

const envSchema = z.object({
  PORT: z.preprocess(
    (val) => (val === '' ? undefined : val),
    z.coerce.number().int().min(0).max(65535).default(4000),
  ),
  MONGODB_URI: z.string().min(1).default('mongodb://localhost:27017'),
  MONGODB_DB: z.string().min(1).default('aimian'),
  AIMIAN_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'AIMIAN_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)'),
  AIMIAN_BOOTSTRAP_ADMIN_KEY: z.string().min(1, 'AIMIAN_BOOTSTRAP_ADMIN_KEY is required'),
  AIMIAN_ADMIN_EMAIL: z.preprocess(
    (val) => {
      if (typeof val === 'string') {
        const trimmed = val.trim();
        return trimmed === '' ? undefined : trimmed;
      }
      return val;
    },
    z.string().min(1).default('admin@aimian.local'),
  ),
  AIMIAN_ADMIN_PASSWORD: z
    .string()
    .optional()
    .default('')
    .transform((val) => val.trim()),
  AIMIAN_CORS_ORIGINS: z.string().optional(),
  AIMIAN_OUTBOUND_ALLOWLIST: z.string().optional(),
  AIMIAN_OUTBOUND_DOMAIN_ALLOWLIST: z.string().optional(),
  AIMIAN_OUTBOUND_DOMAIN_DENYLIST: z.string().optional(),
  AIMIAN_EXPOSE_MCP_SERVER: booleanStringSchema,
  AIMIAN_ALLOW_STDIO_MCP: booleanStringSchema,
  AIMIAN_STDIO_MCP_CONFIG: z.string().optional(),
});

/**
 * Parses and validates Aimian environment variables into a typed configuration object.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AimianConfig {
  const parsed = envSchema.parse(env);
  const stdioConfig = parsed.AIMIAN_STDIO_MCP_CONFIG?.trim();

  return {
    port: parsed.PORT,
    mongodbUri: parsed.MONGODB_URI,
    mongodbDb: parsed.MONGODB_DB,
    encryptionKey: parsed.AIMIAN_ENCRYPTION_KEY.toLowerCase(),
    bootstrapAdminKey: parsed.AIMIAN_BOOTSTRAP_ADMIN_KEY,
    adminEmail: parsed.AIMIAN_ADMIN_EMAIL,
    adminPassword: parsed.AIMIAN_ADMIN_PASSWORD,
    corsOrigins: parseCommaList(parsed.AIMIAN_CORS_ORIGINS),
    outboundAllowlist: parseCommaList(parsed.AIMIAN_OUTBOUND_ALLOWLIST),
    outboundDomainAllowlist: parseCommaList(parsed.AIMIAN_OUTBOUND_DOMAIN_ALLOWLIST).map((d) =>
      d.toLowerCase(),
    ),
    outboundDomainDenylist: parseCommaList(parsed.AIMIAN_OUTBOUND_DOMAIN_DENYLIST).map((d) =>
      d.toLowerCase(),
    ),
    exposeMcpServer: parsed.AIMIAN_EXPOSE_MCP_SERVER,
    allowStdioMcp: parsed.AIMIAN_ALLOW_STDIO_MCP,
    ...(stdioConfig ? { stdioMcpConfig: stdioConfig } : {}),
  };
}
