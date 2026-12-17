import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AgentOrchestrator, OrchestratorResult } from '../../runtime/orchestrator.js';
import { NotFoundError } from '../../runtime/toolLoop.js';
import type { AimianStore, ApprovalDoc, SessionDoc } from '../../storage/types.js';
import { requireScope } from '../authPlugin.js';

export interface RuntimeRoutesDeps {
  store: AimianStore;
  orchestrator: AgentOrchestrator;
}

const contentBlockSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

const messageInputSchema = z.union([
  z.string().min(1),
  z.array(contentBlockSchema).min(1),
]);

const upstreamAuthSchema = z.record(
  z.object({
    bearerToken: z.string().optional(),
    headers: z.record(z.string()).optional(),
  }),
);

const createSessionSchema = z.object({
  assistantId: z.string().trim().min(1),
  externalUserId: z.string().trim().min(1),
  metadata: z.record(z.unknown()).optional(),
});

const listSessionMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(500).optional(),
  onlyUncompacted: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

const sendSessionMessageSchema = z.object({
  message: messageInputSchema,
  externalUserId: z.string().trim().min(1).optional(),
  context: z.union([z.string(), z.record(z.unknown())]).optional(),
  upstreamAuth: upstreamAuthSchema.optional(),
  stream: z.boolean().optional().default(false),
  modelOverride: z.string().trim().min(1).optional(),
  maxTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  jsonMode: z.boolean().optional(),
});

const storedToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.unknown()),
});

const flexibleChatMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(contentBlockSchema)]),
  toolCalls: z.array(storedToolCallSchema).optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
});

const runStatelessSchema = z
  .object({
    input: messageInputSchema.optional(),
    messages: z.array(flexibleChatMessageSchema).optional(),
    externalUserId: z.string().trim().min(1).optional(),
    context: z.union([z.string(), z.record(z.unknown())]).optional(),
    upstreamAuth: upstreamAuthSchema.optional(),
    modelOverride: z.string().trim().min(1).optional(),
    responseFormat: z
      .union([
        z.enum(['text', 'json']),
        z.object({ type: z.enum(['text', 'json_object']) }),
      ])
      .optional(),
    jsonMode: z.boolean().optional(),
    maxTokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
    stream: z.boolean().optional().default(false),
  })
  .refine(
    (v) => v.input !== undefined || (v.messages !== undefined && v.messages.length > 0),
    'Either "input" or non-empty "messages" is required',
  );

const getApprovalQuerySchema = z.object({
  externalUserId: z.string().trim().min(1).optional(),
});

const confirmApprovalSchema = z.object({
  externalUserId: z.string().trim().min(1),
  upstreamAuth: upstreamAuthSchema.optional(),
  editedArguments: z.record(z.unknown()).optional(),
  assistantId: z.string().trim().min(1).optional(),
  modelOverride: z.string().trim().min(1).optional(),
});

const rejectApprovalSchema = z.object({
  externalUserId: z.string().trim().min(1),
  reason: z.string().optional(),
  upstreamAuth: upstreamAuthSchema.optional(),
  assistantId: z.string().trim().min(1).optional(),
  modelOverride: z.string().trim().min(1).optional(),
});

const decisionQuestionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('noul'),
    instructions: z.string().min(1),
  }),
  z.object({
    type: z.literal('choice'),
    instructions: z.string().min(1),
    criteria: z.record(z.string().min(1)).refine((c) => Object.keys(c).length > 0, {
      message: 'Choice criteria must have at least one entry',
    }),
  }),
]);

const runDecisionSchema = z.object({
  providerId: z.string().trim().min(1).optional(),
  input: z.string(),
  questions: z
    .record(decisionQuestionSchema)
    .refine((q) => Object.keys(q).length > 0, 'At least one question is required'),
  timeoutMs: z.number().int().positive().optional(),
  externalUserId: z.string().trim().min(1).optional(),
});

function sanitizeApproval(doc: ApprovalDoc) {
  const { loopSnapshot: _omit, ...rest } = doc;
  return rest;
}

function formatOrchestratorResponse(result: OrchestratorResult) {
  return {
    status: result.status,
    ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
    ...(result.message !== undefined ? { message: result.message } : {}),
    ...(result.content !== undefined ? { content: result.content } : {}),
    ...(result.model !== undefined ? { model: result.model } : {}),
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
    ...(result.approval !== undefined ? { approval: sanitizeApproval(result.approval) } : {}),
    toolTraces: result.toolTraces,
    ...(result.skippedByDecision ? { skippedByDecision: true } : {}),
    ...(result.decisionDegraded ? { decisionDegraded: true } : {}),
    ...(result.decisionResult !== undefined ? { decisionResult: result.decisionResult } : {}),
  };
}

function writeSseEvent(reply: FastifyReply, event: string, data: unknown): void {
  reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendOrchestratorSse(reply: FastifyReply, result: OrchestratorResult): void {
  const formatted = formatOrchestratorResponse(result);

  reply.header('Content-Type', 'text/event-stream; charset=utf-8');
  reply.header('Cache-Control', 'no-cache, no-transform');
  reply.header('Connection', 'keep-alive');
  reply.hijack();

  for (const [key, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) {
      reply.raw.setHeader(key, value as string | number | readonly string[]);
    }
  }
  reply.raw.statusCode = 200;

  for (const trace of result.toolTraces) {
    writeSseEvent(reply, 'tool_trace', trace);
  }
  if (result.content) {
    writeSseEvent(reply, 'delta', { text: result.content });
  }
  if (result.status === 'awaiting_approval') {
    writeSseEvent(reply, 'awaiting_approval', formatted);
  }
  writeSseEvent(reply, 'done', formatted);
  reply.raw.end();
}

async function requireOwnedSession(
  store: AimianStore,
  sessionId: string,
  appId: string,
): Promise<SessionDoc> {
  const session = await store.getSession(sessionId);
  if (!session || session.appId !== appId) {
    throw new NotFoundError(`Session "${sessionId}" not found`, 'session_not_found');
  }
  return session;
}

/**
 * Registers Runtime HTTP routes (Groups 4–6), strictly enforcing `runtime` scope
 * and `req.auth.appId` tenant isolation.
 */
export async function registerRuntimeRoutes(
  app: FastifyInstance,
  deps: RuntimeRoutesDeps,
): Promise<void> {
  const { store, orchestrator } = deps;

  app.addHook('preValidation', requireScope('runtime'));

  // --- Group 4: Sessions & Assistant Execution ---

  app.post('/v1/sessions', async (req, reply) => {
    const appId = req.auth!.appId;
    const body = createSessionSchema.parse(req.body);

    const assistant = await store.getAssistant(body.assistantId);
    if (!assistant || assistant.appId !== appId) {
      throw new NotFoundError(
        `Assistant "${body.assistantId}" not found`,
        'assistant_not_found',
      );
    }

    const now = new Date();
    const doc: SessionDoc = {
      id: `ses_${crypto.randomUUID()}`,
      appId,
      assistantId: assistant.id,
      externalUserId: body.externalUserId,
      ...(body.metadata !== undefined ? { metadata: body.metadata } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const created = await store.createSession(doc);
    return reply.code(201).send({
      ...created,
      sessionId: created.id,
    });
  });

  app.get('/v1/sessions/:id/messages', async (req) => {
    const appId = req.auth!.appId;
    const { id } = req.params as { id: string };
    const query = listSessionMessagesQuerySchema.parse(req.query);

    const session = await requireOwnedSession(store, id, appId);
    const messages = await store.listMessages(session.id, {
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.onlyUncompacted ? { onlyUncompacted: true } : {}),
    });

    return {
      sessionId: session.id,
      messages,
    };
  });

  app.post('/v1/sessions/:id/messages', async (req, reply) => {
    const appId = req.auth!.appId;
    const { id } = req.params as { id: string };
    const body = sendSessionMessageSchema.parse(req.body);

    const result = await orchestrator.sendSessionMessage({
      appId,
      sessionId: id,
      ...(body.externalUserId !== undefined ? { externalUserId: body.externalUserId } : {}),
      message: body.message,
      ...(body.context !== undefined ? { context: body.context } : {}),
      ...(body.upstreamAuth !== undefined ? { upstreamAuth: body.upstreamAuth } : {}),
      ...(body.modelOverride !== undefined ? { modelOverride: body.modelOverride } : {}),
      ...(body.maxTokens !== undefined ? { maxTokens: body.maxTokens } : {}),
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      ...(body.jsonMode !== undefined ? { jsonMode: body.jsonMode } : {}),
    });

    if (body.stream) {
      sendOrchestratorSse(reply, result);
      return reply;
    }

    return formatOrchestratorResponse(result);
  });

  app.delete('/v1/sessions/:id', async (req) => {
    const appId = req.auth!.appId;
    const { id } = req.params as { id: string };

    const session = await requireOwnedSession(store, id, appId);
    await store.deleteMessagesBySession(session.id);
    await store.deleteSession(session.id);

    return { deleted: true, id: session.id };
  });

  app.post('/v1/assistants/:id/run', async (req, reply) => {
    const appId = req.auth!.appId;
    const { id } = req.params as { id: string };
    const body = runStatelessSchema.parse(req.body);

    const result = await orchestrator.runStateless({
      appId,
      assistantId: id,
      ...(body.externalUserId !== undefined ? { externalUserId: body.externalUserId } : {}),
      ...(body.input !== undefined ? { input: body.input } : {}),
      ...(body.messages !== undefined ? { messages: body.messages } : {}),
      ...(body.context !== undefined ? { context: body.context } : {}),
      ...(body.upstreamAuth !== undefined ? { upstreamAuth: body.upstreamAuth } : {}),
      ...(body.modelOverride !== undefined ? { modelOverride: body.modelOverride } : {}),
      ...(body.responseFormat !== undefined ? { responseFormat: body.responseFormat } : {}),
      ...(body.jsonMode !== undefined ? { jsonMode: body.jsonMode } : {}),
      ...(body.maxTokens !== undefined ? { maxTokens: body.maxTokens } : {}),
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    });

    if (body.stream) {
      sendOrchestratorSse(reply, result);
      return reply;
    }

    return formatOrchestratorResponse(result);
  });

  // --- Group 5: Approvals ---

  app.get('/v1/approvals/:id', async (req) => {
    const appId = req.auth!.appId;
    const { id } = req.params as { id: string };
    const query = getApprovalQuerySchema.parse(req.query);

    const approval = await orchestrator.getApproval({
      approvalId: id,
      appId,
      ...(query.externalUserId !== undefined ? { externalUserId: query.externalUserId } : {}),
    });

    return sanitizeApproval(approval);
  });

  app.post('/v1/approvals/:id/confirm', async (req) => {
    const appId = req.auth!.appId;
    const { id } = req.params as { id: string };
    const body = confirmApprovalSchema.parse(req.body);

    const result = await orchestrator.confirmApproval({
      approvalId: id,
      appId,
      externalUserId: body.externalUserId,
      ...(body.editedArguments !== undefined ? { editedArguments: body.editedArguments } : {}),
      ...(body.upstreamAuth !== undefined ? { upstreamAuth: body.upstreamAuth } : {}),
      ...(body.assistantId !== undefined ? { assistantId: body.assistantId } : {}),
      ...(body.modelOverride !== undefined ? { modelOverride: body.modelOverride } : {}),
    });

    return formatOrchestratorResponse(result);
  });

  app.post('/v1/approvals/:id/reject', async (req) => {
    const appId = req.auth!.appId;
    const { id } = req.params as { id: string };
    const body = rejectApprovalSchema.parse(req.body);

    const result = await orchestrator.rejectApproval({
      approvalId: id,
      appId,
      externalUserId: body.externalUserId,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
      ...(body.upstreamAuth !== undefined ? { upstreamAuth: body.upstreamAuth } : {}),
      ...(body.assistantId !== undefined ? { assistantId: body.assistantId } : {}),
      ...(body.modelOverride !== undefined ? { modelOverride: body.modelOverride } : {}),
    });

    return formatOrchestratorResponse(result);
  });

  // --- Group 6: Direct Decision Layer ---

  app.post('/v1/decisions', async (req) => {
    const appId = req.auth!.appId;
    const body = runDecisionSchema.parse(req.body);

    return orchestrator.runDecision({
      appId,
      ...(body.providerId !== undefined ? { providerId: body.providerId } : {}),
      input: body.input,
      questions: body.questions,
      ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
      ...(body.externalUserId !== undefined ? { externalUserId: body.externalUserId } : {}),
    });
  });
}
