import { Writable } from 'node:stream';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { loadConfig } from '../../src/config.js';
import { buildApp } from '../../src/api/app.js';
import { ensureBootstrapAdminKey } from '../../src/api/authPlugin.js';
import {
  CONSOLE_SESSION_COOKIE,
  ensureBootstrapAdminUser,
  parseCookieHeader,
} from '../../src/api/routes/consoleAuthRoutes.js';
import { hashApiKey } from '../../src/security/crypto.js';
import { hashPassword, verifyPassword } from '../../src/security/passwords.js';
import { PINO_REDACT_PATHS } from '../../src/security/redact.js';
import { MongoAimianStore } from '../../src/storage/mongoStore.js';
import type { AimianStore } from '../../src/storage/types.js';

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function extractCookieToken(setCookieHeader: string | string[] | undefined, name: string): {
  rawHeader: string;
  value: string;
} {
  const headers = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const matched = headers.find((h) => h.startsWith(`${name}=`));
  if (!matched) {
    throw new Error(`Expected Set-Cookie header for ${name}`);
  }
  const firstSegment = matched.split(';')[0] ?? '';
  const value = firstSegment.slice(name.length + 1);
  return { rawHeader: matched, value };
}

describe('Admin Email/Password Auth & Console Cookie Session', () => {
  let mongod: MongoMemoryServer;
  let client: MongoClient;
  let store: MongoAimianStore;
  const adminKey = 'aim_admin_console_test';

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    client = new MongoClient(mongod.getUri());
    await client.connect();
    store = new MongoAimianStore(client.db('aimian_console_auth_test'));
    await store.ensureIndexes();
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await mongod?.stop();
  });

  beforeEach(async () => {
    const db = client.db('aimian_console_auth_test');
    const collections = await db.collections();
    for (const col of collections) {
      await col.deleteMany({});
    }
    await ensureBootstrapAdminKey(store, adminKey);
  });

  it('hashes and verifies passwords with scrypt + random salt + timingSafeEqual', () => {
    const h1 = hashPassword('super-secret-pass');
    const h2 = hashPassword('super-secret-pass');

    expect(h1).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(h2).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(h1).not.toBe(h2);

    expect(verifyPassword('super-secret-pass', h1)).toBe(true);
    expect(verifyPassword('super-secret-pass', h2)).toBe(true);
    expect(verifyPassword('wrong-pass', h1)).toBe(false);
    expect(verifyPassword('', h1)).toBe(false);
    expect(verifyPassword('super-secret-pass', 'plain-text')).toBe(false);
    expect(verifyPassword('super-secret-pass', 'scrypt$bad$bad')).toBe(false);
    expect(verifyPassword('super-secret-pass', 'bcrypt$00$00')).toBe(false);
  });

  it('loads optional admin email/password config with defaults and parses cookie headers', () => {
    const defaultCfg = loadConfig({
      AIMIAN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      AIMIAN_BOOTSTRAP_ADMIN_KEY: adminKey,
    });
    expect(defaultCfg.adminEmail).toBe('admin@aimian.local');
    expect(defaultCfg.adminPassword).toBe('');

    const customCfg = loadConfig({
      AIMIAN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      AIMIAN_BOOTSTRAP_ADMIN_KEY: adminKey,
      AIMIAN_ADMIN_EMAIL: '  owner@example.com  ',
      AIMIAN_ADMIN_PASSWORD: '  my-admin-pw  ',
    });
    expect(customCfg.adminEmail).toBe('owner@example.com');
    expect(customCfg.adminPassword).toBe('my-admin-pw');

    const blankPasswordCfg = loadConfig({
      AIMIAN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      AIMIAN_BOOTSTRAP_ADMIN_KEY: adminKey,
      AIMIAN_ADMIN_PASSWORD: '   ',
    });
    expect(blankPasswordCfg.adminPassword).toBe('');

    expect(parseCookieHeader(undefined)).toEqual({});
    expect(
      parseCookieHeader('foo=bar; aimian_console_session=abc%3D123==; quoted="hello world"'),
    ).toEqual({
      foo: 'bar',
      aimian_console_session: 'abc=123==',
      quoted: 'hello world',
    });
  });

  it('creates bootstrap admin user idempotently and configures MongoDB indexes', async () => {
    await ensureBootstrapAdminUser(store, 'admin@aimian.local', '');
    expect(await store.findAdminUserByEmail('admin@aimian.local')).toBeNull();

    await ensureBootstrapAdminUser(store, 'Admin@Aimian.Local', 'console-pass-123');
    const created = await store.findAdminUserByEmail('admin@aimian.local');
    expect(created).not.toBeNull();
    expect(created?.email).toBe('admin@aimian.local');
    expect(verifyPassword('console-pass-123', created!.passwordHash)).toBe(true);

    // Calling again must not overwrite or throw
    await ensureBootstrapAdminUser(store, 'admin@aimian.local', 'different-password');
    const second = await store.findAdminUserByEmail('admin@aimian.local');
    expect(second?.id).toBe(created?.id);
    expect(verifyPassword('console-pass-123', second!.passwordHash)).toBe(true);

    const db = client.db('aimian_console_auth_test');
    const userIndexes = await db.collection('admin_users').indexes();
    expect(userIndexes.some((idx) => idx.key?.email === 1 && idx.unique === true)).toBe(true);

    const sessionIndexes = await db.collection('admin_sessions').indexes();
    expect(sessionIndexes.some((idx) => idx.key?.tokenHash === 1 && idx.unique === true)).toBe(true);
    expect(
      sessionIndexes.some((idx) => idx.key?.expiresAt === 1 && idx.expireAfterSeconds === 0),
    ).toBe(true);
  });

  it('handles login, HttpOnly session cookie, /me, cookie API access, CSRF enforcement, and logout', async () => {
    await ensureBootstrapAdminUser(store, 'admin@aimian.local', 'secret-console-pw');

    const app = await buildApp({
      config: {
        port: 0,
        mongodbUri: '',
        mongodbDb: 'aimian_console_auth_test',
        encryptionKey: TEST_ENCRYPTION_KEY,
        bootstrapAdminKey: adminKey,
        corsOrigins: ['http://localhost:5173'],
        outboundAllowlist: [],
        outboundDomainAllowlist: [],
        outboundDomainDenylist: [],
        exposeMcpServer: false,
        allowStdioMcp: false,
      },
      store,
      ssrf: {
        allowlistOrigins: [],
        domainAllowlist: [],
        domainDenylist: [],
        lookup: async () => ['93.184.216.34'],
      },
    });

    try {
      // CORS preflight with credentials
      const corsRes = await app.inject({
        method: 'OPTIONS',
        url: '/v1/console/auth/login',
        headers: {
          origin: 'http://localhost:5173',
          'access-control-request-method': 'POST',
        },
      });
      expect(corsRes.headers['access-control-allow-origin']).toBe('http://localhost:5173');
      expect(corsRes.headers['access-control-allow-credentials']).toBe('true');

      // Unauthenticated /me returns 401
      const unauthMe = await app.inject({ method: 'GET', url: '/v1/console/auth/me' });
      expect(unauthMe.statusCode).toBe(401);
      expect(unauthMe.json()).toEqual({
        error: 'unauthorized',
        message: 'ยังไม่ได้เข้าสู่ระบบ',
      });

      // Wrong password returns 401 without Set-Cookie
      const badLogin = await app.inject({
        method: 'POST',
        url: '/v1/console/auth/login',
        payload: { email: 'admin@aimian.local', password: 'wrong' },
      });
      expect(badLogin.statusCode).toBe(401);
      expect(badLogin.json()).toEqual({
        error: 'invalid_credentials',
        message: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง',
      });
      expect(badLogin.headers['set-cookie']).toBeUndefined();

      // Unknown email returns 401
      const unknownLogin = await app.inject({
        method: 'POST',
        url: '/v1/console/auth/login',
        payload: { email: 'nobody@aimian.local', password: 'secret-console-pw' },
      });
      expect(unknownLogin.statusCode).toBe(401);

      // Valid login (case-insensitive trimmed email) sets HttpOnly cookie & returns user
      const loginRes = await app.inject({
        method: 'POST',
        url: '/v1/console/auth/login',
        payload: { email: '  Admin@Aimian.Local ', password: 'secret-console-pw' },
      });
      expect(loginRes.statusCode).toBe(200);
      const loginBody = loginRes.json();
      expect(loginBody.user).toMatchObject({
        email: 'admin@aimian.local',
        name: 'Admin',
      });
      expect(loginBody.user.id).toBeTypeOf('string');
      expect(loginBody.user.passwordHash).toBeUndefined();

      const { rawHeader, value: sessionToken } = extractCookieToken(
        loginRes.headers['set-cookie'],
        CONSOLE_SESSION_COOKIE,
      );
      expect(rawHeader).toContain('HttpOnly');
      expect(rawHeader).toContain('SameSite=Lax');
      expect(rawHeader).toContain('Path=/');
      expect(rawHeader).toContain('Max-Age=86400');

      // Session stored only as SHA-256 hash in admin_sessions
      const storedSession = await store.findAdminSessionByHash(hashApiKey(sessionToken));
      expect(storedSession).not.toBeNull();
      expect(storedSession?.tokenHash).toBe(hashApiKey(sessionToken));

      const cookieHeader = `${CONSOLE_SESSION_COOKIE}=${sessionToken}`;

      // rememberMe sets 30-day Max-Age
      const rememberRes = await app.inject({
        method: 'POST',
        url: '/v1/console/auth/login',
        payload: { email: 'admin@aimian.local', password: 'secret-console-pw', rememberMe: true },
      });
      expect(rememberRes.statusCode).toBe(200);
      const rememberCookie = extractCookieToken(
        rememberRes.headers['set-cookie'],
        CONSOLE_SESSION_COOKIE,
      );
      expect(rememberCookie.rawHeader).toContain('Max-Age=2592000');

      // GET /v1/console/auth/me with cookie returns authenticated user
      const meRes = await app.inject({
        method: 'GET',
        url: '/v1/console/auth/me',
        headers: { cookie: cookieHeader },
      });
      expect(meRes.statusCode).toBe(200);
      expect(meRes.json()).toEqual({
        authenticated: true,
        user: {
          id: loginBody.user.id,
          email: 'admin@aimian.local',
          name: 'Admin',
        },
      });

      const headers = { cookie: cookieHeader, 'x-aimian-console': '1' };
      const payload = { appId: 'test', name: 'runtime', scopes: ['runtime'], allowReveal: true };
      const saved = await app.inject({ method: 'POST', url: '/v1/api-keys', headers, payload });
      expect(saved.statusCode).toBe(201);
      expect(saved.json().canReveal).toBe(true);
      expect(saved.json().encryptedRuntimeKey).toBeUndefined();
      const url = '/v1/api-keys/' + saved.json().id + '/reveal';
      const listing = await app.inject({ method: 'GET', url: '/v1/api-keys', headers });
      expect(listing.body).not.toContain(saved.json().key);
      expect(listing.body).not.toContain('encryptedRuntimeKey');
      expect((await app.inject({ method: 'POST', url, headers: { cookie: cookieHeader } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url, headers: { ...headers, 'x-aimian-api-key': adminKey } })).statusCode).toBe(403);
      const reveal = await app.inject({ method: 'POST', url, headers });
      expect(reveal.headers['cache-control']).toBe('no-store');
      expect(reveal.json().key).toBe(saved.json().key);
      const once = await app.inject({ method: 'POST', url: '/v1/api-keys', headers, payload: { ...payload, allowReveal: false } });
      expect((await app.inject({ method: 'POST', url: '/v1/api-keys/' + once.json().id + '/reveal', headers })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/v1/api-keys', headers, payload: { ...payload, scopes: ['admin'] } })).statusCode).toBe(403);

      // GET /v1/providers works with cookie without X-Aimian-Console header
      const providersRes = await app.inject({
        method: 'GET',
        url: '/v1/providers',
        headers: { cookie: cookieHeader },
      });
      expect(providersRes.statusCode).toBe(200);

      // POST /v1/providers with cookie WITHOUT X-Aimian-Console: 1 is rejected with 403 CSRF
      const csrfFail = await app.inject({
        method: 'POST',
        url: '/v1/providers',
        headers: { cookie: cookieHeader },
        payload: {
          name: 'Console Provider',
          role: 'chat',
          adapter: 'openai-compat',
          baseUrl: 'https://api.openai.com/v1',
          defaultModel: 'gpt-4o-mini',
          apiKey: 'sk-test-123',
        },
      });
      expect(csrfFail.statusCode).toBe(403);
      expect(csrfFail.json()).toEqual({
        error: 'csrf_required',
        message: 'Missing X-Aimian-Console header',
      });

      // POST /v1/providers with cookie AND X-Aimian-Console: 1 succeeds (201)
      const csrfOk = await app.inject({
        method: 'POST',
        url: '/v1/providers',
        headers: {
          cookie: cookieHeader,
          'x-aimian-console': '1',
        },
        payload: {
          name: 'Console Provider',
          role: 'chat',
          adapter: 'openai-compat',
          baseUrl: 'https://api.openai.com/v1',
          defaultModel: 'gpt-4o-mini',
          apiKey: 'sk-test-123',
        },
      });
      expect(csrfOk.statusCode).toBe(201);
      const createdProviderId = csrfOk.json().id as string;

      // PATCH / DELETE also enforce X-Aimian-Console: 1 on cookie auth
      const patchCsrfFail = await app.inject({
        method: 'PATCH',
        url: `/v1/providers/${createdProviderId}`,
        headers: { cookie: cookieHeader },
        payload: { name: 'Updated' },
      });
      expect(patchCsrfFail.statusCode).toBe(403);

      const deleteCsrfFail = await app.inject({
        method: 'DELETE',
        url: `/v1/providers/${createdProviderId}`,
        headers: { cookie: cookieHeader },
      });
      expect(deleteCsrfFail.statusCode).toBe(403);

      const deleteCsrfOk = await app.inject({
        method: 'DELETE',
        url: `/v1/providers/${createdProviderId}`,
        headers: { cookie: cookieHeader, 'x-aimian-console': '1' },
      });
      expect(deleteCsrfOk.statusCode).toBe(200);

      // Invalid X-Aimian-Api-Key does not fall back to a valid cookie
      const badApiKeyWithCookie = await app.inject({
        method: 'GET',
        url: '/v1/providers',
        headers: {
          'x-aimian-api-key': 'aim_invalid_key',
          cookie: cookieHeader,
        },
      });
      expect(badApiKeyWithCookie.statusCode).toBe(401);

      // Expired session in MongoDB cannot authenticate
      const expiredToken = 'expired-console-token-value';
      await store.createAdminSession({
        id: 'cses_expired',
        adminUserId: loginBody.user.id,
        tokenHash: hashApiKey(expiredToken),
        expiresAt: new Date(Date.now() - 5_000),
        createdAt: new Date(Date.now() - 60_000),
      });
      expect(await store.findAdminSessionByHash(hashApiKey(expiredToken))).toBeNull();
      const expiredMe = await app.inject({
        method: 'GET',
        url: '/v1/console/auth/me',
        headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${expiredToken}` },
      });
      expect(expiredMe.statusCode).toBe(401);
      const expiredProviders = await app.inject({
        method: 'GET',
        url: '/v1/providers',
        headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${expiredToken}` },
      });
      expect(expiredProviders.statusCode).toBe(401);

      // Logout without X-Aimian-Console: 1 is rejected with 403
      const logoutNoCsrf = await app.inject({
        method: 'POST',
        url: '/v1/console/auth/logout',
        headers: { cookie: cookieHeader },
      });
      expect(logoutNoCsrf.statusCode).toBe(403);

      // Logout with X-Aimian-Console: 1 clears cookie & invalidates session
      const logoutOk = await app.inject({
        method: 'POST',
        url: '/v1/console/auth/logout',
        headers: {
          cookie: cookieHeader,
          'x-aimian-console': '1',
        },
      });
      expect(logoutOk.statusCode).toBe(200);
      expect(logoutOk.json()).toEqual({ ok: true });
      const clearedCookie = extractCookieToken(
        logoutOk.headers['set-cookie'],
        CONSOLE_SESSION_COOKIE,
      );
      expect(clearedCookie.value).toBe('');
      expect(clearedCookie.rawHeader).toContain('Max-Age=0');

      expect(await store.findAdminSessionByHash(hashApiKey(sessionToken))).toBeNull();

      const meAfterLogout = await app.inject({
        method: 'GET',
        url: '/v1/console/auth/me',
        headers: { cookie: cookieHeader },
      });
      expect(meAfterLogout.statusCode).toBe(401);

      const providersAfterLogout = await app.inject({
        method: 'GET',
        url: '/v1/providers',
        headers: { cookie: cookieHeader },
      });
      expect(providersAfterLogout.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('redacts password, passwordHash, and cookie headers in logs and error handlers', async () => {
    expect(PINO_REDACT_PATHS).toContain('req.body.password');
    expect(PINO_REDACT_PATHS).toContain('password');
    expect(PINO_REDACT_PATHS).toContain('passwordHash');
    expect(PINO_REDACT_PATHS).toContain('req.headers.cookie');

    const logChunks: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logChunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
        cb();
      },
    });

    const throwingStore = {
      findAdminUserByEmail: async () => {
        const err = new Error('db failed with pw-super-secret-999');
        err.stack = 'Error: pw-super-secret-999\n    at test';
        throw err;
      },
    } as unknown as AimianStore;

    const app = await buildApp({
      config: {
        port: 0,
        mongodbUri: '',
        mongodbDb: 'aimian_console_auth_test',
        encryptionKey: TEST_ENCRYPTION_KEY,
        bootstrapAdminKey: adminKey,
        corsOrigins: [],
        outboundAllowlist: [],
        outboundDomainAllowlist: [],
        outboundDomainDenylist: [],
        exposeMcpServer: false,
        allowStdioMcp: false,
      },
      store: throwingStore,
      logger: { level: 'error', stream: logStream } as never,
    });

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/console/auth/login',
        payload: {
          email: 'admin@aimian.local',
          password: 'pw-super-secret-999',
        },
      });
      expect(res.statusCode).toBe(500);
      const allLogs = logChunks.join('');
      expect(allLogs).toContain('Unhandled request error');
      expect(allLogs).not.toContain('pw-super-secret-999');
      expect(allLogs).toContain('***');
    } finally {
      await app.close();
    }
  });
});
