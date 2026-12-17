import crypto from 'node:crypto';
import type {
  ChatMessage,
  ChatProvider,
  ChatRequest,
  ChatResponse,
  ChatUsage,
  DecisionProvider,
  ToolDefinition,
} from '../providers/types.js';
import type {
  AimianStore,
  ApprovalDoc,
  ApprovalLoopSnapshot,
  ApprovalSnapshotMessage,
  AssistantLoopConfig,
  StoredToolCall,
  ToolPolicy,
} from '../storage/types.js';
import type { EffectiveTool, ToolExecutionResult, UpstreamAuthMap } from '../mcp/types.js';
import { joinTextBlocks } from '../providers/chat/utils.js';
import { redactSecrets } from '../security/redact.js';

export const DEFAULT_MAX_ROUNDS = 10;
export const DEFAULT_DEADLINE_MS = 45_000;
export const DEFAULT_RESERVE_FINAL_MS = 8_000;
export const DEFAULT_MAX_TOOL_CHARS = 40_000;
export const DEFAULT_APPROVAL_TTL_MINUTES = 30;
const DEFAULT_MAX_TOKENS = 4_096;

/**
 * Base HTTP-aware error class used across Aimian runtime and API layers.
 */
export class AimianError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AimianError';
    this.statusCode = statusCode;
    this.code = code;
    if (details) {
      this.details = details;
      for (const [key, value] of Object.entries(details)) {
        if (
          key !== 'statusCode' &&
          key !== 'code' &&
          key !== 'message' &&
          key !== 'name' &&
          key !== 'details'
        ) {
          (this as unknown as Record<string, unknown>)[key] = value;
        }
      }
    }
  }
}

export class BadRequestError extends AimianError {
  constructor(message: string, code = 'bad_request', details?: Record<string, unknown>) {
    super(400, code, message, details);
    this.name = 'BadRequestError';
  }
}

export class NotFoundError extends AimianError {
  constructor(message: string, code = 'not_found', details?: Record<string, unknown>) {
    super(404, code, message, details);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends AimianError {
  constructor(message: string, code = 'conflict', details?: Record<string, unknown>) {
    super(409, code, message, details);
    this.name = 'ConflictError';
  }
}

export type ToolExecutor = (
  tool: EffectiveTool,
  args: Record<string, unknown>,
  upstreamAuth?: UpstreamAuthMap,
) => Promise<ToolExecutionResult>;

export interface WriteGuardrailConfig {
  instructions: string;
  minConfidence: number;
}

export interface ToolTrace {
  toolName: string;
  toolCallId: string;
  policy: ToolPolicy | 'unknown';
  status:
    | 'executed'
    | 'error'
    | 'denied'
    | 'blocked_by_guardrail'
    | 'awaiting_approval'
    | 'rejected'
    | 'skipped';
  ok?: boolean;
  errorCode?: string;
  latencyMs?: number;
}

export interface AgentTurnInput {
  store: AimianStore;
  appId: string;
  sessionId: string | null;
  assistantId?: string;
  externalUserId: string;
  chatProvider: ChatProvider;
  model?: string;
  messages: ChatMessage[];
  tools: EffectiveTool[];
  executeTool: ToolExecutor;
  upstreamAuth?: UpstreamAuthMap;
  decisionProvider?: DecisionProvider;
  writeGuardrail?: WriteGuardrailConfig;
  loopConfig?: AssistantLoopConfig;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  now?: () => number;
}

export interface ContinueFromSnapshotInput {
  store: AimianStore;
  appId: string;
  sessionId: string | null;
  assistantId?: string;
  externalUserId: string;
  approval: ApprovalDoc;
  toolResultContent: string;
  toolTrace?: ToolTrace;
  chatProvider: ChatProvider;
  model?: string;
  tools: EffectiveTool[];
  executeTool: ToolExecutor;
  upstreamAuth?: UpstreamAuthMap;
  decisionProvider?: DecisionProvider;
  writeGuardrail?: WriteGuardrailConfig;
  loopConfig?: AssistantLoopConfig;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  now?: () => number;
}

export interface AgentTurnResult {
  status: 'completed' | 'awaiting_approval';
  content?: string;
  model?: string;
  usage?: ChatUsage;
  approval?: ApprovalDoc;
  toolTraces: ToolTrace[];
  newMessages: ChatMessage[];
}

/**
 * Extracts all secret values from an `UpstreamAuthMap` for log/summary redaction.
 */
export function collectUpstreamSecrets(upstreamAuth?: UpstreamAuthMap): string[] {
  if (!upstreamAuth) return [];
  const secrets: string[] = [];
  for (const entry of Object.values(upstreamAuth)) {
    if (entry?.bearerToken) {
      secrets.push(entry.bearerToken);
    }
    if (entry?.headers) {
      for (const val of Object.values(entry.headers)) {
        if (typeof val === 'string' && val.length > 0) {
          secrets.push(val);
        }
      }
    }
  }
  return secrets;
}

/**
 * Serializes a `ToolExecutionResult` into tool-message text, ensuring upstream
 * secrets are redacted.
 */
export function formatToolResultText(
  result: ToolExecutionResult,
  secrets: string[] = [],
): string {
  const safeText = redactSecrets(result.outputText, secrets);
  if (result.ok) {
    return safeText;
  }
  return JSON.stringify({
    error: result.errorCode ?? 'tool_error',
    message: safeText,
    ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
  });
}

function toSnapshotMessage(msg: ChatMessage): ApprovalSnapshotMessage {
  return {
    role: msg.role,
    content: msg.content.map((b) => ({ type: b.type, text: b.text })),
    ...(msg.toolCalls
      ? {
          toolCalls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
            arguments: tc.arguments ?? {},
          })),
        }
      : {}),
    ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
  };
}

function fromSnapshotMessage(msg: ApprovalSnapshotMessage): ChatMessage {
  return {
    role: msg.role,
    content: msg.content.map((b) => ({ type: b.type, text: b.text })),
    ...(msg.toolCalls
      ? {
          toolCalls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
            arguments: tc.arguments ?? {},
          })),
        }
      : {}),
    ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
  };
}

function mergeUsage(acc: ChatUsage | undefined, next: ChatUsage | undefined): ChatUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  const promptTokens =
    acc.promptTokens !== undefined || next.promptTokens !== undefined
      ? (acc.promptTokens ?? 0) + (next.promptTokens ?? 0)
      : undefined;
  const completionTokens =
    acc.completionTokens !== undefined || next.completionTokens !== undefined
      ? (acc.completionTokens ?? 0) + (next.completionTokens ?? 0)
      : undefined;
  const totalTokens =
    acc.totalTokens !== undefined || next.totalTokens !== undefined
      ? (acc.totalTokens ?? 0) + (next.totalTokens ?? 0)
      : undefined;

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function findLatestUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === 'user') {
      return joinTextBlocks(messages[i]!.content).trim();
    }
  }
  return '';
}

function buildApprovalSummary(
  tool: EffectiveTool,
  args: Record<string, unknown>,
  secrets: string[],
): string {
  const argsJson = redactSecrets(JSON.stringify(args ?? {}), secrets);
  const raw = `${tool.name} (${tool.description || tool.name}): ${argsJson}`;
  return raw.length > 500 ? `${raw.slice(0, 497)}...` : raw;
}

function findPausedAssistantIndex(messages: ChatMessage[], toolCallId: string): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === 'assistant' && msg.toolCalls?.some((tc) => tc.id === toolCallId)) {
      return i;
    }
  }
  return -1;
}

async function shouldVetoByWriteGuardrail(
  messages: ChatMessage[],
  tc: StoredToolCall,
  decisionProvider: DecisionProvider | undefined,
  writeGuardrail: WriteGuardrailConfig | undefined,
): Promise<boolean> {
  if (!decisionProvider || !writeGuardrail) {
    return false;
  }

  const userText = findLatestUserText(messages);
  const input = [
    `User message: ${userText}`,
    `Proposed write tool: ${tc.name}`,
    `Arguments: ${JSON.stringify(tc.arguments ?? {})}`,
  ].join('\n');

  try {
    const result = await decisionProvider.decide({
      input,
      questions: {
        confirm_write: {
          type: 'noul',
          instructions: writeGuardrail.instructions,
        },
      },
    });
    const answer = result.answers.confirm_write;
    if (answer?.type === 'noul' && typeof answer.noul === 'number') {
      return answer.noul < writeGuardrail.minConfidence;
    }
    // Fail safe: never bypass confirm when answer is missing or malformed
    return false;
  } catch {
    // Fail safe (e.g. circuit open or timeout): still pause for explicit user approval
    return false;
  }
}

interface LoopRunParams {
  store: AimianStore;
  appId: string;
  sessionId: string | null;
  assistantId?: string;
  externalUserId: string;
  chatProvider: ChatProvider;
  model?: string;
  tools: EffectiveTool[];
  executeTool: ToolExecutor;
  upstreamAuth?: UpstreamAuthMap;
  decisionProvider?: DecisionProvider;
  writeGuardrail?: WriteGuardrailConfig;
  loopConfig?: AssistantLoopConfig;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  now: () => number;
  messages: ChatMessage[];
  deltaStartIdx: number;
  committedIdx: number;
  startRound: number;
  usedToolChars: number;
  initialTraces: ToolTrace[];
  initialPendingConfirmCalls?: StoredToolCall[];
}

async function runBoundedLoop(params: LoopRunParams): Promise<AgentTurnResult> {
  const {
    store,
    appId,
    sessionId,
    externalUserId,
    chatProvider,
    tools,
    executeTool,
    upstreamAuth,
    decisionProvider,
    writeGuardrail,
    loopConfig,
    now,
    messages,
    deltaStartIdx,
  } = params;

  const maxRounds = Math.max(1, loopConfig?.maxRounds ?? DEFAULT_MAX_ROUNDS);
  const deadlineMs = Math.max(1, loopConfig?.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const reserveFinalMs = Math.max(0, loopConfig?.reserveFinalMs ?? DEFAULT_RESERVE_FINAL_MS);
  const maxToolChars = Math.max(1, loopConfig?.maxToolChars ?? DEFAULT_MAX_TOOL_CHARS);
  const approvalTtlMinutes = Math.max(
    1,
    loopConfig?.approvalTtlMinutes ?? DEFAULT_APPROVAL_TTL_MINUTES,
  );
  const maxTokens = params.maxTokens ?? DEFAULT_MAX_TOKENS;

  const secrets = collectUpstreamSecrets(upstreamAuth);
  const toolMap = new Map<string, EffectiveTool>();
  const llmToolDefs: ToolDefinition[] = [];
  for (const tool of tools) {
    toolMap.set(tool.name, tool);
    if (tool.policy !== 'deny') {
      llmToolDefs.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
    }
  }

  const startMs = now();
  const deadlineAt = startMs + deadlineMs;

  let committedIdx = params.committedIdx;
  let usedToolChars = params.usedToolChars;
  let lastModel = params.model;
  let aggregatedUsage: ChatUsage | undefined;
  const toolTraces: ToolTrace[] = [...params.initialTraces];

  const pushToolMessage = (toolCallId: string, toolName: string, text: string): void => {
    messages.push({
      role: 'tool',
      toolCallId,
      toolName,
      content: [{ type: 'text', text }],
    });
    usedToolChars += text.length;
  };

  const executeAutoOrImmediate = async (
    tc: StoredToolCall,
    tool: EffectiveTool | undefined,
  ): Promise<void> => {
    if (!tool) {
      const errText = JSON.stringify({
        status: 'error',
        error: 'unknown_tool',
        toolName: tc.name,
      });
      pushToolMessage(tc.id, tc.name, errText);
      toolTraces.push({
        toolName: tc.name,
        toolCallId: tc.id,
        policy: 'unknown',
        status: 'error',
        ok: false,
        errorCode: 'unknown_tool',
      });
      return;
    }

    if (tool.policy === 'deny') {
      const denyText = JSON.stringify({
        status: 'denied',
        error: 'tool_denied_by_policy',
        toolName: tc.name,
      });
      pushToolMessage(tc.id, tc.name, denyText);
      toolTraces.push({
        toolName: tc.name,
        toolCallId: tc.id,
        policy: 'deny',
        status: 'denied',
        ok: false,
        errorCode: 'tool_denied_by_policy',
      });
      return;
    }

    if (usedToolChars >= maxToolChars) {
      const skipText = JSON.stringify({
        status: 'skipped',
        reason: 'tool_char_budget_exceeded',
      });
      pushToolMessage(tc.id, tc.name, skipText);
      toolTraces.push({
        toolName: tc.name,
        toolCallId: tc.id,
        policy: tool.policy,
        status: 'skipped',
        ok: false,
        errorCode: 'tool_char_budget_exceeded',
      });
      return;
    }

    const execStart = now();
    let result: ToolExecutionResult;
    try {
      result = await executeTool(tool, tc.arguments ?? {}, upstreamAuth);
    } catch (err) {
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
      result = {
        ok: false,
        errorCode: 'tool_execution_error',
        outputText: safeErr,
      };
    }
    const latencyMs = Math.max(0, now() - execStart);
    const serialized = formatToolResultText(result, secrets);
    pushToolMessage(tc.id, tc.name, serialized);

    toolTraces.push({
      toolName: tc.name,
      toolCallId: tc.id,
      policy: tool.policy,
      status: result.ok ? 'executed' : 'error',
      ok: result.ok,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      latencyMs,
    });
  };

  const processConfirmQueue = async (
    confirmQueue: StoredToolCall[],
    round: number,
  ): Promise<AgentTurnResult | null> => {
    for (let i = 0; i < confirmQueue.length; i += 1) {
      const tc = confirmQueue[i]!;
      const tool = toolMap.get(tc.name);

      if (usedToolChars >= maxToolChars) {
        const skipText = JSON.stringify({
          status: 'skipped',
          reason: 'tool_char_budget_exceeded',
        });
        pushToolMessage(tc.id, tc.name, skipText);
        toolTraces.push({
          toolName: tc.name,
          toolCallId: tc.id,
          policy: tool?.policy ?? 'unknown',
          status: 'skipped',
          ok: false,
          errorCode: 'tool_char_budget_exceeded',
        });
        continue;
      }

      if (!tool || tool.policy === 'deny' || tool.policy === 'auto') {
        await executeAutoOrImmediate(tc, tool);
        continue;
      }

      // Check optional writeGuardrail before pausing for approval (veto-only, never bypasses confirm)
      const vetoed = await shouldVetoByWriteGuardrail(
        messages,
        tc,
        decisionProvider,
        writeGuardrail,
      );
      if (vetoed) {
        const vetoText = JSON.stringify({
          status: 'blocked_by_guardrail',
          reason: 'intent_not_confirmed',
        });
        pushToolMessage(tc.id, tc.name, vetoText);
        toolTraces.push({
          toolName: tc.name,
          toolCallId: tc.id,
          policy: 'confirm',
          status: 'blocked_by_guardrail',
          ok: false,
          errorCode: 'intent_not_confirmed',
        });
        continue;
      }

      const remaining = confirmQueue.slice(i + 1);
      const nowMs = now();
      const snapshot: ApprovalLoopSnapshot = {
        messages: messages.map(toSnapshotMessage),
        remainingToolCalls: remaining.map((c) => ({
          id: c.id,
          name: c.name,
          ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
          arguments: c.arguments ?? {},
        })),
        round,
        usedToolChars,
        toolCallId: tc.id,
      };

      const approvalDoc: ApprovalDoc = {
        id: `apr_${crypto.randomUUID()}`,
        appId,
        sessionId,
        ...(params.assistantId !== undefined ? { assistantId: params.assistantId } : {}),
        externalUserId,
        status: 'pending',
        toolName: tc.name,
        arguments: tc.arguments ?? {},
        summary: buildApprovalSummary(tool, tc.arguments ?? {}, secrets),
        loopSnapshot: snapshot,
        expiresAt: new Date(nowMs + approvalTtlMinutes * 60_000),
        createdAt: new Date(nowMs),
      };

      const savedApproval = await store.createApproval(approvalDoc);
      toolTraces.push({
        toolName: tc.name,
        toolCallId: tc.id,
        policy: 'confirm',
        status: 'awaiting_approval',
      });

      return {
        status: 'awaiting_approval',
        approval: savedApproval,
        toolTraces,
        newMessages: messages.slice(deltaStartIdx, committedIdx),
        ...(lastModel ? { model: lastModel } : {}),
        ...(aggregatedUsage ? { usage: aggregatedUsage } : {}),
      };
    }

    committedIdx = messages.length;
    return null;
  };

  // If resuming from a paused approval that had remaining confirm tool calls in the same turn,
  // process them sequentially before invoking the LLM again.
  if (params.initialPendingConfirmCalls && params.initialPendingConfirmCalls.length > 0) {
    const pausedAgain = await processConfirmQueue(
      params.initialPendingConfirmCalls,
      Math.max(0, params.startRound - 1),
    );
    if (pausedAgain) {
      return pausedAgain;
    }
  } else {
    committedIdx = messages.length;
  }

  const buildChatRequest = (withTools: boolean, timeoutMs: number): ChatRequest => ({
    ...(params.model ? { model: params.model } : {}),
    messages,
    ...(withTools && llmToolDefs.length > 0 ? { tools: llmToolDefs } : {}),
    ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
    ...(params.jsonMode !== undefined ? { jsonMode: params.jsonMode } : {}),
    maxTokens,
    timeoutMs: Math.max(50, timeoutMs),
  });

  for (let round = params.startRound; round < maxRounds; round += 1) {
    const remainingMs = deadlineAt - now();
    if (remainingMs <= reserveFinalMs || usedToolChars >= maxToolChars) {
      break;
    }

    const callTimeoutMs = Math.max(50, remainingMs - reserveFinalMs);
    const response: ChatResponse = await chatProvider.complete(
      buildChatRequest(true, callTimeoutMs),
    );
    if (response.model) lastModel = response.model;
    aggregatedUsage = mergeUsage(aggregatedUsage, response.usage);

    const rawCalls = response.toolCalls ?? [];
    if (rawCalls.length === 0) {
      messages.push({
        role: 'assistant',
        content: [{ type: 'text', text: response.content }],
      });
      committedIdx = messages.length;
      return {
        status: 'completed',
        content: response.content,
        toolTraces,
        newMessages: messages.slice(deltaStartIdx, committedIdx),
        ...(lastModel ? { model: lastModel } : {}),
        ...(aggregatedUsage ? { usage: aggregatedUsage } : {}),
      };
    }

    const normalizedCalls: StoredToolCall[] = rawCalls.map((tc, idx) => ({
      id: tc.id || `tc_${round}_${idx}`,
      name: tc.name,
      ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
      arguments: tc.arguments ?? {},
    }));

    messages.push({
      role: 'assistant',
      content: response.content ? [{ type: 'text', text: response.content }] : [],
      toolCalls: normalizedCalls,
    });

    const immediateCalls: StoredToolCall[] = [];
    const confirmCalls: StoredToolCall[] = [];
    for (const tc of normalizedCalls) {
      const tool = toolMap.get(tc.name);
      if (tool?.policy === 'confirm') {
        confirmCalls.push(tc);
      } else {
        immediateCalls.push(tc);
      }
    }

    // Run all deny/unknown and auto tools FIRST before pausing on any confirm tool
    for (const tc of immediateCalls) {
      await executeAutoOrImmediate(tc, toolMap.get(tc.name));
    }

    const pausedResult = await processConfirmQueue(confirmCalls, round);
    if (pausedResult) {
      return pausedResult;
    }
  }

  // Budget exhausted (maxRounds, maxToolChars, or deadline reserve): make one final
  // tool-free completion so the model summarizes gracefully without emitting new tool calls.
  const finalRemainingMs = deadlineAt - now();
  const finalTimeoutMs = Math.max(
    50,
    Math.min(finalRemainingMs > 0 ? finalRemainingMs : reserveFinalMs || 5_000, deadlineMs),
  );
  const finalResp = await chatProvider.complete(buildChatRequest(false, finalTimeoutMs));
  if (finalResp.model) lastModel = finalResp.model;
  aggregatedUsage = mergeUsage(aggregatedUsage, finalResp.usage);

  const finalText =
    finalResp.content ||
    'Reached tool execution budget; please review the progress above or ask a follow-up question.';

  messages.push({
    role: 'assistant',
    content: [{ type: 'text', text: finalText }],
  });
  committedIdx = messages.length;

  return {
    status: 'completed',
    content: finalText,
    toolTraces,
    newMessages: messages.slice(deltaStartIdx, committedIdx),
    ...(lastModel ? { model: lastModel } : {}),
    ...(aggregatedUsage ? { usage: aggregatedUsage } : {}),
  };
}

/**
 * Executes a bounded tool-calling agent turn, enforcing round, deadline, and tool-char
 * caps, running `deny`/`auto` tools before pausing sequentially on `confirm` tools
 * (with optional `writeGuardrail` intent checks), and never storing `upstreamAuth`.
 */
export async function runAgentTurn(opts: AgentTurnInput): Promise<AgentTurnResult> {
  const messages: ChatMessage[] = opts.messages.map((m) => ({
    ...m,
    content: m.content.map((b) => ({ ...b })),
    ...(m.toolCalls ? { toolCalls: m.toolCalls.map((tc) => ({ ...tc })) } : {}),
  }));

  return runBoundedLoop({
    store: opts.store,
    appId: opts.appId,
    sessionId: opts.sessionId,
    assistantId: opts.assistantId,
    externalUserId: opts.externalUserId,
    chatProvider: opts.chatProvider,
    model: opts.model,
    tools: opts.tools,
    executeTool: opts.executeTool,
    upstreamAuth: opts.upstreamAuth,
    decisionProvider: opts.decisionProvider,
    writeGuardrail: opts.writeGuardrail,
    loopConfig: opts.loopConfig,
    maxTokens: opts.maxTokens,
    temperature: opts.temperature,
    jsonMode: opts.jsonMode,
    now: opts.now ?? (() => Date.now()),
    messages,
    deltaStartIdx: messages.length,
    committedIdx: messages.length,
    startRound: 0,
    usedToolChars: 0,
    initialTraces: [],
  });
}

/**
 * Resumes a paused tool loop from a persisted `ApprovalDoc.loopSnapshot` after an
 * approval is confirmed or rejected, processing any remaining `confirm` calls in the
 * same turn sequentially and preserving paired `tool_call`/`tool_result` history.
 */
export async function continueFromSnapshot(
  opts: ContinueFromSnapshotInput,
): Promise<AgentTurnResult> {
  const { approval } = opts;
  const snapshot = approval.loopSnapshot;
  const messages = snapshot.messages.map(fromSnapshotMessage);
  const pausedIdx = findPausedAssistantIndex(messages, snapshot.toolCallId);
  const deltaStartIdx = pausedIdx >= 0 ? pausedIdx : messages.length;

  messages.push({
    role: 'tool',
    toolCallId: snapshot.toolCallId,
    toolName: approval.toolName,
    content: [{ type: 'text', text: opts.toolResultContent }],
  });

  const usedToolChars = snapshot.usedToolChars + opts.toolResultContent.length;

  return runBoundedLoop({
    store: opts.store,
    appId: opts.appId,
    sessionId: opts.sessionId,
    assistantId: opts.assistantId ?? approval.assistantId,
    externalUserId: opts.externalUserId,
    chatProvider: opts.chatProvider,
    model: opts.model,
    tools: opts.tools,
    executeTool: opts.executeTool,
    upstreamAuth: opts.upstreamAuth,
    decisionProvider: opts.decisionProvider,
    writeGuardrail: opts.writeGuardrail,
    loopConfig: opts.loopConfig,
    maxTokens: opts.maxTokens,
    temperature: opts.temperature,
    jsonMode: opts.jsonMode,
    now: opts.now ?? (() => Date.now()),
    messages,
    deltaStartIdx,
    committedIdx: deltaStartIdx,
    startRound: snapshot.round + 1,
    usedToolChars,
    initialTraces: opts.toolTrace ? [opts.toolTrace] : [],
    initialPendingConfirmCalls: snapshot.remainingToolCalls,
  });
}
