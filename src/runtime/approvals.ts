import { Ajv } from 'ajv';
import type { ChatProvider, DecisionProvider } from '../providers/types.js';
import type {
  AimianStore,
  ApprovalDoc,
  AssistantLoopConfig,
} from '../storage/types.js';
import type { EffectiveTool, UpstreamAuthMap } from '../mcp/types.js';
import { redactSecrets, redactUnknown } from '../security/redact.js';
import {
  AimianError,
  BadRequestError,
  ConflictError,
  NotFoundError,
  collectUpstreamSecrets,
  continueFromSnapshot,
  formatToolResultText,
  type AgentTurnResult,
  type ToolExecutor,
  type WriteGuardrailConfig,
} from './toolLoop.js';

export { AimianError, BadRequestError, ConflictError, NotFoundError };

export interface ApprovalExecutionContext {
  assistantId?: string;
  chatProvider: ChatProvider;
  model?: string;
  tools: EffectiveTool[];
  executeTool: ToolExecutor;
  decisionProvider?: DecisionProvider;
  writeGuardrail?: WriteGuardrailConfig;
  loopConfig?: AssistantLoopConfig;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
}

export interface GetApprovalInput {
  approvalId: string;
  appId: string;
  externalUserId?: string;
}

export interface ConfirmApprovalInput {
  approvalId: string;
  appId: string;
  externalUserId: string;
  editedArguments?: Record<string, unknown>;
  upstreamAuth?: UpstreamAuthMap;
  resolveContext: (approval: ApprovalDoc) => Promise<ApprovalExecutionContext>;
}

export interface RejectApprovalInput {
  approvalId: string;
  appId: string;
  externalUserId: string;
  reason?: string;
  upstreamAuth?: UpstreamAuthMap;
  resolveContext: (approval: ApprovalDoc) => Promise<ApprovalExecutionContext>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/**
 * Coordinates approval retrieval, JSON Schema validation of `editedArguments`,
 * atomic state transitions (`pending -> executing -> completed|failed`, `pending -> rejected`),
 * and tool-loop snapshot resumption.
 */
export class ApprovalService {
  constructor(
    private readonly store: AimianStore,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private assertOwned(
    doc: ApprovalDoc | null,
    approvalId: string,
    appId: string,
    externalUserId?: string,
  ): ApprovalDoc {
    if (
      !doc ||
      doc.appId !== appId ||
      (externalUserId !== undefined && doc.externalUserId !== externalUserId)
    ) {
      throw new NotFoundError(`Approval "${approvalId}" not found`, 'approval_not_found');
    }
    return doc;
  }

  private assertPendingNotExpired(doc: ApprovalDoc): void {
    if (doc.status !== 'pending') {
      throw new ConflictError(
        `Approval "${doc.id}" cannot be modified in status "${doc.status}"`,
        'approval_conflict',
        { status: doc.status },
      );
    }
    if (doc.expiresAt.getTime() <= this.now()) {
      throw new ConflictError(`Approval "${doc.id}" has expired`, 'approval_expired', {
        status: 'expired',
      });
    }
  }

  private async throwConflictFromStore(
    approvalId: string,
    appId: string,
    externalUserId: string,
  ): Promise<never> {
    const latest = await this.store.getApproval(approvalId);
    const owned = this.assertOwned(latest, approvalId, appId, externalUserId);
    if (owned.status === 'pending' && owned.expiresAt.getTime() <= this.now()) {
      throw new ConflictError(`Approval "${approvalId}" has expired`, 'approval_expired', {
        status: 'expired',
      });
    }
    throw new ConflictError(
      `Approval "${approvalId}" is already "${owned.status}"`,
      'approval_conflict',
      { status: owned.status },
    );
  }

  private validateEditedArguments(
    tool: EffectiveTool,
    editedArguments: Record<string, unknown>,
  ): void {
    if (!isPlainObject(editedArguments)) {
      throw new BadRequestError(
        'editedArguments failed JSON schema validation: expected a JSON object',
        'invalid_arguments',
      );
    }

    const ajv = new Ajv({ allErrors: true, strict: false });
    let validate: ReturnType<Ajv['compile']>;
    try {
      validate = ajv.compile(tool.inputSchema ?? { type: 'object' });
    } catch (err) {
      throw new BadRequestError(
        `Tool input JSON schema is invalid: ${err instanceof Error ? err.message : String(err)}`,
        'invalid_schema',
      );
    }

    const valid = validate(editedArguments);
    if (!valid) {
      const details = ajv.errorsText(validate.errors);
      throw new BadRequestError(
        `editedArguments failed JSON schema validation: ${details}`,
        'invalid_arguments',
        { errors: validate.errors ?? [] },
      );
    }
  }

  async getApproval(input: GetApprovalInput): Promise<ApprovalDoc>;
  async getApproval(
    approvalId: string,
    appId: string,
    externalUserId?: string,
  ): Promise<ApprovalDoc>;
  async getApproval(
    idOrInput: string | GetApprovalInput,
    appIdArg?: string,
    externalUserIdArg?: string,
  ): Promise<ApprovalDoc> {
    const approvalId = typeof idOrInput === 'string' ? idOrInput : idOrInput.approvalId;
    const appId = typeof idOrInput === 'string' ? appIdArg! : idOrInput.appId;
    const externalUserId =
      typeof idOrInput === 'string' ? externalUserIdArg : idOrInput.externalUserId;

    const doc = await this.store.getApproval(approvalId);
    return this.assertOwned(doc, approvalId, appId, externalUserId);
  }

  /**
   * Validates ownership and optional `editedArguments` against the tool's JSON Schema,
   * atomically claims `pending -> executing`, executes the tool with fresh `upstreamAuth`,
   * resumes the tool loop from `loopSnapshot`, and transitions the approval to `completed`
   * (or `failed` on unexpected errors so it is never left stuck in `executing`).
   */
  async confirmApproval(input: ConfirmApprovalInput): Promise<AgentTurnResult> {
    const existing = this.assertOwned(
      await this.store.getApproval(input.approvalId),
      input.approvalId,
      input.appId,
      input.externalUserId,
    );
    this.assertPendingNotExpired(existing);

    const ctx = await input.resolveContext(existing);
    const tool = ctx.tools.find((t) => t.name === existing.toolName);
    if (!tool) {
      throw new BadRequestError(
        `Tool "${existing.toolName}" is not available in current assistant scope`,
        'tool_unavailable',
      );
    }
    if (tool.policy === 'deny') {
      throw new ConflictError(
        `Tool "${existing.toolName}" is denied by current policy`,
        'tool_denied',
      );
    }

    if (input.editedArguments !== undefined) {
      this.validateEditedArguments(tool, input.editedArguments);
    }

    const claimed = await this.store.claimApproval(
      input.approvalId,
      input.appId,
      input.externalUserId,
      new Date(this.now()),
    );
    if (!claimed) {
      return this.throwConflictFromStore(input.approvalId, input.appId, input.externalUserId);
    }

    const argsToExecute = input.editedArguments ?? claimed.arguments;
    const secrets = collectUpstreamSecrets(input.upstreamAuth);

    try {
      const execStart = this.now();
      const toolResult = await ctx.executeTool(tool, argsToExecute, input.upstreamAuth);
      const latencyMs = Math.max(0, this.now() - execStart);
      const serializedResult = formatToolResultText(toolResult, secrets);

      const resumed = await continueFromSnapshot({
        store: this.store,
        appId: input.appId,
        sessionId: claimed.sessionId,
        assistantId: ctx.assistantId ?? claimed.assistantId,
        externalUserId: input.externalUserId,
        approval: claimed,
        toolResultContent: serializedResult,
        toolTrace: {
          toolName: claimed.toolName,
          toolCallId: claimed.loopSnapshot.toolCallId,
          policy: tool.policy,
          status: toolResult.ok ? 'executed' : 'error',
          ok: toolResult.ok,
          ...(toolResult.errorCode ? { errorCode: toolResult.errorCode } : {}),
          latencyMs,
        },
        chatProvider: ctx.chatProvider,
        model: ctx.model,
        tools: ctx.tools,
        executeTool: ctx.executeTool,
        upstreamAuth: input.upstreamAuth,
        decisionProvider: ctx.decisionProvider,
        writeGuardrail: ctx.writeGuardrail,
        loopConfig: ctx.loopConfig,
        maxTokens: ctx.maxTokens,
        temperature: ctx.temperature,
        jsonMode: ctx.jsonMode,
        now: this.now,
      });

      await this.store.updateApprovalStatus(
        claimed.id,
        'completed',
        new Date(this.now()),
        input.editedArguments !== undefined ? { editedArguments: input.editedArguments } : undefined,
      );

      return resumed;
    } catch (err) {
      await this.store
        .updateApprovalStatus(claimed.id, 'failed', new Date(this.now()))
        .catch(() => {});
      throw redactErrorSecrets(err, secrets);
    }
  }

  /**
   * Atomically transitions a pending approval to `rejected`, injects a synthetic
   * `rejected_by_user` tool result into `loopSnapshot`, and resumes the LLM loop
   * so it responds gracefully with valid paired `tool_call`/`tool_result` history.
   */
  async rejectApproval(input: RejectApprovalInput): Promise<AgentTurnResult> {
    const existing = this.assertOwned(
      await this.store.getApproval(input.approvalId),
      input.approvalId,
      input.appId,
      input.externalUserId,
    );
    this.assertPendingNotExpired(existing);

    const rejected = await this.store.rejectPendingApproval(
      input.approvalId,
      input.appId,
      input.externalUserId,
      new Date(this.now()),
    );
    if (!rejected) {
      return this.throwConflictFromStore(input.approvalId, input.appId, input.externalUserId);
    }

    const ctx = await input.resolveContext(rejected);
    const rejectionPayload = JSON.stringify({
      status: 'rejected_by_user',
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });

    try {
      return await continueFromSnapshot({
        store: this.store,
        appId: input.appId,
        sessionId: rejected.sessionId,
        assistantId: ctx.assistantId ?? rejected.assistantId,
        externalUserId: input.externalUserId,
        approval: rejected,
        toolResultContent: rejectionPayload,
        toolTrace: {
          toolName: rejected.toolName,
          toolCallId: rejected.loopSnapshot.toolCallId,
          policy: 'confirm',
          status: 'rejected',
          ok: false,
        },
        chatProvider: ctx.chatProvider,
        model: ctx.model,
        tools: ctx.tools,
        executeTool: ctx.executeTool,
        upstreamAuth: input.upstreamAuth,
        decisionProvider: ctx.decisionProvider,
        writeGuardrail: ctx.writeGuardrail,
        loopConfig: ctx.loopConfig,
        maxTokens: ctx.maxTokens,
        temperature: ctx.temperature,
        jsonMode: ctx.jsonMode,
        now: this.now,
      });
    } catch (err) {
      throw redactErrorSecrets(err, collectUpstreamSecrets(input.upstreamAuth));
    }
  }
}
