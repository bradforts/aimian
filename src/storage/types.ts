export type ContentBlock = {
  type: 'text';
  text: string;
};

export type ToolPolicy = 'auto' | 'confirm' | 'deny';

export type AuthConfigType =
  | 'none'
  | 'service_secret'
  | 'forward_user_token'
  | 'forward_headers';

export interface AuthConfig {
  type: AuthConfigType;
  headerName?: string;
  scheme?: string;
  allowedHeaders?: string[];
}

export interface HttpParamBinding {
  name: string;
  in: 'path' | 'query' | 'header' | 'body';
  required?: boolean;
  schema?: Record<string, unknown>;
}

export interface HttpBinding {
  method: string;
  urlTemplate: string;
  params: HttpParamBinding[];
  hasBody?: boolean;
}

export interface NormalizedTool {
  name: string;
  namespace: string;
  description: string;
  inputSchema: Record<string, unknown>;
  defaultPolicy: ToolPolicy;
  tags: string[];
  httpBinding?: HttpBinding;
  serverToolName?: string;
}

export type ApiKeyScope = 'admin' | 'runtime';

export interface ApiKeyDoc {
  id: string;
  name: string;
  appId: string;
  keyHash: string;
  encryptedRuntimeKey?: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  allowedNamespaces: string[];
  rateLimitPerMin?: number;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type ProviderRole = 'chat' | 'decision';

export interface ProviderOptions {
  noTemperature?: boolean;
  noJsonMode?: boolean;
  geminiThoughtSignature?: boolean;
  extraBody?: Record<string, unknown>;
  stripChinese?: boolean;
  fallbackChatProviderId?: string;
  [key: string]: unknown;
}

export interface ProviderDoc {
  id: string;
  name: string;
  ownerAppId: string | null;
  role: ProviderRole;
  adapter: string;
  baseUrl: string;
  defaultModel: string;
  encryptedApiKey: string;
  isDefault: boolean;
  options: ProviderOptions;
  createdAt: Date;
  updatedAt: Date;
}

export interface McpApiSpecDoc {
  id: string;
  ownerAppId: string | null;
  namespace: string;
  format: 'openapi' | 'manifest';
  baseUrl: string;
  authConfig: AuthConfig;
  encryptedSecret?: string;
  spec: Record<string, unknown> | string;
  normalizedTools: NormalizedTool[];
  createdAt: Date;
  updatedAt: Date;
}

export interface McpServerDoc {
  id: string;
  ownerAppId: string | null;
  namespace: string;
  transport: 'streamable-http';
  url: string;
  authConfig: AuthConfig;
  encryptedAuth?: string;
  defaultPolicy?: ToolPolicy;
  cachedTools: NormalizedTool[];
  createdAt: Date;
  updatedAt: Date;
}

export interface McpToolPolicyDoc {
  id: string;
  ownerAppId: string | null;
  toolName: string;
  policy: ToolPolicy;
  tags?: string[];
  descriptionOverride?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AssistantLoopConfig {
  maxRounds?: number;
  deadlineMs?: number;
  reserveFinalMs?: number;
  maxToolChars?: number;
  approvalTtlMinutes?: number;
}

export interface AssistantMemoryConfig {
  maxRecentMessages?: number;
  compactThreshold?: number;
}

export interface AssistantDecisionPolicy {
  routing?: {
    questions: Record<string, unknown>;
    tagMap?: Record<string, Record<string, string[]>>;
    injectHintPrompt?: boolean;
  };
  skipRule?: {
    questionKey: string;
    threshold?: number;
    expectedChoice?: string;
    skipResponseText?: string;
    persistSkipped?: boolean;
  };
  writeGuardrail?: {
    instructions: string;
    minConfidence: number;
  };
  injectHintPrompt?: boolean;
}

export type SkillDoc = import('../runtime/skills.js').Skill & {
  id: string;
  createdAt: Date;
  updatedAt: Date;
};

export interface AssistantDoc {
  skillIds?: string[];
  id: string;
  appId: string;
  name: string;
  systemPrompt: string;
  chatProviderId: string;
  modelOverride?: string;
  decisionProviderId?: string;
  decisionPolicy?: AssistantDecisionPolicy;
  allowedNamespaces: string[];
  allowedTools: string[];
  deniedTools: string[];
  loopConfig?: AssistantLoopConfig;
  memoryConfig?: AssistantMemoryConfig;
  createdAt: Date;
  updatedAt: Date;
}

export type AssistantUpdatePatch = Partial<
  Omit<AssistantDoc, 'id' | 'createdAt' | 'modelOverride' | 'decisionProviderId' | 'decisionPolicy'>
> & {
  modelOverride?: string | null;
  decisionProviderId?: string | null;
  decisionPolicy?: AssistantDecisionPolicy | null;
};

export interface SessionDoc {
  id: string;
  appId: string;
  assistantId: string;
  externalUserId: string;
  summary?: string;
  compactedBeforeCreatedAt?: Date;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredToolCall {
  thoughtSignature?: string;
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface MessageDoc {
  id: string;
  appId: string;
  sessionId: string;
  role: MessageRole;
  content: ContentBlock[];
  toolCalls?: StoredToolCall[];
  toolCallId?: string;
  toolName?: string;
  compacted?: boolean;
  createdAt: Date;
}

export type ApprovalStatus =
  | 'pending'
  | 'executing'
  | 'completed'
  | 'rejected'
  | 'expired'
  | 'failed';

export interface ApprovalSnapshotMessage {
  role: MessageRole;
  content: ContentBlock[];
  toolCalls?: StoredToolCall[];
  toolCallId?: string;
  toolName?: string;
}

/**
 * Serializable tool-loop state persisted across approval pause/resume.
 * Must never contain `upstreamAuth` or any user credentials.
 */
export interface ApprovalLoopSnapshot {
  messages: ApprovalSnapshotMessage[];
  remainingToolCalls: StoredToolCall[];
  round: number;
  usedToolChars: number;
  toolCallId: string;
}

export interface ApprovalDoc {
  id: string;
  appId: string;
  sessionId: string | null;
  assistantId?: string;
  externalUserId: string;
  status: ApprovalStatus;
  toolName: string;
  arguments: Record<string, unknown>;
  editedArguments?: Record<string, unknown>;
  summary: string;
  loopSnapshot: ApprovalLoopSnapshot;
  expiresAt: Date;
  createdAt: Date;
  resolvedAt?: Date;
}

export interface AuditLogDoc {
  id: string;
  appId: string;
  sessionId: string | null;
  externalUserId?: string;
  assistantId?: string;
  action: string;
  providerId?: string;
  model?: string;
  toolNames?: string[];
  latencyMs: number;
  status: string;
  error?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

export interface AdminUserDoc {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdminSessionDoc {
  id: string;
  adminUserId: string;
  tokenHash: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface ListMessagesOptions {
  limit?: number;
  onlyUncompacted?: boolean;
}

export interface AimianStore {
  listSkills(appId?: string, ids?: string[]): Promise<SkillDoc[]>;
  createSkill(doc: SkillDoc): Promise<void>;
  replaceSkill(id: string, skill: import('../runtime/skills.js').Skill): Promise<SkillDoc | null>;
  deleteSkill(id: string): Promise<boolean>;
  ensureIndexes(): Promise<void>;

  // api_keys
  createApiKey(doc: ApiKeyDoc): Promise<ApiKeyDoc>;
  findApiKeyByHash(keyHash: string): Promise<ApiKeyDoc | null>;
  listApiKeys(appId?: string): Promise<ApiKeyDoc[]>;
  deleteApiKey(id: string): Promise<boolean>;

  // providers
  createProvider(doc: ProviderDoc): Promise<ProviderDoc>;
  getProvider(id: string): Promise<ProviderDoc | null>;
  findVisibleProviders(appId: string | null): Promise<ProviderDoc[]>;
  findDefaultDecisionProvider(appId: string | null): Promise<ProviderDoc | null>;
  updateProvider(
    id: string,
    patch: Partial<Omit<ProviderDoc, 'id' | 'createdAt'>>,
  ): Promise<ProviderDoc | null>;
  deleteProvider(id: string): Promise<boolean>;

  // mcp_api_specs
  createApiSpec(doc: McpApiSpecDoc): Promise<McpApiSpecDoc>;
  getApiSpec(id: string): Promise<McpApiSpecDoc | null>;
  findVisibleApiSpecs(appId: string | null): Promise<McpApiSpecDoc[]>;
  updateApiSpec(
    id: string,
    patch: Partial<Omit<McpApiSpecDoc, 'id' | 'createdAt'>>,
  ): Promise<McpApiSpecDoc | null>;
  deleteApiSpec(id: string): Promise<boolean>;

  // mcp_servers
  createMcpServer(doc: McpServerDoc): Promise<McpServerDoc>;
  getMcpServer(id: string): Promise<McpServerDoc | null>;
  findVisibleMcpServers(appId: string | null): Promise<McpServerDoc[]>;
  updateMcpServer(
    id: string,
    patch: Partial<Omit<McpServerDoc, 'id' | 'createdAt'>>,
  ): Promise<McpServerDoc | null>;
  deleteMcpServer(id: string): Promise<boolean>;

  // mcp_tool_policies
  upsertToolPolicy(doc: McpToolPolicyDoc): Promise<McpToolPolicyDoc>;
  listToolPolicies(appId: string | null): Promise<McpToolPolicyDoc[]>;
  deleteToolPolicy(ownerAppId: string | null, toolName: string): Promise<boolean>;

  // assistants
  createAssistant(doc: AssistantDoc): Promise<AssistantDoc>;
  getAssistant(id: string): Promise<AssistantDoc | null>;
  listAssistants(appId?: string): Promise<AssistantDoc[]>;
  updateAssistant(
    id: string,
    patch: AssistantUpdatePatch,
  ): Promise<AssistantDoc | null>;
  deleteAssistant(id: string): Promise<boolean>;
  countAssistantsUsingProvider(providerId: string): Promise<number>;

  // sessions
  createSession(doc: SessionDoc): Promise<SessionDoc>;
  getSession(id: string): Promise<SessionDoc | null>;
  listSessions(appId: string, externalUserId?: string): Promise<SessionDoc[]>;
  updateSession(
    id: string,
    patch: Partial<Omit<SessionDoc, 'id' | 'createdAt'>>,
  ): Promise<SessionDoc | null>;
  deleteSession(id: string): Promise<boolean>;

  // messages
  createMessage(doc: MessageDoc): Promise<MessageDoc>;
  createMessages(docs: MessageDoc[]): Promise<MessageDoc[]>;
  listMessages(sessionId: string, opts?: ListMessagesOptions): Promise<MessageDoc[]>;
  countMessages(sessionId: string, opts?: { onlyUncompacted?: boolean }): Promise<number>;
  markMessagesCompacted(sessionId: string, upToCreatedAt: Date): Promise<number>;
  deleteMessagesBySession(sessionId: string): Promise<number>;

  // approvals
  createApproval(doc: ApprovalDoc): Promise<ApprovalDoc>;
  getApproval(id: string): Promise<ApprovalDoc | null>;
  findPendingApprovalForSession(appId: string, sessionId: string): Promise<ApprovalDoc | null>;
  claimApproval(
    id: string,
    appId: string,
    externalUserId: string,
    now: Date,
  ): Promise<ApprovalDoc | null>;
  rejectPendingApproval(
    id: string,
    appId: string,
    externalUserId: string,
    now: Date,
  ): Promise<ApprovalDoc | null>;
  updateApprovalStatus(
    id: string,
    status: ApprovalStatus,
    resolvedAt?: Date,
    extra?: { editedArguments?: Record<string, unknown> },
  ): Promise<ApprovalDoc | null>;

  // audit_logs
  createAuditLog(doc: AuditLogDoc): Promise<AuditLogDoc>;
  listAuditLogs(appId: string, limit?: number): Promise<AuditLogDoc[]>;

  // admin_users
  createAdminUser(doc: AdminUserDoc): Promise<AdminUserDoc>;
  findAdminUserByEmail(email: string): Promise<AdminUserDoc | null>;
  findAdminUserById(id: string): Promise<AdminUserDoc | null>;

  // admin_sessions
  createAdminSession(doc: AdminSessionDoc): Promise<AdminSessionDoc>;
  findAdminSessionByHash(tokenHash: string): Promise<AdminSessionDoc | null>;
  deleteAdminSessionByHash(tokenHash: string): Promise<boolean>;
}
