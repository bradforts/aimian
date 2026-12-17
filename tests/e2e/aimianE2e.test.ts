import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AimianConfig } from '../../src/config.js';
import { startServer } from '../../src/index.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function startHttpMock(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: unknown) => void,
): Promise<{ server: http.Server; origin: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const body = await readJsonBody(req);
        handler(req, res, body);
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        origin,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

describe('Aimian v1 End-to-End Lifecycle', () => {
  const ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  const BOOTSTRAP_ADMIN_KEY = 'aim_admin_e2e_bootstrap_secret';
  const CHAT_PROVIDER_SECRET = 'chat-provider-secret-xyz';
  const DECISION_PROVIDER_SECRET = 'gemini-decision-secret-xyz';
  const USER_JWT = 'user-jwt-1';

  let mongod: MongoMemoryServer;
  let serverHandle: Awaited<ReturnType<typeof startServer>> | undefined;
  let taskflowMock: Awaited<ReturnType<typeof startHttpMock>>;
  let chatLlmMock: Awaited<ReturnType<typeof startHttpMock>>;
  let decisionMock: Awaited<ReturnType<typeof startHttpMock>>;

  const taskflowCalls: RecordedRequest[] = [];
  const chatCalls: RecordedRequest[] = [];
  const decisionCalls: RecordedRequest[] = [];

  beforeAll(async () => {
    // 1. Mock TaskFlow upstream REST API
    taskflowMock = await startHttpMock((req, res, body) => {
      taskflowCalls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });

      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith('Bearer ')) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'missing_bearer' }));
        return;
      }

      if (req.method === 'GET' && req.url === '/api/v1/tasks') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            tasks: [{ id: 'tsk_1', title: 'Existing Task', status: 'open' }],
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/api/v1/tasks') {
        const payload = (body ?? {}) as { title?: string };
        res.statusCode = 201;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'tsk_2',
            title: payload.title ?? 'Untitled',
            status: 'created',
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    // 2. Mock OpenAI-compatible Chat LLM
    let chatTurn = 0;
    chatLlmMock = await startHttpMock((req, res, body) => {
      chatCalls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });

      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }

      chatTurn += 1;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');

      if (chatTurn === 1) {
        // First round: invoke auto read tool taskflow.listTasks
        res.end(
          JSON.stringify({
            model: 'gpt-e2e-mock',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_list_1',
                      type: 'function',
                      function: {
                        name: 'taskflow.listTasks',
                        arguments: JSON.stringify({}),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
          }),
        );
        return;
      }

      if (chatTurn === 2) {
        // Second round: invoke confirm write tool taskflow.createTask
        res.end(
          JSON.stringify({
            model: 'gpt-e2e-mock',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_create_1',
                      type: 'function',
                      function: {
                        name: 'taskflow.createTask',
                        arguments: JSON.stringify({
                          body: { title: 'Original Draft Title' },
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 25, completion_tokens: 12, total_tokens: 37 },
          }),
        );
        return;
      }

      // Third round (after confirm): final assistant response
      res.end(
        JSON.stringify({
          model: 'gpt-e2e-mock',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: 'Created the task after checking your current task list.',
              },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 14, total_tokens: 54 },
        }),
      );
    });

    // 3. Mock Gemini Decision 2 (/v1beta/decisions)
    decisionMock = await startHttpMock((req, res, body) => {
      decisionCalls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });

      if (req.method !== 'POST' || req.url !== '/v1beta/decisions') {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }

      const payload = (body ?? {}) as {
        questions?: Record<
          string,
          { type: 'noul' | 'choice'; criteria?: Record<string, string> }
        >;
      };
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries(payload.questions ?? {})) {
        if (q.type === 'noul') {
          answers[key] = { type: 'noul', noul: 0.91 };
        } else {
          const firstChoice = Object.keys(q.criteria ?? {})[0] ?? 'unknown';
          answers[key] = { type: 'choice', choice: firstChoice, confidence: 0.96 };
        }
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ answers }));
    });

    mongod = await MongoMemoryServer.create();
    const config: AimianConfig = {
      port: 0,
      mongodbUri: mongod.getUri(),
      mongodbDb: 'aimian_e2e_test',
      encryptionKey: ENCRYPTION_KEY,
      bootstrapAdminKey: BOOTSTRAP_ADMIN_KEY,
      corsOrigins: ['http://localhost:3000'],
      outboundAllowlist: [taskflowMock.origin, chatLlmMock.origin, decisionMock.origin],
      outboundDomainAllowlist: [],
      outboundDomainDenylist: [],
      exposeMcpServer: false,
      allowStdioMcp: false,
    };

    serverHandle = await startServer(config);
  }, 60_000);

  afterAll(async () => {
    await serverHandle?.close();
    await taskflowMock?.close();
    await chatLlmMock?.close();
    await decisionMock?.close();
    await mongod?.stop();
  });

  it('executes full admin setup, chat + tool auto/confirm approval flow, direct decisions, and zero-leakage persistence', async () => {
    const baseUrl = serverHandle!.address;

    async function api(
      path: string,
      opts: { method?: string; apiKey?: string; body?: unknown } = {},
    ): Promise<{ status: number; data: Record<string, unknown> }> {
      const headers: Record<string, string> = {};
      if (opts.apiKey) {
        headers['X-Aimian-Api-Key'] = opts.apiKey;
      }
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await fetch(`${baseUrl}${path}`, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const data = (await res.json()) as Record<string, unknown>;
      return { status: res.status, data };
    }

    // Sanity check /health without auth
    const health = await api('/health');
    expect(health.status).toBe(200);
    expect(health.data.status).toBe('ok');

    // Step 1: Admin creates runtime key for appId: "taskflow"
    const keyRes = await api('/v1/api-keys', {
      method: 'POST',
      apiKey: BOOTSTRAP_ADMIN_KEY,
      body: {
        appId: 'taskflow',
        name: 'TaskFlow Runtime Key',
        scopes: ['runtime'],
        allowedNamespaces: ['taskflow'],
      },
    });
    expect(keyRes.status).toBe(201);
    const runtimeApiKey = keyRes.data.key as string;
    expect(runtimeApiKey).toMatch(/^aim_/);

    // Step 2: Admin registers Chat Provider + Gemini Decision 2 Provider (isDefault: true)
    const chatProvRes = await api('/v1/providers', {
      method: 'POST',
      apiKey: BOOTSTRAP_ADMIN_KEY,
      body: {
        name: 'Mock OpenAI Chat',
        ownerAppId: null,
        role: 'chat',
        adapter: 'openai-compat',
        baseUrl: `${chatLlmMock.origin}/v1`,
        defaultModel: 'gpt-e2e-mock',
        apiKey: CHAT_PROVIDER_SECRET,
      },
    });
    expect(chatProvRes.status).toBe(201);
    const chatProviderId = chatProvRes.data.id as string;

    const decisionProvRes = await api('/v1/providers', {
      method: 'POST',
      apiKey: BOOTSTRAP_ADMIN_KEY,
      body: {
        name: 'Mock Gemini Decision 2',
        ownerAppId: null,
        role: 'decision',
        adapter: 'gemini-decision-2',
        baseUrl: `${decisionMock.origin}/v1beta`,
        defaultModel: 'gemini-decision-2',
        apiKey: DECISION_PROVIDER_SECRET,
        isDefault: true,
      },
    });
    expect(decisionProvRes.status).toBe(201);
    const decisionProviderId = decisionProvRes.data.id as string;

    // Step 3: Admin registers TaskFlow OpenAPI spec (forward_user_token)
    const openApiSpec = {
      openapi: '3.0.3',
      info: { title: 'TaskFlow API', version: '1.0.0' },
      servers: [{ url: taskflowMock.origin }],
      paths: {
        '/api/v1/tasks': {
          get: {
            operationId: 'listTasks',
            summary: 'List tasks',
            responses: { '200': { description: 'OK' } },
          },
          post: {
            operationId: 'createTask',
            summary: 'Create a new task',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['title'],
                    properties: {
                      title: { type: 'string' },
                    },
                  },
                },
              },
            },
            responses: { '201': { description: 'Created' } },
          },
        },
      },
    };

    const apiSpecRes = await api('/v1/mcp/apis', {
      method: 'POST',
      apiKey: BOOTSTRAP_ADMIN_KEY,
      body: {
        namespace: 'taskflow',
        ownerAppId: 'taskflow',
        format: 'openapi',
        authConfig: { type: 'forward_user_token' },
        spec: openApiSpec,
      },
    });
    expect(apiSpecRes.status).toBe(201);
    const normalizedTools = apiSpecRes.data.normalizedTools as Array<{
      name: string;
      defaultPolicy: string;
    }>;
    expect(normalizedTools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'taskflow.listTasks', defaultPolicy: 'auto' }),
        expect.objectContaining({ name: 'taskflow.createTask', defaultPolicy: 'confirm' }),
      ]),
    );

    // Step 4: Admin creates Assistant pairing Chat Provider + Decision Provider
    const assistantRes = await api('/v1/assistants', {
      method: 'POST',
      apiKey: BOOTSTRAP_ADMIN_KEY,
      body: {
        appId: 'taskflow',
        name: 'TaskFlow Assistant',
        systemPrompt: 'You manage TaskFlow tasks concisely.',
        chatProviderId,
        decisionProviderId,
        allowedNamespaces: ['taskflow'],
      },
    });
    expect(assistantRes.status).toBe(201);
    const assistantId = assistantRes.data.id as string;

    // Step 5: Runtime client creates session and sends message with upstreamAuth
    const sessionRes = await api('/v1/sessions', {
      method: 'POST',
      apiKey: runtimeApiKey,
      body: {
        assistantId,
        externalUserId: 'usr_e2e_1',
      },
    });
    expect(sessionRes.status).toBe(201);
    const sessionId = sessionRes.data.id as string;

    const msgRes = await api(`/v1/sessions/${sessionId}/messages`, {
      method: 'POST',
      apiKey: runtimeApiKey,
      body: {
        externalUserId: 'usr_e2e_1',
        message: 'Check my tasks and create a task for reviewing Q4 budget.',
        upstreamAuth: {
          taskflow: { bearerToken: USER_JWT },
        },
      },
    });
    expect(msgRes.status).toBe(200);
    expect(msgRes.data.status).toBe('awaiting_approval');

    // taskflow.listTasks ran automatically with Bearer user-jwt-1
    expect(taskflowCalls).toHaveLength(1);
    expect(taskflowCalls[0].method).toBe('GET');
    expect(taskflowCalls[0].url).toBe('/api/v1/tasks');
    expect(taskflowCalls[0].headers.authorization).toBe(`Bearer ${USER_JWT}`);

    const approval = msgRes.data.approval as { id: string; toolName: string };
    expect(approval).toBeDefined();
    expect(approval.toolName).toBe('taskflow.createTask');

    // Sending another message while approval is pending must return 409 Conflict
    const conflictRes = await api(`/v1/sessions/${sessionId}/messages`, {
      method: 'POST',
      apiKey: runtimeApiKey,
      body: {
        externalUserId: 'usr_e2e_1',
        message: 'Another message while pending',
      },
    });
    expect(conflictRes.status).toBe(409);

    // Step 6: Confirm approval with editedArguments + fresh upstreamAuth
    const confirmRes = await api(`/v1/approvals/${approval.id}/confirm`, {
      method: 'POST',
      apiKey: runtimeApiKey,
      body: {
        externalUserId: 'usr_e2e_1',
        editedArguments: {
          body: { title: 'Edited Final Q4 Budget Task' },
        },
        upstreamAuth: {
          taskflow: { bearerToken: USER_JWT },
        },
      },
    });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.data.status).toBe('completed');
    expect(confirmRes.data.content).toBe(
      'Created the task after checking your current task list.',
    );

    // Verify upstream received POST /api/v1/tasks with edited title and Bearer user-jwt-1
    expect(taskflowCalls).toHaveLength(2);
    expect(taskflowCalls[1].method).toBe('POST');
    expect(taskflowCalls[1].url).toBe('/api/v1/tasks');
    expect(taskflowCalls[1].headers.authorization).toBe(`Bearer ${USER_JWT}`);
    expect(taskflowCalls[1].body).toEqual({ title: 'Edited Final Q4 Budget Task' });

    // Step 7: Runtime client calls POST /v1/decisions directly without providerId
    const decisionRes = await api('/v1/decisions', {
      method: 'POST',
      apiKey: runtimeApiKey,
      body: {
        input: 'Should we prioritize the security audit task?',
        questions: {
          urgent: {
            type: 'noul',
            instructions: 'Score urgency from 0 to 1.',
          },
          category: {
            type: 'choice',
            instructions: 'Pick the primary category.',
            criteria: {
              security: 'Security and compliance work',
              feature: 'Product feature work',
            },
          },
        },
      },
    });
    expect(decisionRes.status).toBe(200);
    expect(decisionRes.data.provider).toBe(decisionProviderId);
    expect(decisionRes.data.answers).toEqual({
      urgent: { type: 'noul', noul: 0.91 },
      category: { type: 'choice', choice: 'security', confidence: 0.96 },
    });
    expect(decisionCalls.length).toBeGreaterThanOrEqual(1);
    expect(decisionCalls[0].headers['x-goog-api-key']).toBe(DECISION_PROVIDER_SECRET);

    // Step 8: Verify audit_logs and zero secret/token leakage in MongoDB
    const verifyClient = new MongoClient(mongod.getUri());
    await verifyClient.connect();
    try {
      const db = verifyClient.db('aimian_e2e_test');
      const auditLogs = await db.collection('audit_logs').find({ appId: 'taskflow' }).toArray();
      expect(auditLogs.length).toBeGreaterThanOrEqual(3);
      const actions = auditLogs.map((l) => l.action);
      expect(actions).toEqual(
        expect.arrayContaining(['session.message', 'approval.confirm', 'decision']),
      );

      const approvals = await db.collection('approvals').find({}).toArray();
      const messages = await db.collection('messages').find({}).toArray();
      const providers = await db.collection('providers').find({}).toArray();

      expect(approvals).toHaveLength(1);
      expect(approvals[0].status).toBe('completed');
      expect(approvals[0].editedArguments).toEqual({
        body: { title: 'Edited Final Q4 Budget Task' },
      });
      expect(messages.length).toBeGreaterThanOrEqual(4);

      const serializedRuntimeDocs = JSON.stringify({ approvals, messages, auditLogs });
      expect(serializedRuntimeDocs).not.toContain(USER_JWT);
      expect(serializedRuntimeDocs).not.toContain('upstreamAuth');
      expect(serializedRuntimeDocs).not.toContain(CHAT_PROVIDER_SECRET);
      expect(serializedRuntimeDocs).not.toContain(DECISION_PROVIDER_SECRET);
      expect(serializedRuntimeDocs).not.toContain(BOOTSTRAP_ADMIN_KEY);
      expect(serializedRuntimeDocs).not.toContain(runtimeApiKey);

      const serializedProviders = JSON.stringify(providers);
      expect(serializedProviders).not.toContain(CHAT_PROVIDER_SECRET);
      expect(serializedProviders).not.toContain(DECISION_PROVIDER_SECRET);
    } finally {
      await verifyClient.close();
    }
  });
});
