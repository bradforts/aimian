import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { MongoClient } from 'mongodb';
import { buildApp } from './api/app.js';
import { ensureBootstrapAdminKey } from './api/authPlugin.js';
import { ensureBootstrapAdminUser } from './api/routes/consoleAuthRoutes.js';
import { loadConfig, type AimianConfig } from './config.js';
import { ExternalMcpHub } from './mcp/clients.js';
import type { SsrfOptions } from './security/ssrf.js';
import { MongoAimianStore } from './storage/mongoStore.js';

export interface StartServerOptions {
  listen?: boolean;
}

export interface AimianServerHandle {
  app: FastifyInstance;
  address: string;
  client: MongoClient;
  store: MongoAimianStore;
  close: () => Promise<void>;
}

/**
 * Boots the Aimian backend: connects MongoDB, initializes indexes and the
 * bootstrap admin key, optionally loads static stdio MCP servers, builds the
 * Fastify application, and starts listening unless `opts.listen === false`.
 */
export async function startServer(
  config: AimianConfig,
  opts?: StartServerOptions,
): Promise<AimianServerHandle> {
  const ssrf: SsrfOptions = {
    allowlistOrigins: config.outboundAllowlist,
    domainAllowlist: config.outboundDomainAllowlist,
    domainDenylist: config.outboundDomainDenylist,
  };

  const client = new MongoClient(config.mongodbUri);
  await client.connect();

  const mcpHub = new ExternalMcpHub({
    encryptionKey: config.encryptionKey,
    ssrf,
    allowStdioMcp: config.allowStdioMcp,
  });

  let app: FastifyInstance | undefined;
  try {
    const store = new MongoAimianStore(client.db(config.mongodbDb));
    await store.ensureIndexes();
    await ensureBootstrapAdminKey(store, config.bootstrapAdminKey);
    await ensureBootstrapAdminUser(store, config.adminEmail, config.adminPassword);

    if (config.allowStdioMcp && config.stdioMcpConfig) {
      await mcpHub.loadStaticStdioServers(config.stdioMcpConfig);
    }

    app = await buildApp({
      config,
      store,
      mcpHub,
      ssrf,
    });

    const address =
      opts?.listen === false
        ? ''
        : await app.listen({ host: '0.0.0.0', port: config.port });

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (!closePromise) {
        closePromise = (async () => {
          const results = await Promise.allSettled([
            app ? app.close() : Promise.resolve(),
            mcpHub.closeAll(),
          ]);
          await client.close();
          for (const res of results) {
            if (res.status === 'rejected') {
              throw res.reason;
            }
          }
        })();
      }
      return closePromise;
    };

    return { app, address, client, store, close };
  } catch (err) {
    await Promise.allSettled([
      app ? app.close() : Promise.resolve(),
      mcpHub.closeAll(),
      client.close(),
    ]);
    throw err;
  }
}

async function runCli(): Promise<void> {
  const config = loadConfig();
  const handle = await startServer(config);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    handle.app.log.info({ signal }, 'Shutting down Aimian server');
    handle
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch((err) => {
        handle.app.log.error({ err }, 'Error during Aimian shutdown');
        process.exit(1);
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isMainModule =
  Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMainModule) {
  runCli().catch((err) => {
    console.error('Failed to start Aimian:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
