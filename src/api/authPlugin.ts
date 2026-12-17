import crypto from 'node:crypto';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hashApiKey } from '../security/crypto.js';
import { AimianError } from '../runtime/toolLoop.js';
import type { AimianStore, ApiKeyScope } from '../storage/types.js';
import { CONSOLE_SESSION_COOKIE, parseCookieHeader } from './routes/consoleAuthRoutes.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface RequestAuthContext {
  keyId: string;
  appId: string;
  scopes: ApiKeyScope[];
  allowedNamespaces: string[];
  rateLimitPerMin?: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: RequestAuthContext;
  }

  interface FastifyContextConfig {
    skipAuth?: boolean;
  }
}

export interface AuthPluginOptions {
  store: AimianStore;
  defaultRateLimitPerMin?: number;
}

const DEFAULT_RATE_LIMIT_PER_MIN = 1_000;

/**
 * Ensures the configured bootstrap admin key exists in `store` without duplicating
 * it across restarts or concurrent initializations.
 */
export async function ensureBootstrapAdminKey(
  store: AimianStore,
  bootstrapKey: string,
): Promise<void> {
  const trimmed = bootstrapKey.trim();
  if (!trimmed) {
    return;
  }

  const keyHash = hashApiKey(trimmed);
  const existing = await store.findApiKeyByHash(keyHash);
  if (existing) {
    return;
  }

  const now = new Date();
  try {
    await store.createApiKey({
      id: `key_${crypto.randomUUID()}`,
      name: 'Bootstrap Admin Key',
      appId: 'platform',
      keyHash,
      keyPrefix: trimmed.slice(0, 12),
      scopes: ['admin'],
      allowedNamespaces: ['*'],
      active: true,
      createdAt: now,
      updatedAt: now,
    });
  } catch (err) {
    const again = await store.findApiKeyByHash(keyHash);
    if (again) {
      return;
    }
    throw err;
  }
}

/**
 * Registers `X-Aimian-Api-Key` authentication (running on `onRequest` after CORS
 * preflight) and per-`appId` rate limiting (`@fastify/rate-limit` on `preHandler`).
 */
export async function registerAuthAndRateLimit(
  app: FastifyInstance,
  opts: AuthPluginOptions,
): Promise<void> {
  const defaultMax = opts.defaultRateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN;

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.routeOptions?.config?.skipAuth === true) {
      return;
    }

    const rawHeader = req.headers['x-aimian-api-key'];
    if (rawHeader !== undefined) {
      if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) {
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Missing or invalid X-Aimian-Api-Key header',
        });
      }

      const keyDoc = await opts.store.findApiKeyByHash(hashApiKey(rawHeader.trim()));
      if (!keyDoc || !keyDoc.active) {
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Invalid or inactive API key',
        });
      }

      req.auth = {
        keyId: keyDoc.id,
        appId: keyDoc.appId,
        scopes: keyDoc.scopes,
        allowedNamespaces: keyDoc.allowedNamespaces,
        ...(keyDoc.rateLimitPerMin !== undefined
          ? { rateLimitPerMin: keyDoc.rateLimitPerMin }
          : {}),
      };
      return;
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const sessionToken = cookies[CONSOLE_SESSION_COOKIE];
    if (sessionToken) {
      const session = await opts.store.findAdminSessionByHash(hashApiKey(sessionToken));
      if (session && session.expiresAt.getTime() > Date.now()) {
        if (
          MUTATING_METHODS.has(req.method.toUpperCase()) &&
          req.headers['x-aimian-console'] !== '1'
        ) {
          return reply.code(403).send({
            error: 'csrf_required',
            message: 'Missing X-Aimian-Console header',
          });
        }

        req.auth = {
          keyId: session.id,
          appId: 'platform',
          scopes: ['admin'],
          allowedNamespaces: ['*'],
        };
        return;
      }
    }

    return reply.code(401).send({
      error: 'unauthorized',
      message: 'Missing or invalid X-Aimian-Api-Key header',
    });
  });

  await app.register(rateLimit, {
    global: true,
    hook: 'preHandler',
    timeWindow: 60_000,
    keyGenerator: (req) => req.auth?.appId ?? req.ip,
    max: (req) => req.auth?.rateLimitPerMin ?? defaultMax,
    allowList: (req) => req.routeOptions?.config?.skipAuth === true,
    errorResponseBuilder: (_req, context) =>
      new AimianError(
        context.statusCode,
        'rate_limit_exceeded',
        `Rate limit exceeded, retry in ${context.after}`,
      ),
  });
}

/**
 * Returns a Fastify lifecycle hook verifying the authenticated API key holds `scope`.
 */
export function requireScope(scope: ApiKeyScope) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!req.auth) {
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'Missing or invalid X-Aimian-Api-Key header',
      });
    }

    if (!req.auth.scopes.includes(scope)) {
      return reply.code(403).send({
        error: 'forbidden',
        message: `API key does not include required "${scope}" scope`,
      });
    }
  };
}
