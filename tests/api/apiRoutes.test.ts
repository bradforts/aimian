import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { MongoAimianStore } from '../../src/storage/mongoStore.js';
import { buildApp } from '../../src/api/app.js';
import { ensureBootstrapAdminKey } from '../../src/api/authPlugin.js';
import { registerMcpServerEndpoint } from '../../src/mcp/serverEndpoint.js';
import type { EffectiveTool } from '../../src/mcp/types.js';
import type { AimianStore } from '../../src/storage/types.js';

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface MockServers {
  upstreamOrigin: string;
  chatOrigin: string;
  decisionOrigin: string;
  mcpOrigin: string;
  seenUpstreamAuthHeaders: string[];
  createdTaskBodies: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startMockServers(): Promise<MockServers> {
  const seenUpstreamAuthHeaders: string[] = [];
  const createdTaskBodies: Array<Record<string, unknown>> = [];
  let chatCallIndex = 0;

  const readJsonBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  };

  const upstreamServer = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth) seenUpstreamAuthHeaders.push(auth);

    if (req.method === 'GET' && req.url?.startsWith('/tasks')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ tasks: [{ id: 't-1', title: 'Existing task' }] }));
      return;
    }

    if (req.method === 'POST' && req.url === '/tasks') {
      const body = await readJsonBody(req);
      createdTaskBodies.push(body);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 't-2', ...body }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  const chatServer = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/echo-key-fail')) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Upstream rejected sk-fallback-secret-leak' },
        }),
      );
      return;
    }

    const body = await readJsonBody(req);
    const messages = (body.messages ?? []) as Array<{ role: string; content?: string | null }>;
    const lastMsg = messages[messages.length - 1];
    if (typeof lastMsg?.content === 'string' && lastMsg.content.endsWith('skill-echo')) {
      const match = messages.some(m => m.role === 'system' && m.content?.includes('SKILL_MARKER'));
      const topics = [body.tools ? 'unexpected tools' : match ? 'matched' : 'unlinked'];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({topics}) }, finish_reason: 'stop' }] }));
      return;
    }
    chatCallIndex += 1;

    // Provider test ping
    if (lastMsg?.role === 'user' && lastMsg.content === 'Reply with OK') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-chat-model',
          choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
      );
      return;
    }

    // Trigger write tool call when user asks to create a task
    if (lastMsg?.role === 'user' && typeof lastMsg.content === 'string' && lastMsg.content.includes('Create task:')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-chat-model',
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `call_${chatCallIndex}`,
                    type: 'function',
                    function: {
                      name: 'taskflow.createTask',
                      arguments: JSON.stringify({ body: { title: 'Original Draft' } }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
      );
      return;
    }

    // Trigger read tool call when user asks to list tasks (for SSE trace testing)
    if (lastMsg?.role === 'user' && typeof lastMsg.content === 'string' && lastMsg.content.includes('List tasks')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-chat-model',
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `call_${chatCallIndex}`,
                    type: 'function',
                    function: {
                      name: 'taskflow.listTasks',
                      arguments: JSON.stringify({}),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
      );
      return;
    }

    // After tool result, summarize
    if (lastMsg?.role === 'tool') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-chat-model',
          choices: [
            {
              message: {
                role: 'assistant',
                content: `Done: ${lastMsg.content ?? ''}`,
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'mock-chat-model',
        choices: [
          {
            message: { role: 'assistant', content: `Echo: ${lastMsg?.content ?? ''}` },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
      }),
    );
  });

  const decisionServer = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    const questions = (body.questions ?? {}) as Record<string, { type: string; criteria?: Record<string, string> }>;
    const answers: Record<string, unknown> = {};
    for (const [k, q] of Object.entries(questions)) {
      if (q.type === 'noul') {
        answers[k] = { type: 'noul', noul: 0.91 };
      } else {
        const firstChoice = Object.keys(q.criteria ?? {})[0] ?? 'unknown';
        answers[k] = { type: 'choice', choice: firstChoice, confidence: 0.88 };
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ answers }));
  });

  // External Streamable HTTP MCP server
  const mcpServerApp = Fastify();
  const externalTools: EffectiveTool[] = [
    {
      name: 'ext.ping',
      namespace: 'ext',
      description: 'External ping tool',
      inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
      policy: 'auto',
      tags: ['ext'],
      sourceType: 'api',
      sourceId: 'ext-spec',
      ownerAppId: null,
    },
  ];
  const mockMcpStore = {
    findVisibleApiSpecs: async () => [
      {
        id: 'ext-spec',
        ownerAppId: null,
        namespace: 'ext',
        format: 'manifest' as const,
        baseUrl: 'https://ext.example',
        authConfig: { type: 'none' as const },
        spec: {},
        normalizedTools: externalTools.map((t) => ({
          name: t.name,
          namespace: t.namespace,
          description: t.description,
          inputSchema: t.inputSchema,
          defaultPolicy: t.policy,
          tags: t.tags,
        })),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
    findVisibleMcpServers: async () => [],
    listToolPolicies: async () => [],
  } as unknown as AimianStore;

  mcpServerApp.addHook('preHandler', async (req) => {
    (req as unknown as { auth?: { appId: string; allowedNamespaces: string[] } }).auth = {
      appId: 'platform',
      allowedNamespaces: ['ext'],
    };
  });
  registerMcpServerEndpoint(mcpServerApp, {
    store: mockMcpStore,
    executeTool: async ({ tool, args }) => ({
      ok: true,
      outputText: JSON.stringify({ tool: tool.name, args }),
    }),
  });

  const listenNodeServer = (srv: http.Server): Promise<string> =>
    new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as AddressInfo;
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });

  const [upstreamOrigin, chatOrigin, decisionOrigin, mcpOrigin] = await Promise.all([
    listenNodeServer(upstreamServer),
    listenNodeServer(chatServer),
    listenNodeServer(decisionServer),
    mcpServerApp.listen({ port: 0, host: '127.0.0.1' }),
  ]);

  return {
    upstreamOrigin,
    chatOrigin,
    decisionOrigin,
    mcpOrigin,
    seenUpstreamAuthHeaders,
    createdTaskBodies,
    close: async () => {
      await Promise.all([
        new Promise<void>((resolve) => upstreamServer.close(() => resolve())),
        new Promise<void>((resolve) => chatServer.close(() => resolve())),
        new Promise<void>((resolve) => decisionServer.close(() => resolve())),
        mcpServerApp.close(),
      ]);
    },
  };
}

describe('Aimian HTTP API routes', () => {
  let mongod: MongoMemoryServer;
  let client: MongoClient;
  let store: MongoAimianStore;
  let mocks: MockServers;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const adminKey = 'aim_admin_bootstrap_test';

  beforeAll(async () => {
    mocks = await startMockServers();
    mongod = await MongoMemoryServer.create();
    client = new MongoClient(mongod.getUri());
    await client.connect();
    store = new MongoAimianStore(client.db('aimian_api_test'));
    await store.ensureIndexes();
    await ensureBootstrapAdminKey(store, adminKey);
    // Calling ensureBootstrapAdminKey again must be idempotent
    await ensureBootstrapAdminKey(store, adminKey);

    app = await buildApp({
      config: {
        port: 0,
        mongodbUri: '',
        mongodbDb: 'aimian_api_test',
        encryptionKey: TEST_ENCRYPTION_KEY,
        bootstrapAdminKey: adminKey,
        corsOrigins: ['https://web-b.example'],
        outboundAllowlist: [
          mocks.upstreamOrigin,
          mocks.chatOrigin,
          mocks.decisionOrigin,
          mocks.mcpOrigin,
        ],
        outboundDomainAllowlist: [],
        outboundDomainDenylist: [],
        exposeMcpServer: false,
        allowStdioMcp: false,
      },
      store,
    });
  });

  afterAll(async () => {
    await app.close();
    await client.close();
    await mongod.stop();
    await mocks.close();
  });

  it('enforces X-Aimian-Api-Key scopes, CORS allowlist, and rejects stdio MCP servers over HTTP', async () => {
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok', service: 'aimian', version: '1.0.0' });

    const unauth = await app.inject({ method: 'GET', url: '/v1/providers' });
    expect(unauth.statusCode).toBe(401);

    const corsRes = await app.inject({
      method: 'OPTIONS',
      url: '/v1/decisions',
      headers: { origin: 'https://web-b.example', 'access-control-request-method': 'POST' },
    });
    expect(corsRes.headers['access-control-allow-origin']).toBe('https://web-b.example');

    const disallowedCors = await app.inject({
      method: 'OPTIONS',
      url: '/v1/decisions',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    expect(disallowedCors.headers['access-control-allow-origin']).toBeUndefined();

    // Create runtime-only key
    const keyRes = await app.inject({
      method: 'POST',
      url: '/v1/api-keys',
      headers: { 'x-aimian-api-key': adminKey },
      payload: { appId: 'web-b', name: 'Web B', scopes: ['runtime'], allowedNamespaces: ['taskflow'] },
    });
    expect(keyRes.statusCode).toBe(201);
    expect(keyRes.json().keyHash).toBeUndefined();
    const runtimeKey = keyRes.json().key as string;
    const keyId = keyRes.json().id as string;

    // Runtime key cannot hit admin routes
    const forbidden = await app.inject({
      method: 'GET',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': runtimeKey },
    });
    expect(forbidden.statusCode).toBe(403);

    // List and revoke key
    const listKeysRes = await app.inject({
      method: 'GET',
      url: '/v1/api-keys?appId=web-b',
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(listKeysRes.statusCode).toBe(200);
    expect(JSON.stringify(listKeysRes.json())).not.toContain(runtimeKey);
    expect(listKeysRes.json().apiKeys.some((k: { id: string; keyHash?: string }) => k.id === keyId && k.keyHash === undefined)).toBe(true);

    // HTTP API rejects stdio MCP server
    const stdioReject = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: { namespace: 'evil', transport: 'stdio', command: 'sh', args: ['-c', 'id'] },
    });
    expect(stdioReject.statusCode).toBe(400);

    const sseReject = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: { namespace: 'evil-sse', transport: 'sse', url: 'https://example.com/sse' },
    });
    expect(sseReject.statusCode).toBe(400);

    // Revoke key -> subsequent requests return 401
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/v1/api-keys/${keyId}`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(revokeRes.statusCode).toBe(200);

    const revokedUse = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { 'x-aimian-api-key': runtimeKey },
      payload: { input: 'hi', questions: { q: { type: 'noul', instructions: 'test' } } },
    });
    expect(revokedUse.statusCode).toBe(401);
  });

  it('blocks deleting a provider referenced by an assistant unless ?force=true and never returns raw apiKey', async () => {
    const pRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'DS',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: `${mocks.chatOrigin}/v1`,
        defaultModel: 'deepseek-chat',
        apiKey: 'sk-super-secret',
      },
    });
    expect(pRes.statusCode).toBe(201);
    expect(JSON.stringify(pRes.json())).not.toContain('sk-super-secret');
    expect(pRes.json().encryptedApiKey).toBeUndefined();
    expect(pRes.json().hasApiKey).toBe(true);
    const providerId = pRes.json().id as string;

    const listRes = await app.inject({
      method: 'GET',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(listRes.statusCode).toBe(200);
    expect(JSON.stringify(listRes.json())).not.toContain('sk-super-secret');
    expect(listRes.json().providers.some((p: { id: string; hasApiKey: boolean }) => p.id === providerId && p.hasApiKey)).toBe(true);

    const patchProv = await app.inject({
      method: 'PATCH',
      url: `/v1/providers/${providerId}`,
      headers: { 'x-aimian-api-key': adminKey },
      payload: { name: 'DS Rotated', apiKey: 'sk-rotated-secret' },
    });
    expect(patchProv.statusCode).toBe(200);
    expect(patchProv.json().name).toBe('DS Rotated');
    expect(JSON.stringify(patchProv.json())).not.toContain('sk-rotated-secret');

    const aRes = await app.inject({
      method: 'POST',
      url: '/v1/assistants',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        appId: 'taskflow',
        name: 'TF',
        systemPrompt: 'You help',
        chatProviderId: providerId,
        allowedNamespaces: [],
      },
    });
    expect(aRes.statusCode).toBe(201);
    const assistantId = aRes.json().id as string;

    const listAst = await app.inject({
      method: 'GET',
      url: '/v1/assistants?appId=taskflow',
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(listAst.statusCode).toBe(200);
    expect(listAst.json().assistants.some((a: { id: string }) => a.id === assistantId)).toBe(true);

    const getAst = await app.inject({
      method: 'GET',
      url: `/v1/assistants/${assistantId}`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(getAst.statusCode).toBe(200);

    const patchAst = await app.inject({
      method: 'PATCH',
      url: `/v1/assistants/${assistantId}`,
      headers: { 'x-aimian-api-key': adminKey },
      payload: { systemPrompt: 'You help concisely' },
    });
    expect(patchAst.statusCode).toBe(200);
    expect(patchAst.json().systemPrompt).toBe('You help concisely');

    const blocked = await app.inject({
      method: 'DELETE',
      url: `/v1/providers/${providerId}`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(blocked.statusCode).toBe(409);

    const forced = await app.inject({
      method: 'DELETE',
      url: `/v1/providers/${providerId}?force=true`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(forced.statusCode).toBe(200);

    // Clean up assistant
    const delAst = await app.inject({
      method: 'DELETE',
      url: `/v1/assistants/${assistantId}`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(delAst.statusCode).toBe(200);
  });

  it('clears modelOverride and decisionProviderId when PATCH /v1/assistants/:id receives null', async () => {
    const chatRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Clear Test Chat',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: `${mocks.chatOrigin}/v1`,
        defaultModel: 'mock-chat-model',
        apiKey: 'sk-clear-chat',
      },
    });
    expect(chatRes.statusCode).toBe(201);
    const chatProviderId = chatRes.json().id as string;

    const decRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Clear Test Decision',
        role: 'decision',
        adapter: 'gemini-decision-2',
        baseUrl: `${mocks.decisionOrigin}/v1`,
        defaultModel: 'gemini-decision-2',
        apiKey: 'sk-clear-dec',
      },
    });
    expect(decRes.statusCode).toBe(201);
    const decisionProviderId = decRes.json().id as string;

    const astRes = await app.inject({
      method: 'POST',
      url: '/v1/assistants',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        appId: 'taskflow',
        name: 'Clearable Assistant',
        systemPrompt: 'Initial prompt',
        chatProviderId,
        modelOverride: 'gpt-4.1-mini',
        decisionProviderId,
      },
    });
    expect(astRes.statusCode).toBe(201);
    expect(astRes.json().modelOverride).toBe('gpt-4.1-mini');
    expect(astRes.json().decisionProviderId).toBe(decisionProviderId);
    const assistantId = astRes.json().id as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/v1/assistants/${assistantId}`,
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        modelOverride: null,
        decisionProviderId: null,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().modelOverride).toBeUndefined();
    expect(patchRes.json().decisionProviderId).toBeUndefined();

    const getRes = await app.inject({
      method: 'GET',
      url: `/v1/assistants/${assistantId}`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().modelOverride).toBeUndefined();
    expect(getRes.json().decisionProviderId).toBeUndefined();

    // Decision provider is no longer referenced, so deletion without ?force=true succeeds
    const delDec = await app.inject({
      method: 'DELETE',
      url: `/v1/providers/${decisionProviderId}`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(delDec.statusCode).toBe(200);

    await app.inject({
      method: 'DELETE',
      url: `/v1/assistants/${assistantId}`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    await app.inject({
      method: 'DELETE',
      url: `/v1/providers/${chatProviderId}`,
      headers: { 'x-aimian-api-key': adminKey },
    });
  });

  it('supports MCP API specs (OpenAPI & manifest), external Streamable HTTP MCP servers, and tool policy overrides', async () => {
    const openapiRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/apis',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        namespace: 'taskflow',
        format: 'openapi',
        baseUrlOverride: mocks.upstreamOrigin,
        authConfig: { type: 'forward_user_token' },
        spec: {
          openapi: '3.0.0',
          info: { title: 'TaskFlow', version: '1.0.0' },
          paths: {
            '/tasks': {
              get: {
                operationId: 'listTasks',
                summary: 'List tasks',
                tags: ['tasks'],
                responses: { '200': { description: 'OK' } },
              },
              post: {
                operationId: 'createTask',
                summary: 'Create task',
                tags: ['tasks', 'write'],
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: { title: { type: 'string' } },
                        required: ['title'],
                      },
                    },
                  },
                },
                responses: { '201': { description: 'Created' } },
              },
            },
          },
        },
      },
    });
    expect(openapiRes.statusCode).toBe(201);
    const apiId = openapiRes.json().id as string;
    expect(openapiRes.json().tools.map((t: { name: string }) => t.name)).toEqual([
      'taskflow.listTasks',
      'taskflow.createTask',
    ]);

    const manifestRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/apis',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        namespace: 'billing',
        format: 'manifest',
        baseUrl: 'https://billing.example',
        authConfig: { type: 'service_secret', headerName: 'X-Api-Key', scheme: '' },
        serviceSecret: 'billing-secret-xyz',
        endpoints: [
          {
            name: 'getBalance',
            description: 'Get balance',
            method: 'GET',
            path: '/balance',
            tags: ['billing'],
          },
        ],
      },
    });
    expect(manifestRes.statusCode).toBe(201);
    expect(JSON.stringify(manifestRes.json())).not.toContain('billing-secret-xyz');
    expect(manifestRes.json().encryptedSecret).toBeUndefined();
    expect(manifestRes.json().hasSecret).toBe(true);
    const manifestId = manifestRes.json().id as string;

    // PATCH api spec updates tools & supports baseUrlOverride on manifest specs
    const patchManifest = await app.inject({
      method: 'PATCH',
      url: `/v1/mcp/apis/${manifestId}`,
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        baseUrlOverride: 'https://override-billing.example',
        endpoints: [
          { name: 'getBalance', method: 'GET', path: '/balance', tags: ['billing'] },
          { name: 'charge', method: 'POST', path: '/charge', tags: ['billing', 'write'] },
        ],
      },
    });
    expect(patchManifest.statusCode).toBe(200);
    expect(patchManifest.json().tools).toHaveLength(2);
    expect(patchManifest.json().baseUrl).toBe('https://override-billing.example');
    expect(
      patchManifest.json().tools.every(
        (t: { httpBinding?: { urlTemplate: string } }) =>
          t.httpBinding?.urlTemplate.startsWith('https://override-billing.example/'),
      ),
    ).toBe(true);

    // Reject SSRF-blocked MCP server URLs during registration
    const ssrfServerRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        namespace: 'ssrf-evil',
        transport: 'streamable-http',
        url: 'http://169.254.169.254/mcp',
      },
    });
    expect(ssrfServerRes.statusCode).toBe(400);
    expect(ssrfServerRes.json().error).toBe('ssrf_blocked');

    // Allowlisted-but-unreachable MCP server still registers with empty cachedTools
    const offlineServerRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        namespace: 'offline-ok',
        transport: 'streamable-http',
        url: `${mocks.mcpOrigin}/not-yet-up`,
      },
    });
    expect(offlineServerRes.statusCode).toBe(201);
    expect(offlineServerRes.json().cachedTools).toEqual([]);
    await app.inject({
      method: 'DELETE',
      url: `/v1/mcp/servers/${offlineServerRes.json().id as string}`,
      headers: { 'x-aimian-api-key': adminKey },
    });

    // Connect external streamable-http MCP server
    const mcpSrvRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        namespace: 'extproxy',
        transport: 'streamable-http',
        url: `${mocks.mcpOrigin}/mcp`,
        authConfig: { type: 'service_secret' },
        serviceSecret: 'ext-secret-123',
        defaultPolicy: 'auto',
      },
    });
    expect(mcpSrvRes.statusCode).toBe(201);
    expect(JSON.stringify(mcpSrvRes.json())).not.toContain('ext-secret-123');
    expect(mcpSrvRes.json().encryptedAuth).toBeUndefined();
    expect(mcpSrvRes.json().hasAuth).toBe(true);
    expect(mcpSrvRes.json().cachedTools.some((t: { name: string }) => t.name === 'extproxy.ext.ping')).toBe(true);
    const mcpSrvId = mcpSrvRes.json().id as string;

    const refreshRes = await app.inject({
      method: 'POST',
      url: `/v1/mcp/servers/${mcpSrvId}/refresh`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(refreshRes.statusCode).toBe(200);
    expect(refreshRes.json().cachedTools.length).toBeGreaterThan(0);

    // Policy override + filtering
    const policyRes = await app.inject({
      method: 'PATCH',
      url: '/v1/mcp/tools/billing.charge/policy',
      headers: { 'x-aimian-api-key': adminKey },
      payload: { policy: 'deny', tags: ['billing', 'restricted'] },
    });
    expect(policyRes.statusCode).toBe(200);
    expect(policyRes.json().policy).toBe('deny');

    const filteredTools = await app.inject({
      method: 'GET',
      url: '/v1/mcp/tools?namespace=billing&policy=deny&tag=restricted',
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(filteredTools.statusCode).toBe(200);
    expect(filteredTools.json().tools.map((t: { name: string }) => t.name)).toEqual(['billing.charge']);

    const listApisRes = await app.inject({
      method: 'GET',
      url: '/v1/mcp/apis',
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(listApisRes.statusCode).toBe(200);
    expect(JSON.stringify(listApisRes.json())).not.toContain('billing-secret-xyz');
    expect(listApisRes.json().apis).toHaveLength(2);

    const listServersRes = await app.inject({
      method: 'GET',
      url: '/v1/mcp/servers',
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(listServersRes.statusCode).toBe(200);
    expect(JSON.stringify(listServersRes.json())).not.toContain('ext-secret-123');
    expect(listServersRes.json().servers).toHaveLength(1);

    // Cleanup billing & extproxy (keep taskflow for next test)
    expect((await app.inject({ method: 'DELETE', url: `/v1/mcp/apis/${manifestId}`, headers: { 'x-aimian-api-key': adminKey } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/v1/mcp/servers/${mcpSrvId}`, headers: { 'x-aimian-api-key': adminKey } })).statusCode).toBe(200);
    expect(apiId).toBeTruthy();
  });

  it('enforces SSRF at registration/update/runtime, ownerAppId visibility, and secret redaction on fallback chat provider in POST /v1/providers/:id/test', async () => {
    // Registration & PATCH enforce non-empty baseUrl for chat and reject SSRF targets
    const missingBaseUrlRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Chat Missing BaseUrl',
        role: 'chat',
        adapter: 'openai-compat',
        defaultModel: 'gpt-4o-mini',
        apiKey: 'sk-x',
      },
    });
    expect(missingBaseUrlRes.statusCode).toBe(400);
    expect(missingBaseUrlRes.json().error).toBe('invalid_provider');

    const registerSsrfRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'SSRF Blocked On Create',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: 'http://169.254.169.254/v1',
        defaultModel: 'gpt-4o-mini',
        apiKey: 'sk-fallback-secret-ssrf',
      },
    });
    expect(registerSsrfRes.statusCode).toBe(400);
    expect(registerSsrfRes.json().error).toBe('ssrf_blocked');

    const validChatRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Valid Chat Before Ssrf Patch',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: `${mocks.chatOrigin}/v1`,
        defaultModel: 'gpt-4o-mini',
        apiKey: 'sk-valid',
      },
    });
    expect(validChatRes.statusCode).toBe(201);
    const validChatId = validChatRes.json().id as string;

    const patchSsrfRes = await app.inject({
      method: 'PATCH',
      url: `/v1/providers/${validChatId}`,
      headers: { 'x-aimian-api-key': adminKey },
      payload: { baseUrl: 'http://169.254.169.254/v1' },
    });
    expect(patchSsrfRes.statusCode).toBe(400);
    expect(patchSsrfRes.json().error).toBe('ssrf_blocked');

    // Seed a legacy SSRF fallback provider directly in DB to verify runtime & /test defense-in-depth
    const ssrfFallbackId = 'prv_legacy_ssrf_fallback';
    await store.createProvider({
      id: ssrfFallbackId,
      name: 'SSRF Fallback Chat',
      ownerAppId: null,
      role: 'chat',
      adapter: 'openai-compat',
      baseUrl: 'http://169.254.169.254/v1',
      defaultModel: 'gpt-4o-mini',
      encryptedApiKey: '',
      isDefault: false,
      options: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const decWithSsrfFallbackRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Fallback Decision SSRF',
        role: 'decision',
        adapter: 'llm-decision-fallback',
        defaultModel: 'gpt-4o-mini',
        options: { fallbackChatProviderId: ssrfFallbackId },
      },
    });
    expect(decWithSsrfFallbackRes.statusCode).toBe(201);
    const decWithSsrfFallbackId = decWithSsrfFallbackRes.json().id as string;

    const testSsrfRes = await app.inject({
      method: 'POST',
      url: `/v1/providers/${decWithSsrfFallbackId}/test`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(testSsrfRes.statusCode).toBe(400);
    expect(testSsrfRes.json().error).toBe('ssrf_blocked');

    // Shared decision provider (ownerAppId: null) cannot reference a tenant-owned fallback chat provider
    const tenantFallbackRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Tenant Only Chat',
        ownerAppId: 'tenant-x',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: `${mocks.chatOrigin}/v1`,
        defaultModel: 'mock-chat-model',
        apiKey: 'sk-tenant-secret',
      },
    });
    expect(tenantFallbackRes.statusCode).toBe(201);
    const tenantFallbackId = tenantFallbackRes.json().id as string;

    const sharedDecRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Shared Decision Bad Fallback',
        ownerAppId: null,
        role: 'decision',
        adapter: 'llm-decision-fallback',
        defaultModel: 'mock-chat-model',
        options: { fallbackChatProviderId: tenantFallbackId },
      },
    });
    expect(sharedDecRes.statusCode).toBe(201);
    const sharedDecId = sharedDecRes.json().id as string;

    const visibilityRejectRes = await app.inject({
      method: 'POST',
      url: `/v1/providers/${sharedDecId}/test`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(visibilityRejectRes.statusCode).toBe(400);
    expect(visibilityRejectRes.json().error).toBe('invalid_provider');

    // Redact fallbackDoc API key when upstream fallback fails in /v1/providers/:id/test
    const failingFallbackRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Failing Fallback Chat',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: `${mocks.chatOrigin}/echo-key-fail/v1`,
        defaultModel: 'mock-chat-model',
        apiKey: 'sk-fallback-secret-leak',
      },
    });
    expect(failingFallbackRes.statusCode).toBe(201);
    const failingFallbackId = failingFallbackRes.json().id as string;

    const decFailRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Fallback Decision Redact Test',
        role: 'decision',
        adapter: 'llm-decision-fallback',
        defaultModel: 'mock-chat-model',
        options: { fallbackChatProviderId: failingFallbackId },
      },
    });
    expect(decFailRes.statusCode).toBe(201);
    const decFailId = decFailRes.json().id as string;

    const redactTestRes = await app.inject({
      method: 'POST',
      url: `/v1/providers/${decFailId}/test`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(redactTestRes.statusCode).toBe(200);
    expect(redactTestRes.json().ok).toBe(false);
    expect(redactTestRes.json().error).not.toContain('sk-fallback-secret-leak');

    // Cleanup
    await app.inject({ method: 'DELETE', url: `/v1/providers/${validChatId}?force=true`, headers: { 'x-aimian-api-key': adminKey } });
    await app.inject({ method: 'DELETE', url: `/v1/providers/${decWithSsrfFallbackId}?force=true`, headers: { 'x-aimian-api-key': adminKey } });
    await app.inject({ method: 'DELETE', url: `/v1/providers/${ssrfFallbackId}?force=true`, headers: { 'x-aimian-api-key': adminKey } });
    await app.inject({ method: 'DELETE', url: `/v1/providers/${sharedDecId}?force=true`, headers: { 'x-aimian-api-key': adminKey } });
    await app.inject({ method: 'DELETE', url: `/v1/providers/${tenantFallbackId}?force=true`, headers: { 'x-aimian-api-key': adminKey } });
    await app.inject({ method: 'DELETE', url: `/v1/providers/${decFailId}?force=true`, headers: { 'x-aimian-api-key': adminKey } });
    await app.inject({ method: 'DELETE', url: `/v1/providers/${failingFallbackId}?force=true`, headers: { 'x-aimian-api-key': adminKey } });
  });

  it('runs runtime sessions, SSE streaming, approvals (confirm/reject), stateless /run, /decisions, tenant isolation, and per-appId rate limiting', async () => {
    // 1. Register mock Chat & Decision providers
    const chatProvRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Mock Chat',
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: `${mocks.chatOrigin}/v1`,
        defaultModel: 'mock-chat-model',
        apiKey: 'chat-secret-key',
      },
    });
    expect(chatProvRes.statusCode).toBe(201);
    const chatProviderId = chatProvRes.json().id as string;

    const testProvRes = await app.inject({
      method: 'POST',
      url: `/v1/providers/${chatProviderId}/test`,
      headers: { 'x-aimian-api-key': adminKey },
    });
    expect(testProvRes.statusCode).toBe(200);
    expect(testProvRes.json().ok).toBe(true);

    const decProvRes = await app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        name: 'Mock Decision',
        role: 'decision',
        adapter: 'gemini-decision-2',
        baseUrl: mocks.decisionOrigin,
        defaultModel: 'gemini-decision-2',
        apiKey: 'dec-secret-key',
        isDefault: true,
      },
    });
    expect(decProvRes.statusCode).toBe(201);
    const decisionProviderId = decProvRes.json().id as string;

    // 2. Create assistant for app-a
    const astRes = await app.inject({
      method: 'POST',
      url: '/v1/assistants',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        appId: 'app-a',
        name: 'TaskFlow Assistant',
        systemPrompt: 'You manage tasks',
        chatProviderId,
        decisionProviderId,
        allowedNamespaces: ['taskflow'],
      },
    });
    expect(astRes.statusCode).toBe(201);
    const assistantId = astRes.json().id as string;

    // 3. Create runtime keys for app-a and app-b (with tight rateLimitPerMin=3 for app-b)
    const keyARes = await app.inject({
      method: 'POST',
      url: '/v1/api-keys',
      headers: { 'x-aimian-api-key': adminKey },
      payload: { appId: 'app-a', name: 'App A', scopes: ['runtime'], allowedNamespaces: ['taskflow'] },
    });
    const keyA = keyARes.json().key as string;

    const keyBRes = await app.inject({
      method: 'POST',
      url: '/v1/api-keys',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        appId: 'app-b',
        name: 'App B',
        scopes: ['runtime'],
        allowedNamespaces: [],
      },
    });
    const keyB = keyBRes.json().key as string;

    // Authorization header must never authenticate Aimian requests
    const authHeaderRejected = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${keyA}` },
      payload: { assistantId, externalUserId: 'u-1' },
    });
    expect(authHeaderRejected.statusCode).toBe(401);

    // 4. Tenant isolation: App B cannot create session for App A's assistant
    const crossTenantSession = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { 'x-aimian-api-key': keyB },
      payload: { assistantId, externalUserId: 'u-b' },
    });
    expect(crossTenantSession.statusCode).toBe(404);

    // 5. App A creates a session and sends an SSE message that triggers an auto tool
    const sesRes = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { 'x-aimian-api-key': keyA },
      payload: { assistantId, externalUserId: 'u-1', metadata: { channel: 'web' } },
    });
    expect(sesRes.statusCode).toBe(201);
    const sessionId = sesRes.json().sessionId as string;

    const sseRes = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${sessionId}/messages`,
      headers: { 'x-aimian-api-key': keyA },
      payload: {
        message: 'List tasks please',
        externalUserId: 'u-1',
        upstreamAuth: { taskflow: { bearerToken: 'user-jwt-sse' } },
        stream: true,
      },
    });
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.headers['content-type']).toContain('text/event-stream');
    expect(sseRes.body).toContain('event: tool_trace');
    expect(sseRes.body).toContain('event: delta');
    expect(sseRes.body).toContain('event: done');
    expect(mocks.seenUpstreamAuthHeaders).toContain('Bearer user-jwt-sse');

    // Tenant isolation: App B cannot read App A's session messages
    const crossRead = await app.inject({
      method: 'GET',
      url: `/v1/sessions/${sessionId}/messages`,
      headers: { 'x-aimian-api-key': keyB },
    });
    expect(crossRead.statusCode).toBe(404);

    // App A can paginate messages
    const msgsRes = await app.inject({
      method: 'GET',
      url: `/v1/sessions/${sessionId}/messages?limit=2`,
      headers: { 'x-aimian-api-key': keyA },
    });
    expect(msgsRes.statusCode).toBe(200);
    expect(msgsRes.json().messages).toHaveLength(2);

    // 6. Trigger write approval via session message
    const pauseRes = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${sessionId}/messages`,
      headers: { 'x-aimian-api-key': keyA },
      payload: {
        message: 'Create task: Buy milk',
        externalUserId: 'u-1',
        upstreamAuth: { taskflow: { bearerToken: 'user-jwt-confirm' } },
      },
    });
    expect(pauseRes.statusCode).toBe(200);
    expect(pauseRes.json().status).toBe('awaiting_approval');
    const approvalId = pauseRes.json().approval.id as string;

    // Sending another message while pending returns 409 approval_pending (even with stream: true)
    const conflictRes = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${sessionId}/messages`,
      headers: { 'x-aimian-api-key': keyA },
      payload: { message: 'Another msg', externalUserId: 'u-1', stream: true },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().error).toBe('approval_pending');
    expect(conflictRes.json().approvalId).toBe(approvalId);

    // Get approval / confirm / delete session: App B denied (404), App A allowed
    const crossApr = await app.inject({
      method: 'GET',
      url: `/v1/approvals/${approvalId}`,
      headers: { 'x-aimian-api-key': keyB },
    });
    expect(crossApr.statusCode).toBe(404);

    const crossConfirm = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${approvalId}/confirm`,
      headers: { 'x-aimian-api-key': keyB },
      payload: { externalUserId: 'u-1' },
    });
    expect(crossConfirm.statusCode).toBe(404);

    const crossDelSes = await app.inject({
      method: 'DELETE',
      url: `/v1/sessions/${sessionId}`,
      headers: { 'x-aimian-api-key': keyB },
    });
    expect(crossDelSes.statusCode).toBe(404);

    const getApr = await app.inject({
      method: 'GET',
      url: `/v1/approvals/${approvalId}?externalUserId=u-1`,
      headers: { 'x-aimian-api-key': keyA },
    });
    expect(getApr.statusCode).toBe(200);
    expect(getApr.json().status).toBe('pending');

    // Confirm with invalid editedArguments -> 400
    const badEdit = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${approvalId}/confirm`,
      headers: { 'x-aimian-api-key': keyA },
      payload: {
        externalUserId: 'u-1',
        editedArguments: { body: { title: 12345 } },
      },
    });
    expect(badEdit.statusCode).toBe(400);

    // Confirm with valid editedArguments -> 200 completed
    const confirmRes = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${approvalId}/confirm`,
      headers: { 'x-aimian-api-key': keyA },
      payload: {
        externalUserId: 'u-1',
        upstreamAuth: { taskflow: { bearerToken: 'user-jwt-confirm' } },
        editedArguments: { body: { title: 'Edited Milk' } },
      },
    });
    expect(confirmRes.statusCode).toBe(200);
    expect(confirmRes.json().status).toBe('completed');
    expect(mocks.createdTaskBodies).toContainEqual({ title: 'Edited Milk' });

    // 7. Stateless /run creating approval then rejecting it
    const runPauseRes = await app.inject({
      method: 'POST',
      url: `/v1/assistants/${assistantId}/run`,
      headers: { 'x-aimian-api-key': keyA },
      payload: {
        input: 'Create task: Do not run',
        externalUserId: 'cron-1',
      },
    });
    expect(runPauseRes.statusCode).toBe(200);
    expect(runPauseRes.json().status).toBe('awaiting_approval');
    const aprRejectId = runPauseRes.json().approval.id as string;

    const rejectRes = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${aprRejectId}/reject`,
      headers: { 'x-aimian-api-key': keyA },
      payload: { externalUserId: 'cron-1', reason: 'User changed mind' },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.json().status).toBe('completed');
    expect(rejectRes.json().content).toContain('rejected_by_user');

    // 8. Direct /v1/decisions (default provider) + rate limiting check on App B (max 2/min)
    const decRes1 = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { 'x-aimian-api-key': keyA },
      payload: {
        input: 'Buy groceries',
        questions: {
          needs_tool: { type: 'noul', instructions: 'Needs tool?' },
          intent: {
            type: 'choice',
            instructions: 'Pick intent',
            criteria: { task: 'Task action', chat: 'Chit chat' },
          },
        },
      },
    });
    expect(decRes1.statusCode).toBe(200);
    expect(decRes1.json().answers.needs_tool.noul).toBeCloseTo(0.91);

    // Create two keys sharing app-rate-c to verify rate limiting is keyed per appId
    const keyCRes = await app.inject({
      method: 'POST',
      url: '/v1/api-keys',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        appId: 'app-rate-c',
        name: 'App C Key 1',
        scopes: ['runtime'],
        rateLimitPerMin: 2,
      },
    });
    const keyC1 = keyCRes.json().key as string;
    const keyC2Res = await app.inject({
      method: 'POST',
      url: '/v1/api-keys',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        appId: 'app-rate-c',
        name: 'App C Key 2',
        scopes: ['runtime'],
        rateLimitPerMin: 2,
      },
    });
    const keyC2 = keyC2Res.json().key as string;

    const decPayload = {
      input: 'hello',
      questions: { ping: { type: 'noul', instructions: 'Ping?' } },
    };
    const rl1 = await app.inject({ method: 'POST', url: '/v1/decisions', headers: { 'x-aimian-api-key': keyC1 }, payload: decPayload });
    const rl2 = await app.inject({ method: 'POST', url: '/v1/decisions', headers: { 'x-aimian-api-key': keyC2 }, payload: decPayload });
    const rl3 = await app.inject({ method: 'POST', url: '/v1/decisions', headers: { 'x-aimian-api-key': keyC1 }, payload: decPayload });
    expect(rl1.statusCode).toBe(200);
    expect(rl2.statusCode).toBe(200);
    expect(rl3.statusCode).toBe(429);
    expect(rl3.json().error).toBe('rate_limit_exceeded');

    // App A is unaffected by App C's rate limit
    const appAStillOk = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { 'x-aimian-api-key': keyA },
      payload: decPayload,
    });
    expect(appAStillOk.statusCode).toBe(200);

    // Delete session
    const delSes = await app.inject({
      method: 'DELETE',
      url: `/v1/sessions/${sessionId}`,
      headers: { 'x-aimian-api-key': keyA },
    });
    expect(delSes.statusCode).toBe(200);
    expect(await store.getSession(sessionId)).toBeNull();
    expect(await store.listMessages(sessionId)).toHaveLength(0);
  });

  it('mounts optional /mcp server only when config.exposeMcpServer === true and enforces X-Aimian-Api-Key', async () => {
    // Main app has exposeMcpServer: false
    const disabledRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'x-aimian-api-key': adminKey },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(disabledRes.statusCode).toBe(404);

    const mcpApp = await buildApp({
      config: {
        port: 0,
        mongodbUri: '',
        mongodbDb: 'aimian_api_test',
        encryptionKey: TEST_ENCRYPTION_KEY,
        bootstrapAdminKey: adminKey,
        corsOrigins: [],
        outboundAllowlist: [mocks.upstreamOrigin],
        outboundDomainAllowlist: [],
        outboundDomainDenylist: [],
        exposeMcpServer: true,
        allowStdioMcp: false,
      },
      store,
    });

    try {
      const unauthMcp = await mcpApp.inject({
        method: 'POST',
        url: '/mcp',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      expect(unauthMcp.statusCode).toBe(401);

      const mcpKeyRes = await mcpApp.inject({
        method: 'POST',
        url: '/v1/api-keys',
        headers: { 'x-aimian-api-key': adminKey },
        payload: {
          appId: 'mcp-client',
          name: 'MCP Client',
          scopes: ['runtime'],
          allowedNamespaces: ['taskflow'],
        },
      });
      const mcpKey = mcpKeyRes.json().key as string;

      const listToolsRes = await mcpApp.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          'x-aimian-api-key': mcpKey,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      });
      expect(listToolsRes.statusCode).toBe(200);
      const bodyJson = listToolsRes.json();
      const toolNames = bodyJson.result.tools.map((t: { name: string }) => t.name);
      // Only auto tools in allowedNamespaces ('taskflow') are exposed (never confirm tool taskflow.createTask)
      expect(toolNames).toEqual(['taskflow.listTasks']);
    } finally {
      await mcpApp.close();
    }
  });

  it('enforces 500 error log secret redaction, runtime provider SSRF protection, session user ownership, decisionPolicy Spec 5.5, and PATCH whitespace secret check', async () => {
    // 1. 500 error log redaction (message, stack, details) + PINO_REDACT_PATHS
    const logChunks: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logChunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
        cb();
      },
    });
    const throwingStore = {
      findApiKeyByHash: store.findApiKeyByHash.bind(store),
      createProvider: async () => {
        const err = new Error('boom with sk-log-secret-1 and svc-log-secret-2 and tok-log-secret-3');
        err.stack = 'Error: sk-log-secret-1 svc-log-secret-2 tok-log-secret-3\n    at test';
        (err as unknown as Record<string, unknown>).details = {
          nested: 'leaked svc-log-secret-2 and tok-log-secret-3',
          arr: ['sk-log-secret-1'],
        };
        throw err;
      },
    } as unknown as AimianStore;

    const logTestApp = await buildApp({
      config: {
        port: 0,
        mongodbUri: '',
        mongodbDb: 'aimian_api_test',
        encryptionKey: TEST_ENCRYPTION_KEY,
        bootstrapAdminKey: adminKey,
        corsOrigins: [],
        outboundAllowlist: [mocks.chatOrigin],
        outboundDomainAllowlist: [],
        outboundDomainDenylist: [],
        exposeMcpServer: false,
        allowStdioMcp: false,
      },
      store: throwingStore,
      logger: { level: 'error', stream: logStream } as never,
    });
    try {
      const boomRes = await logTestApp.inject({
        method: 'POST',
        url: '/v1/providers',
        headers: { 'x-aimian-api-key': adminKey },
        payload: {
          name: 'Boom',
          role: 'chat',
          adapter: 'openai-compat',
          baseUrl: `${mocks.chatOrigin}/v1`,
          defaultModel: 'm',
          apiKey: 'sk-log-secret-1',
          serviceSecret: 'svc-log-secret-2',
          authToken: 'tok-log-secret-3',
        },
      });
      expect(boomRes.statusCode).toBe(500);
      const allLogs = logChunks.join('');
      expect(allLogs).toContain('Unhandled request error');
      expect(allLogs).not.toContain('sk-log-secret-1');
      expect(allLogs).not.toContain('svc-log-secret-2');
      expect(allLogs).not.toContain('tok-log-secret-3');
      expect(allLogs).toContain('***');
    } finally {
      await logTestApp.close();
    }

    // 2. Runtime provider SSRF protection via buildApp's ProviderRegistry
    await store.createProvider({
      id: 'prv_runtime_ssrf_chat',
      name: 'Runtime SSRF Chat',
      ownerAppId: null,
      role: 'chat',
      adapter: 'openai-compat',
      baseUrl: 'http://127.0.0.1:9/v1', // not in outboundAllowlist!
      defaultModel: 'm',
      encryptedApiKey: '',
      isDefault: false,
      options: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const astSsrf = await app.inject({
      method: 'POST',
      url: '/v1/assistants',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        appId: 'app-ssrf-rt',
        name: 'SSRF Runtime Ast',
        systemPrompt: 'sys',
        chatProviderId: 'prv_runtime_ssrf_chat',
        decisionPolicy: {
          routing: {
            questions: { q: { type: 'noul', instructions: 'test' } },
            injectHintPrompt: true,
          },
          skipRule: {
            questionKey: 'q',
            threshold: 0.99,
          },
        },
      },
    });
    expect(astSsrf.statusCode).toBe(201);
    const astSsrfId = astSsrf.json().id as string;
    expect(astSsrf.json().decisionPolicy.routing.injectHintPrompt).toBe(true);

    const rtKeyRes = await app.inject({
      method: 'POST',
      url: '/v1/api-keys',
      headers: { 'x-aimian-api-key': adminKey },
      payload: { appId: 'app-ssrf-rt', name: 'SSRF Key', scopes: ['runtime'], allowedNamespaces: [] },
    });
    const rtKey = rtKeyRes.json().key as string;

    const rtSsrfRes = await app.inject({
      method: 'POST',
      url: `/v1/assistants/${astSsrfId}/run`,
      headers: { 'x-aimian-api-key': rtKey },
      payload: { input: 'hello' },
    });
    expect(rtSsrfRes.statusCode).toBe(500);

    // 3. Session externalUserId ownership check
    const sesOwnRes = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { 'x-aimian-api-key': rtKey },
      payload: { assistantId: astSsrfId, externalUserId: 'alice' },
    });
    expect(sesOwnRes.statusCode).toBe(201);
    const sesOwnId = sesOwnRes.json().sessionId as string;

    const hijackRes = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${sesOwnId}/messages`,
      headers: { 'x-aimian-api-key': rtKey },
      payload: { externalUserId: 'bob', message: 'hijack' },
    });
    expect(hijackRes.statusCode).toBe(404);
    expect(hijackRes.json().error).toBe('session_not_found');

    // 4. PATCH /v1/mcp/apis/:id rejects whitespace-only serviceSecret
    const apiCreateRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/apis',
      headers: { 'x-aimian-api-key': adminKey },
      payload: {
        namespace: 'ws-test',
        format: 'manifest',
        baseUrl: 'https://ws.example',
        authConfig: { type: 'service_secret' },
        serviceSecret: 'valid-secret',
        endpoints: [{ name: 'ping', method: 'GET', path: '/ping' }],
      },
    });
    expect(apiCreateRes.statusCode).toBe(201);
    const wsApiId = apiCreateRes.json().id as string;

    const patchWhitespaceRes = await app.inject({
      method: 'PATCH',
      url: `/v1/mcp/apis/${wsApiId}`,
      headers: { 'x-aimian-api-key': adminKey },
      payload: { serviceSecret: '   ' },
    });
    expect(patchWhitespaceRes.statusCode).toBe(400);
    expect(patchWhitespaceRes.json().error).toBe('missing_service_secret');

    // Cleanup
    await app.inject({ method: 'DELETE', url: `/v1/mcp/apis/${wsApiId}`, headers: { 'x-aimian-api-key': adminKey } });
    await app.inject({ method: 'DELETE', url: `/v1/sessions/${sesOwnId}`, headers: { 'x-aimian-api-key': rtKey } });
    await app.inject({ method: 'DELETE', url: `/v1/assistants/${astSsrfId}`, headers: { 'x-aimian-api-key': adminKey } });
    await app.inject({ method: 'DELETE', url: `/v1/providers/prv_runtime_ssrf_chat?force=true`, headers: { 'x-aimian-api-key': adminKey } });
  });
  it('isolates skills, tests drafts without tools, and applies enabled commands to linked assistants only', async () => {
    const headers = { 'x-aimian-api-key': adminKey };
    const post = (url: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url, headers, payload });
    const skill = { appId: 'skills-test', name: 'จับประเด็น', command: '/plan', instructions: 'SKILL_MARKER', enabled: true };
    const provider = await post('/v1/providers', {
      name: 'Test Skills', role: 'chat', adapter: 'openai-compat', ownerAppId: skill.appId,
      baseUrl: mocks.chatOrigin + '/v1', defaultModel: 'skill-test', apiKey: 'fake',
    });
    const providerId = provider.json().id;
    expect(provider.statusCode).toBe(201);
    const key = (await post('/v1/api-keys', { appId: skill.appId, name: 'skills test', scopes: ['runtime'] })).json().key;
    const runtime = { 'x-aimian-api-key': key };
    expect((await app.inject({ method: 'GET', url: '/v1/skills', headers: runtime })).statusCode).toBe(403);
    expect((await post('/v1/skills/validate', { ...skill, output: { type:'array' } })).statusCode).toBe(400);
    const output = { type: 'object', required: ['topics'], properties: { topics: { type: 'array', items: { type: 'string' } } } };
    const test = { providerId, skill: { ...skill, output }, input: 'skill-echo' };
    expect((await post('/v1/skills/test', { ...test, skill: { ...skill, appId: 'other' } })).statusCode).toBe(400);
    const trial = await post('/v1/skills/test', test);
    expect(trial.json().error).toBeNull();
    expect(JSON.parse(trial.json().content)).toEqual({ topics: ['matched'] });
    expect((await post('/v1/skills/test', { ...test, input: 'invalid' })).json().error).toBeTruthy();
    expect(await store.listSkills(skill.appId)).toHaveLength(0);
    const created = await post('/v1/skills', { ...skill, output });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const path = '/v1/skills/' + id;
    const update = (payload: typeof skill) => app.inject({ method: 'PUT', url: path, headers, payload });
    expect((await update({ ...skill, appId: 'other' })).statusCode).toBe(404);
    const other = (await post('/v1/skills', { ...skill, appId: 'other' })).json();
    const assistant = { name: 'Skill bot', appId: skill.appId, chatProviderId: providerId, systemPrompt: 'BASE' };
    expect((await post('/v1/assistants', { ...assistant, skillIds: [other.id] })).statusCode).toBe(400);
    const saved = await post('/v1/assistants', { ...assistant, skillIds: [id] });
    expect(saved.statusCode).toBe(201);
    const astPath = '/v1/assistants/' + saved.json().id;
    const run = async (input: string) => (await app.inject({
      method: 'POST', url: astPath + '/run', headers: runtime, payload: { input, externalUserId: 'tester' },
    })).json().content;
    expect(await run('/plan skill-echo')).toContain('matched');
    expect(await run('/planner skill-echo')).toContain('unlinked');
    const session = await app.inject({ method:'POST', url:'/v1/sessions', headers:runtime,
      payload: { assistantId:saved.json().id, externalUserId:'tester' } });
    const message = await app.inject({ method:'POST', url:'/v1/sessions/' + session.json().sessionId + '/messages',
      headers: runtime, payload: { message:'/plan skill-echo' } });
    expect(message.json().content).toContain('matched');
    expect((await update({ ...skill, enabled: false })).json().output).toBeUndefined();
    expect(await run('/plan skill-echo')).toContain('unlinked');
    const remove = () => app.inject({ method: 'DELETE', url: path, headers });
    expect((await remove()).statusCode).toBe(409);
    await app.inject({ method: 'PATCH', url: astPath, headers, payload: { skillIds: [] } });
    expect((await remove()).statusCode).toBe(200);
  });

});
