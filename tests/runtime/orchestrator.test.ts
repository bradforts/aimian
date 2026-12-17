import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AgentOrchestrator } from '../../src/runtime/orchestrator.js';
import { MongoAimianStore } from '../../src/storage/mongoStore.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { ExternalMcpHub } from '../../src/mcp/clients.js';
import { encryptSecret } from '../../src/security/crypto.js';
import type {
  AssistantDoc,
  McpApiSpecDoc,
  McpServerDoc,
  NormalizedTool,
  ProviderDoc,
  SessionDoc,
} from '../../src/storage/types.js';
import type { ChatProvider, DecisionProvider } from '../../src/providers/types.js';

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('AgentOrchestrator', () => {
  it('returns 409 approval_pending when session already has pending approval', async () => {
    const store = {
      getSession: vi
        .fn()
        .mockResolvedValue({ id: 's1', appId: 'app1', assistantId: 'a1', externalUserId: 'u1' }),
      findPendingApprovalForSession: vi
        .fn()
        .mockResolvedValue({ id: 'apr_99', status: 'pending' }),
    } as any;
    const orch = new AgentOrchestrator({
      store,
      registry: {} as any,
      mcpHub: {} as any,
      ssrf: { allowlistOrigins: [], domainAllowlist: [], domainDenylist: [] },
      encryptionKey: '0'.repeat(64),
    });
    await expect(
      orch.sendSessionMessage({
        appId: 'app1',
        sessionId: 's1',
        externalUserId: 'u1',
        message: 'hello',
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'approval_pending',
      approvalId: 'apr_99',
    });
  });

  it('short-circuits Main LLM when Decision Pre-Gate skipRule fires and does not persist skipped messages', async () => {
    const createMessage = vi.fn();
    const chatComplete = vi.fn();
    const store = {
      getSession: vi
        .fn()
        .mockResolvedValue({ id: 's1', appId: 'app1', assistantId: 'a1', externalUserId: 'u1' }),
      findPendingApprovalForSession: vi.fn().mockResolvedValue(null),
      getAssistant: vi.fn().mockResolvedValue({
        id: 'a1',
        appId: 'app1',
        systemPrompt: 'sys',
        chatProviderId: 'cp1',
        decisionProviderId: 'dp1',
        decisionPolicy: {
          routing: { questions: { idle: { type: 'noul', instructions: 'idle?' } } },
          skipRule: {
            questionKey: 'idle',
            threshold: 0.95,
            skipResponseText: '',
            persistSkipped: false,
          },
        },
        allowedNamespaces: [],
        allowedTools: [],
        deniedTools: [],
      }),
      getProvider: vi.fn().mockImplementation(async (id: string) => ({
        id,
        role: id === 'dp1' ? 'decision' : 'chat',
        adapter: id === 'dp1' ? 'gemini-decision-2' : 'openai-compat',
        defaultModel: 'm',
        baseUrl: '',
        options: {},
      })),
      listMessages: vi.fn().mockResolvedValue([]),
      createMessage,
      createAuditLog: vi.fn(),
    } as any;
    const registry = {
      getChatProvider: () => ({
        id: 'cp1',
        label: 'chat',
        complete: chatComplete,
        stream: async function* () {},
      }),
      getDecisionProvider: () => ({
        id: 'dp1',
        label: 'dec',
        decide: vi.fn().mockResolvedValue({
          provider: 'gemini-decision-2',
          model: 'gemini-decision-2',
          latencyMs: 12,
          answers: { idle: { type: 'noul', noul: 0.99 } },
        }),
      }),
    } as any;
    const orch = new AgentOrchestrator({
      store,
      registry,
      mcpHub: { listStaticStdioTools: () => [] } as any,
      ssrf: { allowlistOrigins: [], domainAllowlist: [], domainDenylist: [] },
      encryptionKey: '0'.repeat(64),
    });
    const res = await orch.sendSessionMessage({
      appId: 'app1',
      sessionId: 's1',
      externalUserId: 'u1',
      message: '5555',
    });
    expect(res.status).toBe('completed');
    expect(res.skippedByDecision).toBe(true);
    expect(chatComplete).not.toHaveBeenCalled();
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('stateless runStateless creates sessionless PendingApproval (sessionId: null) when confirm tool is invoked', async () => {
    const createApproval = vi.fn().mockImplementation(async (doc) => doc);
    const store = {
      getAssistant: vi.fn().mockResolvedValue({
        id: 'a1',
        appId: 'app1',
        systemPrompt: 'sys',
        chatProviderId: 'cp1',
        allowedNamespaces: ['taskflow'],
        allowedTools: [],
        deniedTools: [],
      }),
      getProvider: vi.fn().mockResolvedValue({
        id: 'cp1',
        role: 'chat',
        adapter: 'openai-compat',
        defaultModel: 'm',
        baseUrl: '',
        options: {},
      }),
      findVisibleApiSpecs: vi.fn().mockResolvedValue([
        {
          id: 'sp1',
          ownerAppId: null,
          namespace: 'taskflow',
          authConfig: { type: 'none' },
          normalizedTools: [
            {
              name: 'taskflow.create',
              namespace: 'taskflow',
              description: 'create',
              inputSchema: { type: 'object', properties: {} },
              defaultPolicy: 'confirm',
              tags: [],
              httpBinding: { method: 'POST', urlTemplate: 'https://a.example/t', params: [] },
            },
          ],
        },
      ]),
      findVisibleMcpServers: vi.fn().mockResolvedValue([]),
      listToolPolicies: vi.fn().mockResolvedValue([]),
      createApproval,
      createAuditLog: vi.fn(),
    } as any;
    const registry = {
      getChatProvider: () => ({
        id: 'cp1',
        label: 'chat',
        complete: vi.fn().mockResolvedValue({
          content: '',
          toolCalls: [{ id: 'tc1', name: 'taskflow.create', arguments: {} }],
        }),
        stream: async function* () {},
      }),
    } as any;
    const orch = new AgentOrchestrator({
      store,
      registry,
      mcpHub: { listStaticStdioTools: () => [] } as any,
      ssrf: { allowlistOrigins: [], domainAllowlist: [], domainDenylist: [] },
      encryptionKey: '0'.repeat(64),
    });
    const res = await orch.runStateless({
      appId: 'app1',
      assistantId: 'a1',
      externalUserId: 'cron',
      input: 'sync sheet',
    });
    expect(res.status).toBe('awaiting_approval');
    expect(createApproval.mock.calls[0][0].sessionId).toBeNull();
  });

  it('degrades gracefully when Decision Pre-Gate fails and still injects routing hint when it succeeds', async () => {
    const chatComplete = vi.fn().mockResolvedValue({ content: 'ok', model: 'm' });
    const store = {
      getSession: vi
        .fn()
        .mockResolvedValue({ id: 's1', appId: 'app1', assistantId: 'a1', externalUserId: 'u1' }),
      findPendingApprovalForSession: vi.fn().mockResolvedValue(null),
      getAssistant: vi.fn().mockResolvedValue({
        id: 'a1',
        appId: 'app1',
        systemPrompt: 'sys',
        chatProviderId: 'cp1',
        decisionProviderId: 'dp1',
        decisionPolicy: {
          routing: {
            questions: { intent: { type: 'choice', instructions: 'classify', criteria: { chat: 'chat' } } },
            tagMap: { intent: { chat: ['general'] } },
          },
          injectHintPrompt: true,
        },
        allowedNamespaces: [],
        allowedTools: [],
        deniedTools: [],
      }),
      getProvider: vi.fn().mockImplementation(async (id: string) => ({
        id,
        ownerAppId: null,
        role: id === 'dp1' ? 'decision' : 'chat',
        adapter: id === 'dp1' ? 'gemini-decision-2' : 'openai-compat',
        defaultModel: 'm',
        baseUrl: '',
        options: {},
      })),
      listMessages: vi.fn().mockResolvedValue([]),
      findVisibleApiSpecs: vi.fn().mockResolvedValue([]),
      findVisibleMcpServers: vi.fn().mockResolvedValue([]),
      listToolPolicies: vi.fn().mockResolvedValue([]),
      createMessages: vi.fn().mockImplementation(async (docs) => docs),
      updateSession: vi.fn().mockResolvedValue({}),
      createAuditLog: vi.fn().mockImplementation(async (doc) => doc),
    } as any;

    const decide = vi
      .fn()
      .mockRejectedValueOnce(new Error('Gemini Decision 2 circuit breaker is open'))
      .mockResolvedValueOnce({
        provider: 'gemini-decision-2',
        model: 'gemini-decision-2',
        latencyMs: 5,
        answers: { intent: { type: 'choice', choice: 'chat', confidence: 0.9 } },
      });

    const registry = {
      getChatProvider: () => ({
        id: 'cp1',
        label: 'chat',
        complete: chatComplete,
        stream: async function* () {},
      }),
      getDecisionProvider: () => ({ id: 'dp1', label: 'dec', decide }),
    } as any;

    const orch = new AgentOrchestrator({
      store,
      registry,
      mcpHub: { listStaticStdioTools: () => [] } as any,
      ssrf: { allowlistOrigins: [], domainAllowlist: [], domainDenylist: [] },
      encryptionKey: TEST_ENCRYPTION_KEY,
    });

    const degradedRes = await orch.sendSessionMessage({
      appId: 'app1',
      sessionId: 's1',
      externalUserId: 'u1',
      message: 'hello',
    });
    expect(degradedRes.status).toBe('completed');
    expect(degradedRes.decisionDegraded).toBe(true);
    expect(chatComplete).toHaveBeenCalledTimes(1);

    const hintedRes = await orch.sendSessionMessage({
      appId: 'app1',
      sessionId: 's1',
      externalUserId: 'u1',
      message: 'hi again',
    });
    expect(hintedRes.status).toBe('completed');
    expect(hintedRes.decisionDegraded).toBeUndefined();
    const sentMessages = chatComplete.mock.calls[1][0].messages as Array<{
      role: string;
      content: Array<{ text: string }>;
    }>;
    expect(
      sentMessages.some(
        (m) => m.role === 'system' && m.content.some((b) => b.text.includes('intent: choice="chat"')),
      ),
    ).toBe(true);
  });

  it('dispatches api (with decrypted service_secret), mcp_server, stdio, and aimian.search_tools meta tools', async () => {
    let seenServiceAuth = '';
    const upstreamServer = http.createServer((req, res) => {
      seenServiceAuth = String(req.headers['x-api-key'] ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, source: 'api' }));
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const port = (upstreamServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const apiTools = Array.from({ length: 22 }, (_, i) => ({
        name: `crm.tool_${i}`,
        namespace: 'crm',
        description: i === 0 ? 'lookup invoice status' : `extra action ${i}`,
        inputSchema: { type: 'object', properties: {} },
        defaultPolicy: 'auto' as const,
        tags: ['crm'],
        httpBinding: { method: 'GET', urlTemplate: `${baseUrl}/t/${i}`, params: [] },
      }));

      const chatComplete = vi
        .fn()
        .mockResolvedValueOnce({
          content: '',
          toolCalls: [
            { id: 'tc_meta', name: 'aimian.search_tools', arguments: { query: 'invoice' } },
            { id: 'tc_api', name: 'crm.tool_0', arguments: {} },
            { id: 'tc_mcp', name: 'ext.ping', arguments: { target: 'a' } },
            { id: 'tc_stdio', name: 'local.echo', arguments: { text: 'hi' } },
          ],
        })
        .mockResolvedValueOnce({ content: 'all dispatched', model: 'm' });

      const callServerTool = vi.fn().mockResolvedValue({ ok: true, outputText: 'pong' });
      const callStaticStdioTool = vi.fn().mockResolvedValue({ ok: true, outputText: 'echo:hi' });

      const store = {
        getAssistant: vi.fn().mockResolvedValue({
          id: 'a1',
          appId: 'app1',
          systemPrompt: 'sys',
          chatProviderId: 'cp1',
          allowedNamespaces: ['crm', 'ext', 'local'],
          allowedTools: [],
          deniedTools: [],
        }),
        getProvider: vi.fn().mockResolvedValue({
          id: 'cp1',
          ownerAppId: null,
          role: 'chat',
          adapter: 'openai-compat',
          defaultModel: 'm',
          baseUrl: '',
          options: {},
        }),
        findVisibleApiSpecs: vi.fn().mockResolvedValue([
          {
            id: 'sp1',
            ownerAppId: null,
            namespace: 'crm',
            authConfig: { type: 'service_secret', headerName: 'X-API-Key', scheme: '' },
            encryptedSecret: encryptSecret('svc-secret-xyz', TEST_ENCRYPTION_KEY),
            normalizedTools: apiTools,
          },
        ]),
        findVisibleMcpServers: vi.fn().mockResolvedValue([
          {
            id: 'srv1',
            ownerAppId: null,
            namespace: 'ext',
            transport: 'streamable-http',
            url: 'https://mcp.example/mcp',
            authConfig: { type: 'none' },
            cachedTools: [
              {
                name: 'ext.ping',
                namespace: 'ext',
                description: 'ping external mcp',
                inputSchema: { type: 'object', properties: {} },
                defaultPolicy: 'auto',
                tags: ['ext'],
              },
            ],
          },
        ]),
        listToolPolicies: vi.fn().mockResolvedValue([]),
        createAuditLog: vi.fn().mockImplementation(async (doc) => doc),
      } as any;

      const registry = {
        getChatProvider: () => ({
          id: 'cp1',
          label: 'chat',
          complete: chatComplete,
          stream: async function* () {},
        }),
      } as any;

      const mcpHub = {
        listStaticStdioTools: () => [
          {
            name: 'local.echo',
            namespace: 'local',
            description: 'echo stdio tool',
            inputSchema: { type: 'object', properties: {} },
            policy: 'auto' as const,
            tags: ['local'],
            sourceType: 'mcp_server' as const,
            sourceId: 'stdio:local',
            ownerAppId: null,
            serverToolName: 'echo',
          },
        ],
        callServerTool,
        callStaticStdioTool,
      } as any;

      const orch = new AgentOrchestrator({
        store,
        registry,
        mcpHub,
        ssrf: { allowlistOrigins: [baseUrl], domainAllowlist: [], domainDenylist: [] },
        encryptionKey: TEST_ENCRYPTION_KEY,
      });

      const res = await orch.runStateless({
        appId: 'app1',
        assistantId: 'a1',
        input: 'lookup invoice and ping echo',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'context msg' }] }],
      });

      expect(res.status).toBe('completed');
      expect(res.content).toBe('all dispatched');
      expect(seenServiceAuth).toBe('svc-secret-xyz');
      expect(callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'srv1' }),
        'ext.ping',
        { target: 'a' },
        undefined,
      );
      expect(callStaticStdioTool).toHaveBeenCalledWith('local.echo', { text: 'hi' });
      expect(res.toolTraces.map((t) => t.toolName)).toEqual([
        'aimian.search_tools',
        'crm.tool_0',
        'ext.ping',
        'local.echo',
      ]);
      expect(res.toolTraces.every((t) => t.ok)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    }
  });
});

describe('AgentOrchestrator with MongoAimianStore (Approvals Persistence & runDecision Fallback)', () => {
  let mongod: MongoMemoryServer;
  let client: MongoClient;
  let store: MongoAimianStore;
  let upstreamServer: http.Server;
  let upstreamBaseUrl: string;
  let lastUpstreamAuthHeader = '';
  let lastUpstreamBody = '';

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    client = new MongoClient(mongod.getUri());
    await client.connect();
    store = new MongoAimianStore(client.db('aimian_orch_test'));
    await store.ensureIndexes();

    upstreamServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        lastUpstreamAuthHeader = String(req.headers.authorization ?? '');
        lastUpstreamBody = Buffer.concat(chunks).toString('utf8');
        let parsedBody: unknown = lastUpstreamBody;
        if (lastUpstreamBody) {
          try {
            parsedBody = JSON.parse(lastUpstreamBody);
          } catch {
            // keep raw string
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ created: true, body: parsedBody }));
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const port = (upstreamServer.address() as { port: number }).port;
    upstreamBaseUrl = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    upstreamServer?.closeAllConnections?.();
    await new Promise<void>((resolve) => upstreamServer?.close(() => resolve()));
    await client?.close();
    await mongod?.stop();
  });

  beforeEach(async () => {
    lastUpstreamAuthHeader = '';
    lastUpstreamBody = '';
    const db = client.db('aimian_orch_test');
    for (const col of await db.collections()) {
      await col.deleteMany({});
    }
  });

  function createSeededDeps(
    chatComplete: ChatProvider['complete'],
    decisionImpl?: DecisionProvider['decide'],
  ) {
    const registry = new ProviderRegistry(TEST_ENCRYPTION_KEY);
    registry.registerChatAdapter('mock-chat', (cfg) => ({
      id: cfg.id ?? 'cp1',
      label: cfg.label ?? 'Mock Chat',
      complete: chatComplete,
      stream: async function* () {},
    }));
    if (decisionImpl) {
      registry.registerDecisionAdapter('mock-dec', (cfg) => ({
        id: cfg.id,
        label: cfg.label,
        decide: decisionImpl,
      }));
    }
    const ssrf = {
      allowlistOrigins: [upstreamBaseUrl],
      domainAllowlist: [],
      domainDenylist: [],
    };
    const mcpHub = new ExternalMcpHub({
      encryptionKey: TEST_ENCRYPTION_KEY,
      ssrf,
      allowStdioMcp: false,
    });
    const orch = new AgentOrchestrator({
      store,
      registry,
      mcpHub,
      ssrf,
      encryptionKey: TEST_ENCRYPTION_KEY,
    });
    return { orch, registry };
  }

  async function seedBaseEntities(opts?: { withDecision?: boolean }) {
    const now = new Date();
    const chatProvider: ProviderDoc = {
      id: 'cp1',
      name: 'Mock Chat',
      ownerAppId: null,
      role: 'chat',
      adapter: 'mock-chat',
      baseUrl: 'https://chat.example',
      defaultModel: 'mock-chat-v1',
      encryptedApiKey: encryptSecret('chat-key', TEST_ENCRYPTION_KEY),
      isDefault: true,
      options: {},
      createdAt: now,
      updatedAt: now,
    };
    await store.createProvider(chatProvider);

    if (opts?.withDecision) {
      const decProvider: ProviderDoc = {
        id: 'dp1',
        name: 'Default Decision',
        ownerAppId: null,
        role: 'decision',
        adapter: 'mock-dec',
        baseUrl: 'https://dec.example',
        defaultModel: 'gemini-decision-2',
        encryptedApiKey: encryptSecret('dec-key', TEST_ENCRYPTION_KEY),
        isDefault: true,
        options: { fallbackChatProviderId: 'cp1' },
        createdAt: now,
        updatedAt: now,
      };
      await store.createProvider(decProvider);
    }

    const spec: McpApiSpecDoc = {
      id: 'spec1',
      ownerAppId: null,
      namespace: 'taskflow',
      format: 'manifest',
      baseUrl: upstreamBaseUrl,
      authConfig: { type: 'forward_user_token' },
      spec: {},
      normalizedTools: [
        {
          name: 'taskflow.create_task',
          namespace: 'taskflow',
          description: 'Create a task',
          inputSchema: {
            type: 'object',
            required: ['body'],
            properties: {
              body: {
                type: 'object',
                required: ['title'],
                properties: { title: { type: 'string' } },
              },
            },
          },
          defaultPolicy: 'confirm',
          tags: ['tasks'],
          httpBinding: {
            method: 'POST',
            urlTemplate: `${upstreamBaseUrl}/tasks`,
            params: [{ name: 'body', in: 'body', required: true }],
            hasBody: true,
          },
        },
        {
          name: 'taskflow.list_tasks',
          namespace: 'taskflow',
          description: 'List tasks',
          inputSchema: { type: 'object', properties: {} },
          defaultPolicy: 'auto',
          tags: ['tasks'],
          httpBinding: {
            method: 'GET',
            urlTemplate: `${upstreamBaseUrl}/tasks`,
            params: [],
          },
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    await store.createApiSpec(spec);

    const assistant: AssistantDoc = {
      id: 'ast1',
      appId: 'app1',
      name: 'Task Assistant',
      systemPrompt: 'You help manage tasks.',
      chatProviderId: 'cp1',
      ...(opts?.withDecision ? { decisionProviderId: 'dp1' } : {}),
      allowedNamespaces: ['taskflow'],
      allowedTools: [],
      deniedTools: [],
      createdAt: now,
      updatedAt: now,
    };
    await store.createAssistant(assistant);

    const session: SessionDoc = {
      id: 'ses1',
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'user-1',
      createdAt: now,
      updatedAt: now,
    };
    await store.createSession(session);
  }

  it('persists user + resumed tool/assistant messages to session on confirmApproval and updates session timestamp without storing upstreamAuth', async () => {
    await seedBaseEntities();
    const chatComplete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        model: 'mock-chat-v1',
        toolCalls: [{ id: 'tc1', name: 'taskflow.create_task', arguments: { body: { title: 'Draft' } } }],
      })
      .mockResolvedValueOnce({
        content: 'Created task Final Title.',
        model: 'mock-chat-v1',
      });

    const { orch } = createSeededDeps(chatComplete);

    const first = await orch.sendSessionMessage({
      appId: 'app1',
      sessionId: 'ses1',
      externalUserId: 'user-1',
      message: 'Create a task',
      upstreamAuth: { taskflow: { bearerToken: 'SECRET_TOKEN_ALPHA' } },
    });
    expect(first.status).toBe('awaiting_approval');
    expect(first.approval).toBeDefined();

    // Another message while pending must throw 409 approval_pending
    await expect(
      orch.sendSessionMessage({
        appId: 'app1',
        sessionId: 'ses1',
        externalUserId: 'user-1',
        message: 'follow up',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'approval_pending', approvalId: first.approval!.id });

    // Before confirm, user message is persisted, incomplete tool_call is NOT
    const msgsBefore = await store.listMessages('ses1');
    expect(msgsBefore).toHaveLength(1);
    expect(msgsBefore[0]!.role).toBe('user');

    const beforeUpdatedAt = (await store.getSession('ses1'))!.updatedAt.getTime();

    const confirmed = await orch.confirmApproval({
      approvalId: first.approval!.id,
      appId: 'app1',
      externalUserId: 'user-1',
      editedArguments: { body: { title: 'Final Title' } },
      upstreamAuth: { taskflow: { bearerToken: 'SECRET_TOKEN_BETA' } },
    });

    expect(confirmed.status).toBe('completed');
    expect(confirmed.content).toBe('Created task Final Title.');
    expect(lastUpstreamAuthHeader).toBe('Bearer SECRET_TOKEN_BETA');
    expect(JSON.parse(lastUpstreamBody)).toEqual({ title: 'Final Title' });

    const msgsAfter = await store.listMessages('ses1');
    expect(msgsAfter.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(msgsAfter[1]!.toolCalls?.[0]?.name).toBe('taskflow.create_task');
    expect(msgsAfter[2]!.toolCallId).toBe('tc1');
    expect(msgsAfter[3]!.content[0]?.text).toBe('Created task Final Title.');

    const afterSession = await store.getSession('ses1');
    expect(afterSession!.updatedAt.getTime()).toBeGreaterThanOrEqual(beforeUpdatedAt);

    const logs = await store.listAuditLogs('app1');
    expect(logs.map((l) => l.action)).toContain('approval.confirm');
    expect(logs.map((l) => l.action)).toContain('session.message');

    // Verify zero upstreamAuth tokens stored anywhere in DB
    const approvalsDump = JSON.stringify(await store.getApproval(first.approval!.id));
    const msgsDump = JSON.stringify(msgsAfter);
    const logsDump = JSON.stringify(logs);
    for (const dump of [approvalsDump, msgsDump, logsDump]) {
      expect(dump).not.toContain('SECRET_TOKEN_ALPHA');
      expect(dump).not.toContain('SECRET_TOKEN_BETA');
    }
  });

  it('confirms a stateless approval (sessionId: null) by resolving assistant from audit log without writing session messages', async () => {
    await seedBaseEntities();
    const chatComplete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        model: 'mock-chat-v1',
        toolCalls: [
          {
            id: 'tc_stateless',
            name: 'taskflow.create_task',
            arguments: { body: { title: 'Cron Task' } },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: 'Stateless task created.',
        model: 'mock-chat-v1',
      });

    const { orch } = createSeededDeps(chatComplete);
    const paused = await orch.runStateless({
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'cron-bot',
      input: 'Create daily task',
      responseFormat: 'json',
    });
    expect(paused.status).toBe('awaiting_approval');
    expect(paused.approval?.sessionId).toBeNull();

    const confirmed = await orch.confirmApproval({
      approvalId: paused.approval!.id,
      appId: 'app1',
      externalUserId: 'cron-bot',
      upstreamAuth: { taskflow: { bearerToken: 'CRON_TOK' } },
    });
    expect(confirmed.status).toBe('completed');
    expect(confirmed.sessionId).toBeNull();
    expect(confirmed.content).toBe('Stateless task created.');
    expect(lastUpstreamAuthHeader).toBe('Bearer CRON_TOK');
    expect(JSON.parse(lastUpstreamBody)).toEqual({ title: 'Cron Task' });
    expect(await store.listMessages('ses1')).toHaveLength(0);
  });

  it('persists synthetic rejection result and assistant response to session on rejectApproval', async () => {
    await seedBaseEntities();
    const chatComplete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        model: 'mock-chat-v1',
        toolCalls: [{ id: 'tc_rej', name: 'taskflow.create_task', arguments: { body: { title: 'Bad' } } }],
      })
      .mockResolvedValueOnce({
        content: 'Okay, I cancelled creating that task.',
        model: 'mock-chat-v1',
      });

    const { orch } = createSeededDeps(chatComplete);
    const paused = await orch.sendSessionMessage({
      appId: 'app1',
      sessionId: 'ses1',
      externalUserId: 'user-1',
      message: 'Create task Bad',
    });
    expect(paused.status).toBe('awaiting_approval');

    const rejected = await orch.rejectApproval({
      approvalId: paused.approval!.id,
      appId: 'app1',
      externalUserId: 'user-1',
      reason: 'Wrong project',
    });

    expect(rejected.status).toBe('completed');
    expect(rejected.content).toBe('Okay, I cancelled creating that task.');
    expect(lastUpstreamAuthHeader).toBe('');

    const msgs = await store.listMessages('ses1');
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(JSON.parse(msgs[2]!.content[0]!.text)).toEqual({
      status: 'rejected_by_user',
      reason: 'Wrong project',
    });

    const logs = await store.listAuditLogs('app1');
    expect(logs[0]!.action).toBe('approval.reject');
  });

  it('runDecision resolves default decision provider, enforces tenant visibility, and falls back with degraded: true when primary fails', async () => {
    await seedBaseEntities({ withDecision: true });
    // Also add a tenant-private decision provider for app2
    const now = new Date();
    await store.createProvider({
      id: 'dp_app2',
      name: 'App2 Decision',
      ownerAppId: 'app2',
      role: 'decision',
      adapter: 'mock-dec',
      baseUrl: 'https://dec.example',
      defaultModel: 'gemini-decision-2',
      encryptedApiKey: encryptSecret('dec-key-2', TEST_ENCRYPTION_KEY),
      isDefault: true,
      options: {},
      createdAt: now,
      updatedAt: now,
    });

    const chatFallbackComplete = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        answers: {
          urgent: { type: 'noul', noul: 0.88 },
        },
      }),
      model: 'mock-chat-v1',
    });

    const decImpl = vi
      .fn()
      .mockResolvedValueOnce({
        provider: 'dp1',
        model: 'gemini-decision-2',
        latencyMs: 10,
        answers: { urgent: { type: 'noul', noul: 0.92 } },
      })
      .mockRejectedValueOnce(new Error('Gemini Decision 2 circuit breaker is open (55000ms remaining)'));

    const { orch } = createSeededDeps(chatFallbackComplete, decImpl);

    // 1. Default resolution when providerId is omitted
    const okRes = await orch.runDecision({
      appId: 'app1',
      input: 'Server is down!',
      questions: { urgent: { type: 'noul', instructions: 'Is this urgent?' } },
    });
    expect(okRes.provider).toBe('dp1');
    expect(okRes.degraded).toBeUndefined();
    expect(okRes.answers.urgent).toEqual({ type: 'noul', noul: 0.92 });

    // 2. Tenant isolation: app1 cannot access dp_app2
    await expect(
      orch.runDecision({
        appId: 'app1',
        providerId: 'dp_app2',
        input: 'hello',
        questions: { urgent: { type: 'noul', instructions: 'Is this urgent?' } },
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'provider_not_found' });

    // 3. Fallback when primary throws / circuit breaker is open -> degraded: true
    const degradedRes = await orch.runDecision({
      appId: 'app1',
      input: 'Server is down!',
      questions: { urgent: { type: 'noul', instructions: 'Is this urgent?' } },
    });
    expect(degradedRes.provider).toBe('llm-decision-fallback');
    expect(degradedRes.degraded).toBe(true);
    expect(degradedRes.answers.urgent).toEqual({ type: 'noul', noul: 0.88 });
    expect(chatFallbackComplete).toHaveBeenCalledTimes(1);

    const logs = await store.listAuditLogs('app1');
    expect(logs.some((l) => l.action === 'decision' && l.status === 'degraded')).toBe(true);
  });

  it('executeExposedTool runs auto tools and blocks confirm/meta tools for /mcp endpoint', async () => {
    await seedBaseEntities();
    const { orch } = createSeededDeps(vi.fn());

    const autoRes = await orch.executeExposedTool({
      tool: {
        name: 'taskflow.list_tasks',
        namespace: 'taskflow',
        description: 'List tasks',
        inputSchema: { type: 'object', properties: {} },
        policy: 'auto',
        tags: ['tasks'],
        sourceType: 'api',
        sourceId: 'spec1',
        ownerAppId: null,
        httpBinding: {
          method: 'GET',
          urlTemplate: `${upstreamBaseUrl}/tasks`,
          params: [],
        },
      },
      args: {},
      appId: 'app1',
      upstreamAuth: { taskflow: { bearerToken: 'MCP_TOK' } },
    });
    expect(autoRes.ok).toBe(true);
    expect(lastUpstreamAuthHeader).toBe('Bearer MCP_TOK');

    const deniedConfirm = await orch.executeExposedTool({
      tool: {
        name: 'taskflow.create_task',
        namespace: 'taskflow',
        description: 'Create',
        inputSchema: { type: 'object', properties: {} },
        policy: 'confirm',
        tags: ['tasks'],
        sourceType: 'api',
        sourceId: 'spec1',
        ownerAppId: null,
      },
      args: { title: 'nope' },
      appId: 'app1',
    });
    expect(deniedConfirm.ok).toBe(false);
    expect(deniedConfirm.errorCode).toBe('tool_denied_by_policy');
  });

  it('enforces appId isolation on sessions/assistants, validates empty stateless input, and persists skipped messages when persistSkipped is true', async () => {
    await seedBaseEntities({ withDecision: true });
    await store.updateAssistant('ast1', {
      decisionPolicy: {
        routing: { questions: { idle: { type: 'noul', instructions: 'idle?' } } },
        skipRule: {
          questionKey: 'idle',
          threshold: 0.9,
          skipResponseText: 'Noted!',
          persistSkipped: true,
        },
      },
    });

    const chatComplete = vi.fn();
    const decImpl = vi.fn().mockResolvedValue({
      provider: 'dp1',
      model: 'gemini-decision-2',
      latencyMs: 5,
      answers: { idle: { type: 'noul', noul: 0.95 } },
    });
    const { orch } = createSeededDeps(chatComplete, decImpl);

    await expect(
      orch.sendSessionMessage({
        appId: 'other-app',
        sessionId: 'ses1',
        externalUserId: 'user-1',
        message: 'hi',
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'session_not_found' });

    await expect(
      orch.runStateless({
        appId: 'other-app',
        assistantId: 'ast1',
        input: 'hi',
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'assistant_not_found' });

    await expect(
      orch.runStateless({
        appId: 'app1',
        assistantId: 'ast1',
        messages: [],
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_input' });

    const skippedRes = await orch.sendSessionMessage({
      appId: 'app1',
      sessionId: 'ses1',
      externalUserId: 'user-1',
      message: 'haha',
    });
    expect(skippedRes.status).toBe('completed');
    expect(skippedRes.skippedByDecision).toBe(true);
    expect(skippedRes.content).toBe('Noted!');
    expect(chatComplete).not.toHaveBeenCalled();

    const msgs = await store.listMessages('ses1');
    expect(msgs.map((m) => ({ role: m.role, text: m.content[0]?.text }))).toEqual([
      { role: 'user', text: 'haha' },
      { role: 'assistant', text: 'Noted!' },
    ]);
  });

  it('bounds tools passed to chatProvider.complete on confirmApproval when allowedTools > 20 while preserving approval.toolName and full search_tools pool', async () => {
    await seedBaseEntities();
    const now = new Date();

    const manyTools: NormalizedTool[] = Array.from({ length: 29 }, (_, i) => ({
      name: `crm.read_${i}`,
      namespace: 'crm',
      description: `read item ${i}`,
      inputSchema: { type: 'object', properties: {} },
      defaultPolicy: 'auto',
      tags: ['crm'],
      httpBinding: {
        method: 'GET',
        urlTemplate: `${upstreamBaseUrl}/crm/${i}`,
        params: [],
      },
    }));
    // Put a confirm tool at index 29 that does NOT match userInput keywords
    manyTools.push({
      name: 'crm.commit_ledger',
      namespace: 'crm',
      description: 'commit financial ledger adjustment',
      inputSchema: { type: 'object', properties: {} },
      defaultPolicy: 'confirm',
      tags: ['ledger'],
      httpBinding: {
        method: 'POST',
        urlTemplate: `${upstreamBaseUrl}/crm/ledger`,
        params: [],
      },
    });

    await store.createApiSpec({
      id: 'spec_crm',
      ownerAppId: null,
      namespace: 'crm',
      format: 'manifest',
      baseUrl: upstreamBaseUrl,
      authConfig: { type: 'none' },
      spec: {},
      normalizedTools: manyTools,
      createdAt: now,
      updatedAt: now,
    });
    await store.updateAssistant('ast1', {
      allowedNamespaces: ['crm'],
    });

    // Seed an approval whose toolName ('crm.commit_ledger') and an unpicked tool ('crm.read_28')
    // are outside top-20 keyword scoring for 'read_0 read_1', and verify search_tools searches all 30.
    await store.createApproval({
      id: 'apr_bounded',
      appId: 'app1',
      sessionId: 'ses1',
      externalUserId: 'user-1',
      status: 'pending',
      toolName: 'crm.commit_ledger',
      arguments: {},
      summary: 'crm.commit_ledger',
      loopSnapshot: {
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'check read_0 and read_1' }] },
          {
            role: 'assistant',
            content: [],
            toolCalls: [
              { id: 'tc_prev', name: 'crm.read_28', arguments: {} },
              { id: 'tc_apr', name: 'crm.commit_ledger', arguments: {} },
            ],
          },
          {
            role: 'tool',
            toolCallId: 'tc_prev',
            toolName: 'crm.read_28',
            content: [{ type: 'text', text: 'ok' }],
          },
        ],
        remainingToolCalls: [],
        round: 0,
        usedToolChars: 2,
        toolCallId: 'tc_apr',
      },
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: now,
    });

    const chatComplete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        model: 'mock-chat-v1',
        toolCalls: [{ id: 'tc_search', name: 'aimian.search_tools', arguments: { query: 'read_27' } }],
      })
      .mockResolvedValueOnce({
        content: 'Ledger committed.',
        model: 'mock-chat-v1',
      });

    const { orch } = createSeededDeps(chatComplete);
    const res = await orch.confirmApproval({
      approvalId: 'apr_bounded',
      appId: 'app1',
      externalUserId: 'user-1',
    });

    expect(res.status).toBe('completed');
    expect(res.content).toBe('Ledger committed.');
    expect(chatComplete).toHaveBeenCalledTimes(2);

    const sentTools = chatComplete.mock.calls[0][0].tools as Array<{ name: string }>;
    const sentNames = sentTools.map((t) => t.name);
    // 20 selected + 2 required tools not in top 20 (crm.commit_ledger, crm.read_28) + 1 aimian.search_tools = 23 (< 31)
    expect(sentTools.length).toBeLessThanOrEqual(20 + 2 + 1);
    expect(sentTools.length).toBeLessThan(manyTools.length);
    expect(sentNames).toContain('crm.commit_ledger');
    expect(sentNames).toContain('crm.read_28');
    expect(sentNames).toContain('aimian.search_tools');

    // Verify aimian.search_tools on resume still searched across the full 30-tool catalog
    const secondCallMsgs = chatComplete.mock.calls[1][0].messages as Array<{
      role: string;
      toolName?: string;
      content: Array<{ text: string }>;
    }>;
    const searchMsg = secondCallMsgs.find(
      (m) => m.role === 'tool' && m.toolName === 'aimian.search_tools',
    );
    expect(searchMsg).toBeDefined();
    expect(searchMsg!.content[0]!.text).toContain('crm.read_27');
  });

  it('rejects sendSessionMessage when externalUserId mismatches session owner, reads routing.injectHintPrompt & optional skipResponseText, places context/hints before history, and resolves stateless approval via assistantId beyond 100 audit logs', async () => {
    await seedBaseEntities({ withDecision: true });

    // 1. session.externalUserId mismatch -> 404 session_not_found
    const { orch: orchCheck } = createSeededDeps(vi.fn());
    await expect(
      orchCheck.sendSessionMessage({
        appId: 'app1',
        sessionId: 'ses1',
        externalUserId: 'wrong-user',
        message: 'hijack',
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'session_not_found' });

    // 2. routing.injectHintPrompt + optional skipResponseText + message assembly order (context/hint before history)
    await store.createMessage({
      id: 'hist_1',
      appId: 'app1',
      sessionId: 'ses1',
      role: 'user',
      content: [{ type: 'text', text: 'earlier question' }],
      createdAt: new Date(Date.now() - 10_000),
    });
    await store.updateAssistant('ast1', {
      decisionPolicy: {
        routing: {
          questions: { intent: { type: 'choice', instructions: 'classify', criteria: { work: 'work', chat: 'chat' } } },
          injectHintPrompt: true,
        },
        skipRule: {
          questionKey: 'intent',
          expectedChoice: 'chat',
          threshold: 0.99,
        },
      },
    });

    const chatComplete = vi.fn().mockResolvedValue({ content: 'Handled', model: 'mock-chat-v1' });
    const decImpl = vi
      .fn()
      .mockResolvedValueOnce({
        provider: 'dp1',
        model: 'gemini-decision-2',
        latencyMs: 5,
        answers: { intent: { type: 'choice', choice: 'work', confidence: 0.9 } },
      })
      .mockResolvedValueOnce({
        provider: 'dp1',
        model: 'gemini-decision-2',
        latencyMs: 5,
        answers: { intent: { type: 'choice', choice: 'chat', confidence: 0.99 } },
      });

    const { orch } = createSeededDeps(chatComplete, decImpl);
    await orch.sendSessionMessage({
      appId: 'app1',
      sessionId: 'ses1',
      externalUserId: 'user-1',
      context: 'tenant=acme',
      message: 'work item',
    });

    const sentMsgs = chatComplete.mock.calls[0][0].messages as Array<{
      role: string;
      content: Array<{ text: string }>;
    }>;
    const msgTexts = sentMsgs.map((m) => `${m.role}:${m.content[0]?.text ?? ''}`);
    const contextIdx = msgTexts.findIndex((s) => s.includes('Request context:'));
    const hintIdx = msgTexts.findIndex((s) => s.includes('[Decision Pre-Gate Signals]'));
    const historyIdx = msgTexts.findIndex((s) => s.includes('earlier question'));
    expect(contextIdx).toBeGreaterThanOrEqual(0);
    expect(hintIdx).toBeGreaterThan(contextIdx);
    expect(historyIdx).toBeGreaterThan(hintIdx);

    // Trigger skipRule with omitted skipResponseText -> defaults to ''
    const skippedRes = await orch.sendSessionMessage({
      appId: 'app1',
      sessionId: 'ses1',
      externalUserId: 'user-1',
      message: 'hi',
    });
    expect(skippedRes.skippedByDecision).toBe(true);
    expect(skippedRes.content).toBe('');

    // 3. Stateless runStateless stores assistantId on ApprovalDoc and resolves it even with >100 newer audit logs
    const now = new Date();
    await store.createAssistant({
      id: 'ast_other_first',
      appId: 'app1',
      name: 'Other Assistant',
      systemPrompt: 'wrong',
      chatProviderId: 'cp1',
      allowedNamespaces: ['other'],
      allowedTools: [],
      deniedTools: [],
      createdAt: new Date(now.getTime() - 100_000),
      updatedAt: new Date(now.getTime() - 100_000),
    });
    const statChat = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_st', name: 'taskflow.create_task', arguments: { body: { title: 'PersistAid' } } }],
      })
      .mockResolvedValueOnce({ content: 'Done with assistantId' });
    const { orch: statOrch } = createSeededDeps(statChat);
    const paused = await statOrch.runStateless({
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'cron-user',
      input: 'Create task',
    });
    expect(paused.approval?.assistantId).toBe('ast1');

    // Flood >100 newer audit_logs so original audit log falls outside the 100-entry window
    for (let i = 0; i < 105; i += 1) {
      await store.createAuditLog({
        id: `aud_flood_${i}`,
        appId: 'app1',
        sessionId: null,
        action: 'decision',
        latencyMs: 1,
        status: 'completed',
        createdAt: new Date(Date.now() + 1_000 + i),
      });
    }

    const confirmed = await statOrch.confirmApproval({
      approvalId: paused.approval!.id,
      appId: 'app1',
      externalUserId: 'cron-user',
      upstreamAuth: { taskflow: { bearerToken: 'TOK_STAT' } },
    });
    expect(confirmed.status).toBe('completed');
    expect(confirmed.content).toBe('Done with assistantId');

    // 4. Legacy approval (no assistantId, no audit match) must NOT fall back to arbitrary owned[0]
    await store.updateAssistant('ast1', {
      allowedNamespaces: ['taskflow'],
      allowedTools: ['taskflow.list_tasks'], // create_task NOT in allowedTools!
    });
    await store.createApproval({
      id: 'apr_legacy_nomatch',
      appId: 'app1',
      sessionId: null,
      externalUserId: 'legacy-u',
      status: 'pending',
      toolName: 'taskflow.create_task',
      arguments: { body: { title: 'Legacy' } },
      summary: 'legacy',
      loopSnapshot: {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'legacy' }] }],
        remainingToolCalls: [],
        round: 0,
        usedToolChars: 0,
        toolCallId: 'tc_leg',
      },
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    });
    // ast_other_first only allows ['other']; ast1 allows ['taskflow.list_tasks'] (ANDed).
    // Neither matches taskflow.create_task, so legacy fallback uses synthetic fallback (not owned[0]!).
    const legChat = vi.fn().mockResolvedValueOnce({ content: 'Legacy fallback resumed' });
    const { orch: legOrch } = createSeededDeps(legChat);
    const legRes = await legOrch.confirmApproval({
      approvalId: 'apr_legacy_nomatch',
      appId: 'app1',
      externalUserId: 'legacy-u',
      upstreamAuth: { taskflow: { bearerToken: 'TOK_LEG' } },
    });
    expect(legRes.status).toBe('completed');
    // Synthetic fallback has allowedNamespaces: ['*'], whereas owned[0] ('ast_other_first') would have failed with tool_unavailable!
    expect(legRes.content).toBe('Legacy fallback resumed');
  });
});
