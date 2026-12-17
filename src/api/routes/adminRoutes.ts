import { registerSkillRoutes } from './skillRoutes.js';
import { linkedSkills, skillIds } from '../../runtime/skills.js';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AimianConfig } from '../../config.js';
import type { ExternalMcpHub } from '../../mcp/clients.js';
import { parseJsonManifest, parseOpenApiSpec } from '../../mcp/parser.js';
import { resolveEffectiveToolsForApp } from '../../mcp/router.js';
import type { ManifestEndpoint } from '../../mcp/types.js';
import type { ProviderRegistry } from '../../providers/registry.js';
import { BadRequestError, ConflictError, NotFoundError, AimianError } from '../../runtime/toolLoop.js';
import { decryptSecret, encryptSecret, generateApiKey, hashApiKey } from '../../security/crypto.js';
import { redactSecrets } from '../../security/redact.js';
import { assertOutboundUrlAllowed, type SsrfOptions } from '../../security/ssrf.js';
import type {
  AimianStore,
  ApiKeyDoc,
  AssistantDoc,
  AuthConfig,
  McpApiSpecDoc,
  McpServerDoc,
  NormalizedTool,
  ProviderDoc,
  ProviderOptions,
  ProviderRole,
} from '../../storage/types.js';
import { requireScope } from '../authPlugin.js';

export interface AdminRoutesDeps {
  config: AimianConfig;
  store: AimianStore;
  registry: ProviderRegistry;
  mcpHub: ExternalMcpHub;
  ssrf: SsrfOptions;
}

const CHAT_ADAPTERS = new Set(['openai-compat', 'anthropic', 'gemini']);
const DECISION_ADAPTERS = new Set(['gemini-decision-2', 'llm-decision-fallback']);

const authConfigSchema = z.object({
  type: z.enum(['none', 'service_secret', 'forward_user_token', 'forward_headers']),
  headerName: z.string().trim().min(1).optional(),
  scheme: z.string().optional(),
  allowedHeaders: z.array(z.string().trim().min(1)).optional(),
});

const createApiKeySchema = z.object({
  allowReveal: z.boolean().optional().default(false),
  appId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  scopes: z.array(z.enum(['admin', 'runtime'])).min(1),
  allowedNamespaces: z.array(z.string().trim().min(1)).default([]),
  rateLimitPerMin: z.number().int().positive().optional(),
  active: z.boolean().optional().default(true),
});

const listApiKeysQuerySchema = z.object({
  appId: z.string().trim().min(1).optional(),
});

const createProviderSchema = z.object({
  name: z.string().trim().min(1),
  ownerAppId: z.string().trim().min(1).nullable().optional().default(null),
  role: z.enum(['chat', 'decision']),
  adapter: z.string().trim().min(1),
  baseUrl: z.string().trim().optional().default(''),
  defaultModel: z.string().trim().optional().default(''),
  apiKey: z.string().optional().default(''),
  isDefault: z.boolean().optional().default(false),
  options: z.record(z.unknown()).optional().default({}),
});

const updateProviderSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    ownerAppId: z.string().trim().min(1).nullable().optional(),
    role: z.enum(['chat', 'decision']).optional(),
    adapter: z.string().trim().min(1).optional(),
    baseUrl: z.string().trim().optional(),
    defaultModel: z.string().trim().optional(),
    apiKey: z.string().optional(),
    isDefault: z.boolean().optional(),
    options: z.record(z.unknown()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'At least one field must be provided');

const visibilityQuerySchema = z.object({
  appId: z.string().trim().min(1).optional(),
  ownerAppId: z.string().trim().optional(),
});

const deleteProviderQuerySchema = z.object({
  force: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((v) => v === true || v === 'true' || v === '1'),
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

const decisionPolicySchema = z.object({
  routing: z
    .object({
      questions: z.record(decisionQuestionSchema),
      tagMap: z.record(z.record(z.array(z.string()))).optional(),
      injectHintPrompt: z.boolean().optional(),
    })
    .optional(),
  skipRule: z
    .object({
      questionKey: z.string().min(1),
      threshold: z.number().min(0).max(1).optional(),
      expectedChoice: z.string().min(1).optional(),
      skipResponseText: z.string().optional(),
      persistSkipped: z.boolean().optional(),
    })
    .optional(),
  writeGuardrail: z
    .object({
      instructions: z.string().min(1),
      minConfidence: z.number().min(0).max(1),
    })
    .optional(),
  injectHintPrompt: z.boolean().optional(),
});

const loopConfigSchema = z.object({
  maxRounds: z.number().int().positive().optional(),
  deadlineMs: z.number().int().positive().optional(),
  reserveFinalMs: z.number().int().nonnegative().optional(),
  maxToolChars: z.number().int().positive().optional(),
  approvalTtlMinutes: z.number().int().positive().optional(),
});

const memoryConfigSchema = z.object({
  maxRecentMessages: z.number().int().nonnegative().optional(),
  compactThreshold: z.number().int().positive().optional(),
});

const createAssistantSchema = z.object({
  skillIds: skillIds.optional(),
  appId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  systemPrompt: z.string().default(''),
  chatProviderId: z.string().trim().min(1),
  modelOverride: z.string().trim().min(1).optional(),
  decisionProviderId: z.string().trim().min(1).optional(),
  decisionPolicy: decisionPolicySchema.optional(),
  allowedNamespaces: z.array(z.string().trim().min(1)).default([]),
  allowedTools: z.array(z.string().trim().min(1)).default([]),
  deniedTools: z.array(z.string().trim().min(1)).default([]),
  loopConfig: loopConfigSchema.optional(),
  memoryConfig: memoryConfigSchema.optional(),
});

const updateAssistantSchema = z
  .object({
    skillIds: skillIds.optional(),
    appId: z.string().trim().min(1).optional(),
    name: z.string().trim().min(1).optional(),
    systemPrompt: z.string().optional(),
    chatProviderId: z.string().trim().min(1).optional(),
    modelOverride: z.string().trim().min(1).nullable().optional(),
    decisionProviderId: z.string().trim().min(1).nullable().optional(),
    decisionPolicy: decisionPolicySchema.nullable().optional(),
    allowedNamespaces: z.array(z.string().trim().min(1)).optional(),
    allowedTools: z.array(z.string().trim().min(1)).optional(),
    deniedTools: z.array(z.string().trim().min(1)).optional(),
    loopConfig: loopConfigSchema.optional(),
    memoryConfig: memoryConfigSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'At least one field must be provided');

const manifestEndpointSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().optional(),
  method: z.string().trim().min(1),
  path: z.string().trim().min(1),
  pathParams: z.record(z.record(z.unknown())).optional(),
  querySchema: z.record(z.unknown()).optional(),
  bodySchema: z.record(z.unknown()).optional(),
  headers: z.record(z.unknown()).optional(),
  policy: z.enum(['auto', 'confirm', 'deny']).optional(),
  tags: z.array(z.string()).optional(),
});

const createApiSpecSchema = z.object({
  namespace: z.string().trim().min(1),
  ownerAppId: z.string().trim().min(1).nullable().optional().default(null),
  format: z.enum(['openapi', 'manifest']),
  baseUrl: z.string().trim().optional(),
  baseUrlOverride: z.string().trim().optional(),
  authConfig: authConfigSchema.optional().default({ type: 'none' }),
  serviceSecret: z.string().optional(),
  secret: z.string().optional(),
  defaultWritePolicy: z.enum(['auto', 'confirm', 'deny']).optional(),
  spec: z.union([z.string().min(1), z.record(z.unknown())]).optional(),
  endpoints: z.array(manifestEndpointSchema).optional(),
});

const updateApiSpecSchema = z
  .object({
    namespace: z.string().trim().min(1).optional(),
    ownerAppId: z.string().trim().min(1).nullable().optional(),
    format: z.enum(['openapi', 'manifest']).optional(),
    baseUrl: z.string().trim().optional(),
    baseUrlOverride: z.string().trim().optional(),
    authConfig: authConfigSchema.optional(),
    serviceSecret: z.string().optional(),
    secret: z.string().optional(),
    defaultWritePolicy: z.enum(['auto', 'confirm', 'deny']).optional(),
    spec: z.union([z.string().min(1), z.record(z.unknown())]).optional(),
    endpoints: z.array(manifestEndpointSchema).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'At least one field must be provided');

const createMcpServerSchema = z
  .object({
    namespace: z.string().trim().min(1),
    ownerAppId: z.string().trim().min(1).nullable().optional().default(null),
    transport: z.literal('streamable-http').default('streamable-http'),
    url: z.string().trim().min(1),
    authConfig: authConfigSchema.optional().default({ type: 'none' }),
    serviceSecret: z.string().optional(),
    secret: z.string().optional(),
    authToken: z.string().optional(),
    defaultPolicy: z.enum(['auto', 'confirm', 'deny']).optional(),
  })
  .strict();

const listToolsQuerySchema = z.object({
  appId: z.string().trim().min(1).optional(),
  namespace: z.string().trim().min(1).optional(),
  ownerAppId: z.string().trim().optional(),
  sourceType: z.enum(['api', 'mcp_server', 'meta']).optional(),
  policy: z.enum(['auto', 'confirm', 'deny']).optional(),
  tag: z.string().trim().min(1).optional(),
});

const updateToolPolicySchema = z.object({
  ownerAppId: z.string().trim().min(1).nullable().optional().default(null),
  policy: z.enum(['auto', 'confirm', 'deny']),
  tags: z.array(z.string().trim().min(1)).optional(),
  descriptionOverride: z.string().optional(),
});

function sanitizeApiKey(doc: ApiKeyDoc) {
  const { keyHash: _omit, encryptedRuntimeKey, ...rest } = doc;
  return { ...rest, canReveal: !!encryptedRuntimeKey && doc.active && !doc.scopes.includes('admin') };
}

function sanitizeProvider(doc: ProviderDoc) {
  const { encryptedApiKey, ...rest } = doc;
  return {
    ...rest,
    hasApiKey: encryptedApiKey.length > 0,
  };
}

function sanitizeApiSpec(doc: McpApiSpecDoc) {
  const { encryptedSecret, ...rest } = doc;
  return {
    ...rest,
    hasSecret: Boolean(encryptedSecret && encryptedSecret.length > 0),
    tools: doc.normalizedTools,
  };
}

function sanitizeMcpServer(doc: McpServerDoc) {
  const { encryptedAuth, ...rest } = doc;
  return {
    ...rest,
    hasAuth: Boolean(encryptedAuth && encryptedAuth.length > 0),
  };
}

function assertHttpUrl(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BadRequestError(`Invalid ${label}: ${rawUrl}`, 'invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestError(`${label} must use http or https protocol`, 'invalid_url');
  }
  return rawUrl;
}

async function assertSsrfAllowed(url: string, ssrf: SsrfOptions): Promise<void> {
  try {
    await assertOutboundUrlAllowed(url, ssrf);
  } catch (err) {
    throw new BadRequestError(
      err instanceof Error ? err.message : String(err),
      'ssrf_blocked',
    );
  }
}

function validateProviderConfig(input: {
  role: ProviderRole;
  adapter: string;
  baseUrl: string;
  defaultModel: string;
}): void {
  if (input.role === 'chat' && DECISION_ADAPTERS.has(input.adapter)) {
    throw new BadRequestError(
      `Adapter "${input.adapter}" requires role "decision"`,
      'invalid_provider',
    );
  }
  if (input.role === 'decision' && CHAT_ADAPTERS.has(input.adapter)) {
    throw new BadRequestError(
      `Adapter "${input.adapter}" requires role "chat"`,
      'invalid_provider',
    );
  }
  if (input.role === 'chat' && !input.baseUrl.trim()) {
    throw new BadRequestError(
      'baseUrl is required for chat providers',
      'invalid_provider',
    );
  }
  if (input.baseUrl) {
    assertHttpUrl(input.baseUrl, 'provider baseUrl');
  }
  if (input.role === 'chat' && !input.defaultModel) {
    throw new BadRequestError(
      'defaultModel is required for chat providers',
      'invalid_provider',
    );
  }
}

async function assertVisibleProviderRole(
  store: AimianStore,
  providerId: string,
  appId: string,
  expectedRole: ProviderRole,
): Promise<void> {
  const doc = await store.getProvider(providerId);
  if (!doc || (doc.ownerAppId !== null && doc.ownerAppId !== appId)) {
    throw new BadRequestError(
      `Provider "${providerId}" not found for app "${appId}"`,
      'invalid_provider',
    );
  }
  if (doc.role !== expectedRole) {
    throw new BadRequestError(
      `Provider "${providerId}" has role "${doc.role}", expected "${expectedRole}"`,
      'invalid_provider_role',
    );
  }
}

async function assertAssistantProvidersValid(
  store: AimianStore,
  appId: string,
  chatProviderId: string,
  decisionProviderId?: string,
): Promise<void> {
  await assertVisibleProviderRole(store, chatProviderId, appId, 'chat');
  if (decisionProviderId) {
    await assertVisibleProviderRole(store, decisionProviderId, appId, 'decision');
  }
}

function resolveVisibilityAppId(query: {
  appId?: string;
  ownerAppId?: string;
}): string | null {
  return (
    query.appId ??
    (query.ownerAppId && query.ownerAppId !== 'null' ? query.ownerAppId : null)
  );
}

function resolveSecretValue(
  primary: string | undefined,
  ...fallbacks: Array<string | undefined>
): string | undefined {
  if (primary !== undefined) return primary;
  for (const fb of fallbacks) {
    if (fb !== undefined) return fb;
  }
  return undefined;
}

function parseSpecTools(input: {
  format: 'openapi' | 'manifest';
  namespace: string;
  baseUrl?: string;
  baseUrlOverride?: string;
  spec?: Record<string, unknown> | string;
  endpoints?: ManifestEndpoint[];
  defaultWritePolicy?: 'auto' | 'confirm' | 'deny';
}): {
  baseUrl: string;
  spec: Record<string, unknown> | string;
  normalizedTools: NormalizedTool[];
} {
  try {
    if (input.format === 'openapi') {
      if (input.spec === undefined) {
        throw new BadRequestError(
          '"spec" is required when format is "openapi"',
          'invalid_api_spec',
        );
      }
      const parsed = parseOpenApiSpec({
        namespace: input.namespace,
        spec: input.spec,
        baseUrlOverride: input.baseUrlOverride ?? input.baseUrl,
        defaultWritePolicy: input.defaultWritePolicy,
      });
      return {
        baseUrl: parsed.baseUrl,
        spec: input.spec,
        normalizedTools: parsed.tools,
      };
    }

    const baseUrl = (input.baseUrlOverride && input.baseUrlOverride.trim()) || input.baseUrl;
    if (!baseUrl) {
      throw new BadRequestError(
        '"baseUrl" is required when format is "manifest"',
        'invalid_api_spec',
      );
    }
    const specObj =
      typeof input.spec === 'object' && input.spec !== null ? input.spec : undefined;
    const rawEndpoints =
      input.endpoints ??
      (specObj && Array.isArray(specObj.endpoints)
        ? z.array(manifestEndpointSchema).parse(specObj.endpoints)
        : undefined);

    if (!rawEndpoints || rawEndpoints.length === 0) {
      throw new BadRequestError(
        '"endpoints" must be a non-empty array when format is "manifest"',
        'invalid_api_spec',
      );
    }

    const tools = parseJsonManifest({
      namespace: input.namespace,
      baseUrl,
      endpoints: rawEndpoints,
      defaultWritePolicy: input.defaultWritePolicy,
    });
    return {
      baseUrl: baseUrl.trim().replace(/\/+$/, ''),
      spec: input.spec ?? { endpoints: rawEndpoints },
      normalizedTools: tools,
    };
  } catch (err) {
    if (err instanceof AimianError) {
      throw err;
    }
    throw new BadRequestError(
      err instanceof Error ? err.message : String(err),
      'invalid_api_spec',
    );
  }
}

function isOwnerMatch(docOwner: string | null, queryOwner: string | undefined): boolean {
  if (queryOwner === undefined) return true;
  if (queryOwner === 'null' || queryOwner === '') {
    return docOwner === null;
  }
  return docOwner === queryOwner;
}

/**
 * Registers Admin HTTP routes (Groups 0–3), requiring the `admin` API key scope.
 */
export async function registerAdminRoutes(
  app: FastifyInstance,
  deps: AdminRoutesDeps,
): Promise<void> {
  const { config, store, registry, mcpHub, ssrf } = deps;

  app.addHook('preValidation', requireScope('admin'));
  registerSkillRoutes(app, deps);

  // --- Group 0: API Keys ---

  app.post('/v1/api-keys', async (req, reply) => {
    const body = createApiKeySchema.parse(req.body);
    if (body.allowReveal && (body.scopes.includes('admin') || req.headers['x-aimian-api-key'] !== undefined)) {
      return reply.code(403).send({ error: 'console_runtime_only' });
    }
    reply.header('Cache-Control', 'no-store');
    const generated = generateApiKey();
    const now = new Date();

    const doc: ApiKeyDoc = {
      id: `key_${crypto.randomUUID()}`,
      name: body.name,
      appId: body.appId,
      keyHash: generated.hash,
      ...(body.allowReveal ? { encryptedRuntimeKey: encryptSecret(generated.plaintext, config.encryptionKey) } : {}),
      keyPrefix: generated.prefix,
      scopes: body.scopes,
      allowedNamespaces: body.allowedNamespaces,
      ...(body.rateLimitPerMin !== undefined ? { rateLimitPerMin: body.rateLimitPerMin } : {}),
      active: body.active,
      createdAt: now,
      updatedAt: now,
    };

    const created = await store.createApiKey(doc);
    return reply.code(201).send({
      ...sanitizeApiKey(created),
      key: generated.plaintext,
    });
  });

  app.get('/v1/api-keys', async (req) => {
    const query = listApiKeysQuerySchema.parse(req.query);
    const keys = await store.listApiKeys(query.appId);
    return { apiKeys: keys.map(sanitizeApiKey) };
  });

  // Admin scope is required above. Only a signed-in console session may reveal a key.
  app.post('/v1/api-keys/:id/reveal', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (req.headers['x-aimian-api-key'] !== undefined || req.headers['x-aimian-console'] !== '1') {
      return reply.code(403).send({ error: 'console_only' });
    }
    const { id } = req.params as { id: string };
    const doc = (await store.listApiKeys()).find(item => item.id === id);
    if (!doc?.active || !doc.encryptedRuntimeKey || doc.scopes.includes('admin')) {
      return reply.code(404).send({ error: 'key_not_recoverable' });
    }
    const key = decryptSecret(doc.encryptedRuntimeKey, config.encryptionKey);
    if (hashApiKey(key) !== doc.keyHash) return reply.code(409).send({ error: 'key_mismatch' });
    return { key };
  });

  app.delete('/v1/api-keys/:id', async (req) => {
    const { id } = req.params as { id: string };
    const deleted = await store.deleteApiKey(id);
    if (!deleted) {
      throw new NotFoundError(`API key "${id}" not found`, 'api_key_not_found');
    }
    return { deleted: true, id };
  });

  // --- Group 1: AI Providers ---

  app.post('/v1/providers', async (req, reply) => {
    const body = createProviderSchema.parse(req.body);
    validateProviderConfig({
      role: body.role,
      adapter: body.adapter,
      baseUrl: body.baseUrl,
      defaultModel: body.defaultModel,
    });
    if (body.baseUrl) {
      await assertSsrfAllowed(body.baseUrl, ssrf);
    }

    const encryptedApiKey = body.apiKey
      ? encryptSecret(body.apiKey, config.encryptionKey)
      : '';
    const now = new Date();

    const doc: ProviderDoc = {
      id: `prv_${crypto.randomUUID()}`,
      name: body.name,
      ownerAppId: body.ownerAppId,
      role: body.role,
      adapter: body.adapter,
      baseUrl: body.baseUrl,
      defaultModel: body.defaultModel,
      encryptedApiKey,
      isDefault: body.isDefault,
      options: body.options as ProviderOptions,
      createdAt: now,
      updatedAt: now,
    };

    const created = await store.createProvider(doc);
    return reply.code(201).send(sanitizeProvider(created));
  });

  app.get('/v1/providers', async (req) => {
    const query = visibilityQuerySchema.parse(req.query);
    const providers = await store.findVisibleProviders(resolveVisibilityAppId(query));
    const filtered = providers.filter((p) => isOwnerMatch(p.ownerAppId, query.ownerAppId));
    return { providers: filtered.map(sanitizeProvider) };
  });

  app.patch('/v1/providers/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = updateProviderSchema.parse(req.body);
    const existing = await store.getProvider(id);
    if (!existing) {
      throw new NotFoundError(`Provider "${id}" not found`, 'provider_not_found');
    }

    const nextRole = body.role ?? existing.role;
    const nextAdapter = body.adapter ?? existing.adapter;
    const nextBaseUrl = body.baseUrl ?? existing.baseUrl;
    const nextModel = body.defaultModel ?? existing.defaultModel;
    validateProviderConfig({
      role: nextRole,
      adapter: nextAdapter,
      baseUrl: nextBaseUrl,
      defaultModel: nextModel,
    });
    if (nextBaseUrl) {
      await assertSsrfAllowed(nextBaseUrl, ssrf);
    }

    const patch: Partial<Omit<ProviderDoc, 'id' | 'createdAt'>> = {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.ownerAppId !== undefined ? { ownerAppId: body.ownerAppId } : {}),
      ...(body.role !== undefined ? { role: body.role } : {}),
      ...(body.adapter !== undefined ? { adapter: body.adapter } : {}),
      ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
      ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel } : {}),
      ...(body.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
      ...(body.options !== undefined ? { options: body.options as ProviderOptions } : {}),
      ...(body.apiKey !== undefined
        ? {
            encryptedApiKey: body.apiKey
              ? encryptSecret(body.apiKey, config.encryptionKey)
              : '',
          }
        : {}),
      updatedAt: new Date(),
    };

    const updated = await store.updateProvider(id, patch);
    if (!updated) {
      throw new NotFoundError(`Provider "${id}" not found`, 'provider_not_found');
    }
    return sanitizeProvider(updated);
  });

  app.delete('/v1/providers/:id', async (req) => {
    const { id } = req.params as { id: string };
    const query = deleteProviderQuerySchema.parse(req.query);
    const existing = await store.getProvider(id);
    if (!existing) {
      throw new NotFoundError(`Provider "${id}" not found`, 'provider_not_found');
    }

    if (!query.force) {
      const refCount = await store.countAssistantsUsingProvider(id);
      if (refCount > 0) {
        throw new ConflictError(
          `Provider "${id}" is still referenced by ${refCount} assistant(s); pass ?force=true to delete`,
          'provider_in_use',
          { assistantCount: refCount },
        );
      }
    }

    await store.deleteProvider(id);
    return { deleted: true, id };
  });

  app.post('/v1/providers/:id/test', async (req) => {
    const { id } = req.params as { id: string };
    const doc = await store.getProvider(id);
    if (!doc) {
      throw new NotFoundError(`Provider "${id}" not found`, 'provider_not_found');
    }

    if (doc.baseUrl) {
      await assertSsrfAllowed(doc.baseUrl, ssrf);
    }

    const secrets = doc.encryptedApiKey
      ? [decryptSecret(doc.encryptedApiKey, config.encryptionKey)]
      : [];
    const startMs = Date.now();

    try {
      if (doc.role === 'chat') {
        const provider = registry.getChatProvider(doc);
        const res = await provider.complete({
          model: doc.defaultModel,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK' }] }],
          maxTokens: 16,
          timeoutMs: 10_000,
        });
        return {
          ok: true,
          providerId: doc.id,
          role: doc.role,
          model: res.model ?? doc.defaultModel,
          latencyMs: Math.max(0, Date.now() - startMs),
          sampleOutput: res.content,
        };
      }

      let fallbackChat;
      if (doc.adapter !== 'gemini-decision-2') {
        const fallbackId = doc.options?.fallbackChatProviderId;
        if (!fallbackId) {
          throw new BadRequestError(
            `Decision adapter "${doc.adapter}" requires options.fallbackChatProviderId`,
            'invalid_provider',
          );
        }
        const fallbackDoc = await store.getProvider(fallbackId);
        if (!fallbackDoc || fallbackDoc.role !== 'chat') {
          throw new BadRequestError(
            `Fallback chat provider "${fallbackId}" not found or invalid`,
            'invalid_provider',
          );
        }
        if (fallbackDoc.ownerAppId !== null && fallbackDoc.ownerAppId !== doc.ownerAppId) {
          throw new BadRequestError(
            `Fallback chat provider "${fallbackId}" is not visible to provider "${doc.id}"`,
            'invalid_provider',
          );
        }
        if (fallbackDoc.baseUrl) {
          await assertSsrfAllowed(fallbackDoc.baseUrl, ssrf);
        }
        if (fallbackDoc.encryptedApiKey) {
          secrets.push(decryptSecret(fallbackDoc.encryptedApiKey, config.encryptionKey));
        }
        fallbackChat = registry.getChatProvider(fallbackDoc);
      }

      const decisionProvider = registry.getDecisionProvider(doc, fallbackChat);
      const res = await decisionProvider.decide({
        input: 'ping',
        questions: {
          ok: {
            type: 'noul',
            instructions: 'Return true if this is a connectivity test ping.',
          },
        },
        timeoutMs: 5_000,
      });

      return {
        ok: true,
        providerId: doc.id,
        role: doc.role,
        model: res.model,
        latencyMs: Math.max(0, Date.now() - startMs),
        answers: res.answers,
      };
    } catch (err) {
      if (err instanceof AimianError) {
        throw err;
      }
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        providerId: doc.id,
        role: doc.role,
        latencyMs: Math.max(0, Date.now() - startMs),
        error: redactSecrets(rawMessage, secrets),
      };
    }
  });

  // --- Group 2: Assistant Profiles ---

  app.post('/v1/assistants', async (req, reply) => {
    const body = createAssistantSchema.parse(req.body);
    await assertAssistantProvidersValid(
      store,
      body.appId,
      body.chatProviderId,
      body.decisionProviderId,
    );

    const now = new Date();
    await linkedSkills(store, body.appId, body.skillIds);
    const doc: AssistantDoc = {
      ...(body.skillIds ? { skillIds: body.skillIds } : {}),
      id: `ast_${crypto.randomUUID()}`,
      appId: body.appId,
      name: body.name,
      systemPrompt: body.systemPrompt,
      chatProviderId: body.chatProviderId,
      ...(body.modelOverride !== undefined ? { modelOverride: body.modelOverride } : {}),
      ...(body.decisionProviderId !== undefined
        ? { decisionProviderId: body.decisionProviderId }
        : {}),
      ...(body.decisionPolicy !== undefined ? { decisionPolicy: body.decisionPolicy } : {}),
      allowedNamespaces: body.allowedNamespaces,
      allowedTools: body.allowedTools,
      deniedTools: body.deniedTools,
      ...(body.loopConfig !== undefined ? { loopConfig: body.loopConfig } : {}),
      ...(body.memoryConfig !== undefined ? { memoryConfig: body.memoryConfig } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const created = await store.createAssistant(doc);
    return reply.code(201).send(created);
  });

  app.get('/v1/assistants', async (req) => {
    const query = listApiKeysQuerySchema.parse(req.query);
    const assistants = await store.listAssistants(query.appId);
    return { assistants };
  });

  app.get('/v1/assistants/:id', async (req) => {
    const { id } = req.params as { id: string };
    const assistant = await store.getAssistant(id);
    if (!assistant) {
      throw new NotFoundError(`Assistant "${id}" not found`, 'assistant_not_found');
    }
    return assistant;
  });

  app.patch('/v1/assistants/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = updateAssistantSchema.parse(req.body);
    const existing = await store.getAssistant(id);
    if (!existing) {
      throw new NotFoundError(`Assistant "${id}" not found`, 'assistant_not_found');
    }

    const nextAppId = body.appId ?? existing.appId;
    const nextChatProviderId = body.chatProviderId ?? existing.chatProviderId;
    const nextDecisionProviderId =
      body.decisionProviderId !== undefined
        ? body.decisionProviderId ?? undefined
        : existing.decisionProviderId;

    if (
      body.appId !== undefined ||
      body.chatProviderId !== undefined ||
      body.decisionProviderId !== undefined
    ) {
      await assertAssistantProvidersValid(
        store,
        nextAppId,
        nextChatProviderId,
        nextDecisionProviderId,
      );
    }

    await linkedSkills(store, nextAppId, body.skillIds ?? existing.skillIds);
    const updated = await store.updateAssistant(id, {
      ...body,
      updatedAt: new Date(),
    });
    if (!updated) {
      throw new NotFoundError(`Assistant "${id}" not found`, 'assistant_not_found');
    }
    return updated;
  });

  app.delete('/v1/assistants/:id', async (req) => {
    const { id } = req.params as { id: string };
    const deleted = await store.deleteAssistant(id);
    if (!deleted) {
      throw new NotFoundError(`Assistant "${id}" not found`, 'assistant_not_found');
    }
    return { deleted: true, id };
  });

  // --- Group 3: API-to-MCP Specs, External MCP Servers, Tools & Policies ---

  app.post('/v1/mcp/apis', async (req, reply) => {
    const body = createApiSpecSchema.parse(req.body);
    const rawSecret = resolveSecretValue(body.serviceSecret, body.secret);
    if (body.authConfig.type === 'service_secret' && (!rawSecret || !rawSecret.trim())) {
      throw new BadRequestError(
        'serviceSecret is required when authConfig.type is "service_secret"',
        'missing_service_secret',
      );
    }

    const parsed = parseSpecTools({
      format: body.format,
      namespace: body.namespace,
      baseUrl: body.baseUrl,
      baseUrlOverride: body.baseUrlOverride,
      spec: body.spec,
      endpoints: body.endpoints,
      defaultWritePolicy: body.defaultWritePolicy,
    });

    const encryptedSecret =
      rawSecret && rawSecret.length > 0
        ? encryptSecret(rawSecret, config.encryptionKey)
        : undefined;
    const now = new Date();

    const doc: McpApiSpecDoc = {
      id: `api_${crypto.randomUUID()}`,
      ownerAppId: body.ownerAppId,
      namespace: body.namespace,
      format: body.format,
      baseUrl: parsed.baseUrl,
      authConfig: body.authConfig as AuthConfig,
      ...(encryptedSecret !== undefined ? { encryptedSecret } : {}),
      spec: parsed.spec,
      normalizedTools: parsed.normalizedTools,
      createdAt: now,
      updatedAt: now,
    };

    const created = await store.createApiSpec(doc);
    return reply.code(201).send(sanitizeApiSpec(created));
  });

  app.get('/v1/mcp/apis', async (req) => {
    const query = visibilityQuerySchema.parse(req.query);
    const apis = await store.findVisibleApiSpecs(resolveVisibilityAppId(query));
    const filtered = apis.filter((a) => isOwnerMatch(a.ownerAppId, query.ownerAppId));
    return { apis: filtered.map(sanitizeApiSpec) };
  });

  app.patch('/v1/mcp/apis/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = updateApiSpecSchema.parse(req.body);
    const existing = await store.getApiSpec(id);
    if (!existing) {
      throw new NotFoundError(`API spec "${id}" not found`, 'api_spec_not_found');
    }

    const nextFormat = body.format ?? existing.format;
    const nextNamespace = body.namespace ?? existing.namespace;
    const nextAuthConfig = (body.authConfig ?? existing.authConfig) as AuthConfig;
    const rawSecret = resolveSecretValue(body.serviceSecret, body.secret);

    let nextEncryptedSecret = existing.encryptedSecret;
    if (rawSecret !== undefined) {
      nextEncryptedSecret =
        rawSecret.trim().length > 0 ? encryptSecret(rawSecret, config.encryptionKey) : '';
    }
    if (nextAuthConfig.type === 'service_secret' && !nextEncryptedSecret) {
      throw new BadRequestError(
        'serviceSecret is required when authConfig.type is "service_secret"',
        'missing_service_secret',
      );
    }

    const needsReparse =
      body.spec !== undefined ||
      body.endpoints !== undefined ||
      body.baseUrl !== undefined ||
      body.baseUrlOverride !== undefined ||
      body.namespace !== undefined ||
      body.format !== undefined ||
      body.defaultWritePolicy !== undefined;

    let parsedResult:
      | {
          baseUrl: string;
          spec: Record<string, unknown> | string;
          normalizedTools: NormalizedTool[];
        }
      | undefined;

    if (needsReparse) {
      parsedResult = parseSpecTools({
        format: nextFormat,
        namespace: nextNamespace,
        baseUrl: body.baseUrl ?? existing.baseUrl,
        baseUrlOverride: body.baseUrlOverride,
        spec: body.endpoints !== undefined ? undefined : (body.spec ?? existing.spec),
        endpoints: body.endpoints,
        defaultWritePolicy: body.defaultWritePolicy,
      });
    }

    const updated = await store.updateApiSpec(id, {
      ...(body.ownerAppId !== undefined ? { ownerAppId: body.ownerAppId } : {}),
      namespace: nextNamespace,
      format: nextFormat,
      authConfig: nextAuthConfig,
      ...(rawSecret !== undefined ? { encryptedSecret: nextEncryptedSecret } : {}),
      ...(parsedResult
        ? {
            baseUrl: parsedResult.baseUrl,
            spec: parsedResult.spec,
            normalizedTools: parsedResult.normalizedTools,
          }
        : {}),
      updatedAt: new Date(),
    });

    if (!updated) {
      throw new NotFoundError(`API spec "${id}" not found`, 'api_spec_not_found');
    }
    return sanitizeApiSpec(updated);
  });

  app.delete('/v1/mcp/apis/:id', async (req) => {
    const { id } = req.params as { id: string };
    const deleted = await store.deleteApiSpec(id);
    if (!deleted) {
      throw new NotFoundError(`API spec "${id}" not found`, 'api_spec_not_found');
    }
    return { deleted: true, id };
  });

  app.post('/v1/mcp/servers', async (req, reply) => {
    const body = createMcpServerSchema.parse(req.body);
    assertHttpUrl(body.url, 'MCP server url');
    await assertSsrfAllowed(body.url, ssrf);

    const rawSecret = resolveSecretValue(body.serviceSecret, body.secret, body.authToken);
    if (body.authConfig.type === 'service_secret' && (!rawSecret || !rawSecret.trim())) {
      throw new BadRequestError(
        'serviceSecret is required when authConfig.type is "service_secret"',
        'missing_service_secret',
      );
    }

    const encryptedAuth =
      rawSecret && rawSecret.length > 0
        ? encryptSecret(rawSecret, config.encryptionKey)
        : undefined;
    const now = new Date();

    const doc: McpServerDoc = {
      id: `mcp_${crypto.randomUUID()}`,
      ownerAppId: body.ownerAppId,
      namespace: body.namespace,
      transport: body.transport,
      url: body.url,
      authConfig: body.authConfig as AuthConfig,
      ...(encryptedAuth !== undefined ? { encryptedAuth } : {}),
      ...(body.defaultPolicy !== undefined ? { defaultPolicy: body.defaultPolicy } : {}),
      cachedTools: [],
      createdAt: now,
      updatedAt: now,
    };

    try {
      doc.cachedTools = await mcpHub.listServerTools(doc);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ssrf|disallowed outbound|outbound host/i.test(msg)) {
        throw new BadRequestError(msg, 'ssrf_blocked');
      }
      // Leave cachedTools empty when server is not yet reachable; /refresh can populate later.
      doc.cachedTools = [];
    }

    const created = await store.createMcpServer(doc);
    return reply.code(201).send(sanitizeMcpServer(created));
  });

  app.get('/v1/mcp/servers', async (req) => {
    const query = visibilityQuerySchema.parse(req.query);
    const servers = await store.findVisibleMcpServers(resolveVisibilityAppId(query));
    const filtered = servers.filter((s) => isOwnerMatch(s.ownerAppId, query.ownerAppId));
    return { servers: filtered.map(sanitizeMcpServer) };
  });

  app.post('/v1/mcp/servers/:id/refresh', async (req) => {
    const { id } = req.params as { id: string };
    const doc = await store.getMcpServer(id);
    if (!doc) {
      throw new NotFoundError(`MCP server "${id}" not found`, 'mcp_server_not_found');
    }

    let tools: NormalizedTool[];
    try {
      tools = await mcpHub.listServerTools(doc);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      const statusCode =
        lower.includes('ssrf') || lower.includes('disallowed') || lower.includes('invalid')
          ? 400
          : 502;
      throw new AimianError(
        statusCode,
        statusCode === 400 ? 'ssrf_blocked' : 'mcp_server_unreachable',
        msg,
      );
    }

    const updated = await store.updateMcpServer(id, {
      cachedTools: tools,
      updatedAt: new Date(),
    });
    if (!updated) {
      throw new NotFoundError(`MCP server "${id}" not found`, 'mcp_server_not_found');
    }
    return sanitizeMcpServer(updated);
  });

  app.delete('/v1/mcp/servers/:id', async (req) => {
    const { id } = req.params as { id: string };
    const deleted = await store.deleteMcpServer(id);
    if (!deleted) {
      throw new NotFoundError(`MCP server "${id}" not found`, 'mcp_server_not_found');
    }
    return { deleted: true, id };
  });

  app.get('/v1/mcp/tools', async (req) => {
    const query = listToolsQuerySchema.parse(req.query);

    const effective = await resolveEffectiveToolsForApp(
      store,
      resolveVisibilityAppId(query),
      mcpHub.listStaticStdioTools(),
    );

    const filtered = effective.filter((tool) => {
      if (query.namespace !== undefined && tool.namespace !== query.namespace) {
        return false;
      }
      if (!isOwnerMatch(tool.ownerAppId, query.ownerAppId)) {
        return false;
      }
      if (query.sourceType !== undefined && tool.sourceType !== query.sourceType) {
        return false;
      }
      if (query.policy !== undefined && tool.policy !== query.policy) {
        return false;
      }
      if (query.tag !== undefined && !tool.tags.includes(query.tag)) {
        return false;
      }
      return true;
    });

    return { tools: filtered };
  });

  app.patch('/v1/mcp/tools/:toolName/policy', async (req) => {
    const { toolName } = req.params as { toolName: string };
    const body = updateToolPolicySchema.parse(req.body);
    const now = new Date();

    const upserted = await store.upsertToolPolicy({
      id: `pol_${crypto.randomUUID()}`,
      ownerAppId: body.ownerAppId,
      toolName,
      policy: body.policy,
      ...(body.tags !== undefined ? { tags: body.tags } : {}),
      ...(body.descriptionOverride !== undefined
        ? { descriptionOverride: body.descriptionOverride }
        : {}),
      createdAt: now,
      updatedAt: now,
    });

    return upserted;
  });
}
