import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/api/app.js';
import type { AimianConfig } from '../../src/config.js';
import { hashApiKey } from '../../src/security/crypto.js';
import type { AimianStore, ApiKeyDoc } from '../../src/storage/types.js';

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_API_KEY = 'aim_static_test_admin_key';

function createBaseConfig(overrides?: Partial<AimianConfig>): AimianConfig {
  return {
    port: 0,
    mongodbUri: '',
    mongodbDb: 'aimian_static_test',
    encryptionKey: TEST_ENCRYPTION_KEY,
    bootstrapAdminKey: ADMIN_API_KEY,
    corsOrigins: [],
    outboundAllowlist: [],
    outboundDomainAllowlist: [],
    outboundDomainDenylist: [],
    exposeMcpServer: false,
    allowStdioMcp: false,
    ...overrides,
  };
}

function createStubStore(): AimianStore {
  const adminDoc: ApiKeyDoc = {
    id: 'key_admin',
    name: 'Test Admin',
    appId: 'platform',
    keyHash: hashApiKey(ADMIN_API_KEY),
    keyPrefix: ADMIN_API_KEY.slice(0, 12),
    scopes: ['admin', 'runtime'],
    allowedNamespaces: ['*'],
    active: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  return {
    findApiKeyByHash: async (keyHash: string) =>
      keyHash === adminDoc.keyHash ? adminDoc : null,
    findAdminSessionByHash: async () => null,
    findVisibleProviders: async () => [],
  } as unknown as AimianStore;
}

describe('Fastify Static SPA Serving', () => {
  let tmpRoot: string;
  let webDistDir: string;
  let emptyDistDir: string;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aimian-static-console-'));
    webDistDir = path.join(tmpRoot, 'web-dist');
    emptyDistDir = path.join(tmpRoot, 'empty-dist');
    fs.mkdirSync(path.join(webDistDir, 'assets'), { recursive: true });
    fs.mkdirSync(emptyDistDir, { recursive: true });

    fs.writeFileSync(
      path.join(webDistDir, 'index.html'),
      '<!doctype html><html lang="th"><body><div id="root">Aimian Test Console</div></body></html>',
      'utf8',
    );
    fs.writeFileSync(
      path.join(webDistDir, 'assets', 'app.js'),
      'console.log("aimian-console-asset");\n',
      'utf8',
    );
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('serves static files and SPA fallback without auth while protecting /v1/* and /mcp', async () => {
    const app = await buildApp({
      config: createBaseConfig(),
      store: createStubStore(),
      webDistDir,
    });

    try {
      const rootRes = await app.inject({ method: 'GET', url: '/' });
      expect(rootRes.statusCode).toBe(200);
      expect(rootRes.headers['content-type']).toContain('text/html');
      expect(rootRes.body).toContain('Aimian Test Console');

      const assetRes = await app.inject({ method: 'GET', url: '/assets/app.js' });
      expect(assetRes.statusCode).toBe(200);
      expect(assetRes.headers['content-type']).toMatch(/javascript/);
      expect(assetRes.body).toContain('aimian-console-asset');

      const spaProvidersRes = await app.inject({ method: 'GET', url: '/providers' });
      expect(spaProvidersRes.statusCode).toBe(200);
      expect(spaProvidersRes.headers['content-type']).toContain('text/html');
      expect(spaProvidersRes.body).toContain('Aimian Test Console');

      const spaPlaygroundRes = await app.inject({ method: 'GET', url: '/playground' });
      expect(spaPlaygroundRes.statusCode).toBe(200);
      expect(spaPlaygroundRes.headers['content-type']).toContain('text/html');
      expect(spaPlaygroundRes.body).toContain('Aimian Test Console');

      const missingAssetRes = await app.inject({ method: 'GET', url: '/assets/missing.js' });
      expect(missingAssetRes.statusCode).toBe(404);
      expect(missingAssetRes.headers['content-type']).toContain('application/json');

      const providersApiRes = await app.inject({ method: 'GET', url: '/v1/providers' });
      expect(providersApiRes.statusCode).toBe(401);
      expect(providersApiRes.headers['content-type']).toContain('application/json');
      expect(providersApiRes.json()).toMatchObject({ error: 'unauthorized' });

      const unknownV1UnauthRes = await app.inject({ method: 'GET', url: '/v1/does-not-exist' });
      expect(unknownV1UnauthRes.statusCode).toBe(401);
      expect(unknownV1UnauthRes.headers['content-type']).toContain('application/json');
      expect(unknownV1UnauthRes.json()).toMatchObject({ error: 'unauthorized' });

      const unknownV1PostUnauthRes = await app.inject({ method: 'POST', url: '/v1/does-not-exist' });
      expect(unknownV1PostUnauthRes.statusCode).toBe(401);
      expect(unknownV1PostUnauthRes.headers['content-type']).toContain('application/json');

      const unknownV1AuthRes = await app.inject({
        method: 'GET',
        url: '/v1/does-not-exist',
        headers: { 'x-aimian-api-key': ADMIN_API_KEY },
      });
      expect(unknownV1AuthRes.statusCode).toBe(404);
      expect(unknownV1AuthRes.headers['content-type']).toContain('application/json');
      expect(unknownV1AuthRes.json()).toMatchObject({ error: 'not_found' });

      const bareV1UnauthRes = await app.inject({ method: 'GET', url: '/v1' });
      expect(bareV1UnauthRes.statusCode).toBe(401);
      expect(bareV1UnauthRes.headers['content-type']).toContain('application/json');

      const mcpUnauthGetRes = await app.inject({ method: 'GET', url: '/mcp' });
      expect(mcpUnauthGetRes.statusCode).toBe(401);
      expect(mcpUnauthGetRes.headers['content-type']).toContain('application/json');

      const mcpUnauthPostRes = await app.inject({ method: 'POST', url: '/mcp' });
      expect(mcpUnauthPostRes.statusCode).toBe(401);
      expect(mcpUnauthPostRes.headers['content-type']).toContain('application/json');
    } finally {
      await app.close();
    }
  });

  it('keeps /mcp protected when exposeMcpServer is true alongside static SPA serving', async () => {
    const app = await buildApp({
      config: createBaseConfig({ exposeMcpServer: true }),
      store: createStubStore(),
      webDistDir,
    });

    try {
      const mcpPostRes = await app.inject({ method: 'POST', url: '/mcp' });
      expect(mcpPostRes.statusCode).toBe(401);
      expect(mcpPostRes.headers['content-type']).toContain('application/json');

      const mcpGetRes = await app.inject({ method: 'GET', url: '/mcp' });
      expect(mcpGetRes.statusCode).toBe(401);
      expect(mcpGetRes.headers['content-type']).toContain('application/json');

      const spaRes = await app.inject({ method: 'GET', url: '/providers' });
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.headers['content-type']).toContain('text/html');
    } finally {
      await app.close();
    }
  });

  it('skips static serving gracefully when index.html is missing in webDistDir', async () => {
    const app = await buildApp({
      config: createBaseConfig(),
      store: createStubStore(),
      webDistDir: emptyDistDir,
    });

    try {
      const rootRes = await app.inject({ method: 'GET', url: '/' });
      expect(rootRes.statusCode).toBe(401);
      expect(rootRes.headers['content-type']).toContain('application/json');
    } finally {
      await app.close();
    }
  });
});
