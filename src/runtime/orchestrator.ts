import { activeSkills, linkedSkills, skillPrompt } from './skills.js';
import crypto from 'node:crypto';
import type {
  AimianStore,
  ApprovalDoc,
  AssistantDecisionPolicy,
  AssistantDoc,
  AuditLogDoc,
  ContentBlock,
  McpApiSpecDoc,
  McpServerDoc,
  MessageDoc,
  NormalizedTool,
  ProviderDoc,
  ProviderRole,
  SessionDoc,
} from '../storage/types.js';
import type {
  ChatMessage,
  ChatProvider,
  ChatUsage,
  DecisionProvider,
  DecisionQuestion,
  DecisionRequest,
  DecisionResult,
} from '../providers/types.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { createLlmDecisionFallbackProvider } from '../providers/decision/llmFallback.js';
import { joinTextBlocks } from '../providers/chat/utils.js';
import type { EffectiveTool, ToolExecutionResult, UpstreamAuthMap } from '../mcp/types.js';
import { executeHttpTool } from '../mcp/executor.js';
import type { ExternalMcpHub } from '../mcp/clients.js';
import {
  AIMIAN_SEARCH_TOOLS_NAME,
  createSearchToolsMetaTool,
  filterAllowedTools,
  resolveEffectiveToolsForApp,
  selectToolsForTurn,
} from '../mcp/router.js';
import type { McpServerExecuteToolInput } from '../mcp/serverEndpoint.js';
import { decryptSecret } from '../security/crypto.js';
import { redactSecrets, redactUnknown } from '../security/redact.js';
import type { SsrfOptions } from '../security/ssrf.js';
import { loadSessionContext, maybeCompactSession } from './memory.js';
import {
  AimianError,
  BadRequestError,
  ConflictError,
  NotFoundError,
  collectUpstreamSecrets,
  runAgentTurn,
  type AgentTurnResult,
  type ToolExecutor,
  type ToolTrace,
} from './toolLoop.js';
import {
  ApprovalService,
  type ApprovalExecutionContext,
  type GetApprovalInput,
} from './approvals.js';

export type MessageInput = string | ContentBlock[];

export type FlexibleChatMessage = Omit<ChatMessage, 'content'> & {
  content: MessageInput;
};

export interface AgentOrchestratorOptions {
  store: AimianStore;
  registry: ProviderRegistry;
  mcpHub: ExternalMcpHub;
  ssrf: SsrfOptions;
  encryptionKey: string;
  now?: () => number;
  fetchFn?: typeof fetch;
  maxToolsPerTurn?: number;
}

export interface SendSessionMessageInput {
  appId: string;
  sessionId: string;
  externalUserId?: string;
  message: MessageInput;
  context?: string | Record<string, unknown>;
  upstreamAuth?: UpstreamAuthMap;
  modelOverride?: string;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
}

export interface RunStatelessInput {
  appId: string;
  assistantId: string;
  externalUserId?: string;
  input?: MessageInput;
  messages?: FlexibleChatMessage[];
  context?: string | Record<string, unknown>;
  upstreamAuth?: UpstreamAuthMap;
  modelOverride?: string;
  responseFormat?: 'text' | 'json' | { type: 'text' | 'json_object' };
  jsonMode?: boolean;
  maxTokens?: number;
  temperature?: number;
}

export interface OrchestratorConfirmApprovalInput {
  approvalId: string;
  appId: string;
  externalUserId: string;
  editedArguments?: Record<string, unknown>;
  upstreamAuth?: UpstreamAuthMap;
  assistantId?: string;
  modelOverride?: string;
}

export interface OrchestratorRejectApprovalInput {
  approvalId: string;
  appId: string;
  externalUserId: string;
  reason?: string;
  upstreamAuth?: UpstreamAuthMap;
  assistantId?: string;
  modelOverride?: string;
}

export interface RunDecisionInput {
  appId: string;
  providerId?: string;
  input: string;
  questions: Record<string, DecisionQuestion>;
  timeoutMs?: number;
  externalUserId?: string;
}

export interface OrchestratorResult {
  status: 'completed' | 'awaiting_approval';
  sessionId?: string | null;
  message?: {
    role: 'assistant';
    content: ContentBlock[];
  };
  content?: string;
  model?: string;
  usage?: ChatUsage;
  approval?: ApprovalDoc;
  toolTraces: ToolTrace[];
  newMessages: ChatMessage[];
  skippedByDecision?: boolean;
  decisionDegraded?: boolean;
  decisionResult?: DecisionResult;
}

interface DecisionProviderBundle {
  doc: ProviderDoc;
  provider: DecisionProvider;
}

interface PreGateOutcome {
  decisionResult?: DecisionResult;
  degraded: boolean;
  skipped: boolean;
  skipText: string;
  persistSkipped: boolean;
  tagHits: string[];
  hintPrompt?: string;
}

interface LoadedToolCatalog {
  effectiveTools: EffectiveTool[];
  apiSpecMap: Map<string, McpApiSpecDoc>;
  mcpServerMap: Map<string, McpServerDoc>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProviderVisibleToApp(doc: ProviderDoc, appId: string | null): boolean {
  if (doc.ownerAppId === null || doc.ownerAppId === undefined) {
    return true;
  }
  return appId !== null && doc.ownerAppId === appId;
}

function normalizeContentBlocks(input: MessageInput): ContentBlock[] {
  if (typeof input === 'string') {
    return [{ type: 'text', text: input }];
  }
  if (!Array.isArray(input)) {
    throw new BadRequestError('Message content must be a string or array of text blocks', 'invalid_input');
  }
  return input.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') {
      throw new BadRequestError('Message content blocks must have type "text" and string text', 'invalid_input');
    }
    return { type: 'text', text: block.text };
  });
}

function formatContextText(context: string | Record<string, unknown> | undefined): string | undefined {
  if (context === undefined) return undefined;
  if (typeof context === 'string') {
    const trimmed = context.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return JSON.stringify(context);
}

function extractDecisionQuestions(raw: Record<string, unknown> | undefined): Record<string, DecisionQuestion> {
  if (!raw || !isPlainObject(raw)) return {};
  const questions: Record<string, DecisionQuestion> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isPlainObject(value)) continue;
    if (value.type === 'noul' && typeof value.instructions === 'string') {
      questions[key] = { type: 'noul', instructions: value.instructions };
    } else if (
      value.type === 'choice' &&
      typeof value.instructions === 'string' &&
      isPlainObject(value.criteria)
    ) {
      questions[key] = {
        type: 'choice',
        instructions: value.instructions,
        criteria: value.criteria as Record<string, string>,
      };
    }
  }
  return questions;
}

function matchesSkipRule(
  result: DecisionResult,
  skipRule: NonNullable<AssistantDoc['decisionPolicy']>['skipRule'],
): boolean {
  if (!skipRule) return false;
  const answer = result.answers[skipRule.questionKey];
  if (!answer) return false;

  if (answer.type === 'noul') {
    const threshold = skipRule.threshold ?? 0.95;
    return answer.noul >= threshold;
  }
  if (answer.type === 'choice' && skipRule.expectedChoice !== undefined) {
    if (answer.choice !== skipRule.expectedChoice) return false;
    return skipRule.threshold === undefined || answer.confidence >= skipRule.threshold;
  }
  return false;
}

function extractDecisionTagHits(
  result: DecisionResult,
  tagMap?: Record<string, Record<string, string[]>>,
): string[] {
  if (!tagMap) return [];
  const tags = new Set<string>();
  for (const [questionKey, answer] of Object.entries(result.answers)) {
    const questionMapping = tagMap[questionKey];
    if (!questionMapping) continue;

    let mapped: string[] | undefined;
    if (answer.type === 'choice') {
      mapped = questionMapping[answer.choice];
    } else if (answer.type === 'noul') {
      mapped =
        answer.noul >= 0.5
          ? (questionMapping.true ?? questionMapping.yes)
          : (questionMapping.false ?? questionMapping.no);
    }

    if (Array.isArray(mapped)) {
      for (const tag of mapped) {
        if (typeof tag === 'string' && tag.trim().length > 0) {
          tags.add(tag.trim());
        }
      }
    }
  }
  return [...tags];
}

function formatDecisionHintPrompt(result: DecisionResult): string {
  const lines = ['[Decision Pre-Gate Signals]'];
  for (const [key, answer] of Object.entries(result.answers)) {
    if (answer.type === 'noul') {
      lines.push(`- ${key}: probability=${answer.noul.toFixed(2)}`);
    } else {
      lines.push(`- ${key}: choice="${answer.choice}" (confidence=${answer.confidence.toFixed(2)})`);
    }
  }
  return lines.join('\n');
}

function redactErrorSecrets(err: unknown, secrets: string[]): Error {
  if (secrets.length === 0) {
    return err instanceof Error ? err : new Error(String(err));
  }
  if (err instanceof AimianError) {
    const safeMsg = redactSecrets(err.message, secrets);
    const safeDetails = err.details
      ? (redactUnknown(err.details, secrets) as Record<string, unknown>)
      : undefined;
    if (err instanceof BadRequestError) {
      return new BadRequestError(safeMsg, err.code, safeDetails);
    }
    if (err instanceof ConflictError) {
      return new ConflictError(safeMsg, err.code, safeDetails);
    }
    if (err instanceof NotFoundError) {
      return new NotFoundError(safeMsg, err.code, safeDetails);
    }
    return new AimianError(err.statusCode, err.code, safeMsg, safeDetails);
  }
  if (err instanceof Error) {
    const safeErr = new Error(redactSecrets(err.message, secrets));
    safeErr.name = err.name;
    if (err.stack) {
      safeErr.stack = redactSecrets(err.stack, secrets);
    }
    return safeErr;
  }
  return new Error(redactSecrets(String(err), secrets));
}

function toOrchestratorResult(
  turnResult: AgentTurnResult,
  extra?: {
    sessionId?: string | null;
    skippedByDecision?: boolean;
    decisionDegraded?: boolean;
    decisionResult?: DecisionResult;
  },
): OrchestratorResult {
  return {
    status: turnResult.status,
    ...(extra?.sessionId !== undefined ? { sessionId: extra.sessionId } : {}),
    ...(turnResult.content !== undefined
      ? {
          message: {
            role: 'assistant' as const,
            content: [{ type: 'text' as const, text: turnResult.content }],
          },
          content: turnResult.content,
        }
      : {}),
    ...(turnResult.model !== undefined ? { model: turnResult.model } : {}),
    ...(turnResult.usage !== undefined ? { usage: turnResult.usage } : {}),
    ...(turnResult.approval !== undefined ? { approval: turnResult.approval } : {}),
    toolTraces: turnResult.toolTraces,
    newMessages: turnResult.newMessages,
    ...(extra?.skippedByDecision ? { skippedByDecision: true } : {}),
    ...(extra?.decisionDegraded ? { decisionDegraded: true } : {}),
    ...(extra?.decisionResult !== undefined ? { decisionResult: extra.decisionResult } : {}),
  };
}

/**
 * Coordinates Aimian's end-to-end runtime execution across stateful sessions,
 * stateless runs, Decision Pre-Gate routing/skip rules, MCP/HTTP tool dispatch,
 * pending approval resume/reject, direct `/v1/decisions`, and `/mcp` exposure.
 */
export class AgentOrchestrator {
  private readonly store: AimianStore;
  private readonly registry: ProviderRegistry;
  private readonly mcpHub: ExternalMcpHub;
  private readonly ssrf: SsrfOptions;
  private readonly encryptionKey: string;
  private readonly now: () => number;
  private readonly fetchFn?: typeof fetch;
  private readonly maxToolsPerTurn?: number;
  private readonly approvalService: ApprovalService;

  constructor(opts: AgentOrchestratorOptions) {
    this.store = opts.store;
    this.registry = opts.registry;
    this.mcpHub = opts.mcpHub;
    this.ssrf = opts.ssrf;
    this.encryptionKey = opts.encryptionKey;
    this.now = opts.now ?? (() => Date.now());
    this.fetchFn = opts.fetchFn;
    this.maxToolsPerTurn = opts.maxToolsPerTurn;
    this.approvalService = new ApprovalService(this.store, this.now);
  }

  /**
   * Sends a user message in a stateful session: checks session ownership and
   * pending approvals (`409 approval_pending`), runs optional Decision Pre-Gate,
   * selects and executes MCP/HTTP tools, persists messages, and triggers compaction.
   */
  async sendSessionMessage(input: SendSessionMessageInput): Promise<OrchestratorResult> {
    const session = await this.store.getSession(input.sessionId);
    if (
      !session ||
      session.appId !== input.appId ||
      (input.externalUserId !== undefined && input.externalUserId !== session.externalUserId)
    ) {
      throw new NotFoundError(`Session "${input.sessionId}" not found`, 'session_not_found');
    }

    const pendingApproval = await this.store.findPendingApprovalForSession(
      input.appId,
      session.id,
    );
    if (pendingApproval) {
      throw new ConflictError(
        `Session "${session.id}" has a pending approval "${pendingApproval.id}"`,
        'approval_pending',
        { approvalId: pendingApproval.id },
      );
    }

    const assistant = await this.requireOwnedAssistant(session.assistantId, input.appId);
    const userContent = normalizeContentBlocks(input.message);
    const userMessage: ChatMessage = { role: 'user', content: userContent };
    const userText = joinTextBlocks(userContent).trim();
    const externalUserId = input.externalUserId ?? session.externalUserId;

    return this.executeAssistantTurn({
      action: 'session.message',
      appId: input.appId,
      session,
      assistant,
      externalUserId,
      inputMessages: [userMessage],
      persistUserMessages: [userMessage],
      userText,
      context: input.context,
      upstreamAuth: input.upstreamAuth,
      modelOverride: input.modelOverride,
      maxTokens: input.maxTokens,
      temperature: input.temperature,
      jsonMode: input.jsonMode,
    });
  }

  /**
   * Executes a one-off stateless assistant turn (`sessionId: null`) supporting
   * either an `input` string/blocks or an explicit `messages` array.
   */
  async runStateless(input: RunStatelessInput): Promise<OrchestratorResult> {
    const assistant = await this.requireOwnedAssistant(input.assistantId, input.appId);

    const inputMessages: ChatMessage[] = [];
    if (input.messages !== undefined) {
      if (!Array.isArray(input.messages)) {
        throw new BadRequestError('"messages" must be an array', 'invalid_input');
      }
      for (const msg of input.messages) {
        inputMessages.push({
          role: msg.role,
          content: normalizeContentBlocks(msg.content),
          ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
          ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
          ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
        });
      }
    }
    if (input.input !== undefined) {
      inputMessages.push({
        role: 'user',
        content: normalizeContentBlocks(input.input),
      });
    }
    if (inputMessages.length === 0) {
      throw new BadRequestError('Either "input" or non-empty "messages" is required', 'invalid_input');
    }

    const userText = this.extractUserTextForRouting(inputMessages, input.input);
    const jsonMode =
      input.jsonMode ??
      (input.responseFormat === 'json' ||
      (isPlainObject(input.responseFormat) && input.responseFormat.type === 'json_object')
        ? true
        : undefined);

    return this.executeAssistantTurn({
      action: 'assistant.run',
      appId: input.appId,
      session: null,
      assistant,
      externalUserId: input.externalUserId ?? 'anonymous',
      inputMessages,
      persistUserMessages: [],
      userText,
      context: input.context,
      upstreamAuth: input.upstreamAuth,
      modelOverride: input.modelOverride,
      maxTokens: input.maxTokens,
      temperature: input.temperature,
      jsonMode,
    });
  }

  /**
   * Retrieves a pending/resolved approval owned by `appId` (and optionally `externalUserId`).
   */
  async getApproval(input: GetApprovalInput): Promise<ApprovalDoc> {
    return this.approvalService.getApproval(input);
  }

  /**
   * Confirms a pending approval (with optional schema-validated `editedArguments` and
   * fresh `upstreamAuth`), resumes the tool loop, persists session messages when stateful,
   * and writes an audit log.
   */
  async confirmApproval(input: OrchestratorConfirmApprovalInput): Promise<OrchestratorResult> {
    return this.resolveApprovalAction('approval.confirm', input.appId, input.externalUserId, input.upstreamAuth, async (onResolved) =>
      this.approvalService.confirmApproval({
        approvalId: input.approvalId,
        appId: input.appId,
        externalUserId: input.externalUserId,
        editedArguments: input.editedArguments,
        upstreamAuth: input.upstreamAuth,
        resolveContext: async (approval) => {
          const ctx = await this.buildApprovalContext(approval, input.assistantId, input.modelOverride);
          onResolved(ctx);
          return ctx.executionContext;
        },
      }),
    );
  }

  /**
   * Rejects a pending approval, resumes the LLM with a synthetic `rejected_by_user`
   * tool result, persists session messages when stateful, and writes an audit log.
   */
  async rejectApproval(input: OrchestratorRejectApprovalInput): Promise<OrchestratorResult> {
    return this.resolveApprovalAction('approval.reject', input.appId, input.externalUserId, input.upstreamAuth, async (onResolved) =>
      this.approvalService.rejectApproval({
        approvalId: input.approvalId,
        appId: input.appId,
        externalUserId: input.externalUserId,
        reason: input.reason,
        upstreamAuth: input.upstreamAuth,
        resolveContext: async (approval) => {
          const ctx = await this.buildApprovalContext(approval, input.assistantId, input.modelOverride);
          onResolved(ctx);
          return ctx.executionContext;
        },
      }),
    );
  }

  /**
   * Executes a direct classification request against an explicit `providerId` or the
   * tenant/platform default decision provider, falling back to `fallbackChatProviderId`
   * with `degraded: true` when the primary provider fails or its circuit breaker is open.
   */
  async runDecision(
    input: RunDecisionInput,
  ): Promise<DecisionResult & { degraded?: boolean }> {
    const startMs = this.now();

    const doc = input.providerId
      ? await this.requireVisibleProvider(input.providerId, input.appId, 'decision')
      : await this.store.findDefaultDecisionProvider(input.appId);

    if (!doc) {
      throw new NotFoundError('No default decision provider configured', 'decision_provider_not_found');
    }
    if (!isProviderVisibleToApp(doc, input.appId)) {
      throw new NotFoundError(`Provider "${doc.id}" not found`, 'provider_not_found');
    }
    if (doc.role !== 'decision') {
      throw new BadRequestError(
        `Provider "${doc.id}" has role "${doc.role}", expected "decision"`,
        'invalid_provider_role',
      );
    }

    const request: DecisionRequest = {
      input: input.input,
      questions: input.questions,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    };

    try {
      const provider = await this.resolveDecisionProviderInstance(doc, input.appId);
      const { result, degraded, fallbackProviderId } = await this.executeDecisionWithFallback(
        doc,
        provider,
        request,
        input.appId,
      );

      await this.safeWriteAuditLog({
        id: `aud_${crypto.randomUUID()}`,
        appId: input.appId,
        sessionId: null,
        ...(input.externalUserId !== undefined ? { externalUserId: input.externalUserId } : {}),
        action: 'decision',
        providerId: doc.id,
        model: result.model,
        latencyMs: Math.max(0, this.now() - startMs),
        status: degraded ? 'degraded' : 'completed',
        ...(degraded ? { metadata: { degraded: true, fallbackProviderId } } : {}),
        createdAt: new Date(this.now()),
      });

      return degraded ? { ...result, degraded: true } : result;
    } catch (err) {
      const safeErr = redactErrorSecrets(err, []);
      await this.safeWriteAuditLog({
        id: `aud_${crypto.randomUUID()}`,
        appId: input.appId,
        sessionId: null,
        ...(input.externalUserId !== undefined ? { externalUserId: input.externalUserId } : {}),
        action: 'decision',
        providerId: doc.id,
        latencyMs: Math.max(0, this.now() - startMs),
        status: 'error',
        error: safeErr.message,
        createdAt: new Date(this.now()),
      });
      throw safeErr;
    }
  }

  /**
   * Executes a single tool exposed over the optional `/mcp` endpoint.
   * Strictly refuses any non-`auto` or `meta` tool as defense in depth.
   */
  async executeExposedTool(input: McpServerExecuteToolInput): Promise<ToolExecutionResult> {
    const { tool, args, appId, upstreamAuth } = input;
    if (tool.policy !== 'auto' || tool.sourceType === 'meta') {
      return {
        ok: false,
        errorCode: 'tool_denied_by_policy',
        outputText: `Tool "${tool.name}" is not exposed for direct /mcp execution`,
      };
    }
    if (tool.ownerAppId !== null && tool.ownerAppId !== appId) {
      return {
        ok: false,
        errorCode: 'tool_not_found',
        outputText: `Tool "${tool.name}" is not visible for this app`,
      };
    }

    if (tool.sourceType === 'api') {
      const spec = await this.store.getApiSpec(tool.sourceId);
      if (!spec || (spec.ownerAppId !== null && spec.ownerAppId !== appId)) {
        return {
          ok: false,
          errorCode: 'tool_not_found',
          outputText: `API spec "${tool.sourceId}" not found for tool "${tool.name}"`,
        };
      }
      return this.dispatchApiTool(tool, args, spec, upstreamAuth);
    }

    if (tool.sourceType === 'mcp_server') {
      if (tool.sourceId.startsWith('stdio:')) {
        return this.mcpHub.callStaticStdioTool(tool.name, args);
      }
      const server = await this.store.getMcpServer(tool.sourceId);
      if (!server || (server.ownerAppId !== null && server.ownerAppId !== appId)) {
        return {
          ok: false,
          errorCode: 'tool_not_found',
          outputText: `MCP server "${tool.sourceId}" not found for tool "${tool.name}"`,
        };
      }
      return this.mcpHub.callServerTool(server, tool.name, args, upstreamAuth);
    }

    return {
      ok: false,
      errorCode: 'tool_not_found',
      outputText: `Unsupported tool source type for "${tool.name}"`,
    };
  }

  private async executeAssistantTurn(params: {
    action: 'session.message' | 'assistant.run';
    appId: string;
    session: SessionDoc | null;
    assistant: AssistantDoc;
    externalUserId: string;
    inputMessages: ChatMessage[];
    persistUserMessages: ChatMessage[];
    userText: string;
    context?: string | Record<string, unknown>;
    upstreamAuth?: UpstreamAuthMap;
    modelOverride?: string;
    maxTokens?: number;
    temperature?: number;
    jsonMode?: boolean;
  }): Promise<OrchestratorResult> {
    const startMs = this.now();
    const { appId, session, assistant, externalUserId } = params;
    const secrets = collectUpstreamSecrets(params.upstreamAuth);

    const chatProviderDoc = await this.requireVisibleProvider(
      assistant.chatProviderId,
      appId,
      'chat',
    );
    const chatProvider = this.registry.getChatProvider(chatProviderDoc);
    const model = params.modelOverride ?? assistant.modelOverride ?? chatProviderDoc.defaultModel;

    let decisionBundle: DecisionProviderBundle | undefined;
    let initialDecisionDegraded = false;
    if (assistant.decisionProviderId) {
      const resolved = await this.tryResolveDecisionBundleForAssistant(
        assistant.decisionProviderId,
        appId,
        chatProvider,
      );
      decisionBundle = resolved.bundle;
      initialDecisionDegraded = resolved.degraded;
    }

    try {
      const preGate = await this.runPreGate(
        assistant,
        params.userText,
        decisionBundle,
        appId,
      );
      const decisionDegraded = initialDecisionDegraded || preGate.degraded;

      if (preGate.skipped) {
        const assistantSkipMsg: ChatMessage = {
          role: 'assistant',
          content: [{ type: 'text', text: preGate.skipText }],
        };
        if (session && preGate.persistSkipped) {
          await this.persistSessionMessages(appId, session.id, [
            ...params.persistUserMessages,
            assistantSkipMsg,
          ]);
          await this.store.updateSession(session.id, { updatedAt: new Date(this.now()) });
        }

        await this.safeWriteAuditLog({
          id: `aud_${crypto.randomUUID()}`,
          appId,
          sessionId: session?.id ?? null,
          externalUserId,
          assistantId: assistant.id,
          action: params.action,
          providerId: decisionBundle?.doc.id ?? chatProviderDoc.id,
          model: preGate.decisionResult?.model ?? model,
          toolNames: [],
          latencyMs: Math.max(0, this.now() - startMs),
          status: 'skipped_by_decision',
          metadata: {
            skippedByDecision: true,
            ...(decisionDegraded ? { decisionDegraded: true } : {}),
          },
          createdAt: new Date(this.now()),
        });

        return {
          status: 'completed',
          sessionId: session?.id ?? null,
          message: {
            role: 'assistant',
            content: assistantSkipMsg.content,
          },
          content: preGate.skipText,
          toolTraces: [],
          newMessages: preGate.persistSkipped ? [assistantSkipMsg] : [],
          skippedByDecision: true,
          ...(decisionDegraded ? { decisionDegraded: true } : {}),
          ...(preGate.decisionResult ? { decisionResult: preGate.decisionResult } : {}),
        };
      }

      const historyMessages = session
        ? await loadSessionContext(
            this.store,
            session,
            assistant.memoryConfig?.maxRecentMessages,
          )
        : [];

      const catalog = await this.loadToolsForApp(appId);
      const activeDecisionProvider = this.wrapDecisionProviderWithFallback(
        decisionBundle,
        appId,
      );
      const toolSelection = await selectToolsForTurn({
        allTools: catalog.effectiveTools,
        assistant,
        userInput: params.userText,
        decisionProvider: activeDecisionProvider,
        decisionTagHits: preGate.tagHits,
        ...(this.maxToolsPerTurn !== undefined ? { maxTools: this.maxToolsPerTurn } : {}),
      });

      const metaBundle = toolSelection.metaSearchEnabled
        ? createSearchToolsMetaTool(toolSelection.allAllowedTools)
        : undefined;
      const turnTools = metaBundle
        ? [...toolSelection.tools, metaBundle.definition]
        : toolSelection.tools;

      const executeTool = this.createTurnToolExecutor(catalog, metaBundle?.execute);

      const skills = activeSkills(await linkedSkills(this.store, appId, assistant.skillIds), params.userText);
      const turnMessages = this.assembleTurnMessages({
        systemPrompt: [assistant.systemPrompt, ...skills.map(skillPrompt)].filter(Boolean).join('\n\n'),
        historyMessages,
        contextText: formatContextText(params.context),
        decisionHintPrompt: preGate.hintPrompt,
        inputMessages: params.inputMessages,
      });

      const turnResult = await runAgentTurn({
        store: this.store,
        appId,
        sessionId: session?.id ?? null,
        assistantId: assistant.id,
        externalUserId,
        chatProvider,
        model,
        messages: turnMessages,
        tools: turnTools,
        executeTool,
        upstreamAuth: params.upstreamAuth,
        decisionProvider: activeDecisionProvider,
        writeGuardrail: assistant.decisionPolicy?.writeGuardrail,
        loopConfig: assistant.loopConfig,
        maxTokens: params.maxTokens,
        temperature: params.temperature,
        jsonMode: params.jsonMode,
        now: this.now,
      });

      if (session) {
        await this.persistSessionMessages(appId, session.id, [
          ...params.persistUserMessages,
          ...turnResult.newMessages,
        ]);
        await this.store.updateSession(session.id, { updatedAt: new Date(this.now()) });

        if (turnResult.status === 'completed') {
          void maybeCompactSession(this.store, session, chatProvider, {
            threshold: assistant.memoryConfig?.compactThreshold,
            model,
          }).catch(() => {});
        }
      }

      const toolNames = [...new Set(turnResult.toolTraces.map((t) => t.toolName))];
      const metadata: Record<string, unknown> = {
        ...(decisionDegraded ? { decisionDegraded: true } : {}),
        ...(turnResult.approval ? { approvalId: turnResult.approval.id } : {}),
      };

      await this.safeWriteAuditLog({
        id: `aud_${crypto.randomUUID()}`,
        appId,
        sessionId: session?.id ?? null,
        externalUserId,
        assistantId: assistant.id,
        action: params.action,
        providerId: chatProviderDoc.id,
        model: turnResult.model ?? model,
        toolNames,
        latencyMs: Math.max(0, this.now() - startMs),
        status: turnResult.status,
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        createdAt: new Date(this.now()),
      });

      return toOrchestratorResult(turnResult, {
        sessionId: session?.id ?? null,
        decisionDegraded,
        decisionResult: preGate.decisionResult,
      });
    } catch (err) {
      const safeErr = redactErrorSecrets(err, secrets);
      await this.safeWriteAuditLog({
        id: `aud_${crypto.randomUUID()}`,
        appId,
        sessionId: session?.id ?? null,
        externalUserId,
        assistantId: assistant.id,
        action: params.action,
        providerId: chatProviderDoc.id,
        model,
        latencyMs: Math.max(0, this.now() - startMs),
        status: 'error',
        error: safeErr.message,
        createdAt: new Date(this.now()),
      });
      throw safeErr;
    }
  }

  private async resolveApprovalAction(
    action: 'approval.confirm' | 'approval.reject',
    appId: string,
    externalUserId: string,
    upstreamAuth: UpstreamAuthMap | undefined,
    run: (
      onResolved: (resolved: {
        approval: ApprovalDoc;
        session: SessionDoc | null;
        assistant: AssistantDoc | null;
        chatProviderDoc: ProviderDoc;
        chatProvider: ChatProvider;
        model: string;
        executionContext: ApprovalExecutionContext;
      }) => void,
    ) => Promise<AgentTurnResult>,
  ): Promise<OrchestratorResult> {
    const startMs = this.now();
    const secrets = collectUpstreamSecrets(upstreamAuth);
    let resolvedMeta:
      | {
          approval: ApprovalDoc;
          session: SessionDoc | null;
          assistant: AssistantDoc | null;
          chatProviderDoc: ProviderDoc;
          chatProvider: ChatProvider;
          model: string;
        }
      | undefined;

    try {
      const turnResult = await run((ctx) => {
        resolvedMeta = ctx;
      });

      if (resolvedMeta?.session) {
        await this.persistSessionMessages(
          appId,
          resolvedMeta.session.id,
          turnResult.newMessages,
        );
        await this.store.updateSession(resolvedMeta.session.id, {
          updatedAt: new Date(this.now()),
        });

        if (turnResult.status === 'completed') {
          void maybeCompactSession(
            this.store,
            resolvedMeta.session,
            resolvedMeta.chatProvider,
            {
              threshold: resolvedMeta.assistant?.memoryConfig?.compactThreshold,
              model: resolvedMeta.model,
            },
          ).catch(() => {});
        }
      }

      const sessionId = resolvedMeta?.approval.sessionId ?? null;
      await this.safeWriteAuditLog({
        id: `aud_${crypto.randomUUID()}`,
        appId,
        sessionId,
        externalUserId,
        ...(resolvedMeta?.assistant ? { assistantId: resolvedMeta.assistant.id } : {}),
        action,
        ...(resolvedMeta?.chatProviderDoc ? { providerId: resolvedMeta.chatProviderDoc.id } : {}),
        model: turnResult.model ?? resolvedMeta?.model,
        toolNames: [...new Set(turnResult.toolTraces.map((t) => t.toolName))],
        latencyMs: Math.max(0, this.now() - startMs),
        status: turnResult.status,
        ...(resolvedMeta?.approval
          ? {
              metadata: {
                approvalId: resolvedMeta.approval.id,
                ...(turnResult.approval ? { nextApprovalId: turnResult.approval.id } : {}),
              },
            }
          : {}),
        createdAt: new Date(this.now()),
      });

      return toOrchestratorResult(turnResult, { sessionId });
    } catch (err) {
      const safeErr = redactErrorSecrets(err, secrets);
      await this.safeWriteAuditLog({
        id: `aud_${crypto.randomUUID()}`,
        appId,
        sessionId: resolvedMeta?.approval.sessionId ?? null,
        externalUserId,
        ...(resolvedMeta?.assistant ? { assistantId: resolvedMeta.assistant.id } : {}),
        action,
        ...(resolvedMeta?.chatProviderDoc ? { providerId: resolvedMeta.chatProviderDoc.id } : {}),
        model: resolvedMeta?.model,
        latencyMs: Math.max(0, this.now() - startMs),
        status: 'error',
        error: safeErr.message,
        createdAt: new Date(this.now()),
      });
      throw safeErr;
    }
  }

  private async buildApprovalContext(
    approval: ApprovalDoc,
    assistantIdHint?: string,
    modelOverride?: string,
  ): Promise<{
    approval: ApprovalDoc;
    session: SessionDoc | null;
    assistant: AssistantDoc | null;
    chatProviderDoc: ProviderDoc;
    chatProvider: ChatProvider;
    model: string;
    executionContext: ApprovalExecutionContext;
  }> {
    let session: SessionDoc | null = null;
    if (approval.sessionId !== null) {
      session = await this.store.getSession(approval.sessionId);
      if (!session || session.appId !== approval.appId) {
        throw new NotFoundError(
          `Session "${approval.sessionId}" not found for approval "${approval.id}"`,
          'session_not_found',
        );
      }
    }

    const catalog = await this.loadToolsForApp(approval.appId);
    const assistant = await this.resolveAssistantForApproval(
      approval,
      session,
      assistantIdHint,
      catalog.effectiveTools,
    );

    const chatProviderDoc = assistant
      ? await this.requireVisibleProvider(assistant.chatProviderId, approval.appId, 'chat')
      : await this.findFallbackChatProviderDoc(approval.appId);
    const chatProvider = this.registry.getChatProvider(chatProviderDoc);
    const model = modelOverride ?? assistant?.modelOverride ?? chatProviderDoc.defaultModel;

    const decisionBundle = assistant?.decisionProviderId
      ? (await this.tryResolveDecisionBundleForAssistant(
          assistant.decisionProviderId,
          approval.appId,
          chatProvider,
        )).bundle
      : undefined;

    const executionDecisionProvider = this.wrapDecisionProviderWithFallback(
      decisionBundle,
      approval.appId,
    );

    const syntheticAssistant: AssistantDoc = assistant ?? {
      id: '__approval_fallback__',
      appId: approval.appId,
      name: 'fallback',
      systemPrompt: '',
      chatProviderId: chatProviderDoc.id,
      allowedNamespaces: ['*'],
      allowedTools: [],
      deniedTools: [],
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };

    const userInput = this.extractUserTextForRouting(approval.loopSnapshot.messages);
    const toolSelection = await selectToolsForTurn({
      allTools: catalog.effectiveTools,
      assistant: syntheticAssistant,
      userInput,
      decisionProvider: executionDecisionProvider,
      ...(this.maxToolsPerTurn !== undefined ? { maxTools: this.maxToolsPerTurn } : {}),
    });

    const allAllowedByName = new Map(
      toolSelection.allAllowedTools.map((tool) => [tool.name, tool]),
    );
    const selectedByName = new Map(
      toolSelection.tools.map((tool) => [tool.name, tool]),
    );

    const requiredToolNames = new Set<string>([approval.toolName]);
    for (const tc of approval.loopSnapshot.remainingToolCalls) {
      requiredToolNames.add(tc.name);
    }
    for (const msg of approval.loopSnapshot.messages) {
      for (const tc of msg.toolCalls ?? []) {
        requiredToolNames.add(tc.name);
      }
    }

    for (const toolName of requiredToolNames) {
      if (toolName === AIMIAN_SEARCH_TOOLS_NAME || selectedByName.has(toolName)) {
        continue;
      }
      const allowedTool = allAllowedByName.get(toolName);
      if (allowedTool) {
        selectedByName.set(toolName, allowedTool);
      }
    }

    const priorMetaUsed = approval.loopSnapshot.messages.some((m) =>
      m.toolCalls?.some((tc) => tc.name === AIMIAN_SEARCH_TOOLS_NAME),
    );
    const includeMetaSearch = toolSelection.metaSearchEnabled || priorMetaUsed;
    const metaBundle = createSearchToolsMetaTool(toolSelection.allAllowedTools);
    const tools = includeMetaSearch
      ? [...selectedByName.values(), metaBundle.definition]
      : [...selectedByName.values()];
    const executeTool = this.createTurnToolExecutor(
      catalog,
      includeMetaSearch ? metaBundle.execute : undefined,
    );

    return {
      approval,
      session,
      assistant,
      chatProviderDoc,
      chatProvider,
      model,
      executionContext: {
        ...(assistant ? { assistantId: assistant.id } : {}),
        chatProvider,
        model,
        tools,
        executeTool,
        decisionProvider: executionDecisionProvider,
        writeGuardrail: assistant?.decisionPolicy?.writeGuardrail,
        loopConfig: assistant?.loopConfig,
      },
    };
  }

  private async resolveAssistantForApproval(
    approval: ApprovalDoc,
    session: SessionDoc | null,
    assistantIdHint?: string,
    effectiveTools?: EffectiveTool[],
  ): Promise<AssistantDoc | null> {
    if (session) {
      return this.requireOwnedAssistant(session.assistantId, approval.appId);
    }
    if (approval.assistantId) {
      return this.requireOwnedAssistant(approval.assistantId, approval.appId);
    }
    if (assistantIdHint) {
      return this.requireOwnedAssistant(assistantIdHint, approval.appId);
    }
    if (typeof this.store.listAuditLogs === 'function') {
      const logs = await this.store.listAuditLogs(approval.appId, 100);
      const hit = logs.find(
        (log) =>
          (log.metadata?.approvalId === approval.id ||
            log.metadata?.nextApprovalId === approval.id) &&
          typeof log.assistantId === 'string',
      );
      if (hit?.assistantId) {
        const doc = await this.store.getAssistant(hit.assistantId);
        if (doc && doc.appId === approval.appId) {
          return doc;
        }
      }
    }
    if (typeof this.store.listAssistants === 'function') {
      const assistants = await this.store.listAssistants(approval.appId);
      const owned = assistants.filter((a) => a.appId === approval.appId);
      const targetTool = effectiveTools?.find((t) => t.name === approval.toolName);
      const matched = owned.find((a) => {
        if (targetTool) {
          return filterAllowedTools([targetTool], a).length > 0;
        }
        if (a.deniedTools.includes(approval.toolName)) {
          return false;
        }
        if (a.allowedNamespaces.length === 0 && a.allowedTools.length === 0) {
          return false;
        }
        if (
          a.allowedNamespaces.length > 0 &&
          !a.allowedNamespaces.includes('*') &&
          !a.allowedNamespaces.some((ns) => approval.toolName.startsWith(`${ns}.`))
        ) {
          return false;
        }
        if (a.allowedTools.length > 0 && !a.allowedTools.includes(approval.toolName)) {
          return false;
        }
        return true;
      });
      if (matched) return matched;
    }
    return null;
  }

  private async findFallbackChatProviderDoc(appId: string): Promise<ProviderDoc> {
    if (typeof this.store.findVisibleProviders === 'function') {
      const providers = await this.store.findVisibleProviders(appId);
      const chatProviders = providers.filter((p) => p.role === 'chat');
      const preferred = chatProviders.find((p) => p.isDefault) ?? chatProviders[0];
      if (preferred) return preferred;
    }
    throw new NotFoundError('No chat provider available to resume approval', 'provider_not_found');
  }

  private async requireOwnedAssistant(assistantId: string, appId: string): Promise<AssistantDoc> {
    const assistant = await this.store.getAssistant(assistantId);
    if (!assistant || assistant.appId !== appId) {
      throw new NotFoundError(`Assistant "${assistantId}" not found`, 'assistant_not_found');
    }
    return assistant;
  }

  private async requireVisibleProvider(
    providerId: string,
    appId: string,
    expectedRole: ProviderRole,
  ): Promise<ProviderDoc> {
    const doc = await this.store.getProvider(providerId);
    if (!doc || !isProviderVisibleToApp(doc, appId)) {
      throw new NotFoundError(`Provider "${providerId}" not found`, 'provider_not_found');
    }
    if (doc.role !== expectedRole) {
      throw new BadRequestError(
        `Provider "${providerId}" has role "${doc.role}", expected "${expectedRole}"`,
        'invalid_provider_role',
      );
    }
    return doc;
  }

  private async resolveDecisionProviderInstance(
    doc: ProviderDoc,
    appId: string,
    assistantChatProvider?: ChatProvider,
  ): Promise<DecisionProvider> {
    let fallbackChat: ChatProvider | undefined;
    if (doc.adapter !== 'gemini-decision-2') {
      const fallbackId = doc.options?.fallbackChatProviderId;
      if (fallbackId) {
        const fallbackDoc = await this.requireVisibleProvider(fallbackId, appId, 'chat');
        fallbackChat = this.registry.getChatProvider(fallbackDoc);
      } else {
        fallbackChat = assistantChatProvider;
      }
    }
    return this.registry.getDecisionProvider(doc, fallbackChat);
  }

  private async tryResolveDecisionBundleForAssistant(
    decisionProviderId: string,
    appId: string,
    assistantChatProvider: ChatProvider,
  ): Promise<{ bundle?: DecisionProviderBundle; degraded: boolean }> {
    const doc = await this.store.getProvider(decisionProviderId);
    if (!doc) {
      return { degraded: true };
    }
    if (!isProviderVisibleToApp(doc, appId)) {
      throw new NotFoundError(`Provider "${decisionProviderId}" not found`, 'provider_not_found');
    }
    if (doc.role !== 'decision') {
      throw new BadRequestError(
        `Provider "${decisionProviderId}" has role "${doc.role}", expected "decision"`,
        'invalid_provider_role',
      );
    }
    try {
      const provider = await this.resolveDecisionProviderInstance(
        doc,
        appId,
        assistantChatProvider,
      );
      return { bundle: { doc, provider }, degraded: false };
    } catch {
      return { degraded: true };
    }
  }

  private wrapDecisionProviderWithFallback(
    bundle: DecisionProviderBundle | undefined,
    appId: string,
  ): DecisionProvider | undefined {
    if (!bundle) return undefined;
    if (!bundle.doc.options?.fallbackChatProviderId) {
      return bundle.provider;
    }
    return {
      id: bundle.provider.id,
      label: bundle.provider.label,
      decide: async (request) => {
        const { result } = await this.executeDecisionWithFallback(
          bundle.doc,
          bundle.provider,
          request,
          appId,
        );
        return result;
      },
    };
  }

  private async executeDecisionWithFallback(
    doc: ProviderDoc,
    provider: DecisionProvider,
    request: DecisionRequest,
    appId: string,
  ): Promise<{ result: DecisionResult; degraded: boolean; fallbackProviderId?: string }> {
    try {
      const result = await provider.decide(request);
      return { result, degraded: false };
    } catch (primaryErr) {
      const fallbackId = doc.options?.fallbackChatProviderId;
      if (!fallbackId) {
        throw primaryErr;
      }
      const fallbackDoc = await this.requireVisibleProvider(fallbackId, appId, 'chat');
      const fallbackChat = this.registry.getChatProvider(fallbackDoc);
      const fallbackProvider = createLlmDecisionFallbackProvider(
        fallbackChat,
        fallbackDoc.defaultModel || undefined,
      );
      const result = await fallbackProvider.decide(request);
      return {
        result,
        degraded: true,
        fallbackProviderId: fallbackDoc.id,
      };
    }
  }

  private async runPreGate(
    assistant: AssistantDoc,
    userText: string,
    decisionBundle: DecisionProviderBundle | undefined,
    appId: string,
  ): Promise<PreGateOutcome> {
    const policy: AssistantDecisionPolicy | undefined = assistant.decisionPolicy;
    const questions = extractDecisionQuestions(policy?.routing?.questions);

    if (!decisionBundle || Object.keys(questions).length === 0) {
      return {
        degraded: false,
        skipped: false,
        skipText: '',
        persistSkipped: false,
        tagHits: [],
      };
    }

    try {
      const { result, degraded } = await this.executeDecisionWithFallback(
        decisionBundle.doc,
        decisionBundle.provider,
        { input: userText, questions },
        appId,
      );

      if (matchesSkipRule(result, policy?.skipRule)) {
        return {
          decisionResult: result,
          degraded,
          skipped: true,
          skipText: policy?.skipRule?.skipResponseText ?? '',
          persistSkipped: policy?.skipRule?.persistSkipped === true,
          tagHits: [],
        };
      }

      const tagHits = extractDecisionTagHits(result, policy?.routing?.tagMap);
      const shouldInjectHint = policy?.routing?.injectHintPrompt ?? policy?.injectHintPrompt;
      const hintPrompt = shouldInjectHint ? formatDecisionHintPrompt(result) : undefined;

      return {
        decisionResult: result,
        degraded,
        skipped: false,
        skipText: '',
        persistSkipped: false,
        tagHits,
        ...(hintPrompt ? { hintPrompt } : {}),
      };
    } catch {
      return {
        degraded: true,
        skipped: false,
        skipText: '',
        persistSkipped: false,
        tagHits: [],
      };
    }
  }

  private async loadToolsForApp(appId: string): Promise<LoadedToolCatalog> {
    const [apiSpecs, mcpServers, toolPolicies] = await Promise.all([
      this.store.findVisibleApiSpecs(appId),
      this.store.findVisibleMcpServers(appId),
      this.store.listToolPolicies(appId),
    ]);

    const cachedStore = {
      findVisibleApiSpecs: async () => apiSpecs,
      findVisibleMcpServers: async () => mcpServers,
      listToolPolicies: async () => toolPolicies,
    } as unknown as AimianStore;

    const effectiveTools = await resolveEffectiveToolsForApp(
      cachedStore,
      appId,
      this.mcpHub.listStaticStdioTools(),
    );

    return {
      effectiveTools,
      apiSpecMap: new Map(apiSpecs.map((spec) => [spec.id, spec])),
      mcpServerMap: new Map(mcpServers.map((server) => [server.id, server])),
    };
  }

  private createTurnToolExecutor(
    catalog: LoadedToolCatalog,
    metaExecutor?: (args: Record<string, unknown>) => ToolExecutionResult,
  ): ToolExecutor {
    return async (tool, args, upstreamAuth) => {
      if (tool.sourceType === 'meta' || tool.name === AIMIAN_SEARCH_TOOLS_NAME) {
        if (!metaExecutor) {
          return {
            ok: false,
            errorCode: 'tool_not_found',
            outputText: `Meta tool "${tool.name}" is not enabled for this turn`,
          };
        }
        return metaExecutor(args);
      }

      if (tool.sourceType === 'api') {
        const spec = catalog.apiSpecMap.get(tool.sourceId);
        if (!spec) {
          return {
            ok: false,
            errorCode: 'tool_not_found',
            outputText: `API spec "${tool.sourceId}" not found for tool "${tool.name}"`,
          };
        }
        return this.dispatchApiTool(tool, args, spec, upstreamAuth);
      }

      if (tool.sourceType === 'mcp_server') {
        if (tool.sourceId.startsWith('stdio:')) {
          return this.mcpHub.callStaticStdioTool(tool.name, args);
        }
        const server = catalog.mcpServerMap.get(tool.sourceId);
        if (!server) {
          return {
            ok: false,
            errorCode: 'tool_not_found',
            outputText: `MCP server "${tool.sourceId}" not found for tool "${tool.name}"`,
          };
        }
        return this.mcpHub.callServerTool(server, tool.name, args, upstreamAuth);
      }

      return {
        ok: false,
        errorCode: 'tool_not_found',
        outputText: `Unsupported tool source type for "${tool.name}"`,
      };
    };
  }

  private async dispatchApiTool(
    tool: EffectiveTool,
    args: Record<string, unknown>,
    spec: McpApiSpecDoc,
    upstreamAuth?: UpstreamAuthMap,
  ): Promise<ToolExecutionResult> {
    let decryptedServiceSecret: string | undefined;
    if (spec.authConfig.type === 'service_secret' && spec.encryptedSecret) {
      try {
        decryptedServiceSecret = decryptSecret(spec.encryptedSecret, this.encryptionKey);
      } catch {
        return {
          ok: false,
          errorCode: 'tool_execution_error',
          outputText: `Failed to decrypt configured service secret for namespace "${tool.namespace}"`,
        };
      }
    }

    const normalizedTool: NormalizedTool = {
      name: tool.name,
      namespace: tool.namespace,
      description: tool.description,
      inputSchema: tool.inputSchema,
      defaultPolicy: tool.policy,
      tags: tool.tags,
      ...(tool.httpBinding ? { httpBinding: tool.httpBinding } : {}),
    };

    return executeHttpTool({
      tool: normalizedTool,
      args,
      authConfig: spec.authConfig,
      decryptedServiceSecret,
      upstreamAuth,
      ssrf: this.ssrf,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    });
  }

  private assembleTurnMessages(opts: {
    systemPrompt: string;
    historyMessages: ChatMessage[];
    contextText?: string;
    decisionHintPrompt?: string;
    inputMessages: ChatMessage[];
  }): ChatMessage[] {
    const messages: ChatMessage[] = [];
    if (opts.systemPrompt.trim().length > 0) {
      messages.push({
        role: 'system',
        content: [{ type: 'text', text: opts.systemPrompt }],
      });
    }
    if (opts.contextText) {
      messages.push({
        role: 'system',
        content: [{ type: 'text', text: `Request context:\n${opts.contextText}` }],
      });
    }
    if (opts.decisionHintPrompt) {
      messages.push({
        role: 'system',
        content: [{ type: 'text', text: opts.decisionHintPrompt }],
      });
    }
    messages.push(...opts.historyMessages);
    messages.push(...opts.inputMessages);
    return messages;
  }

  private extractUserTextForRouting(
    messages: ReadonlyArray<{ role: ChatMessage['role']; content: ContentBlock[] }>,
    explicitInput?: MessageInput,
  ): string {
    if (explicitInput !== undefined) {
      return joinTextBlocks(normalizeContentBlocks(explicitInput)).trim();
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === 'user') {
        return joinTextBlocks(messages[i]!.content).trim();
      }
    }
    const last = messages[messages.length - 1];
    return last ? joinTextBlocks(last.content).trim() : '';
  }

  private async persistSessionMessages(
    appId: string,
    sessionId: string,
    msgs: ChatMessage[],
  ): Promise<void> {
    if (msgs.length === 0) return;
    const baseMs = this.now();
    const docs: MessageDoc[] = msgs.map((msg, idx) => ({
      id: `msg_${crypto.randomUUID()}`,
      appId,
      sessionId,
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
      createdAt: new Date(baseMs + idx),
    }));

    if (typeof this.store.createMessages === 'function') {
      await this.store.createMessages(docs);
    } else if (typeof this.store.createMessage === 'function') {
      for (const doc of docs) {
        await this.store.createMessage(doc);
      }
    }
  }

  private async safeWriteAuditLog(doc: AuditLogDoc): Promise<void> {
    if (typeof this.store.createAuditLog !== 'function') return;
    try {
      await this.store.createAuditLog(doc);
    } catch {
      // Never mask primary execution results if audit log persistence fails
    }
  }
}
