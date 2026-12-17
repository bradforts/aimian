import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { MongoAimianStore } from '../../src/storage/mongoStore.js';

describe('MongoAimianStore', () => {
  let mongod: MongoMemoryServer;
  let client: MongoClient;
  let store: MongoAimianStore;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    client = new MongoClient(mongod.getUri());
    await client.connect();
    store = new MongoAimianStore(client.db('aimian_test'));
    await store.ensureIndexes();
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await mongod?.stop();
  });

  beforeEach(async () => {
    const db = client.db('aimian_test');
    const collections = await db.collections();
    for (const col of collections) {
      await col.deleteMany({});
    }
  });

  it('enforces compound unique (ownerAppId, namespace) and scopes visibility across shared and tenant pools', async () => {
    await store.createApiSpec({
      id: 's1',
      ownerAppId: null,
      namespace: 'taskflow',
      format: 'manifest',
      baseUrl: 'https://a.example',
      authConfig: { type: 'none' },
      spec: {},
      normalizedTools: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await store.createApiSpec({
      id: 's2',
      ownerAppId: 'tenant-b',
      namespace: 'taskflow',
      format: 'manifest',
      baseUrl: 'https://b.example',
      authConfig: { type: 'none' },
      spec: {},
      normalizedTools: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await expect(
      store.createApiSpec({
        id: 's3',
        ownerAppId: null,
        namespace: 'taskflow',
        format: 'manifest',
        baseUrl: 'https://c.example',
        authConfig: { type: 'none' },
        spec: {},
        normalizedTools: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    ).rejects.toThrow();

    const visibleToA = await store.findVisibleApiSpecs('tenant-a');
    expect(visibleToA.map((s) => s.id)).toEqual(['s1']);
    const visibleToB = await store.findVisibleApiSpecs('tenant-b');
    expect(visibleToB.map((s) => s.id).sort()).toEqual(['s1', 's2']);
  });

  it('atomically claims pending approval exactly once under concurrent calls and respects TTL', async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    await store.createApproval({
      id: 'apr_1',
      appId: 'app1',
      sessionId: 'ses_1',
      externalUserId: 'u1',
      status: 'pending',
      toolName: 'taskflow.create_task',
      arguments: { title: 'Test' },
      summary: 'Create task',
      loopSnapshot: {
        messages: [],
        remainingToolCalls: [],
        round: 0,
        usedToolChars: 0,
        toolCallId: 'tc_1',
      },
      expiresAt,
      createdAt: new Date(),
    });
    const [first, second] = await Promise.all([
      store.claimApproval('apr_1', 'app1', 'u1', new Date()),
      store.claimApproval('apr_1', 'app1', 'u1', new Date()),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const claimed = first ?? second;
    expect(claimed?.status).toBe('executing');

    const indexes = await client.db('aimian_test').collection('approvals').indexes();
    expect(indexes.some((idx) => idx.key?.expiresAt === 1 && idx.expireAfterSeconds === 0)).toBe(true);
  });

  it('rejects claiming expired, wrong-app, or wrong-user approvals and supports sessionless approvals', async () => {
    const now = new Date();
    await store.createApproval({
      id: 'apr_exp',
      appId: 'app1',
      sessionId: null,
      externalUserId: 'u1',
      status: 'pending',
      toolName: 'taskflow.create_task',
      arguments: { title: 'Expired' },
      summary: 'Expired task',
      loopSnapshot: {
        messages: [],
        remainingToolCalls: [],
        round: 0,
        usedToolChars: 0,
        toolCallId: 'tc_exp',
      },
      expiresAt: new Date(now.getTime() - 1_000),
      createdAt: now,
    });

    await expect(store.claimApproval('apr_exp', 'app1', 'u1', now)).resolves.toBeNull();
    await expect(store.claimApproval('apr_exp', 'app2', 'u1', now)).resolves.toBeNull();
    await expect(store.claimApproval('apr_exp', 'app1', 'u2', now)).resolves.toBeNull();

    await store.createApproval({
      id: 'apr_live',
      appId: 'app1',
      sessionId: 'ses_active',
      externalUserId: 'u1',
      status: 'pending',
      toolName: 'taskflow.delete_task',
      arguments: { id: '1' },
      summary: 'Delete',
      loopSnapshot: {
        messages: [],
        remainingToolCalls: [],
        round: 0,
        usedToolChars: 0,
        toolCallId: 'tc_live',
      },
      expiresAt: new Date(now.getTime() + 60_000),
      createdAt: now,
    });

    const pending = await store.findPendingApprovalForSession('app1', 'ses_active');
    expect(pending?.id).toBe('apr_live');
    expect(await store.findPendingApprovalForSession('app2', 'ses_active')).toBeNull();

    const updated = await store.updateApprovalStatus('apr_live', 'rejected', new Date());
    expect(updated?.status).toBe('rejected');
    expect(await store.findPendingApprovalForSession('app1', 'ses_active')).toBeNull();
  });

  it('refuses to persist upstreamAuth inside ApprovalDoc.loopSnapshot', async () => {
    await expect(
      store.createApproval({
        id: 'apr_bad',
        appId: 'app1',
        sessionId: null,
        externalUserId: 'u1',
        status: 'pending',
        toolName: 'taskflow.create',
        arguments: {},
        summary: 'Bad',
        loopSnapshot: {
          messages: [],
          remainingToolCalls: [],
          round: 0,
          usedToolChars: 0,
          toolCallId: 'tc_bad',
          upstreamAuth: { taskflow: { bearerToken: 'leak' } },
        } as never,
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
      }),
    ).rejects.toThrow(/upstreamAuth/i);
  });

  it('manages api_keys with unique keyHash and CRUD operations', async () => {
    const now = new Date();
    await store.createApiKey({
      id: 'key_1',
      name: 'TaskFlow Runtime',
      appId: 'taskflow',
      keyHash: 'hash_abc',
      keyPrefix: 'aim_1234',
      scopes: ['runtime'],
      allowedNamespaces: ['taskflow'],
      active: true,
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      store.createApiKey({
        id: 'key_dup',
        name: 'Dup',
        appId: 'other',
        keyHash: 'hash_abc',
        keyPrefix: 'aim_1234',
        scopes: ['runtime'],
        allowedNamespaces: [],
        active: true,
        createdAt: now,
        updatedAt: now,
      }),
    ).rejects.toThrow();

    const found = await store.findApiKeyByHash('hash_abc');
    expect(found?.appId).toBe('taskflow');
    expect((found as unknown as Record<string, unknown>)._id).toBeUndefined();

    expect((await store.listApiKeys('taskflow')).map((k) => k.id)).toEqual(['key_1']);
    expect(await store.deleteApiKey('key_1')).toBe(true);
    expect(await store.findApiKeyByHash('hash_abc')).toBeNull();
  });

  it('manages providers, default decision resolution, and assistant reference counting', async () => {
    const now = new Date();
    await store.createProvider({
      id: 'prov_chat',
      name: 'DeepSeek',
      ownerAppId: null,
      role: 'chat',
      adapter: 'openai-compat',
      baseUrl: 'https://api.deepseek.com',
      defaultModel: 'deepseek-chat',
      encryptedApiKey: 'v1:a:b:c',
      isDefault: false,
      options: {},
      createdAt: now,
      updatedAt: now,
    });
    await store.createProvider({
      id: 'prov_dec_shared',
      name: 'Gemini Decision 2',
      ownerAppId: null,
      role: 'decision',
      adapter: 'gemini-decision-2',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: 'gemini-decision-2',
      encryptedApiKey: 'v1:a:b:c',
      isDefault: true,
      options: {},
      createdAt: now,
      updatedAt: now,
    });
    await store.createProvider({
      id: 'prov_dec_tenant',
      name: 'Tenant Decision',
      ownerAppId: 'app1',
      role: 'decision',
      adapter: 'llm-decision-fallback',
      baseUrl: 'https://x.example',
      defaultModel: 'fast',
      encryptedApiKey: 'v1:a:b:c',
      isDefault: true,
      options: { fallbackChatProviderId: 'prov_chat' },
      createdAt: now,
      updatedAt: now,
    });

    expect((await store.findDefaultDecisionProvider('app1'))?.id).toBe('prov_dec_tenant');
    expect((await store.findDefaultDecisionProvider('app2'))?.id).toBe('prov_dec_shared');
    expect((await store.findVisibleProviders('app2')).map((p) => p.id).sort()).toEqual([
      'prov_chat',
      'prov_dec_shared',
    ]);

    await store.createAssistant({
      id: 'ast_1',
      appId: 'app1',
      name: 'Assistant 1',
      systemPrompt: 'Help',
      chatProviderId: 'prov_chat',
      decisionProviderId: 'prov_dec_shared',
      allowedNamespaces: ['taskflow'],
      allowedTools: [],
      deniedTools: [],
      createdAt: now,
      updatedAt: now,
    });

    expect(await store.countAssistantsUsingProvider('prov_chat')).toBe(1);
    expect(await store.countAssistantsUsingProvider('prov_dec_shared')).toBe(1);
    expect(await store.countAssistantsUsingProvider('prov_dec_tenant')).toBe(0);

    const updatedProv = await store.updateProvider('prov_chat', { defaultModel: 'deepseek-reasoner' });
    expect(updatedProv?.defaultModel).toBe('deepseek-reasoner');
    expect(await store.deleteAssistant('ast_1')).toBe(true);
    expect(await store.countAssistantsUsingProvider('prov_chat')).toBe(0);
  });

  it('manages mcp_servers, mcp_tool_policies, sessions, messages (ContentBlock[]), and audit_logs', async () => {
    const t1 = new Date(1_000);
    const t2 = new Date(2_000);

    await store.createMcpServer({
      id: 'srv_1',
      ownerAppId: null,
      namespace: 'ext_crm',
      transport: 'streamable-http',
      url: 'https://mcp.crm.example/mcp',
      authConfig: { type: 'none' },
      cachedTools: [],
      createdAt: t1,
      updatedAt: t1,
    });
    await expect(
      store.createMcpServer({
        id: 'srv_dup',
        ownerAppId: null,
        namespace: 'ext_crm',
        transport: 'streamable-http',
        url: 'https://mcp2.crm.example/mcp',
        authConfig: { type: 'none' },
        cachedTools: [],
        createdAt: t1,
        updatedAt: t1,
      }),
    ).rejects.toThrow();
    expect((await store.findVisibleMcpServers('app1')).map((s) => s.id)).toEqual(['srv_1']);

    await store.upsertToolPolicy({
      id: 'pol_1',
      ownerAppId: 'app1',
      toolName: 'ext_crm.update_deal',
      policy: 'confirm',
      tags: ['crm', 'write'],
      createdAt: t1,
      updatedAt: t1,
    });
    await store.upsertToolPolicy({
      id: 'pol_1_ignored',
      ownerAppId: 'app1',
      toolName: 'ext_crm.update_deal',
      policy: 'deny',
      tags: ['crm'],
      createdAt: t2,
      updatedAt: t2,
    });
    const policies = await store.listToolPolicies('app1');
    expect(policies).toHaveLength(1);
    expect(policies[0].policy).toBe('deny');
    expect(await store.deleteToolPolicy('app1', 'ext_crm.update_deal')).toBe(true);

    await store.createSession({
      id: 'ses_1',
      appId: 'app1',
      assistantId: 'ast_1',
      externalUserId: 'u1',
      createdAt: t1,
      updatedAt: t1,
    });
    await store.updateSession('ses_1', { summary: 'User asked about tasks' });
    expect((await store.getSession('ses_1'))?.summary).toBe('User asked about tasks');

    await store.createMessages([
      {
        id: 'm1',
        appId: 'app1',
        sessionId: 'ses_1',
        role: 'user',
        content: [{ type: 'text', text: 'Hello' }],
        createdAt: t1,
      },
      {
        id: 'm2',
        appId: 'app1',
        sessionId: 'ses_1',
        role: 'assistant',
        content: [{ type: 'text', text: 'Hi there' }],
        createdAt: t2,
      },
    ]);
    expect(await store.countMessages('ses_1')).toBe(2);
    const msgs = await store.listMessages('ses_1', { limit: 1 });
    expect(msgs.map((m) => m.id)).toEqual(['m2']);
    expect(msgs[0].content).toEqual([{ type: 'text', text: 'Hi there' }]);

    await store.deleteMessagesBySession('ses_1');
    expect(await store.countMessages('ses_1')).toBe(0);

    await store.createAuditLog({
      id: 'aud_1',
      appId: 'app1',
      sessionId: 'ses_1',
      action: 'session.message',
      latencyMs: 42,
      status: 'ok',
      createdAt: t1,
    });
    await store.createAuditLog({
      id: 'aud_2',
      appId: 'app1',
      sessionId: null,
      action: 'run',
      latencyMs: 15,
      status: 'ok',
      createdAt: t2,
    });
    const logs = await store.listAuditLogs('app1', 1);
    expect(logs.map((l) => l.id)).toEqual(['aud_2']);
  });

  it('supports full CRUD updates/deletes, message compaction, atomic reject, and ignores undefined patch fields', async () => {
    const t1 = new Date(1_000);
    const t2 = new Date(2_000);
    const t3 = new Date(3_000);

    await store.createProvider({
      id: 'p_del',
      name: 'DelProv',
      ownerAppId: 'app1',
      role: 'chat',
      adapter: 'openai-compat',
      baseUrl: 'https://a.example',
      defaultModel: 'm1',
      encryptedApiKey: 'v1:x:y:z',
      isDefault: false,
      options: {},
      createdAt: t1,
      updatedAt: t1,
    });
    expect((await store.getProvider('p_del'))?.name).toBe('DelProv');
    expect(await store.deleteProvider('p_del')).toBe(true);
    expect(await store.getProvider('p_del')).toBeNull();

    await store.createApiSpec({
      id: 'sp_crud',
      ownerAppId: 'app1',
      namespace: 'billing',
      format: 'openapi',
      baseUrl: 'https://billing.example',
      authConfig: { type: 'none' },
      spec: {},
      normalizedTools: [],
      createdAt: t1,
      updatedAt: t1,
    });
    expect((await store.getApiSpec('sp_crud'))?.namespace).toBe('billing');
    expect((await store.updateApiSpec('sp_crud', { baseUrl: 'https://v2.billing.example' }))?.baseUrl).toBe(
      'https://v2.billing.example',
    );
    expect(await store.deleteApiSpec('sp_crud')).toBe(true);
    expect(await store.getApiSpec('sp_crud')).toBeNull();

    await store.createMcpServer({
      id: 'srv_crud',
      ownerAppId: 'app1',
      namespace: 'docs',
      transport: 'streamable-http',
      url: 'https://docs.example/mcp',
      authConfig: { type: 'none' },
      cachedTools: [],
      createdAt: t1,
      updatedAt: t1,
    });
    expect((await store.getMcpServer('srv_crud'))?.namespace).toBe('docs');
    expect((await store.updateMcpServer('srv_crud', { url: 'https://v2.docs.example/mcp' }))?.url).toBe(
      'https://v2.docs.example/mcp',
    );
    expect(await store.deleteMcpServer('srv_crud')).toBe(true);
    expect(await store.getMcpServer('srv_crud')).toBeNull();

    await store.createAssistant({
      id: 'ast_crud',
      appId: 'app1',
      name: 'A1',
      systemPrompt: 'sys',
      chatProviderId: 'p1',
      allowedNamespaces: [],
      allowedTools: [],
      deniedTools: [],
      createdAt: t1,
      updatedAt: t1,
    });
    expect((await store.getAssistant('ast_crud'))?.name).toBe('A1');
    expect((await store.listAssistants('app1')).map((a) => a.id)).toEqual(['ast_crud']);
    expect((await store.updateAssistant('ast_crud', { name: 'A1 Updated' }))?.name).toBe('A1 Updated');

    await store.createSession({
      id: 'ses_crud',
      appId: 'app1',
      assistantId: 'ast_crud',
      externalUserId: 'u1',
      summary: 'Existing summary',
      createdAt: t1,
      updatedAt: t1,
    });
    const patchedSession = await store.updateSession('ses_crud', { summary: undefined });
    expect(patchedSession?.summary).toBe('Existing summary');
    expect((await store.listSessions('app1', 'u1')).map((s) => s.id)).toEqual(['ses_crud']);

    await store.createMessage({
      id: 'msg_1',
      appId: 'app1',
      sessionId: 'ses_crud',
      role: 'user',
      content: [{ type: 'text', text: 'One' }],
      createdAt: t1,
    });
    await store.createMessage({
      id: 'msg_2',
      appId: 'app1',
      sessionId: 'ses_crud',
      role: 'assistant',
      content: [{ type: 'text', text: 'Two' }],
      createdAt: t2,
    });
    await store.createMessage({
      id: 'msg_3',
      appId: 'app1',
      sessionId: 'ses_crud',
      role: 'user',
      content: [{ type: 'text', text: 'Three' }],
      createdAt: t3,
    });
    expect(await store.markMessagesCompacted('ses_crud', t2)).toBe(2);
    expect(await store.countMessages('ses_crud', { onlyUncompacted: true })).toBe(1);
    const uncompacted = await store.listMessages('ses_crud', { onlyUncompacted: true });
    expect(uncompacted.map((m) => m.id)).toEqual(['msg_3']);
    expect(await store.deleteSession('ses_crud')).toBe(true);

    await store.createApproval({
      id: 'apr_rej',
      appId: 'app1',
      sessionId: 'ses_rej',
      externalUserId: 'u1',
      status: 'pending',
      toolName: 'taskflow.delete',
      arguments: { id: '1' },
      summary: 'Delete',
      loopSnapshot: {
        messages: [],
        remainingToolCalls: [],
        round: 0,
        usedToolChars: 0,
        toolCallId: 'tc_r',
      },
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    });
    const [rej1, rej2] = await Promise.all([
      store.rejectPendingApproval('apr_rej', 'app1', 'u1', new Date()),
      store.rejectPendingApproval('apr_rej', 'app1', 'u1', new Date()),
    ]);
    expect([rej1, rej2].filter(Boolean)).toHaveLength(1);
    expect((rej1 ?? rej2)?.status).toBe('rejected');
  });

  it('preserves insertion order in listMessages for same-millisecond createMessages and supports Spec 5.4 AuthConfig shapes', async () => {
    const sameTs = new Date(1_700_000_000_000);
    await store.createMessages([
      {
        id: 'm_user',
        appId: 'app1',
        sessionId: 'ses_same_ms',
        role: 'user',
        content: [{ type: 'text', text: 'Run two tools' }],
        createdAt: sameTs,
      },
      {
        id: 'm_asst_tc',
        appId: 'app1',
        sessionId: 'ses_same_ms',
        role: 'assistant',
        content: [],
        toolCalls: [
          { id: 'tc_1', name: 'taskflow.list', arguments: {} },
          { id: 'tc_2', name: 'crm.get', arguments: {} },
        ],
        createdAt: sameTs,
      },
      {
        id: 'm_tool_1',
        appId: 'app1',
        sessionId: 'ses_same_ms',
        role: 'tool',
        toolCallId: 'tc_1',
        toolName: 'taskflow.list',
        content: [{ type: 'text', text: '[]' }],
        createdAt: sameTs,
      },
      {
        id: 'm_tool_2',
        appId: 'app1',
        sessionId: 'ses_same_ms',
        role: 'tool',
        toolCallId: 'tc_2',
        toolName: 'crm.get',
        content: [{ type: 'text', text: '{}' }],
        createdAt: sameTs,
      },
      {
        id: 'm_asst_final',
        appId: 'app1',
        sessionId: 'ses_same_ms',
        role: 'assistant',
        content: [{ type: 'text', text: 'Done' }],
        createdAt: sameTs,
      },
    ]);

    const allOrdered = await store.listMessages('ses_same_ms');
    expect(allOrdered.map((m) => m.id)).toEqual([
      'm_user',
      'm_asst_tc',
      'm_tool_1',
      'm_tool_2',
      'm_asst_final',
    ]);

    const lastThree = await store.listMessages('ses_same_ms', { limit: 3 });
    expect(lastThree.map((m) => m.id)).toEqual(['m_tool_1', 'm_tool_2', 'm_asst_final']);

    const now = new Date();
    const svcSpec = await store.createApiSpec({
      id: 'sp_auth_svc',
      ownerAppId: 'app1',
      namespace: 'svc_api',
      format: 'openapi',
      baseUrl: 'https://svc.example',
      authConfig: { type: 'service_secret', headerName: 'X-API-Key', scheme: 'ApiKey' },
      spec: {},
      normalizedTools: [],
      createdAt: now,
      updatedAt: now,
    });
    const fwdHeadersServer = await store.createMcpServer({
      id: 'srv_auth_hdr',
      ownerAppId: 'app1',
      namespace: 'hdr_mcp',
      transport: 'streamable-http',
      url: 'https://mcp.example/mcp',
      authConfig: { type: 'forward_headers', allowedHeaders: ['X-User-Id', 'X-Tenant-Id'] },
      cachedTools: [],
      createdAt: now,
      updatedAt: now,
    });

    expect((await store.getApiSpec(svcSpec.id))?.authConfig).toEqual({
      type: 'service_secret',
      headerName: 'X-API-Key',
      scheme: 'ApiKey',
    });
    expect((await store.getMcpServer(fwdHeadersServer.id))?.authConfig).toEqual({
      type: 'forward_headers',
      allowedHeaders: ['X-User-Id', 'X-Tenant-Id'],
    });
  });
});
