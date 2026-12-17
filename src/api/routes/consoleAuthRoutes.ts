import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashApiKey } from '../../security/crypto.js';
import { hashPassword, verifyPassword } from '../../security/passwords.js';
import type { AimianStore } from '../../storage/types.js';

export const CONSOLE_SESSION_COOKIE = 'aimian_console_session';

const DEFAULT_SESSION_TTL_SECONDS = 24 * 60 * 60;
const REMEMBER_ME_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface ConsoleAuthRoutesDeps {
  store: AimianStore;
}

const loginBodySchema = z.object({
  email: z.string().trim().min(1),
  password: z.string().min(1),
  rememberMe: z.boolean().optional().default(false),
});

/**
 * Parses an HTTP `Cookie` request header into a key-value map.
 */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  if (!header) {
    return {};
  }

  const cookies: Record<string, string> = {};
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;

    const name = trimmed.slice(0, eqIdx).trim();
    if (!name || name in cookies) continue;

    let rawVal = trimmed.slice(eqIdx + 1).trim();
    if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      rawVal = rawVal.slice(1, -1);
    }

    try {
      cookies[name] = decodeURIComponent(rawVal);
    } catch {
      cookies[name] = rawVal;
    }
  }
  return cookies;
}

function buildSessionCookieHeader(token: string, maxAgeSeconds: number, isSecure: boolean): string {
  const attributes = [
    `${CONSOLE_SESSION_COOKIE}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecure) {
    attributes.push('Secure');
  }
  return attributes.join('; ');
}

/**
 * Idempotently creates the bootstrap Web Console admin user when `password` is
 * non-empty after trimming.
 */
export async function ensureBootstrapAdminUser(
  store: AimianStore,
  email?: string,
  password?: string,
): Promise<void> {
  const trimmedPassword = password?.trim();
  if (!trimmedPassword) {
    return;
  }

  const normalizedEmail = (email?.trim() || 'admin@aimian.local').toLowerCase();
  const existing = await store.findAdminUserByEmail(normalizedEmail);
  if (existing) {
    return;
  }

  const now = new Date();
  try {
    await store.createAdminUser({
      id: `adm_${crypto.randomUUID()}`,
      email: normalizedEmail,
      name: 'Admin',
      passwordHash: hashPassword(trimmedPassword),
      createdAt: now,
      updatedAt: now,
    });
  } catch (err) {
    const again = await store.findAdminUserByEmail(normalizedEmail);
    if (again) {
      return;
    }
    throw err;
  }
}

/**
 * Registers Web Console email/password session routes under `/v1/console/auth/*`.
 */
export async function registerConsoleAuthRoutes(
  app: FastifyInstance,
  deps: ConsoleAuthRoutesDeps,
): Promise<void> {
  const { store } = deps;

  app.post('/v1/console/auth/login', { config: { skipAuth: true } }, async (req, reply) => {
    const body = loginBodySchema.parse(req.body);
    const user = await store.findAdminUserByEmail(body.email.toLowerCase());
    if (!user || !verifyPassword(body.password, user.passwordHash)) {
      return reply.code(401).send({
        error: 'invalid_credentials',
        message: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง',
      });
    }

    const ttlSeconds = body.rememberMe ? REMEMBER_ME_TTL_SECONDS : DEFAULT_SESSION_TTL_SECONDS;
    const token = crypto.randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    await store.createAdminSession({
      id: `cses_${crypto.randomUUID()}`,
      adminUserId: user.id,
      tokenHash: hashApiKey(token),
      expiresAt,
      createdAt: now,
    });

    reply.header('Set-Cookie', buildSessionCookieHeader(token, ttlSeconds, req.protocol === 'https'));
    return reply.code(200).send({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
    });
  });

  app.get('/v1/console/auth/me', { config: { skipAuth: true } }, async (req, reply) => {
    const cookies = parseCookieHeader(req.headers.cookie);
    const token = cookies[CONSOLE_SESSION_COOKIE];
    if (!token) {
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'ยังไม่ได้เข้าสู่ระบบ',
      });
    }

    const session = await store.findAdminSessionByHash(hashApiKey(token));
    if (!session || session.expiresAt.getTime() <= Date.now()) {
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'ยังไม่ได้เข้าสู่ระบบ',
      });
    }

    const user = await store.findAdminUserById(session.adminUserId);
    if (!user) {
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'ยังไม่ได้เข้าสู่ระบบ',
      });
    }

    return reply.code(200).send({
      authenticated: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
    });
  });

  app.post('/v1/console/auth/logout', { config: { skipAuth: true } }, async (req, reply) => {
    if (req.headers['x-aimian-console'] !== '1') {
      return reply.code(403).send({
        error: 'csrf_required',
        message: 'Missing X-Aimian-Console header',
      });
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const token = cookies[CONSOLE_SESSION_COOKIE];
    if (token) {
      await store.deleteAdminSessionByHash(hashApiKey(token));
    }

    reply.header('Set-Cookie', buildSessionCookieHeader('', 0, req.protocol === 'https'));
    return reply.code(200).send({ ok: true });
  });
}
