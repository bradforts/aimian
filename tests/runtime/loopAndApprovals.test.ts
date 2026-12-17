import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { MongoAimianStore } from '../../src/storage/mongoStore.js';
import type { ChatProvider, DecisionProvider } from '../../src/providers/types.js';
import type { EffectiveTool } from '../../src/mcp/types.js';
import type { MessageDoc, SessionDoc } from '../../src/storage/types.js';
import { loadSessionContext, maybeCompactSession } from '../../src/runtime/memory.js';
import { runAgentTurn } from '../../src/runtime/toolLoop.js';
import {
  ApprovalService,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../src/runtime/approvals.js';

function makeChatProvider(
  complete: ChatProvider['complete'],
): ChatProvider {
  return {
    id: 'p1',
    label: 'test',
    complete,
    stream: async function* () {},
  };
}

describe('Session Memory, ToolLoop & ApprovalService', () => {
  let mongod: MongoMemoryServer;
  let client: MongoClient;
  let store: MongoAimianStore;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    client = new MongoClient(mongod.getUri());
    await client.connect();
    store = new MongoAimianStore(client.db('aimian_rt_test'));
    await store.ensureIndexes();
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await mongod?.stop();
  });

  beforeEach(async () => {
    const db = client.db('aimian_rt_test');
    const collections = await db.collections();
    for (const col of collections) {
      await col.deleteMany({});
    }
  });

  it('executes auto tools first, pauses on confirm tool without storing upstreamAuth, validates editedArguments on confirm, and resumes cleanly', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'tc1', name: 'taskflow.list', arguments: {}, thoughtSignature: 'approval-sig' },
          {
            id: 'tc2',
            name: 'taskflow.create',
            arguments: { title: 'Old', dueDate: '2026-12-18' },
          },
        ],
      })
      .mockResolvedValueOnce({ content: 'สร้างงานเรียบร้อยแล้วครับ' });

    const executeTool = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, outputText: '[{"id":"t1"}]' })
      .mockResolvedValueOnce({ ok: true, outputText: '{"id":"t2","title":"New"}' });

    const tools: EffectiveTool[] = [
      {
        name: 'taskflow.list',
        namespace: 'taskflow',
        description: 'list',
        inputSchema: { type: 'object', properties: {} },
        policy: 'auto',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
      {
        name: 'taskflow.create',
        namespace: 'taskflow',
        description: 'create',
        inputSchema: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string' },
            dueDate: { type: 'string' },
          },
        },
        policy: 'confirm',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
    ];

    const paused = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses1',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(complete),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'เช็กแล้วสร้างงาน' }] }],
      tools,
      executeTool,
      upstreamAuth: { taskflow: { bearerToken: 'SECRET_USER_TOK' } },
    });

    expect(paused.status).toBe('awaiting_approval');
    expect(paused.newMessages).toEqual([]); // incomplete tool_calls round is NOT leaked in newMessages
    expect(executeTool).toHaveBeenCalledTimes(1); // auto ran, confirm paused
    expect(executeTool.mock.calls[0][2]).toEqual({
      taskflow: { bearerToken: 'SECRET_USER_TOK' },
    });

    const storedApproval = await store.getApproval(paused.approval!.id);
    expect(storedApproval).not.toBeNull();
    expect(JSON.stringify(storedApproval)).not.toContain('SECRET_USER_TOK');

    const approvalService = new ApprovalService(store);

    // Invalid editedArguments rejected by JSON Schema BEFORE claiming (status stays pending)
    await expect(
      approvalService.confirmApproval({
        approvalId: paused.approval!.id,
        appId: 'app1',
        externalUserId: 'u1',
        editedArguments: { dueDate: '2026-12-20' }, // missing required title
        resolveContext: async () => ({
          chatProvider: makeChatProvider(complete),
          tools,
          executeTool,
        }),
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof BadRequestError && /schema/i.test(err.message));

    expect((await store.getApproval(paused.approval!.id))?.status).toBe('pending');

    const resumed = await approvalService.confirmApproval({
      approvalId: paused.approval!.id,
      appId: 'app1',
      externalUserId: 'u1',
      editedArguments: { title: 'New', dueDate: '2026-12-20' },
      upstreamAuth: { taskflow: { bearerToken: 'FRESH_TOK' } },
      resolveContext: async () => ({
        chatProvider: makeChatProvider(complete),
        tools,
        executeTool,
      }),
    });

    expect(resumed.status).toBe('completed');
    expect(resumed.content).toContain('เรียบร้อย');
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(executeTool.mock.calls[1][1]).toEqual({ title: 'New', dueDate: '2026-12-20' });
    expect(executeTool.mock.calls[1][2]).toEqual({ taskflow: { bearerToken: 'FRESH_TOK' } });

    const finalApproval = await store.getApproval(paused.approval!.id);
    expect(finalApproval?.status).toBe('completed');
    expect(finalApproval?.editedArguments).toEqual({ title: 'New', dueDate: '2026-12-20' });
    expect(JSON.stringify(finalApproval)).not.toContain('FRESH_TOK');

    // newMessages must have paired assistant(toolCalls) + both tool results + final assistant
    expect(resumed.newMessages.map((m) => m.role)).toEqual([
      'assistant',
      'tool',
      'tool',
      'assistant',
    ]);
    expect(resumed.newMessages[0].toolCalls?.[0].thoughtSignature).toBe('approval-sig');
    expect(complete.mock.calls[1][0].messages.find((m: { role: string }) => m.role === 'assistant').toolCalls[0].thoughtSignature).toBe('approval-sig');
    expect(resumed.newMessages[1].toolCallId).toBe('tc1');
    expect(resumed.newMessages[2].toolCallId).toBe('tc2');
  });

  it('prevents concurrent double-confirm race with 409 ConflictError and executes tool once', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_race', name: 'taskflow.create', arguments: { title: 'Once' } }],
      })
      .mockResolvedValueOnce({ content: 'Created once' });

    let releaseExec!: () => void;
    const execGate = new Promise<void>((resolve) => {
      releaseExec = resolve;
    });
    const executeTool = vi.fn().mockImplementation(async () => {
      await execGate;
      return { ok: true, outputText: '{"id":"t_race"}' };
    });

    const tools: EffectiveTool[] = [
      {
        name: 'taskflow.create',
        namespace: 'taskflow',
        description: 'create',
        inputSchema: {
          type: 'object',
          required: ['title'],
          properties: { title: { type: 'string' } },
        },
        policy: 'confirm',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
    ];

    const paused = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses_race',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(complete),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Create' }] }],
      tools,
      executeTool,
    });

    const approvalService = new ApprovalService(store);
    const p1 = approvalService.confirmApproval({
      approvalId: paused.approval!.id,
      appId: 'app1',
      externalUserId: 'u1',
      resolveContext: async () => ({
        chatProvider: makeChatProvider(complete),
        tools,
        executeTool,
      }),
    });
    const p2 = approvalService.confirmApproval({
      approvalId: paused.approval!.id,
      appId: 'app1',
      externalUserId: 'u1',
      resolveContext: async () => ({
        chatProvider: makeChatProvider(complete),
        tools,
        executeTool,
      }),
    });

    // Release execution after both confirm attempts race for claimApproval
    setTimeout(() => releaseExec(), 30);

    const results = await Promise.allSettled([p1, p2]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
    expect(((rejected[0] as PromiseRejectedResult).reason as ConflictError).statusCode).toBe(409);
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it('handles mixed confirm + deny + auto in one turn, pausing sequentially across multiple confirm calls', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'tc_c1', name: 'taskflow.create', arguments: { title: 'A' } },
          { id: 'tc_d1', name: 'taskflow.nuke', arguments: {} },
          { id: 'tc_a1', name: 'taskflow.list', arguments: {} },
          { id: 'tc_c2', name: 'taskflow.delete', arguments: { id: '9' } },
        ],
      })
      .mockResolvedValueOnce({ content: 'All four calls resolved.' });

    const callOrder: string[] = [];
    const executeTool = vi.fn().mockImplementation(async (tool: EffectiveTool) => {
      callOrder.push(tool.name);
      return { ok: true, outputText: `ok:${tool.name}` };
    });

    const tools: EffectiveTool[] = [
      {
        name: 'taskflow.create',
        namespace: 'taskflow',
        description: 'create',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        policy: 'confirm',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
      {
        name: 'taskflow.nuke',
        namespace: 'taskflow',
        description: 'nuke',
        inputSchema: { type: 'object', properties: {} },
        policy: 'deny',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
      {
        name: 'taskflow.list',
        namespace: 'taskflow',
        description: 'list',
        inputSchema: { type: 'object', properties: {} },
        policy: 'auto',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
      {
        name: 'taskflow.delete',
        namespace: 'taskflow',
        description: 'delete',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        policy: 'confirm',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
    ];

    const paused1 = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses_multi',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(complete),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Do all' }] }],
      tools,
      executeTool,
    });

    expect(paused1.status).toBe('awaiting_approval');
    expect(paused1.approval!.toolName).toBe('taskflow.create');
    expect(paused1.approval!.loopSnapshot.toolCallId).toBe('tc_c1');
    expect(paused1.approval!.loopSnapshot.remainingToolCalls.map((c) => c.id)).toEqual(['tc_c2']);
    // Auto ran first even though confirm appeared first in toolCalls; deny never called executeTool
    expect(callOrder).toEqual(['taskflow.list']);
    // Snapshot contains deny & auto tool results before pausing
    const snapToolIds = paused1.approval!.loopSnapshot.messages
      .filter((m) => m.role === 'tool')
      .map((m) => m.toolCallId);
    expect(snapToolIds).toEqual(['tc_d1', 'tc_a1']);

    const approvalService = new ApprovalService(store);
    const paused2 = await approvalService.confirmApproval({
      approvalId: paused1.approval!.id,
      appId: 'app1',
      externalUserId: 'u1',
      resolveContext: async () => ({
        chatProvider: makeChatProvider(complete),
        tools,
        executeTool,
      }),
    });

    // Confirming tc_c1 executes tc_c1 and immediately pauses on tc_c2 without calling LLM yet
    expect(paused2.status).toBe('awaiting_approval');
    expect(paused2.approval!.toolName).toBe('taskflow.delete');
    expect(paused2.approval!.loopSnapshot.toolCallId).toBe('tc_c2');
    expect(paused2.approval!.loopSnapshot.remainingToolCalls).toEqual([]);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['taskflow.list', 'taskflow.create']);

    const done = await approvalService.confirmApproval({
      approvalId: paused2.approval!.id,
      appId: 'app1',
      externalUserId: 'u1',
      resolveContext: async () => ({
        chatProvider: makeChatProvider(complete),
        tools,
        executeTool,
      }),
    });

    expect(done.status).toBe('completed');
    expect(done.content).toBe('All four calls resolved.');
    expect(complete).toHaveBeenCalledTimes(2);
    expect(callOrder).toEqual(['taskflow.list', 'taskflow.create', 'taskflow.delete']);

    const secondCallMsgs = complete.mock.calls[1][0].messages;
    const toolResultIds = secondCallMsgs
      .filter((m: { role: string }) => m.role === 'tool')
      .map((m: { toolCallId: string }) => m.toolCallId);
    expect(toolResultIds).toEqual(['tc_d1', 'tc_a1', 'tc_c1', 'tc_c2']);
    expect(done.newMessages.map((m) => m.role)).toEqual([
      'assistant',
      'tool',
      'tool',
      'tool',
      'tool',
      'assistant',
    ]);
  });

  it('writeGuardrail vetoes ambiguous write intent without bypassing confirm, fails safe on provider error, and reject resumes LLM with synthetic tool_result', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc1', name: 'taskflow.delete', arguments: { id: '1' } }],
      })
      .mockResolvedValueOnce({ content: 'คุณแน่ใจไหมครับว่าจะลบงานนี้?' });

    const vetoDecision: DecisionProvider = {
      id: 'd1',
      label: 'd',
      decide: vi.fn().mockResolvedValue({
        provider: 'gemini-decision-2',
        model: 'gemini-decision-2',
        latencyMs: 10,
        answers: { confirm_write: { type: 'noul', noul: 0.2 } },
      }),
    };

    const tools: EffectiveTool[] = [
      {
        name: 'taskflow.delete',
        namespace: 'taskflow',
        description: 'del',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        policy: 'confirm',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
    ];

    const res = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses2',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(complete),
      decisionProvider: vetoDecision,
      writeGuardrail: {
        instructions: 'Did user explicitly request deletion?',
        minConfidence: 0.85,
      },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ถ้าลบงานนี้จะเป็นยังไง' }] }],
      tools,
      executeTool: vi.fn(),
    });

    expect(res.status).toBe('completed');
    expect(res.content).toContain('แน่ใจ');
    const vetoToolMsg = complete.mock.calls[1][0].messages.find(
      (m: { role: string }) => m.role === 'tool',
    );
    expect(JSON.parse(vetoToolMsg.content[0].text)).toEqual({
      status: 'blocked_by_guardrail',
      reason: 'intent_not_confirmed',
    });

    // High confidence NEVER bypasses confirm; Decision error fails safe by pausing for approval
    const passDecision: DecisionProvider = {
      id: 'd2',
      label: 'd2',
      decide: vi.fn().mockResolvedValue({
        provider: 'gemini-decision-2',
        model: 'gemini-decision-2',
        latencyMs: 5,
        answers: { confirm_write: { type: 'noul', noul: 0.99 } },
      }),
    };
    const brokenDecision: DecisionProvider = {
      id: 'd3',
      label: 'd3',
      decide: vi.fn().mockRejectedValue(new Error('Circuit breaker open')),
    };

    const stillPausedPass = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses2b',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(
        vi.fn().mockResolvedValueOnce({
          content: '',
          toolCalls: [{ id: 'tc_pass', name: 'taskflow.delete', arguments: { id: '3' } }],
        }),
      ),
      decisionProvider: passDecision,
      writeGuardrail: { instructions: 'Explicit?', minConfidence: 0.85 },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ลบงาน 3 เลย' }] }],
      tools,
      executeTool: vi.fn(),
    });
    expect(stillPausedPass.status).toBe('awaiting_approval');

    const stillPausedFailSafe = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses2c',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(
        vi.fn().mockResolvedValueOnce({
          content: '',
          toolCalls: [{ id: 'tc_err', name: 'taskflow.delete', arguments: { id: '4' } }],
        }),
      ),
      decisionProvider: brokenDecision,
      writeGuardrail: { instructions: 'Explicit?', minConfidence: 0.85 },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ลบงาน 4' }] }],
      tools,
      executeTool: vi.fn(),
    });
    expect(stillPausedFailSafe.status).toBe('awaiting_approval');

    // Reject path preserves paired tool_call / tool_result
    const completeReject = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_r1', name: 'taskflow.delete', arguments: { id: '2' } }],
      })
      .mockResolvedValueOnce({ content: 'รับทราบครับ ยกเลิกการลบแล้ว' });

    const paused2 = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses3',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(completeReject),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ลบงาน 2' }] }],
      tools,
      executeTool: vi.fn(),
    });

    const approvalService = new ApprovalService(store);
    const rejected = await approvalService.rejectApproval({
      approvalId: paused2.approval!.id,
      appId: 'app1',
      externalUserId: 'u1',
      reason: 'เปลี่ยนใจ',
      resolveContext: async () => ({
        chatProvider: makeChatProvider(completeReject),
        tools,
        executeTool: vi.fn(),
      }),
    });

    expect(rejected.status).toBe('completed');
    expect(rejected.content).toContain('ยกเลิก');
    const secondCallMsgs = completeReject.mock.calls[1][0].messages;
    const rejToolMsg = secondCallMsgs.find(
      (m: { role: string; toolCallId?: string }) => m.role === 'tool' && m.toolCallId === 'tc_r1',
    );
    expect(rejToolMsg).toBeDefined();
    expect(JSON.parse(rejToolMsg.content[0].text)).toEqual({
      status: 'rejected_by_user',
      reason: 'เปลี่ยนใจ',
    });
    expect((await store.getApproval(paused2.approval!.id))?.status).toBe('rejected');
    expect(rejected.newMessages.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant']);
  });

  it('enforces approval ownership (404), expiry (409), and marks approval failed if execution throws unexpectedly', async () => {
    let nowMs = 1_000_000;
    const tools: EffectiveTool[] = [
      {
        name: 'taskflow.create',
        namespace: 'taskflow',
        description: 'create',
        inputSchema: { type: 'object', properties: {} },
        policy: 'confirm',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
    ];

    const paused = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses_own',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(
        vi.fn().mockResolvedValueOnce({
          content: '',
          toolCalls: [{ id: 'tc_own', name: 'taskflow.create', arguments: {} }],
        }),
      ),
      tools,
      executeTool: vi.fn(),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      loopConfig: { approvalTtlMinutes: 10 },
      now: () => nowMs,
    });

    const svc = new ApprovalService(store, () => nowMs);

    // Cross-tenant / cross-user -> 404
    await expect(svc.getApproval(paused.approval!.id, 'app2', 'u1')).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(svc.getApproval(paused.approval!.id, 'app1', 'u2')).rejects.toBeInstanceOf(
      NotFoundError,
    );

    // Unexpected throw during executeTool marks approval 'failed' instead of leaving 'executing'
    await expect(
      svc.confirmApproval({
        approvalId: paused.approval!.id,
        appId: 'app1',
        externalUserId: 'u1',
        resolveContext: async () => ({
          chatProvider: makeChatProvider(vi.fn()),
          tools,
          executeTool: vi.fn().mockRejectedValue(new Error('unexpected boom')),
        }),
      }),
    ).rejects.toThrow('unexpected boom');

    expect((await store.getApproval(paused.approval!.id))?.status).toBe('failed');

    // Expiry check -> 409 ConflictError
    const pausedExp = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses_exp',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(
        vi.fn().mockResolvedValueOnce({
          content: '',
          toolCalls: [{ id: 'tc_exp', name: 'taskflow.create', arguments: {} }],
        }),
      ),
      tools,
      executeTool: vi.fn(),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      loopConfig: { approvalTtlMinutes: 5 },
      now: () => nowMs,
    });

    nowMs += 6 * 60_000;
    await expect(
      svc.confirmApproval({
        approvalId: pausedExp.approval!.id,
        appId: 'app1',
        externalUserId: 'u1',
        resolveContext: async () => ({
          chatProvider: makeChatProvider(vi.fn()),
          tools,
          executeTool: vi.fn(),
        }),
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('enforces maxRounds, maxToolChars, and reserveFinalMs deadline with final tool-free summary turn', async () => {
    const tools: EffectiveTool[] = [
      {
        name: 'taskflow.list',
        namespace: 'taskflow',
        description: 'list',
        inputSchema: { type: 'object', properties: {} },
        policy: 'auto',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
    ];

    // 1. maxRounds = 2
    const completeRounds = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'r1', name: 'taskflow.list', arguments: {} }],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'r2', name: 'taskflow.list', arguments: {} }],
      })
      .mockResolvedValueOnce({ content: 'Final summary after maxRounds' });

    const resRounds = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: null,
      externalUserId: 'u1',
      chatProvider: makeChatProvider(completeRounds),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'loop' }] }],
      tools,
      executeTool: vi.fn().mockResolvedValue({ ok: true, outputText: '[]' }),
      loopConfig: { maxRounds: 2 },
    });

    expect(resRounds.status).toBe('completed');
    expect(resRounds.content).toBe('Final summary after maxRounds');
    expect(completeRounds).toHaveBeenCalledTimes(3);
    expect(completeRounds.mock.calls[2][0].tools).toBeUndefined();

    // 2. maxToolChars = 25
    const completeChars = vi
      .fn()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'c1', name: 'taskflow.list', arguments: {} }],
      })
      .mockResolvedValueOnce({ content: 'Stopped on char budget' });

    const resChars = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: null,
      externalUserId: 'u1',
      chatProvider: makeChatProvider(completeChars),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'big' }] }],
      tools,
      executeTool: vi.fn().mockResolvedValue({ ok: true, outputText: 'x'.repeat(30) }),
      loopConfig: { maxToolChars: 25 },
    });

    expect(resChars.status).toBe('completed');
    expect(resChars.content).toBe('Stopped on char budget');
    expect(completeChars.mock.calls[1][0].tools).toBeUndefined();

    // 3. reserveFinalMs deadline reserve
    let clock = 0;
    const completeDeadline = vi
      .fn()
      .mockImplementationOnce(async () => {
        clock += 4_000; // remaining becomes 1000ms <= reserveFinalMs (2000ms)
        return {
          content: '',
          toolCalls: [{ id: 'd1', name: 'taskflow.list', arguments: {} }],
        };
      })
      .mockResolvedValueOnce({ content: 'Wrapped up before deadline' });

    const resDeadline = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: null,
      externalUserId: 'u1',
      chatProvider: makeChatProvider(completeDeadline),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hurry' }] }],
      tools,
      executeTool: vi.fn().mockResolvedValue({ ok: true, outputText: 'ok' }),
      loopConfig: { deadlineMs: 5_000, reserveFinalMs: 2_000 },
      now: () => clock,
    });

    expect(resDeadline.status).toBe('completed');
    expect(resDeadline.content).toBe('Wrapped up before deadline');
    expect(completeDeadline.mock.calls[1][0].tools).toBeUndefined();
  });

  it('loads session context with summary and rolling compaction compacts older messages cleanly', async () => {
    const baseTime = 1_700_000_000_000;
    const session: SessionDoc = await store.createSession({
      id: 'ses_mem',
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'u1',
      createdAt: new Date(baseTime),
      updatedAt: new Date(baseTime),
    });

    const docs: MessageDoc[] = [];
    for (let i = 0; i < 8; i += 1) {
      docs.push({
        id: `m_${i}`,
        appId: 'app1',
        sessionId: session.id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `Message ${i}` }],
        createdAt: new Date(baseTime + (i + 1) * 1_000),
      });
    }
    await store.createMessages(docs);

    // Below threshold -> no compaction
    const summaryChat = makeChatProvider(
      vi.fn().mockResolvedValue({ content: 'Summary of older messages' }),
    );
    const skipped = await maybeCompactSession(store, session, summaryChat, { threshold: 10 });
    expect(skipped.compacted).toBe(false);

    // Above threshold -> compacts older messages, leaves recent ones
    const compacted = await maybeCompactSession(store, session, summaryChat, {
      threshold: 5,
      keepRecentMessages: 3,
    });
    expect(compacted.compacted).toBe(true);
    expect(compacted.summarizedCount).toBe(5);

    const updatedSession = (await store.getSession(session.id))!;
    expect(updatedSession.summary).toBe('Summary of older messages');
    expect(updatedSession.compactedBeforeCreatedAt).toEqual(new Date(baseTime + 5_000));
    expect(updatedSession.metadata?.summarizedMessageCount).toBe(5);
    expect(typeof updatedSession.metadata?.summaryUpdatedAt).toBe('string');

    expect(await store.countMessages(session.id, { onlyUncompacted: true })).toBe(3);

    const loaded = await loadSessionContext(store, updatedSession, 20);
    expect(loaded[0].role).toBe('system');
    expect(loaded[0].content[0].text).toContain('Summary of older messages');
    expect(loaded.slice(1).map((m) => m.content[0].text)).toEqual([
      'Message 5',
      'Message 6',
      'Message 7',
    ]);

    // Also verify orphaned leading tool message is stripped if limit cuts mid-tool-turn
    const sesOrphan = await store.createSession({
      id: 'ses_orphan',
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'u1',
      createdAt: new Date(baseTime),
      updatedAt: new Date(baseTime),
    });
    await store.createMessages([
      {
        id: 'o_1',
        appId: 'app1',
        sessionId: sesOrphan.id,
        role: 'assistant',
        content: [],
        toolCalls: [{ id: 'tc_o', name: 'taskflow.list', arguments: {} }],
        createdAt: new Date(baseTime + 1_000),
      },
      {
        id: 'o_2',
        appId: 'app1',
        sessionId: sesOrphan.id,
        role: 'tool',
        toolCallId: 'tc_o',
        toolName: 'taskflow.list',
        content: [{ type: 'text', text: '[]' }],
        createdAt: new Date(baseTime + 2_000),
      },
      {
        id: 'o_3',
        appId: 'app1',
        sessionId: sesOrphan.id,
        role: 'assistant',
        content: [{ type: 'text', text: 'Done' }],
        createdAt: new Date(baseTime + 3_000),
      },
    ]);
    const sliced = await loadSessionContext(store, sesOrphan, 2);
    expect(sliced).toHaveLength(1);
    expect(sliced[0].role).toBe('assistant');
    expect(sliced[0].content[0].text).toBe('Done');
  });

  it('handles same-millisecond createdAt + tool boundaries cleanly and defers when all messages share one timestamp', async () => {
    const t0 = 1_700_000_000_000;
    const summaryChat = makeChatProvider(
      vi.fn().mockResolvedValue({ content: 'Compacted summary' }),
    );

    // Case 1: [user(900), user(1000), assistant(toolCalls, 1000), tool(1005), assistant(1010)]
    // keepRecentMessages=2 lands on tool(1005); backing up must skip tool AND the t=1000 tie
    // so assistant(toolCalls) and tool stay paired and uncompacted.
    const sesBack = await store.createSession({
      id: 'ses_tie_back',
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'u1',
      createdAt: new Date(t0),
      updatedAt: new Date(t0),
    });
    await store.createMessages([
      {
        id: 'tb_1',
        appId: 'app1',
        sessionId: sesBack.id,
        role: 'user',
        content: [{ type: 'text', text: 'Earlier turn' }],
        createdAt: new Date(t0 + 900),
      },
      {
        id: 'tb_2',
        appId: 'app1',
        sessionId: sesBack.id,
        role: 'user',
        content: [{ type: 'text', text: 'Run list' }],
        createdAt: new Date(t0 + 1000),
      },
      {
        id: 'tb_3',
        appId: 'app1',
        sessionId: sesBack.id,
        role: 'assistant',
        content: [],
        toolCalls: [{ id: 'tc_tb', name: 'taskflow.list', arguments: {} }],
        createdAt: new Date(t0 + 1000),
      },
      {
        id: 'tb_4',
        appId: 'app1',
        sessionId: sesBack.id,
        role: 'tool',
        toolCallId: 'tc_tb',
        toolName: 'taskflow.list',
        content: [{ type: 'text', text: '[]' }],
        createdAt: new Date(t0 + 1005),
      },
      {
        id: 'tb_5',
        appId: 'app1',
        sessionId: sesBack.id,
        role: 'assistant',
        content: [{ type: 'text', text: 'Listed' }],
        createdAt: new Date(t0 + 1010),
      },
    ]);

    const resBack = await maybeCompactSession(store, sesBack, summaryChat, {
      threshold: 3,
      keepRecentMessages: 2,
    });
    expect(resBack.compacted).toBe(true);
    expect(resBack.summarizedCount).toBe(1);
    const remainingBack = await store.listMessages(sesBack.id, { onlyUncompacted: true });
    expect(remainingBack.map((m) => m.id)).toEqual(['tb_2', 'tb_3', 'tb_4', 'tb_5']);

    // Case 2: No earlier non-tied message, so advancing skips tool(1005) and keeps assistant(1010)
    const sesAdv = await store.createSession({
      id: 'ses_tie_adv',
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'u1',
      createdAt: new Date(t0),
      updatedAt: new Date(t0),
    });
    await store.createMessages([
      {
        id: 'ta_1',
        appId: 'app1',
        sessionId: sesAdv.id,
        role: 'user',
        content: [{ type: 'text', text: 'Run list' }],
        createdAt: new Date(t0 + 1000),
      },
      {
        id: 'ta_2',
        appId: 'app1',
        sessionId: sesAdv.id,
        role: 'assistant',
        content: [],
        toolCalls: [{ id: 'tc_ta', name: 'taskflow.list', arguments: {} }],
        createdAt: new Date(t0 + 1000),
      },
      {
        id: 'ta_3',
        appId: 'app1',
        sessionId: sesAdv.id,
        role: 'tool',
        toolCallId: 'tc_ta',
        toolName: 'taskflow.list',
        content: [{ type: 'text', text: '[]' }],
        createdAt: new Date(t0 + 1005),
      },
      {
        id: 'ta_4',
        appId: 'app1',
        sessionId: sesAdv.id,
        role: 'assistant',
        content: [{ type: 'text', text: 'Done' }],
        createdAt: new Date(t0 + 1010),
      },
    ]);

    const resAdv = await maybeCompactSession(store, sesAdv, summaryChat, {
      threshold: 2,
      keepRecentMessages: 2,
    });
    expect(resAdv.compacted).toBe(true);
    expect(resAdv.summarizedCount).toBe(3);
    const remainingAdv = await store.listMessages(sesAdv.id, { onlyUncompacted: true });
    expect(remainingAdv.map((m) => m.id)).toEqual(['ta_4']);

    // Case 3: All messages share a single timestamp and keepRecentMessages > 0 -> defers compaction
    const sesAllTied = await store.createSession({
      id: 'ses_all_tied',
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'u1',
      createdAt: new Date(t0),
      updatedAt: new Date(t0),
    });
    await store.createMessages([
      {
        id: 'at_1',
        appId: 'app1',
        sessionId: sesAllTied.id,
        role: 'user',
        content: [{ type: 'text', text: '1' }],
        createdAt: new Date(t0 + 1000),
      },
      {
        id: 'at_2',
        appId: 'app1',
        sessionId: sesAllTied.id,
        role: 'assistant',
        content: [{ type: 'text', text: '2' }],
        createdAt: new Date(t0 + 1000),
      },
      {
        id: 'at_3',
        appId: 'app1',
        sessionId: sesAllTied.id,
        role: 'user',
        content: [{ type: 'text', text: '3' }],
        createdAt: new Date(t0 + 1000),
      },
      {
        id: 'at_4',
        appId: 'app1',
        sessionId: sesAllTied.id,
        role: 'assistant',
        content: [{ type: 'text', text: '4' }],
        createdAt: new Date(t0 + 1000),
      },
    ]);

    const resDefer = await maybeCompactSession(store, sesAllTied, summaryChat, {
      threshold: 2,
      keepRecentMessages: 2,
    });
    expect(resDefer.compacted).toBe(false);
    expect(resDefer.summarizedCount).toBe(0);
    expect(await store.countMessages(sesAllTied.id, { onlyUncompacted: true })).toBe(4);
  });

  it('redacts upstreamAuth secrets from rethrown errors when executeTool throws unexpectedly in confirmApproval', async () => {
    const tools: EffectiveTool[] = [
      {
        name: 'taskflow.create',
        namespace: 'taskflow',
        description: 'create',
        inputSchema: { type: 'object', properties: {} },
        policy: 'confirm',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
    ];

    const paused = await runAgentTurn({
      store,
      appId: 'app1',
      sessionId: 'ses_redact_err',
      externalUserId: 'u1',
      chatProvider: makeChatProvider(
        vi.fn().mockResolvedValueOnce({
          content: '',
          toolCalls: [{ id: 'tc_sec', name: 'taskflow.create', arguments: {} }],
        }),
      ),
      tools,
      executeTool: vi.fn(),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'create' }] }],
    });

    const svc = new ApprovalService(store);
    const leakedBearer = 'SUPER_SECRET_BEARER_TOKEN_123';
    const leakedHeader = 'SECRET_HDR_VALUE_999';

    let caught: Error | undefined;
    try {
      await svc.confirmApproval({
        approvalId: paused.approval!.id,
        appId: 'app1',
        externalUserId: 'u1',
        upstreamAuth: {
          taskflow: {
            bearerToken: leakedBearer,
            headers: { 'X-Custom': leakedHeader },
          },
        },
        resolveContext: async () => ({
          chatProvider: makeChatProvider(vi.fn()),
          tools,
          executeTool: vi
            .fn()
            .mockRejectedValue(
              new Error(`Upstream error with bearer=${leakedBearer} hdr=${leakedHeader}`),
            ),
        }),
      });
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught!.message).not.toContain(leakedBearer);
    expect(caught!.message).not.toContain(leakedHeader);
    expect(caught!.message).toContain('bearer=*** hdr=***');
    expect(caught!.stack ?? '').not.toContain(leakedBearer);
    expect(caught!.stack ?? '').not.toContain(leakedHeader);
    expect((await store.getApproval(paused.approval!.id))?.status).toBe('failed');
  });

  it('prevents Ajv $id schema collision across repeated confirmApproval calls and persists session summary before marking messages compacted', async () => {
    const schemaWithId = {
      $id: 'https://aimian.example/schemas/task_create.json',
      type: 'object',
      required: ['title'],
      properties: { title: { type: 'string' } },
    };
    const tools: EffectiveTool[] = [
      {
        name: 'taskflow.create',
        namespace: 'taskflow',
        description: 'create',
        inputSchema: schemaWithId,
        policy: 'confirm',
        tags: [],
        sourceType: 'api',
        sourceId: 's1',
        ownerAppId: null,
      },
    ];

    const approvalService = new ApprovalService(store);
    for (let i = 1; i <= 2; i += 1) {
      const complete = vi
        .fn()
        .mockResolvedValueOnce({
          content: '',
          toolCalls: [{ id: `tc_id_${i}`, name: 'taskflow.create', arguments: { title: `Init ${i}` } }],
        })
        .mockResolvedValueOnce({ content: `Done ${i}` });
      const executeTool = vi.fn().mockResolvedValueOnce({ ok: true, outputText: `{"ok":${i}}` });

      const paused = await runAgentTurn({
        store,
        appId: 'app1',
        sessionId: `ses_ajv_${i}`,
        externalUserId: 'u1',
        chatProvider: makeChatProvider(complete),
        tools,
        executeTool,
        messages: [{ role: 'user', content: [{ type: 'text', text: `create ${i}` }] }],
      });

      const resumed = await approvalService.confirmApproval({
        approvalId: paused.approval!.id,
        appId: 'app1',
        externalUserId: 'u1',
        editedArguments: { title: `Edited ${i}` },
        resolveContext: async () => ({
          chatProvider: makeChatProvider(complete),
          tools,
          executeTool,
        }),
      });
      expect(resumed.status).toBe('completed');
    }

    // maybeCompactSession must updateSession BEFORE markMessagesCompacted
    const baseTime = 1_700_000_000_000;
    const sesOrder = await store.createSession({
      id: 'ses_compact_order',
      appId: 'app1',
      assistantId: 'ast1',
      externalUserId: 'u1',
      createdAt: new Date(baseTime),
      updatedAt: new Date(baseTime),
    });
    await store.createMessages([
      {
        id: 'co_1',
        appId: 'app1',
        sessionId: sesOrder.id,
        role: 'user',
        content: [{ type: 'text', text: 'msg 1' }],
        createdAt: new Date(baseTime + 1_000),
      },
      {
        id: 'co_2',
        appId: 'app1',
        sessionId: sesOrder.id,
        role: 'assistant',
        content: [{ type: 'text', text: 'msg 2' }],
        createdAt: new Date(baseTime + 2_000),
      },
      {
        id: 'co_3',
        appId: 'app1',
        sessionId: sesOrder.id,
        role: 'user',
        content: [{ type: 'text', text: 'msg 3' }],
        createdAt: new Date(baseTime + 3_000),
      },
    ]);

    const callOrder: string[] = [];
    const spyStore = {
      countMessages: store.countMessages.bind(store),
      listMessages: store.listMessages.bind(store),
      getSession: store.getSession.bind(store),
      updateSession: vi.fn(async (...args: Parameters<typeof store.updateSession>) => {
        callOrder.push('updateSession');
        return store.updateSession(...args);
      }),
      markMessagesCompacted: vi.fn(async (...args: Parameters<typeof store.markMessagesCompacted>) => {
        callOrder.push('markMessagesCompacted');
        return store.markMessagesCompacted(...args);
      }),
    } as unknown as typeof store;

    const compactRes = await maybeCompactSession(
      spyStore,
      sesOrder,
      makeChatProvider(vi.fn().mockResolvedValue({ content: 'Updated summary' })),
      { threshold: 2, keepRecentMessages: 1 },
    );
    expect(compactRes.compacted).toBe(true);
    expect(callOrder).toEqual(['updateSession', 'markMessagesCompacted']);
  });
});
