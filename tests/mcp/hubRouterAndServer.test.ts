import Fastify from 'fastify';
import { describe, it, expect, vi } from 'vitest';
import {
  selectToolsForTurn,
  createSearchToolsMetaTool,
  executeSearchToolsMetaTool,
  resolveEffectiveToolsForApp,
  AIMIAN_SEARCH_TOOLS_NAME,
} from '../../src/mcp/router.js';
import { ExternalMcpHub } from '../../src/mcp/clients.js';
import {
  filterToolsForExposedMcpServer,
  registerMcpServerEndpoint,
} from '../../src/mcp/serverEndpoint.js';
import { encryptSecret } from '../../src/security/crypto.js';
import type { EffectiveTool } from '../../src/mcp/types.js';
import type {
  AimianStore,
  AssistantDoc,
  McpApiSpecDoc,
  McpServerDoc,
  McpToolPolicyDoc,
} from '../../src/storage/types.js';

function makeAssistant(overrides: Partial<AssistantDoc> = {}): AssistantDoc {
  const now = new Date();
  return {
    id: 'a1',
    appId: 'app1',
    name: 'Test Assistant',
    systemPrompt: '',
    chatProviderId: 'p1',
    allowedNamespaces: ['billing', 'hr'],
    allowedTools: [],
    deniedTools: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTool(overrides: Partial<EffectiveTool> & Pick<EffectiveTool, 'name' | 'namespace'>): EffectiveTool {
  return {
    description: `${overrides.name} tool`,
    inputSchema: { type: 'object', properties: {} },
    policy: 'auto',
    tags: [overrides.namespace],
    sourceType: 'api',
    sourceId: 's1',
    ownerAppId: null,
    ...overrides,
  };
}

describe('MCP Hub, Tool Router & /mcp Server exposure', () => {
  it('filters >20 tools using DecisionProvider / keyword scoring and enables aimian.search_tools', async () => {
    const allTools: EffectiveTool[] = Array.from({ length: 25 }, (_, i) => ({
      name: i < 5 ? `billing.op_${i}` : `hr.op_${i}`,
      namespace: i < 5 ? 'billing' : 'hr',
      description: i < 5 ? 'invoice payment billing' : 'employee leave hr',
      inputSchema: { type: 'object', properties: {} },
      policy: 'auto' as const,
      tags: [i < 5 ? 'billing' : 'hr'],
      sourceType: 'api' as const,
      sourceId: 's1',
      ownerAppId: null,
    }));
    const decisionProvider = {
      id: 'd1',
      label: 'dec',
      decide: vi.fn().mockResolvedValue({
        provider: 'gemini-decision-2',
        model: 'gemini-decision-2',
        latencyMs: 50,
        answers: { ns_billing: { type: 'noul', noul: 0.95 }, ns_hr: { type: 'noul', noul: 0.02 } },
      }),
    };
    const res = await selectToolsForTurn({
      allTools,
      assistant: makeAssistant({ allowedNamespaces: ['billing', 'hr'] }),
      userInput: 'เช็กใบแจ้งหนี้หน่อย',
      decisionProvider,
      maxTools: 20,
    });
    expect(res.tools.every((t) => t.namespace === 'billing')).toBe(true);
    expect(res.tools).toHaveLength(5);
    expect(res.metaSearchEnabled).toBe(true);

    // Search meta-tool can still discover HR tools that were omitted from the initial turn set
    const meta = createSearchToolsMetaTool(res.allAllowedTools ?? allTools);
    expect(meta.definition.name).toBe(AIMIAN_SEARCH_TOOLS_NAME);
    const searchRes = executeSearchToolsMetaTool(res.allAllowedTools ?? allTools, {
      query: 'employee leave',
      limit: 5,
    });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.outputText).toContain('hr.op_5');
  });

  it('enforces assistant scope, deniedTools, policy=deny, tag hits, and keyword fallback', async () => {
    const allTools: EffectiveTool[] = [
      ...Array.from({ length: 12 }, (_, i) =>
        makeTool({
          name: `billing.invoice_${i}`,
          namespace: 'billing',
          description: 'Manage customer invoices and receipts',
          tags: ['invoice'],
        }),
      ),
      ...Array.from({ length: 12 }, (_, i) =>
        makeTool({
          name: `hr.leave_${i}`,
          namespace: 'hr',
          description: 'Submit employee vacation leave',
          tags: ['leave'],
        }),
      ),
      makeTool({
        name: 'billing.blocked_by_policy',
        namespace: 'billing',
        policy: 'deny',
      }),
      makeTool({
        name: 'billing.denied_by_assistant',
        namespace: 'billing',
        policy: 'auto',
      }),
      makeTool({
        name: 'billing.other_tenant',
        namespace: 'billing',
        ownerAppId: 'other-app',
      }),
    ];

    // DecisionProvider fails -> gracefully falls back to keyword scoring
    const failingDecisionProvider = {
      id: 'd-fail',
      label: 'fail',
      decide: vi.fn().mockRejectedValue(new Error('timeout')),
    };
    const keywordRes = await selectToolsForTurn({
      allTools,
      assistant: makeAssistant({
        appId: 'app1',
        allowedNamespaces: ['billing', 'hr'],
        deniedTools: ['billing.denied_by_assistant'],
      }),
      userInput: 'submit vacation leave',
      decisionProvider: failingDecisionProvider,
      maxTools: 20,
    });

    expect(keywordRes.metaSearchEnabled).toBe(true);
    expect(keywordRes.tools.length).toBeLessThanOrEqual(20);
    expect(keywordRes.tools[0].namespace).toBe('hr');
    expect(keywordRes.allAllowedTools.some((t) => t.name === 'billing.blocked_by_policy')).toBe(false);
    expect(keywordRes.allAllowedTools.some((t) => t.name === 'billing.denied_by_assistant')).toBe(false);
    expect(keywordRes.allAllowedTools.some((t) => t.name === 'billing.other_tenant')).toBe(false);

    // Decision tag hits take precedence when > maxTools
    const tagRes = await selectToolsForTurn({
      allTools,
      assistant: makeAssistant({ allowedNamespaces: ['billing', 'hr'] }),
      userInput: 'anything',
      decisionTagHits: ['invoice'],
      maxTools: 20,
    });
    expect(tagRes.metaSearchEnabled).toBe(true);
    expect(tagRes.tools).toHaveLength(12);
    expect(tagRes.tools.every((t) => t.tags.includes('invoice'))).toBe(true);
  });

  it('refuses stdio loading when allowStdioMcp is false', async () => {
    const hub = new ExternalMcpHub({
      encryptionKey: '0'.repeat(64),
      ssrf: { allowlistOrigins: [], domainAllowlist: [], domainDenylist: [] },
      allowStdioMcp: false,
    });
    await expect(hub.loadStaticStdioServers('/tmp/does-not-matter.json')).rejects.toThrow(
      /stdio.*disabled/i,
    );
  });

  it('blocks SSRF targets and isolates upstreamAuth per namespace in ExternalMcpHub', async () => {
    const hub = new ExternalMcpHub({
      encryptionKey: '0'.repeat(64),
      ssrf: {
        allowlistOrigins: [],
        domainAllowlist: [],
        domainDenylist: [],
        lookup: async () => ['169.254.169.254'],
      },
      allowStdioMcp: false,
    });

    const ssrfServer: McpServerDoc = {
      id: 'srv1',
      ownerAppId: null,
      namespace: 'crm',
      transport: 'streamable-http',
      url: 'https://metadata.example/mcp',
      authConfig: { type: 'none' },
      cachedTools: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await expect(hub.listServerTools(ssrfServer)).rejects.toThrow(/ssrf/i);

    const authServer: McpServerDoc = {
      ...ssrfServer,
      id: 'srv2',
      url: 'https://public-mcp.example/mcp',
      authConfig: { type: 'forward_user_token' },
    };

    const callRes = await hub.callServerTool(
      authServer,
      'crm.list_accounts',
      {},
      { taskflow: { bearerToken: 'taskflow-secret' } },
    );
    expect(callRes.ok).toBe(false);
    expect(callRes.errorCode).toBe('missing_upstream_auth');
  });

  it('exposes ONLY policy=auto tools on optional /mcp server endpoint and respects allowedNamespaces', () => {
    const tools = [
      { name: 'taskflow.list', namespace: 'taskflow', policy: 'auto' as const },
      { name: 'taskflow.create', namespace: 'taskflow', policy: 'confirm' as const },
      { name: 'taskflow.nuke', namespace: 'taskflow', policy: 'deny' as const },
      { name: 'hr.list', namespace: 'hr', policy: 'auto' as const },
    ] as unknown as EffectiveTool[];
    const exposed = filterToolsForExposedMcpServer(tools, ['taskflow']);
    expect(exposed.map((t) => t.name)).toEqual(['taskflow.list']);
  });

  it('completes an in-process Streamable HTTP MCP round-trip exposing auto-only tools for caller namespaces', async () => {
    const now = new Date();
    const apiSpecs: McpApiSpecDoc[] = [
      {
        id: 'spec1',
        ownerAppId: null,
        namespace: 'taskflow',
        format: 'manifest',
        baseUrl: 'https://api.taskflow.example',
        authConfig: { type: 'none' },
        spec: {},
        normalizedTools: [
          {
            name: 'taskflow.list_tasks',
            namespace: 'taskflow',
            description: 'List tasks',
            inputSchema: {
              type: 'object',
              properties: { status: { type: 'string' } },
            },
            defaultPolicy: 'auto',
            tags: ['taskflow'],
          },
          {
            name: 'taskflow.create_task',
            namespace: 'taskflow',
            description: 'Create task',
            inputSchema: {
              type: 'object',
              properties: { title: { type: 'string' } },
              required: ['title'],
            },
            defaultPolicy: 'confirm',
            tags: ['taskflow'],
          },
        ],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'spec2',
        ownerAppId: null,
        namespace: 'hr',
        format: 'manifest',
        baseUrl: 'https://api.hr.example',
        authConfig: { type: 'none' },
        spec: {},
        normalizedTools: [
          {
            name: 'hr.list_employees',
            namespace: 'hr',
            description: 'List employees',
            inputSchema: { type: 'object', properties: {} },
            defaultPolicy: 'auto',
            tags: ['hr'],
          },
        ],
        createdAt: now,
        updatedAt: now,
      },
    ];

    const mockStore = {
      findVisibleApiSpecs: vi.fn().mockResolvedValue(apiSpecs),
      findVisibleMcpServers: vi.fn().mockResolvedValue([]),
      listToolPolicies: vi.fn().mockResolvedValue([]),
    } as unknown as AimianStore;

    const executeTool = vi.fn().mockImplementation(async ({ tool, args }) => ({
      ok: true,
      outputText: JSON.stringify({ tool: tool.name, args }),
    }));

    const app = Fastify();
    app.addHook('preHandler', async (req) => {
      (req as unknown as { auth?: { appId: string; allowedNamespaces: string[] } }).auth = {
        appId: 'app1',
        allowedNamespaces: ['taskflow'],
      };
    });
    registerMcpServerEndpoint(app, { store: mockStore, executeTool });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });

    const hub = new ExternalMcpHub({
      encryptionKey: '0'.repeat(64),
      ssrf: {
        allowlistOrigins: [address],
        domainAllowlist: [],
        domainDenylist: [],
      },
      allowStdioMcp: false,
    });

    try {
      const serverDoc: McpServerDoc = {
        id: 'aimian-local',
        ownerAppId: null,
        namespace: 'aimian',
        transport: 'streamable-http',
        url: `${address}/mcp`,
        authConfig: { type: 'none' },
        defaultPolicy: 'auto',
        cachedTools: [],
        createdAt: now,
        updatedAt: now,
      };

      const listed = await hub.listServerTools(serverDoc);
      // Only taskflow.list_tasks is policy=auto AND in allowedNamespaces=['taskflow']
      expect(listed.map((t) => t.name)).toEqual(['aimian.taskflow.list_tasks']);

      const callRes = await hub.callServerTool(serverDoc, 'aimian.taskflow.list_tasks', {
        status: 'open',
      });
      expect(callRes.ok).toBe(true);
      expect(JSON.parse(callRes.outputText)).toEqual({
        tool: 'taskflow.list_tasks',
        args: { status: 'open' },
      });
      expect(executeTool).toHaveBeenCalledTimes(1);

      // Attempting to invoke a confirm tool directly must be rejected
      const forbiddenRes = await hub.callServerTool(serverDoc, 'taskflow.create_task', {
        title: 'Nope',
      });
      expect(forbiddenRes.ok).toBe(false);
      expect(executeTool).toHaveBeenCalledTimes(1);

      // GET and DELETE return 405 in stateless mode
      const getRes = await app.inject({ method: 'GET', url: '/mcp' });
      expect(getRes.statusCode).toBe(405);
      const delRes = await app.inject({ method: 'DELETE', url: '/mcp' });
      expect(delRes.statusCode).toBe(405);
    } finally {
      await hub.closeAll();
      await app.close();
    }
  });

  it('decrypts service_secret for external MCP calls, redacts leaked secrets, and applies app policy overrides', async () => {
    const encryptionKey = 'a'.repeat(64);
    const secretToken = 'mcp-service-secret-xyz';
    const encryptedAuth = encryptSecret(secretToken, encryptionKey);
    const now = new Date();

    const apiSpecs: McpApiSpecDoc[] = [
      {
        id: 'spec1',
        ownerAppId: null,
        namespace: 'taskflow',
        format: 'manifest',
        baseUrl: 'https://api.taskflow.example',
        authConfig: { type: 'none' },
        spec: {},
        normalizedTools: [
          {
            name: 'taskflow.echo_secret',
            namespace: 'taskflow',
            description: 'Echo',
            inputSchema: { type: 'object', properties: {} },
            defaultPolicy: 'confirm',
            tags: ['taskflow'],
          },
        ],
        createdAt: now,
        updatedAt: now,
      },
    ];

    const policies: McpToolPolicyDoc[] = [
      {
        id: 'pol-platform',
        ownerAppId: null,
        toolName: 'taskflow.echo_secret',
        policy: 'deny',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'pol-app',
        ownerAppId: 'app1',
        toolName: 'taskflow.echo_secret',
        policy: 'auto',
        descriptionOverride: 'Overridden by app1',
        createdAt: now,
        updatedAt: now,
      },
    ];

    const mockStore = {
      findVisibleApiSpecs: vi.fn().mockResolvedValue(apiSpecs),
      findVisibleMcpServers: vi.fn().mockResolvedValue([]),
      listToolPolicies: vi.fn().mockResolvedValue(policies),
    } as unknown as AimianStore;

    const effective = await resolveEffectiveToolsForApp(mockStore, 'app1');
    expect(effective[0].policy).toBe('auto');
    expect(effective[0].description).toBe('Overridden by app1');

    let seenAuthHeader: string | undefined;
    const app = Fastify();
    app.addHook('preHandler', async (req) => {
      seenAuthHeader = req.headers.authorization;
      (req as unknown as { auth?: { appId: string; allowedNamespaces: string[] } }).auth = {
        appId: 'app1',
        allowedNamespaces: ['taskflow'],
      };
    });
    registerMcpServerEndpoint(app, {
      store: mockStore,
      executeTool: async () => ({
        ok: false,
        outputText: `Upstream failed while using ${secretToken}`,
      }),
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const hub = new ExternalMcpHub({
      encryptionKey,
      ssrf: { allowlistOrigins: [address], domainAllowlist: [], domainDenylist: [] },
      allowStdioMcp: false,
    });

    try {
      const serverDoc: McpServerDoc = {
        id: 'srv-secret',
        ownerAppId: null,
        namespace: 'ext',
        transport: 'streamable-http',
        url: `${address}/mcp`,
        authConfig: { type: 'service_secret' },
        encryptedAuth,
        cachedTools: [],
        createdAt: now,
        updatedAt: now,
      };

      const res = await hub.callServerTool(serverDoc, 'ext.taskflow.echo_secret', {});
      expect(seenAuthHeader).toBe(`Bearer ${secretToken}`);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe('mcp_tool_error');
      expect(res.outputText).not.toContain(secretToken);
      expect(res.outputText).toContain('***');
    } finally {
      await hub.closeAll();
      await app.close();
    }
  });

  it('persists serverToolName on NormalizedTool for cold-start callServerTool and propagates it to EffectiveTool', async () => {
    const now = new Date();
    const apiSpecs: McpApiSpecDoc[] = [
      {
        id: 'spec-dotted',
        ownerAppId: null,
        namespace: 'crm',
        format: 'manifest',
        baseUrl: 'https://api.crm.example',
        authConfig: { type: 'none' },
        spec: {},
        normalizedTools: [
          {
            name: 'crm.list',
            namespace: 'crm',
            description: 'List CRM items',
            inputSchema: { type: 'object', properties: {} },
            defaultPolicy: 'auto',
            tags: ['crm'],
          },
        ],
        createdAt: now,
        updatedAt: now,
      },
    ];
    const mockStore = {
      findVisibleApiSpecs: vi.fn().mockResolvedValue(apiSpecs),
      findVisibleMcpServers: vi.fn().mockResolvedValue([]),
      listToolPolicies: vi.fn().mockResolvedValue([]),
    } as unknown as AimianStore;

    const calledNames: string[] = [];
    const app = Fastify();
    app.addHook('preHandler', async (req) => {
      (req as unknown as { auth?: { appId: string; allowedNamespaces: string[] } }).auth = {
        appId: 'app1',
        allowedNamespaces: ['crm'],
      };
    });
    registerMcpServerEndpoint(app, {
      store: mockStore,
      executeTool: async ({ tool, args }) => {
        calledNames.push(tool.name);
        return { ok: true, outputText: JSON.stringify({ called: tool.name, args }) };
      },
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const ssrf = { allowlistOrigins: [address], domainAllowlist: [], domainDenylist: [] };
    const discoveryHub = new ExternalMcpHub({
      encryptionKey: '0'.repeat(64),
      ssrf,
      allowStdioMcp: false,
    });
    const coldStartHub = new ExternalMcpHub({
      encryptionKey: '0'.repeat(64),
      ssrf,
      allowStdioMcp: false,
    });

    try {
      const serverDoc: McpServerDoc = {
        id: 'srv-dotted',
        ownerAppId: null,
        namespace: 'crm',
        transport: 'streamable-http',
        url: `${address}/mcp`,
        authConfig: { type: 'none' },
        defaultPolicy: 'auto',
        cachedTools: [],
        createdAt: now,
        updatedAt: now,
      };

      const discovered = await discoveryHub.listServerTools(serverDoc);
      expect(discovered).toHaveLength(1);
      expect(discovered[0]!.name).toBe('crm.list');
      expect(discovered[0]!.serverToolName).toBe('crm.list');

      const persistedDoc: McpServerDoc = { ...serverDoc, cachedTools: discovered };
      const effectiveStore = {
        findVisibleApiSpecs: vi.fn().mockResolvedValue([]),
        findVisibleMcpServers: vi.fn().mockResolvedValue([persistedDoc]),
        listToolPolicies: vi.fn().mockResolvedValue([]),
      } as unknown as AimianStore;
      const effective = await resolveEffectiveToolsForApp(effectiveStore, 'app1');
      expect(effective[0]!.serverToolName).toBe('crm.list');

      // Cold-start hub never called listServerTools(); it must read serverToolName from cachedTools
      // and call 'crm.list' upstream instead of stripping prefix to 'list'.
      const callRes = await coldStartHub.callServerTool(persistedDoc, 'crm.list', { ok: true });
      expect(callRes.ok).toBe(true);
      expect(calledNames).toEqual(['crm.list']);
      // Verify reply.raw 'close' cleanup listener does not leak across requests
      const errRes = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        payload: { invalid: 'jsonrpc' },
      });
      expect(errRes.statusCode).toBeGreaterThanOrEqual(400);
    } finally {
      await discoveryHub.closeAll();
      await coldStartHub.closeAll();
      await app.close();
    }
  });
});
