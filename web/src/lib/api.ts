export interface ConsoleUser {
  id: string;
  email: string;
  name: string;
}

export interface HealthResponse {
  status: string;
  service: string;
  version: string;
}

export interface ConsoleMeResponse {
  authenticated: boolean;
  user: ConsoleUser;
}

export interface LoginResponse {
  user: ConsoleUser;
}

export type ToolPolicy = 'auto' | 'confirm' | 'deny';
export type ApiKeyScope = 'admin' | 'runtime';
export type ProviderRole = 'chat' | 'decision';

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

export interface ProviderOptions {
  noTemperature?: boolean;
  noJsonMode?: boolean;
  geminiThoughtSignature?: boolean;
  extraBody?: Record<string, unknown>;
  stripChinese?: boolean;
  fallbackChatProviderId?: string;
  [key: string]: unknown;
}

export interface ProviderItem {
  id: string;
  name: string;
  ownerAppId: string | null;
  role: ProviderRole;
  adapter: string;
  baseUrl: string;
  defaultModel: string;
  hasApiKey: boolean;
  isDefault: boolean;
  options: ProviderOptions;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProviderInput {
  name: string;
  ownerAppId?: string | null;
  role: ProviderRole;
  adapter: string;
  baseUrl?: string;
  defaultModel?: string;
  apiKey?: string;
  isDefault?: boolean;
  options?: ProviderOptions;
}

export type UpdateProviderInput = Partial<CreateProviderInput>;

export interface ProviderTestResult {
  ok: boolean;
  providerId: string;
  role: ProviderRole;
  model?: string;
  latencyMs: number;
  sampleOutput?: string;
  answers?: Record<string, DecisionAnswer>;
  error?: string;
}

export interface ApiKeyItem {
  canReveal?: boolean;
  id: string;
  name: string;
  appId: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  allowedNamespaces: string[];
  rateLimitPerMin?: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreatedApiKey extends ApiKeyItem {
  key: string;
}

export interface CreateApiKeyInput {
  allowReveal?: boolean;
  appId: string;
  name: string;
  scopes: ApiKeyScope[];
  allowedNamespaces?: string[];
  rateLimitPerMin?: number;
  active?: boolean;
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

export interface EffectiveToolItem {
  name: string;
  namespace: string;
  description: string;
  inputSchema: Record<string, unknown>;
  policy: ToolPolicy;
  tags: string[];
  sourceType: 'api' | 'mcp_server' | 'meta';
  sourceId: string;
  ownerAppId: string | null;
  httpBinding?: HttpBinding;
  serverToolName?: string;
}

export interface ManifestEndpoint {
  name: string;
  description?: string;
  method: string;
  path: string;
  pathParams?: Record<string, Record<string, unknown>>;
  querySchema?: Record<string, unknown>;
  bodySchema?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  policy?: ToolPolicy;
  tags?: string[];
}

export interface ApiSpecItem {
  id: string;
  ownerAppId: string | null;
  namespace: string;
  format: 'openapi' | 'manifest';
  baseUrl: string;
  authConfig: AuthConfig;
  hasSecret: boolean;
  spec: Record<string, unknown> | string;
  normalizedTools: NormalizedTool[];
  tools: NormalizedTool[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateApiSpecInput {
  namespace: string;
  ownerAppId?: string | null;
  format: 'openapi' | 'manifest';
  baseUrl?: string;
  baseUrlOverride?: string;
  authConfig?: AuthConfig;
  serviceSecret?: string;
  defaultWritePolicy?: ToolPolicy;
  spec?: Record<string, unknown> | string;
  endpoints?: ManifestEndpoint[];
}

export type UpdateApiSpecInput = Partial<CreateApiSpecInput>;

export interface McpServerItem {
  id: string;
  ownerAppId: string | null;
  namespace: string;
  transport: 'streamable-http';
  url: string;
  authConfig: AuthConfig;
  hasAuth: boolean;
  defaultPolicy?: ToolPolicy;
  cachedTools: NormalizedTool[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateMcpServerInput {
  namespace: string;
  ownerAppId?: string | null;
  transport?: 'streamable-http';
  url: string;
  authConfig?: AuthConfig;
  serviceSecret?: string;
  authToken?: string;
  defaultPolicy?: ToolPolicy;
}

export interface McpToolPolicyItem {
  id: string;
  ownerAppId: string | null;
  toolName: string;
  policy: ToolPolicy;
  tags?: string[];
  descriptionOverride?: string;
  createdAt: string;
  updatedAt: string;
}

export type DecisionQuestion =
  | {
      type: 'noul';
      instructions: string;
    }
  | {
      type: 'choice';
      instructions: string;
      criteria: Record<string, string>;
    };

export type DecisionAnswer =
  | {
      type: 'noul';
      noul: number;
    }
  | {
      type: 'choice';
      choice: string;
      confidence: number;
    };

export interface DecisionResult {
  provider: string;
  model: string;
  latencyMs: number;
  answers: Record<string, DecisionAnswer>;
  degraded?: boolean;
}

export interface AssistantDecisionPolicy {
  routing?: {
    questions: Record<string, DecisionQuestion>;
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

export interface SkillInput {
  appId: string;
  name: string;
  description: string;
  version: string;
  enabled: boolean;
  command: string;
  instructions: string;
  example: string;
  output?: Record<string, unknown>;
}
export interface SkillItem extends SkillInput { id: string; updatedAt: string; createdAt: string }
export const listSkills = () => apiFetch<{ skills: SkillItem[] }>('/v1/skills');

export interface AssistantItem {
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
  loopConfig?: {
    maxRounds?: number;
    deadlineMs?: number;
    reserveFinalMs?: number;
    maxToolChars?: number;
    approvalTtlMinutes?: number;
  };
  memoryConfig?: {
    maxRecentMessages?: number;
    compactThreshold?: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface CreateAssistantInput {
  skillIds?: string[];
  appId: string;
  name: string;
  systemPrompt?: string;
  chatProviderId: string;
  modelOverride?: string;
  decisionProviderId?: string;
  decisionPolicy?: AssistantDecisionPolicy;
  allowedNamespaces?: string[];
  allowedTools?: string[];
  deniedTools?: string[];
  loopConfig?: AssistantItem['loopConfig'];
  memoryConfig?: AssistantItem['memoryConfig'];
}

export type UpdateAssistantInput = Partial<
  Omit<CreateAssistantInput, 'modelOverride' | 'decisionProviderId' | 'decisionPolicy'>
> & {
  modelOverride?: string | null;
  decisionProviderId?: string | null;
  decisionPolicy?: AssistantDecisionPolicy | null;
};

export interface UpstreamAuthEntry {
  bearerToken?: string;
  headers?: Record<string, string>;
}

export type UpstreamAuthMap = Record<string, UpstreamAuthEntry>;

export interface ContentBlock {
  type: 'text';
  text: string;
}

export interface ToolTraceItem {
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

export interface ApprovalItem {
  id: string;
  appId: string;
  sessionId: string | null;
  assistantId?: string;
  externalUserId: string;
  status: 'pending' | 'executing' | 'completed' | 'rejected' | 'expired' | 'failed';
  toolName: string;
  arguments: Record<string, unknown>;
  editedArguments?: Record<string, unknown>;
  summary: string;
  expiresAt: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface OrchestratorResponse {
  status: 'completed' | 'awaiting_approval';
  sessionId?: string | null;
  message?: {
    role: 'assistant';
    content: ContentBlock[];
  };
  content?: string;
  model?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  approval?: ApprovalItem;
  toolTraces: ToolTraceItem[];
  skippedByDecision?: boolean;
  decisionDegraded?: boolean;
  decisionResult?: DecisionResult;
}

export interface SessionResponse {
  id: string;
  sessionId: string;
  appId: string;
  assistantId: string;
  externalUserId: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SessionMessageItem {
  id: string;
  appId: string;
  sessionId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: ContentBlock[];
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  toolCallId?: string;
  toolName?: string;
  createdAt: string;
}

interface RawErrorPayload {
  error?: string;
  message?: string;
  issues?: Array<{ path?: Array<string | number>; message?: string }>;
  assistantCount?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues?: RawErrorPayload['issues'];
  readonly details?: RawErrorPayload;

  constructor(status: number, code: string, message: string, details?: RawErrorPayload) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.issues = details?.issues;
    this.details = details;
  }
}

export function isUnauthorizedError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

const THAI_ERROR_BY_CODE: Record<string, string> = {
  invalid_credentials: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง',
  csrf_required: 'คำขอไม่ผ่านการตรวจสอบความปลอดภัย (CSRF) กรุณารีเฟรชหน้าเว็บ',
  forbidden: 'บัญชีหรือ API Key นี้ไม่มีสิทธิ์ดำเนินการนี้',
  rate_limit_exceeded: 'ส่งคำขอบ่อยเกินกำหนด กรุณารอสักครู่แล้วลองใหม่',
  ssrf_blocked: 'URL ปลายทางไม่ผ่านนโยบายความปลอดภัยเครือข่าย (SSRF)',
  provider_not_found: 'ไม่พบผู้ให้บริการ AI ที่ระบุ',
  provider_in_use: 'ผู้ให้บริการนี้กำลังถูกใช้งานโดยผู้ช่วยอยู่ กรุณายกเลิกการเชื่อมโยงก่อนลบ',
  assistant_not_found: 'ไม่พบผู้ช่วยที่ระบุ',
  api_key_not_found: 'ไม่พบ API Key ที่ระบุ',
  api_spec_not_found: 'ไม่พบ API Spec ที่ระบุ',
  mcp_server_not_found: 'ไม่พบ MCP Server ที่ระบุ',
  mcp_server_unreachable: 'ไม่สามารถเชื่อมต่อ MCP Server ปลายทางได้',
  invalid_api_spec: 'รูปแบบ OpenAPI หรือ Manifest ไม่ถูกต้อง กรุณาตรวจสอบข้อมูลอีกครั้ง',
  missing_service_secret: 'กรุณาระบุ Service Secret สำหรับการยืนยันตัวตนกับปลายทาง',
  session_not_found: 'ไม่พบเซสชันการสนทนาที่ระบุ',
  approval_not_found: 'ไม่พบรายการรออนุมัติที่ระบุ',
  approval_expired: 'คำขออนุมัติหมดอายุแล้ว กรุณาสั่งงานใหม่อีกครั้ง',
  approval_already_resolved: 'คำขออนุมัตินี้ถูกดำเนินการไปแล้ว',
  approval_conflict: 'รายการอนุมัตินี้ถูกดำเนินการไปแล้วหรืออยู่ระหว่างทำงาน',
  approval_pending: 'มีคำสั่งที่รอการอนุมัติค้างอยู่ กรุณายืนยันหรือปฏิเสธก่อนส่งข้อความใหม่',
  invalid_provider: 'การตั้งค่าผู้ให้บริการ AI ไม่ถูกต้อง',
  invalid_provider_role: 'ประเภทของผู้ให้บริการ AI ไม่ตรงกับบทบาทที่เลือก',
  internal_error: 'เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์ กรุณาลองใหม่อีกครั้ง',
};

function formatApiErrorMessage(status: number, payload: RawErrorPayload | null): string {
  const code = payload?.error ?? '';

  if (code === 'provider_in_use' && typeof payload?.assistantCount === 'number') {
    return `ผู้ให้บริการนี้กำลังถูกใช้งานโดยผู้ช่วย ${payload.assistantCount} รายการ`;
  }

  if (code && THAI_ERROR_BY_CODE[code]) {
    return THAI_ERROR_BY_CODE[code];
  }

  if (code === 'validation_error' && Array.isArray(payload?.issues) && payload.issues.length > 0) {
    const issueText = payload.issues
      .slice(0, 3)
      .map((issue) => {
        const pathLabel = issue.path && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
        return `${pathLabel}${issue.message ?? 'ข้อมูลไม่ถูกต้อง'}`;
      })
      .join(', ');
    return `ข้อมูลที่กรอกไม่ถูกต้อง (${issueText})`;
  }

  if (code === 'unauthorized' || status === 401) {
    return payload?.message && payload.message !== 'Missing or invalid X-Aimian-Api-Key header'
      ? payload.message
      : 'ยังไม่ได้เข้าสู่ระบบ หรือเซสชันหมดอายุแล้ว';
  }

  if (payload?.message) {
    return payload.message;
  }

  if (status === 403) return 'ไม่มีสิทธิ์เข้าถึงส่วนนี้';
  if (status === 404) return 'ไม่พบข้อมูลหรือเส้นทาง API ที่ร้องขอ';
  if (status === 409) return 'ข้อมูลซ้ำกับรายการที่มีอยู่แล้วในระบบ';
  if (status >= 500) return 'เกิดข้อผิดพลาดฝั่งเซิร์ฟเวอร์ กรุณาลองใหม่อีกครั้ง';
  return `เกิดข้อผิดพลาด (รหัสสถานะ ${status})`;
}

export interface ApiFetchOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  apiKey?: string;
}

function buildQueryString(params: Record<string, string | boolean | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

/**
 * Shared Aimian Web Console HTTP client.
 * Always includes `credentials: 'include'` and the `X-Aimian-Console: 1` CSRF guard header.
 */
export async function apiFetch<T>(path: string, opts: ApiFetchOptions = {}): Promise<T> {
  const { body, headers: customHeaders, apiKey, ...restInit } = opts;

  const headers = new Headers(customHeaders);
  headers.set('X-Aimian-Console', '1');
  if (apiKey) {
    headers.set('X-Aimian-Api-Key', apiKey);
  }

  let serializedBody: BodyInit | undefined;
  if (body !== undefined) {
    if (
      typeof body === 'string' ||
      body instanceof FormData ||
      body instanceof URLSearchParams ||
      body instanceof Blob
    ) {
      serializedBody = body;
    } else {
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      serializedBody = JSON.stringify(body);
    }
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...restInit,
      headers,
      credentials: 'include',
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
    });
  } catch {
    throw new ApiError(
      0,
      'network_error',
      'ไม่สามารถเชื่อมต่อกับเซิร์ฟเวอร์ Aimian ได้ กรุณาตรวจสอบว่าระบบกำลังทำงานอยู่',
    );
  }

  const contentType = res.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');
  const payload = isJson
    ? ((await res.json().catch(() => null)) as RawErrorPayload | null)
    : null;

  if (!res.ok) {
    const code = payload?.error ?? `http_${res.status}`;
    throw new ApiError(res.status, code, formatApiErrorMessage(res.status, payload), payload ?? undefined);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  if (isJson) {
    return payload as T;
  }

  return (await res.text()) as unknown as T;
}

// --- Health & Console Auth ---

export function getHealth(): Promise<HealthResponse> {
  return apiFetch<HealthResponse>('/health');
}

export function getConsoleMe(): Promise<ConsoleMeResponse> {
  return apiFetch<ConsoleMeResponse>('/v1/console/auth/me');
}

export function loginConsole(input: {
  email: string;
  password: string;
  rememberMe?: boolean;
}): Promise<LoginResponse> {
  return apiFetch<LoginResponse>('/v1/console/auth/login', {
    method: 'POST',
    body: input,
  });
}

export function logoutConsole(): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>('/v1/console/auth/logout', {
    method: 'POST',
  });
}

// --- API Keys ---

export function listApiKeys(appId?: string): Promise<{ apiKeys: ApiKeyItem[] }> {
  return apiFetch(`/v1/api-keys${buildQueryString({ appId })}`);
}

export function createApiKey(input: CreateApiKeyInput): Promise<CreatedApiKey> {
  return apiFetch('/v1/api-keys', { method: 'POST', body: input });
}

export function revealApiKey(id: string): Promise<{ key: string }> {
  return apiFetch(`/v1/api-keys/${encodeURIComponent(id)}/reveal`, { method: 'POST' });
}

export function deleteApiKey(id: string): Promise<{ deleted: boolean; id: string }> {
  return apiFetch(`/v1/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// --- Providers ---

export function listProviders(query?: {
  appId?: string;
  ownerAppId?: string;
}): Promise<{ providers: ProviderItem[] }> {
  return apiFetch(
    `/v1/providers${buildQueryString({ appId: query?.appId, ownerAppId: query?.ownerAppId })}`,
  );
}

export function createProvider(input: CreateProviderInput): Promise<ProviderItem> {
  return apiFetch('/v1/providers', { method: 'POST', body: input });
}

export function updateProvider(id: string, input: UpdateProviderInput): Promise<ProviderItem> {
  return apiFetch(`/v1/providers/${encodeURIComponent(id)}`, { method: 'PATCH', body: input });
}

export function deleteProvider(
  id: string,
  force = false,
): Promise<{ deleted: boolean; id: string }> {
  return apiFetch(
    `/v1/providers/${encodeURIComponent(id)}${buildQueryString({ force: force ? 'true' : undefined })}`,
    { method: 'DELETE' },
  );
}

export function testProvider(id: string): Promise<ProviderTestResult> {
  return apiFetch(`/v1/providers/${encodeURIComponent(id)}/test`, { method: 'POST' });
}

// --- Assistants ---

export function listAssistants(appId?: string): Promise<{ assistants: AssistantItem[] }> {
  return apiFetch(`/v1/assistants${buildQueryString({ appId })}`);
}

export function getAssistant(id: string): Promise<AssistantItem> {
  return apiFetch(`/v1/assistants/${encodeURIComponent(id)}`);
}

export function createAssistant(input: CreateAssistantInput): Promise<AssistantItem> {
  return apiFetch('/v1/assistants', { method: 'POST', body: input });
}

export function updateAssistant(id: string, input: UpdateAssistantInput): Promise<AssistantItem> {
  return apiFetch(`/v1/assistants/${encodeURIComponent(id)}`, { method: 'PATCH', body: input });
}

export function deleteAssistant(id: string): Promise<{ deleted: boolean; id: string }> {
  return apiFetch(`/v1/assistants/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// --- Capabilities: API Specs, MCP Servers & Tools ---

export function listApiSpecs(query?: {
  appId?: string;
  ownerAppId?: string;
}): Promise<{ apis: ApiSpecItem[] }> {
  return apiFetch(
    `/v1/mcp/apis${buildQueryString({ appId: query?.appId, ownerAppId: query?.ownerAppId })}`,
  );
}

export function createApiSpec(input: CreateApiSpecInput): Promise<ApiSpecItem> {
  return apiFetch('/v1/mcp/apis', { method: 'POST', body: input });
}

export function updateApiSpec(id: string, input: UpdateApiSpecInput): Promise<ApiSpecItem> {
  return apiFetch(`/v1/mcp/apis/${encodeURIComponent(id)}`, { method: 'PATCH', body: input });
}

export function deleteApiSpec(id: string): Promise<{ deleted: boolean; id: string }> {
  return apiFetch(`/v1/mcp/apis/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function listMcpServers(query?: {
  appId?: string;
  ownerAppId?: string;
}): Promise<{ servers: McpServerItem[] }> {
  return apiFetch(
    `/v1/mcp/servers${buildQueryString({ appId: query?.appId, ownerAppId: query?.ownerAppId })}`,
  );
}

export function createMcpServer(input: CreateMcpServerInput): Promise<McpServerItem> {
  return apiFetch('/v1/mcp/servers', { method: 'POST', body: input });
}

export function refreshMcpServer(id: string): Promise<McpServerItem> {
  return apiFetch(`/v1/mcp/servers/${encodeURIComponent(id)}/refresh`, { method: 'POST' });
}

export function deleteMcpServer(id: string): Promise<{ deleted: boolean; id: string }> {
  return apiFetch(`/v1/mcp/servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function listMcpTools(query?: {
  appId?: string;
  namespace?: string;
  ownerAppId?: string;
  sourceType?: 'api' | 'mcp_server' | 'meta';
  policy?: ToolPolicy;
  tag?: string;
}): Promise<{ tools: EffectiveToolItem[] }> {
  return apiFetch(`/v1/mcp/tools${buildQueryString({ ...query })}`);
}

export function updateToolPolicy(
  toolName: string,
  input: {
    ownerAppId?: string | null;
    policy: ToolPolicy;
    tags?: string[];
    descriptionOverride?: string;
  },
): Promise<McpToolPolicyItem> {
  return apiFetch(`/v1/mcp/tools/${encodeURIComponent(toolName)}/policy`, {
    method: 'PATCH',
    body: input,
  });
}

// --- Runtime (Sessions, Playground, Approvals, Decisions) ---

export function createRuntimeSession(
  input: { assistantId: string; externalUserId: string; metadata?: Record<string, unknown> },
  runtimeApiKey: string,
): Promise<SessionResponse> {
  return apiFetch('/v1/sessions', { method: 'POST', body: input, apiKey: runtimeApiKey });
}

export function listSessionMessages(
  sessionId: string,
  runtimeApiKey: string,
  query?: { limit?: number; onlyUncompacted?: boolean },
): Promise<{ sessionId: string; messages: SessionMessageItem[] }> {
  return apiFetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/messages${buildQueryString({
      limit: query?.limit,
      onlyUncompacted: query?.onlyUncompacted ? 'true' : undefined,
    })}`,
    { apiKey: runtimeApiKey },
  );
}

export function sendSessionMessage(
  sessionId: string,
  input: {
    message: string | ContentBlock[];
    externalUserId?: string;
    context?: string | Record<string, unknown>;
    upstreamAuth?: UpstreamAuthMap;
    modelOverride?: string;
    maxTokens?: number;
    temperature?: number;
    jsonMode?: boolean;
  },
  runtimeApiKey: string,
): Promise<OrchestratorResponse> {
  return apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    body: input,
    apiKey: runtimeApiKey,
  });
}

export function deleteRuntimeSession(
  sessionId: string,
  runtimeApiKey: string,
): Promise<{ deleted: boolean; id: string }> {
  return apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    apiKey: runtimeApiKey,
  });
}

export function runAssistantStateless(
  assistantId: string,
  input: {
    input?: string | ContentBlock[];
    messages?: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string | ContentBlock[] }>;
    externalUserId?: string;
    context?: string | Record<string, unknown>;
    upstreamAuth?: UpstreamAuthMap;
    modelOverride?: string;
    maxTokens?: number;
    temperature?: number;
    jsonMode?: boolean;
  },
  runtimeApiKey: string,
): Promise<OrchestratorResponse> {
  return apiFetch(`/v1/assistants/${encodeURIComponent(assistantId)}/run`, {
    method: 'POST',
    body: input,
    apiKey: runtimeApiKey,
  });
}

export function getApproval(
  approvalId: string,
  runtimeApiKey: string,
  externalUserId?: string,
): Promise<ApprovalItem> {
  return apiFetch(
    `/v1/approvals/${encodeURIComponent(approvalId)}${buildQueryString({ externalUserId })}`,
    { apiKey: runtimeApiKey },
  );
}

export function confirmApproval(
  approvalId: string,
  input: {
    externalUserId: string;
    upstreamAuth?: UpstreamAuthMap;
    editedArguments?: Record<string, unknown>;
    assistantId?: string;
    modelOverride?: string;
  },
  runtimeApiKey: string,
): Promise<OrchestratorResponse> {
  return apiFetch(`/v1/approvals/${encodeURIComponent(approvalId)}/confirm`, {
    method: 'POST',
    body: input,
    apiKey: runtimeApiKey,
  });
}

export function rejectApproval(
  approvalId: string,
  input: {
    externalUserId: string;
    reason?: string;
    upstreamAuth?: UpstreamAuthMap;
    assistantId?: string;
    modelOverride?: string;
  },
  runtimeApiKey: string,
): Promise<OrchestratorResponse> {
  return apiFetch(`/v1/approvals/${encodeURIComponent(approvalId)}/reject`, {
    method: 'POST',
    body: input,
    apiKey: runtimeApiKey,
  });
}

export function runDecision(
  input: {
    providerId?: string;
    input: string;
    questions: Record<string, DecisionQuestion>;
    timeoutMs?: number;
    externalUserId?: string;
  },
  runtimeApiKey: string,
): Promise<DecisionResult> {
  return apiFetch('/v1/decisions', {
    method: 'POST',
    body: input,
    apiKey: runtimeApiKey,
  });
}
