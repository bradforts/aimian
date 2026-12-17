import type { Collection, Db, Filter } from 'mongodb';
import type {
  AdminSessionDoc,
  AdminUserDoc,
  AimianStore,
  ApiKeyDoc,
  ApprovalDoc,
  ApprovalStatus,
  AssistantDoc,
  SkillDoc,
  AssistantUpdatePatch,
  AuditLogDoc,
  ListMessagesOptions,
  McpApiSpecDoc,
  McpServerDoc,
  McpToolPolicyDoc,
  MessageDoc,
  ProviderDoc,
  SessionDoc,
} from './types.js';

const NO_MONGO_ID = { _id: 0 } as const;

function visibilityFilter<T extends { ownerAppId: string | null }>(
  appId: string | null,
): Filter<T> {
  if (appId === null) {
    return { ownerAppId: null } as Filter<T>;
  }
  return { $or: [{ ownerAppId: null }, { ownerAppId: appId }] } as Filter<T>;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      result[key as keyof T] = value as T[keyof T];
    }
  }
  return result;
}

async function updateById<T extends { id: string; updatedAt: Date }>(
  col: Collection<T>,
  id: string,
  patch: Partial<Omit<T, 'id' | 'createdAt'>>,
  unsetFields?: readonly string[],
): Promise<T | null> {
  const cleanPatch = stripUndefined(patch as Record<string, unknown>);
  const updateOp: Record<string, unknown> = {
    $set: {
      ...cleanPatch,
      updatedAt: (cleanPatch.updatedAt as Date | undefined) ?? new Date(),
    },
  };
  if (unsetFields && unsetFields.length > 0) {
    updateOp.$unset = Object.fromEntries(unsetFields.map((field) => [field, '']));
  }
  const updated = await col.findOneAndUpdate(
    { id } as Filter<T>,
    updateOp as never,
    { returnDocument: 'after', projection: NO_MONGO_ID },
  );
  return updated as T | null;
}

/**
 * MongoDB-backed implementation of {@link AimianStore}.
 */
export class MongoAimianStore implements AimianStore {
  private readonly apiKeys: Collection<ApiKeyDoc>;
  private readonly providers: Collection<ProviderDoc>;
  private readonly apiSpecs: Collection<McpApiSpecDoc>;
  private readonly mcpServers: Collection<McpServerDoc>;
  private readonly toolPolicies: Collection<McpToolPolicyDoc>;
  private readonly skills: Collection<SkillDoc>;
  private readonly assistants: Collection<AssistantDoc>;
  private readonly sessions: Collection<SessionDoc>;
  private readonly messages: Collection<MessageDoc>;
  private readonly approvals: Collection<ApprovalDoc>;
  private readonly auditLogs: Collection<AuditLogDoc>;
  private readonly adminUsers: Collection<AdminUserDoc>;
  private readonly adminSessions: Collection<AdminSessionDoc>;

  constructor(db: Db) {
    this.apiKeys = db.collection<ApiKeyDoc>('api_keys');
    this.providers = db.collection<ProviderDoc>('providers');
    this.apiSpecs = db.collection<McpApiSpecDoc>('mcp_api_specs');
    this.mcpServers = db.collection<McpServerDoc>('mcp_servers');
    this.toolPolicies = db.collection<McpToolPolicyDoc>('mcp_tool_policies');
    this.skills = db.collection<SkillDoc>('skills');
    this.assistants = db.collection<AssistantDoc>('assistants');
    this.sessions = db.collection<SessionDoc>('sessions');
    this.messages = db.collection<MessageDoc>('messages');
    this.approvals = db.collection<ApprovalDoc>('approvals');
    this.auditLogs = db.collection<AuditLogDoc>('audit_logs');
    this.adminUsers = db.collection<AdminUserDoc>('admin_users');
    this.adminSessions = db.collection<AdminSessionDoc>('admin_sessions');
  }

  /**
   * Ensures all uniqueness, query, and TTL indexes exist across Aimian collections.
   */
  async ensureIndexes(): Promise<void> {
    await Promise.all([
      this.apiKeys.createIndex({ id: 1 }, { unique: true }),
      this.apiKeys.createIndex({ keyHash: 1 }, { unique: true }),
      this.apiKeys.createIndex({ appId: 1 }),

      this.providers.createIndex({ id: 1 }, { unique: true }),
      this.providers.createIndex({ ownerAppId: 1, role: 1, isDefault: 1 }),

      this.apiSpecs.createIndex({ id: 1 }, { unique: true }),
      this.apiSpecs.createIndex({ ownerAppId: 1, namespace: 1 }, { unique: true }),

      this.mcpServers.createIndex({ id: 1 }, { unique: true }),
      this.mcpServers.createIndex({ ownerAppId: 1, namespace: 1 }, { unique: true }),

      this.toolPolicies.createIndex({ id: 1 }, { unique: true }),
      this.toolPolicies.createIndex({ ownerAppId: 1, toolName: 1 }, { unique: true }),

      this.skills.createIndex({ id: 1 }, { unique: true }),
      this.skills.createIndex({ appId: 1 }),
      this.assistants.createIndex({ id: 1 }, { unique: true }),
      this.assistants.createIndex({ appId: 1 }),
      this.assistants.createIndex({ chatProviderId: 1 }),
      this.assistants.createIndex({ decisionProviderId: 1 }),

      this.sessions.createIndex({ id: 1 }, { unique: true }),
      this.sessions.createIndex({ appId: 1, externalUserId: 1, updatedAt: -1 }),

      this.messages.createIndex({ id: 1 }, { unique: true }),
      this.messages.createIndex({ sessionId: 1, createdAt: 1 }),

      this.approvals.createIndex({ id: 1 }, { unique: true }),
      this.approvals.createIndex({ appId: 1, sessionId: 1, status: 1 }),
      this.approvals.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),

      this.auditLogs.createIndex({ id: 1 }, { unique: true }),
      this.auditLogs.createIndex({ appId: 1, createdAt: -1 }),

      this.adminUsers.createIndex({ id: 1 }, { unique: true }),
      this.adminUsers.createIndex({ email: 1 }, { unique: true }),

      this.adminSessions.createIndex({ id: 1 }, { unique: true }),
      this.adminSessions.createIndex({ tokenHash: 1 }, { unique: true }),
      this.adminSessions.createIndex({ adminUserId: 1 }),
      this.adminSessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }

  // --- api_keys ---

  async createApiKey(doc: ApiKeyDoc): Promise<ApiKeyDoc> {
    await this.apiKeys.insertOne({ ...doc });
    return doc;
  }

  async findApiKeyByHash(keyHash: string): Promise<ApiKeyDoc | null> {
    return this.apiKeys.findOne({ keyHash }, { projection: NO_MONGO_ID });
  }

  async listApiKeys(appId?: string): Promise<ApiKeyDoc[]> {
    const filter: Filter<ApiKeyDoc> = appId !== undefined ? { appId } : {};
    return this.apiKeys.find(filter, { projection: NO_MONGO_ID }).sort({ createdAt: -1 }).toArray();
  }

  async deleteApiKey(id: string): Promise<boolean> {
    const res = await this.apiKeys.deleteOne({ id });
    return res.deletedCount > 0;
  }

  // --- providers ---

  async createProvider(doc: ProviderDoc): Promise<ProviderDoc> {
    await this.providers.insertOne({ ...doc });
    return doc;
  }

  async getProvider(id: string): Promise<ProviderDoc | null> {
    return this.providers.findOne({ id }, { projection: NO_MONGO_ID });
  }

  async findVisibleProviders(appId: string | null): Promise<ProviderDoc[]> {
    return this.providers
      .find(visibilityFilter<ProviderDoc>(appId), { projection: NO_MONGO_ID })
      .sort({ createdAt: 1 })
      .toArray();
  }

  async findDefaultDecisionProvider(appId: string | null): Promise<ProviderDoc | null> {
    // Sort ownerAppId descending so tenant-specific default takes precedence over shared (null) default.
    return this.providers
      .find(
        {
          ...visibilityFilter<ProviderDoc>(appId),
          role: 'decision',
          isDefault: true,
        },
        { projection: NO_MONGO_ID },
      )
      .sort({ ownerAppId: -1, updatedAt: -1 })
      .limit(1)
      .next();
  }

  async updateProvider(
    id: string,
    patch: Partial<Omit<ProviderDoc, 'id' | 'createdAt'>>,
  ): Promise<ProviderDoc | null> {
    return updateById(this.providers, id, patch);
  }

  async deleteProvider(id: string): Promise<boolean> {
    const res = await this.providers.deleteOne({ id });
    return res.deletedCount > 0;
  }

  // --- mcp_api_specs ---

  async createApiSpec(doc: McpApiSpecDoc): Promise<McpApiSpecDoc> {
    await this.apiSpecs.insertOne({ ...doc });
    return doc;
  }

  async getApiSpec(id: string): Promise<McpApiSpecDoc | null> {
    return this.apiSpecs.findOne({ id }, { projection: NO_MONGO_ID });
  }

  async findVisibleApiSpecs(appId: string | null): Promise<McpApiSpecDoc[]> {
    return this.apiSpecs
      .find(visibilityFilter<McpApiSpecDoc>(appId), { projection: NO_MONGO_ID })
      .sort({ createdAt: 1 })
      .toArray();
  }

  async updateApiSpec(
    id: string,
    patch: Partial<Omit<McpApiSpecDoc, 'id' | 'createdAt'>>,
  ): Promise<McpApiSpecDoc | null> {
    return updateById(this.apiSpecs, id, patch);
  }

  async deleteApiSpec(id: string): Promise<boolean> {
    const res = await this.apiSpecs.deleteOne({ id });
    return res.deletedCount > 0;
  }

  // --- mcp_servers ---

  async createMcpServer(doc: McpServerDoc): Promise<McpServerDoc> {
    await this.mcpServers.insertOne({ ...doc });
    return doc;
  }

  async getMcpServer(id: string): Promise<McpServerDoc | null> {
    return this.mcpServers.findOne({ id }, { projection: NO_MONGO_ID });
  }

  async findVisibleMcpServers(appId: string | null): Promise<McpServerDoc[]> {
    return this.mcpServers
      .find(visibilityFilter<McpServerDoc>(appId), { projection: NO_MONGO_ID })
      .sort({ createdAt: 1 })
      .toArray();
  }

  async updateMcpServer(
    id: string,
    patch: Partial<Omit<McpServerDoc, 'id' | 'createdAt'>>,
  ): Promise<McpServerDoc | null> {
    return updateById(this.mcpServers, id, patch);
  }

  async deleteMcpServer(id: string): Promise<boolean> {
    const res = await this.mcpServers.deleteOne({ id });
    return res.deletedCount > 0;
  }

  // --- mcp_tool_policies ---

  async upsertToolPolicy(doc: McpToolPolicyDoc): Promise<McpToolPolicyDoc> {
    const setFields: Partial<McpToolPolicyDoc> = {
      policy: doc.policy,
      updatedAt: doc.updatedAt,
      ...(doc.tags !== undefined ? { tags: doc.tags } : {}),
      ...(doc.descriptionOverride !== undefined
        ? { descriptionOverride: doc.descriptionOverride }
        : {}),
    };

    const result = await this.toolPolicies.findOneAndUpdate(
      { ownerAppId: doc.ownerAppId, toolName: doc.toolName },
      {
        $set: setFields,
        $setOnInsert: {
          id: doc.id,
          ownerAppId: doc.ownerAppId,
          toolName: doc.toolName,
          createdAt: doc.createdAt,
        },
      },
      { upsert: true, returnDocument: 'after', projection: NO_MONGO_ID },
    );

    if (!result) {
      throw new Error(`Failed to upsert tool policy for ${doc.toolName}`);
    }
    return result;
  }

  async listToolPolicies(appId: string | null): Promise<McpToolPolicyDoc[]> {
    return this.toolPolicies
      .find(visibilityFilter<McpToolPolicyDoc>(appId), { projection: NO_MONGO_ID })
      .sort({ ownerAppId: 1, toolName: 1 })
      .toArray();
  }

  async deleteToolPolicy(ownerAppId: string | null, toolName: string): Promise<boolean> {
    const res = await this.toolPolicies.deleteOne({ ownerAppId, toolName });
    return res.deletedCount > 0;
  }

  async listSkills(appId?: string, ids?: string[]) {
    return this.skills.find({
      ...(appId === undefined ? {} : { appId }),
      ...(ids ? { id: { $in: ids } } : {}),
    }, { projection: NO_MONGO_ID }).sort({ createdAt: 1 }).toArray();
  }

  async createSkill(doc: SkillDoc) {
    await this.skills.insertOne({ ...doc });
  }

  async replaceSkill(id: string, skill: import('../runtime/skills.js').Skill) {
    return this.skills.findOneAndUpdate({ id, appId: skill.appId }, {
      $set: { ...skill, updatedAt: new Date() },
      ...(!skill.output ? { $unset: { output: '' as const } } : {}),
    }, { projection: NO_MONGO_ID, returnDocument: 'after' });
  }

  async deleteSkill(id: string) {
    return (await this.skills.deleteOne({ id })).deletedCount === 1;
  }

  // --- assistants ---

  async createAssistant(doc: AssistantDoc): Promise<AssistantDoc> {
    await this.assistants.insertOne({ ...doc });
    return doc;
  }

  async getAssistant(id: string): Promise<AssistantDoc | null> {
    return this.assistants.findOne({ id }, { projection: NO_MONGO_ID });
  }

  async listAssistants(appId?: string): Promise<AssistantDoc[]> {
    const filter: Filter<AssistantDoc> = appId !== undefined ? { appId } : {};
    return this.assistants
      .find(filter, { projection: NO_MONGO_ID })
      .sort({ createdAt: 1 })
      .toArray();
  }

  async updateAssistant(
    id: string,
    patch: AssistantUpdatePatch,
  ): Promise<AssistantDoc | null> {
    const unsetFields: string[] = [];
    const setPatch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (
        value === null &&
        (key === 'modelOverride' || key === 'decisionProviderId' || key === 'decisionPolicy')
      ) {
        unsetFields.push(key);
      } else {
        setPatch[key] = value;
      }
    }
    return updateById(
      this.assistants,
      id,
      setPatch as Partial<Omit<AssistantDoc, 'id' | 'createdAt'>>,
      unsetFields,
    );
  }

  async deleteAssistant(id: string): Promise<boolean> {
    const res = await this.assistants.deleteOne({ id });
    return res.deletedCount > 0;
  }

  async countAssistantsUsingProvider(providerId: string): Promise<number> {
    return this.assistants.countDocuments({
      $or: [{ chatProviderId: providerId }, { decisionProviderId: providerId }],
    });
  }

  // --- sessions ---

  async createSession(doc: SessionDoc): Promise<SessionDoc> {
    await this.sessions.insertOne({ ...doc });
    return doc;
  }

  async getSession(id: string): Promise<SessionDoc | null> {
    return this.sessions.findOne({ id }, { projection: NO_MONGO_ID });
  }

  async listSessions(appId: string, externalUserId?: string): Promise<SessionDoc[]> {
    const filter: Filter<SessionDoc> =
      externalUserId !== undefined ? { appId, externalUserId } : { appId };
    return this.sessions
      .find(filter, { projection: NO_MONGO_ID })
      .sort({ updatedAt: -1 })
      .toArray();
  }

  async updateSession(
    id: string,
    patch: Partial<Omit<SessionDoc, 'id' | 'createdAt'>>,
  ): Promise<SessionDoc | null> {
    return updateById(this.sessions, id, patch);
  }

  async deleteSession(id: string): Promise<boolean> {
    const res = await this.sessions.deleteOne({ id });
    return res.deletedCount > 0;
  }

  // --- messages ---

  async createMessage(doc: MessageDoc): Promise<MessageDoc> {
    await this.messages.insertOne({ ...doc });
    return doc;
  }

  async createMessages(docs: MessageDoc[]): Promise<MessageDoc[]> {
    if (docs.length === 0) return [];
    await this.messages.insertMany(docs.map((d) => ({ ...d })));
    return docs;
  }

  async listMessages(sessionId: string, opts?: ListMessagesOptions): Promise<MessageDoc[]> {
    const filter: Filter<MessageDoc> = opts?.onlyUncompacted
      ? { sessionId, compacted: { $ne: true } }
      : { sessionId };

    if (opts?.limit !== undefined && opts.limit > 0) {
      const latestDesc = await this.messages
        .find(filter, { projection: NO_MONGO_ID })
        .sort({ createdAt: -1, _id: -1 })
        .limit(opts.limit)
        .toArray();
      return latestDesc.reverse();
    }

    return this.messages
      .find(filter, { projection: NO_MONGO_ID })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();
  }

  async countMessages(
    sessionId: string,
    opts?: { onlyUncompacted?: boolean },
  ): Promise<number> {
    const filter: Filter<MessageDoc> = opts?.onlyUncompacted
      ? { sessionId, compacted: { $ne: true } }
      : { sessionId };
    return this.messages.countDocuments(filter);
  }

  async markMessagesCompacted(sessionId: string, upToCreatedAt: Date): Promise<number> {
    const res = await this.messages.updateMany(
      { sessionId, createdAt: { $lte: upToCreatedAt }, compacted: { $ne: true } },
      { $set: { compacted: true } },
    );
    return res.modifiedCount;
  }

  async deleteMessagesBySession(sessionId: string): Promise<number> {
    const res = await this.messages.deleteMany({ sessionId });
    return res.deletedCount;
  }

  // --- approvals ---

  async createApproval(doc: ApprovalDoc): Promise<ApprovalDoc> {
    const snapshot = doc.loopSnapshot as unknown as Record<string, unknown>;
    if (snapshot && 'upstreamAuth' in snapshot && snapshot.upstreamAuth !== undefined) {
      throw new Error('ApprovalDoc.loopSnapshot must never contain upstreamAuth');
    }
    await this.approvals.insertOne({ ...doc });
    return doc;
  }

  async getApproval(id: string): Promise<ApprovalDoc | null> {
    return this.approvals.findOne({ id }, { projection: NO_MONGO_ID });
  }

  async findPendingApprovalForSession(
    appId: string,
    sessionId: string,
  ): Promise<ApprovalDoc | null> {
    return this.approvals.findOne(
      {
        appId,
        sessionId,
        status: 'pending',
        expiresAt: { $gt: new Date() },
      },
      { projection: NO_MONGO_ID },
    );
  }

  async claimApproval(
    id: string,
    appId: string,
    externalUserId: string,
    now: Date,
  ): Promise<ApprovalDoc | null> {
    return this.approvals.findOneAndUpdate(
      {
        id,
        appId,
        externalUserId,
        status: 'pending',
        expiresAt: { $gt: now },
      },
      { $set: { status: 'executing' } },
      { returnDocument: 'after', projection: NO_MONGO_ID },
    );
  }

  async rejectPendingApproval(
    id: string,
    appId: string,
    externalUserId: string,
    now: Date,
  ): Promise<ApprovalDoc | null> {
    return this.approvals.findOneAndUpdate(
      {
        id,
        appId,
        externalUserId,
        status: 'pending',
        expiresAt: { $gt: now },
      },
      { $set: { status: 'rejected', resolvedAt: now } },
      { returnDocument: 'after', projection: NO_MONGO_ID },
    );
  }

  async updateApprovalStatus(
    id: string,
    status: ApprovalStatus,
    resolvedAt?: Date,
    extra?: { editedArguments?: Record<string, unknown> },
  ): Promise<ApprovalDoc | null> {
    const setFields: Partial<ApprovalDoc> = {
      status,
      ...(resolvedAt !== undefined ? { resolvedAt } : {}),
      ...(extra?.editedArguments !== undefined ? { editedArguments: extra.editedArguments } : {}),
    };
    return this.approvals.findOneAndUpdate(
      { id },
      { $set: setFields },
      { returnDocument: 'after', projection: NO_MONGO_ID },
    );
  }

  // --- audit_logs ---

  async createAuditLog(doc: AuditLogDoc): Promise<AuditLogDoc> {
    await this.auditLogs.insertOne({ ...doc });
    return doc;
  }

  async listAuditLogs(appId: string, limit = 100): Promise<AuditLogDoc[]> {
    return this.auditLogs
      .find({ appId }, { projection: NO_MONGO_ID })
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
  }

  // --- admin_users ---

  async createAdminUser(doc: AdminUserDoc): Promise<AdminUserDoc> {
    const normalized: AdminUserDoc = {
      ...doc,
      email: doc.email.trim().toLowerCase(),
    };
    await this.adminUsers.insertOne({ ...normalized });
    return normalized;
  }

  async findAdminUserByEmail(email: string): Promise<AdminUserDoc | null> {
    return this.adminUsers.findOne(
      { email: email.trim().toLowerCase() },
      { projection: NO_MONGO_ID },
    );
  }

  async findAdminUserById(id: string): Promise<AdminUserDoc | null> {
    return this.adminUsers.findOne({ id }, { projection: NO_MONGO_ID });
  }

  // --- admin_sessions ---

  async createAdminSession(doc: AdminSessionDoc): Promise<AdminSessionDoc> {
    await this.adminSessions.insertOne({ ...doc });
    return doc;
  }

  async findAdminSessionByHash(tokenHash: string): Promise<AdminSessionDoc | null> {
    return this.adminSessions.findOne(
      { tokenHash, expiresAt: { $gt: new Date() } },
      { projection: NO_MONGO_ID },
    );
  }

  async deleteAdminSessionByHash(tokenHash: string): Promise<boolean> {
    const res = await this.adminSessions.deleteOne({ tokenHash });
    return res.deletedCount > 0;
  }
}
