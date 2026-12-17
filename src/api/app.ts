import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import { ZodError } from 'zod';
import type { AimianConfig } from '../config.js';
import { ExternalMcpHub } from '../mcp/clients.js';
import { registerMcpServerEndpoint } from '../mcp/serverEndpoint.js';
import { createSsrfSafeFetch } from '../providers/chat/utils.js';
import { ProviderRegistry } from '../providers/registry.js';
import { AgentOrchestrator } from '../runtime/orchestrator.js';
import { AimianError, collectUpstreamSecrets } from '../runtime/toolLoop.js';
import { PINO_REDACT_PATHS, redactSecrets, redactUnknown } from '../security/redact.js';
import type { SsrfOptions } from '../security/ssrf.js';
import type { AimianStore } from '../storage/types.js';
import { registerAuthAndRateLimit } from './authPlugin.js';
import { registerAdminRoutes } from './routes/adminRoutes.js';
import { registerConsoleAuthRoutes } from './routes/consoleAuthRoutes.js';
import { registerRuntimeRoutes } from './routes/runtimeRoutes.js';

export interface AppDependencies {
  config: AimianConfig;
  store: AimianStore;
  registry?: ProviderRegistry;
  mcpHub?: ExternalMcpHub;
  orchestrator?: AgentOrchestrator;
  ssrf?: SsrfOptions;
  fetchFn?: typeof fetch;
  logger?: FastifyServerOptions['logger'];
  webDistDir?: string;
}

function resolveLoggerOption(
  customLogger: FastifyServerOptions['logger'] | undefined,
): FastifyServerOptions['logger'] {
  const defaultRedact = {
    paths: PINO_REDACT_PATHS,
    censor: '***',
  };

  if (customLogger === false) {
    return false;
  }
  if (customLogger === true || customLogger === undefined) {
    return {
      level: process.env.VITEST ? 'silent' : 'info',
      redact: defaultRedact,
    };
  }
  return {
    ...customLogger,
    redact: customLogger.redact ?? defaultRedact,
  };
}

function collectBodySecrets(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return [];
  }
  const obj = body as Record<string, unknown>;
  const secrets: string[] = [];
  for (const key of ['apiKey', 'serviceSecret', 'secret', 'authToken', 'password']) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0) {
      secrets.push(val);
    }
  }
  if (obj.upstreamAuth && typeof obj.upstreamAuth === 'object' && !Array.isArray(obj.upstreamAuth)) {
    secrets.push(...collectUpstreamSecrets(obj.upstreamAuth as Parameters<typeof collectUpstreamSecrets>[0]));
  }
  return secrets;
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

const GUARDED_API_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

async function sendNotFoundJson(req: FastifyRequest, reply: FastifyReply) {
  return reply.code(404).send({
    error: 'not_found',
    message: `Route ${req.method}:${req.url} not found`,
  });
}

async function registerStaticConsole(
  app: FastifyInstance,
  webDistDir: string,
  exposeMcpServer: boolean,
): Promise<void> {
  const resolvedDir = path.resolve(webDistDir);
  const indexHtmlPath = path.join(resolvedDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    return;
  }

  await app.register(async (webScope) => {
    webScope.addHook('onRoute', (routeOptions) => {
      routeOptions.config = {
        ...(routeOptions.config ?? {}),
        skipAuth: true,
        rateLimit: false,
      };
    });

    await webScope.register(fastifyStatic, {
      root: resolvedDir,
      prefix: '/',
      wildcard: false,
      decorateReply: false,
    });
  });

  // Guard /v1/* and /mcp/* so unmatched API/MCP paths enforce auth and never receive SPA HTML.
  for (const url of ['/v1', '/v1/*', '/mcp/*', ...(exposeMcpServer ? [] : ['/mcp'])]) {
    app.route({
      method: [...GUARDED_API_METHODS],
      url,
      handler: sendNotFoundJson,
    });
  }

  app.get('/assets/*', { config: { skipAuth: true, rateLimit: false } }, sendNotFoundJson);

  app.get('/*', { config: { skipAuth: true, rateLimit: false } }, async (_req, reply) => {
    const html = await fs.promises.readFile(indexHtmlPath);
    return reply
      .header('Cache-Control', 'no-cache')
      .type('text/html; charset=utf-8')
      .send(html);
  });
}

/**
 * Builds and configures the Fastify HTTP server for Aimian, wiring CORS,
 * `X-Aimian-Api-Key` authentication, per-`appId` rate limiting, Pino secret
 * redaction, typed error mapping, Admin/Runtime routes, and optional `/mcp`.
 */
export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const { config, store } = deps;

  const ssrf: SsrfOptions = deps.ssrf ?? {
    allowlistOrigins: config.outboundAllowlist,
    domainAllowlist: config.outboundDomainAllowlist,
    domainDenylist: config.outboundDomainDenylist,
  };

  const ssrfSafeFetch = createSsrfSafeFetch(ssrf, deps.fetchFn);
  const registry =
    deps.registry ??
    new ProviderRegistry(config.encryptionKey, { fetchFn: ssrfSafeFetch });
  const mcpHub =
    deps.mcpHub ??
    new ExternalMcpHub({
      encryptionKey: config.encryptionKey,
      ssrf,
      allowStdioMcp: config.allowStdioMcp,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
  const orchestrator =
    deps.orchestrator ??
    new AgentOrchestrator({
      store,
      registry,
      mcpHub,
      ssrf,
      encryptionKey: config.encryptionKey,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });

  const app = Fastify({
    logger: resolveLoggerOption(deps.logger),
  });

  if (!deps.mcpHub) {
    app.addHook('onClose', async () => {
      await mcpHub.closeAll();
    });
  }

  app.setErrorHandler((err, req, reply) => {
    const secrets = collectBodySecrets(req.body);
    const safeMsg = (raw: string) => redactSecrets(raw, secrets);

    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: 'Invalid request payload',
        issues: err.issues.map((issue) => ({
          path: issue.path,
          code: issue.code,
          message: safeMsg(issue.message),
        })),
      });
    }

    if (err instanceof AimianError) {
      const safeDetails = err.details
        ? (redactUnknown(err.details, secrets) as Record<string, unknown>)
        : undefined;
      return reply.code(err.statusCode).send({
        error: err.code,
        message: safeMsg(err.message),
        ...(safeDetails ?? {}),
      });
    }

    if (isDuplicateKeyError(err)) {
      return reply.code(409).send({
        error: 'conflict',
        message: 'Resource with the same unique key already exists',
      });
    }

    const statusCode = (err as { statusCode?: number }).statusCode;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      const code =
        statusCode === 429
          ? 'rate_limit_exceeded'
          : ((err as { code?: string }).code ?? 'bad_request');
      return reply.code(statusCode).send({
        error: code,
        message: safeMsg(err instanceof Error ? err.message : String(err)),
      });
    }

    let loggedErr: unknown = err;
    if (secrets.length > 0) {
      if (err instanceof Error) {
        const safeErr = new Error(safeMsg(err.message));
        safeErr.name = err.name;
        if (err.stack) {
          safeErr.stack = safeMsg(err.stack);
        }
        const errRecord = err as unknown as Record<string, unknown>;
        for (const [k, v] of Object.entries(errRecord)) {
          if (k !== 'message' && k !== 'stack' && k !== 'name' && k !== 'details') {
            (safeErr as unknown as Record<string, unknown>)[k] = redactUnknown(v, secrets);
          }
        }
        if ('details' in errRecord && errRecord.details !== undefined) {
          (safeErr as unknown as Record<string, unknown>).details = redactUnknown(
            errRecord.details,
            secrets,
          );
        }
        loggedErr = safeErr;
      } else {
        loggedErr = redactUnknown(err, secrets);
      }
    }

    req.log.error({ err: loggedErr }, 'Unhandled request error');
    return reply.code(500).send({
      error: 'internal_error',
      message: 'Internal server error',
    });
  });

  const hasWildcardCors = config.corsOrigins.includes('*');
  const corsOrigin = hasWildcardCors ? '*' : config.corsOrigins;
  await app.register(cors, {
    origin: corsOrigin,
    credentials: config.corsOrigins.length > 0 && !hasWildcardCors,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
  });

  await registerAuthAndRateLimit(app, { store });

  app.get('/health', { config: { skipAuth: true, rateLimit: false } }, async () => ({
    status: 'ok',
    service: 'aimian',
    version: '1.0.0',
  }));

  await app.register(async (consoleAuthScope) => {
    await registerConsoleAuthRoutes(consoleAuthScope, { store });
  });

  await app.register(async (adminScope) => {
    await registerAdminRoutes(adminScope, {
      config,
      store,
      registry,
      mcpHub,
      ssrf,
    });
  });

  await app.register(async (runtimeScope) => {
    await registerRuntimeRoutes(runtimeScope, {
      store,
      orchestrator,
    });
  });

  if (config.exposeMcpServer) {
    registerMcpServerEndpoint(app, {
      store,
      executeTool: (input) => orchestrator.executeExposedTool(input),
      getStaticStdioTools: () => mcpHub.listStaticStdioTools(),
    });
  }

  await registerStaticConsole(
    app,
    deps.webDistDir ?? path.resolve(process.cwd(), 'dist/web'),
    config.exposeMcpServer,
  );

  return app;
}
