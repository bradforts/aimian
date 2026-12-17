import {
  AlertCircle,
  ChevronRight,
  CircleCheck,
  ShieldCheck,
  Ban,
  Code2,
  FileCode2,
  Loader2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useToast } from '../components/Toast';
import {
  ApiError,
  createApiSpec,
  createMcpServer,
  deleteApiSpec,
  deleteMcpServer,
  listApiSpecs,
  listMcpServers,
  listMcpTools,
  refreshMcpServer,
  updateApiSpec,
  updateToolPolicy,
  type ApiSpecItem,
  type AuthConfig,
  type AuthConfigType,
  type UpdateApiSpecInput,
  type EffectiveToolItem,
  type ManifestEndpoint,
  type McpServerItem,
  type ToolPolicy,
} from '../lib/api';

type CapabilitySubTab = 'tools' | 'apis' | 'servers';
type PolicyFilter = 'all' | ToolPolicy;
type ApiSpecMode = 'manifest' | 'openapi';
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface EndpointDraft {
  id: string;
  method: HttpMethod;
  path: string;
  name: string;
  description: string;
}

interface AuthDraft {
  type: AuthConfigType;
  serviceSecret: string;
  headerName: string;
  scheme: string;
  allowedHeadersText: string;
}

interface DeleteTarget {
  kind: 'api' | 'server';
  id: string;
  label: string;
  deleting: boolean;
  error?: string;
}

const AUTH_OPTIONS: Array<{ value: AuthConfigType; label: string; hint: string }> = [
  {
    value: 'none',
    label: 'ไม่ใช้ Auth (none)',
    hint: 'เหมาะสำหรับ API ภายในหรือ endpoint ที่เปิดให้เรียกโดยไม่ต้องยืนยันตัวตน',
  },
  {
    value: 'service_secret',
    label: 'ใช้คีย์กลางของระบบ (service_secret)',
    hint: 'Aimian จะเก็บ Secret แบบเข้ารหัสและแนบไปให้ทุกครั้งที่เรียก API ปลายทาง',
  },
  {
    value: 'forward_user_token',
    label: 'ส่งต่อ Token ของผู้ใช้ (forward_user_token)',
    hint: 'ส่งต่อ Bearer Token จากแอปต้นทาง (upstreamAuth) ไปยัง API ปลายทางตามสิทธิ์ผู้ใช้จริง',
  },
  {
    value: 'forward_headers',
    label: 'ส่งต่อ Headers เฉพาะที่อนุญาต (forward_headers)',
    hint: 'คัดลอกเฉพาะ Header ที่ระบุชื่อไว้จากคำขอ runtime ส่งต่อไปยังปลายทาง',
  },
];

const toolPolicies = {
  all: { label: 'ทั้งหมด', Icon: Wrench, color: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  auto: { label: 'ทำอัตโนมัติ', Icon: CircleCheck, color: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  confirm: { label: 'ขอยืนยันก่อน', Icon: ShieldCheck, color: 'bg-amber-50 text-amber-900 border-amber-200' },
  deny: { label: 'ปิดใช้งาน', Icon: Ban, color: 'bg-rose-50 text-rose-800 border-rose-200' },
};

const POLICY_SELECT_OPTIONS: Array<{ value: ToolPolicy; label: string }> = [
  { value: 'auto', label: '🟢 ทำอัตโนมัติ (auto)' },
  { value: 'confirm', label: '🟡 ขอยืนยันก่อน (confirm)' },
  { value: 'deny', label: '🔴 ปิดใช้งาน (deny)' },
];

const TASKFLOW_SAMPLE_ENDPOINTS: Array<Omit<EndpointDraft, 'id'>> = [
  {
    method: 'GET',
    path: '/api/v1/tasks',
    name: 'list_tasks',
    description: 'ดึงรายการงานทั้งหมดใน TaskFlow พร้อมตัวกรองสถานะ',
  },
  {
    method: 'POST',
    path: '/api/v1/tasks',
    name: 'create_task',
    description: 'สร้างงานใหม่ใน TaskFlow พร้อมชื่อเรื่องและผู้รับผิดชอบ',
  },
];

const OPENAPI_SAMPLE_YAML = `openapi: 3.0.3
info:
  title: TaskFlow API
  version: 1.0.0
servers:
  - url: http://localhost:4001
paths:
  /api/v1/tasks:
    get:
      operationId: list_tasks
      summary: ดึงรายการงานทั้งหมด
      responses:
        "200":
          description: OK
    post:
      operationId: create_task
      summary: สร้างงานใหม่
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [title]
              properties:
                title:
                  type: string
                priority:
                  type: string
      responses:
        "201":
          description: Created`;

function createEmptyAuthDraft(): AuthDraft {
  return {
    type: 'none',
    serviceSecret: '',
    headerName: '',
    scheme: '',
    allowedHeadersText: '',
  };
}

function createEndpointDraft(overrides?: Partial<Omit<EndpointDraft, 'id'>>): EndpointDraft {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    method: overrides?.method ?? 'GET',
    path: overrides?.path ?? '',
    name: overrides?.name ?? '',
    description: overrides?.description ?? '',
  };
}

function defaultPolicyForMethod(method: string): ToolPolicy {
  return ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) ? 'auto' : 'confirm';
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function buildAuthPayload(draft: AuthDraft): { authConfig: AuthConfig; serviceSecret?: string } {
  const authConfig: AuthConfig = { type: draft.type };
  const headerName = draft.headerName.trim();
  const scheme = draft.scheme.trim();

  if (draft.type === 'service_secret' || draft.type === 'forward_user_token') {
    if (headerName) authConfig.headerName = headerName;
    if (scheme) authConfig.scheme = scheme;
  } else if (draft.type === 'forward_headers') {
    const headers = draft.allowedHeadersText
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (headers.length > 0) authConfig.allowedHeaders = headers;
  }

  const secret = draft.serviceSecret.trim();
  return {
    authConfig,
    ...(draft.type === 'service_secret' && secret ? { serviceSecret: secret } : {}),
  };
}

function getAuthBadgeLabel(type: AuthConfigType): string {
  if (type === 'service_secret') return '🔑 Service Secret';
  if (type === 'forward_user_token') return '🪪 Forward Token';
  if (type === 'forward_headers') return '📋 Forward Headers';
  return 'ไม่ใช้ Auth';
}

function AuthConfigFields({
  idPrefix,
  draft,
  onChange,
  disabled,
}: {
  idPrefix: string;
  draft: AuthDraft;
  onChange: (next: AuthDraft) => void;
  disabled: boolean;
}) {
  const currentMeta = AUTH_OPTIONS.find((item) => item.value === draft.type) ?? AUTH_OPTIONS[0];

  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
      <div>
        <label htmlFor={`${idPrefix}-auth-type`} className="block text-sm font-medium text-slate-700">
          การยืนยันตัวตนกับปลายทาง (Auth Mode)
        </label>
        <select
          id={`${idPrefix}-auth-type`}
          value={draft.type}
          onChange={(e) => onChange({ ...draft, type: e.target.value as AuthConfigType })}
          disabled={disabled}
          className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10"
        >
          {AUTH_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        <p className="mt-1 text-xs text-slate-500">{currentMeta.hint}</p>
      </div>

      {draft.type === 'service_secret' ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="sm:col-span-3">
            <label htmlFor={`${idPrefix}-secret`} className="block text-xs font-medium text-slate-700">
              Service Secret / Bearer Token
            </label>
            <input
              id={`${idPrefix}-secret`}
              type="password"
              value={draft.serviceSecret}
              onChange={(e) => onChange({ ...draft, serviceSecret: e.target.value })}
              placeholder="วาง Secret หรือ Token ของบริการปลายทาง"
              disabled={disabled}
              autoComplete="off"
              className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor={`${idPrefix}-header`} className="block text-xs font-medium text-slate-600">
              Header Name (ไม่บังคับ)
            </label>
            <input
              id={`${idPrefix}-header`}
              type="text"
              value={draft.headerName}
              onChange={(e) => onChange({ ...draft, headerName: e.target.value })}
              placeholder="ค่าเริ่มต้น: Authorization"
              disabled={disabled}
              className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor={`${idPrefix}-scheme`} className="block text-xs font-medium text-slate-600">
              Scheme (ไม่บังคับ)
            </label>
            <input
              id={`${idPrefix}-scheme`}
              type="text"
              value={draft.scheme}
              onChange={(e) => onChange({ ...draft, scheme: e.target.value })}
              placeholder="เช่น Bearer"
              disabled={disabled}
              className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>
      ) : null}

      {draft.type === 'forward_user_token' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={`${idPrefix}-fwd-header`} className="block text-xs font-medium text-slate-600">
              Header Name (ไม่บังคับ)
            </label>
            <input
              id={`${idPrefix}-fwd-header`}
              type="text"
              value={draft.headerName}
              onChange={(e) => onChange({ ...draft, headerName: e.target.value })}
              placeholder="ค่าเริ่มต้น: Authorization"
              disabled={disabled}
              className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor={`${idPrefix}-fwd-scheme`} className="block text-xs font-medium text-slate-600">
              Scheme (ไม่บังคับ)
            </label>
            <input
              id={`${idPrefix}-fwd-scheme`}
              type="text"
              value={draft.scheme}
              onChange={(e) => onChange({ ...draft, scheme: e.target.value })}
              placeholder="ค่าเริ่มต้น: Bearer"
              disabled={disabled}
              className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>
      ) : null}

      {draft.type === 'forward_headers' ? (
        <div>
          <label htmlFor={`${idPrefix}-allowed-headers`} className="block text-xs font-medium text-slate-700">
            รายชื่อ Headers ที่อนุญาตให้ส่งต่อ (คั่นด้วยเครื่องหมายจุลภาค ,)
          </label>
          <input
            id={`${idPrefix}-allowed-headers`}
            type="text"
            value={draft.allowedHeadersText}
            onChange={(e) => onChange({ ...draft, allowedHeadersText: e.target.value })}
            placeholder="เช่น X-User-Id, X-Tenant-Id, X-Workspace-Id"
            disabled={disabled}
            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
          />
        </div>
      ) : null}
    </div>
  );
}

export function CapabilitiesPage() {
  const toast = useToast();
  const [activeTab, setActiveTab] = useState<CapabilitySubTab>('tools');
  const [tools, setTools] = useState<EffectiveToolItem[]>([]);
  const [apis, setApis] = useState<ApiSpecItem[]>([]);
  const [servers, setServers] = useState<McpServerItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Tab 1 filters & row update state
  const [searchQuery, setSearchQuery] = useState('');
  const [policyFilter, setPolicyFilter] = useState<PolicyFilter>('all');
  const [namespaceFilter, setNamespaceFilter] = useState<string>('all');
  const [updatingToolName, setUpdatingToolName] = useState<string | null>(null);

  // Tab 2 modal: Register API -> MCP
  const [editingApi, setEditingApi] = useState<ApiSpecItem | null>(null);
  const [apiModalOpen, setApiModalOpen] = useState(false);
  const [apiMode, setApiMode] = useState<ApiSpecMode>('manifest');
  const [apiNamespace, setApiNamespace] = useState('');
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [apiBaseUrlOverride, setApiBaseUrlOverride] = useState('');
  const [apiAuth, setApiAuth] = useState<AuthDraft>(createEmptyAuthDraft);
  const [endpoints, setEndpoints] = useState<EndpointDraft[]>(() => [createEndpointDraft()]);
  const [openApiText, setOpenApiText] = useState('');
  const [submittingApi, setSubmittingApi] = useState(false);
  const [apiFormError, setApiFormError] = useState<string | null>(null);

  // Tab 3 modal & refresh state
  const [serverModalOpen, setServerModalOpen] = useState(false);
  const [serverNamespace, setServerNamespace] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [serverAuth, setServerAuth] = useState<AuthDraft>(createEmptyAuthDraft);
  const [serverDefaultPolicy, setServerDefaultPolicy] = useState<ToolPolicy>('confirm');
  const [submittingServer, setSubmittingServer] = useState(false);
  const [serverFormError, setServerFormError] = useState<string | null>(null);
  const [refreshingServerId, setRefreshingServerId] = useState<string | null>(null);

  // Delete confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);

  const loadAll = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);

    const [toolsRes, apisRes, serversRes] = await Promise.allSettled([
      listMcpTools(),
      listApiSpecs(),
      listMcpServers(),
    ]);

    const errors: string[] = [];
    if (toolsRes.status === 'fulfilled') setTools(toolsRes.value.tools);
    else errors.push(toolsRes.reason instanceof ApiError ? toolsRes.reason.message : 'โหลดรายการ Tools ไม่สำเร็จ');

    if (apisRes.status === 'fulfilled') setApis(apisRes.value.apis);
    else errors.push(apisRes.reason instanceof ApiError ? apisRes.reason.message : 'โหลดรายการ API Specs ไม่สำเร็จ');

    if (serversRes.status === 'fulfilled') setServers(serversRes.value.servers);
    else errors.push(serversRes.reason instanceof ApiError ? serversRes.reason.message : 'โหลดรายการ MCP Servers ไม่สำเร็จ');

    if (errors.length > 0) setLoadError(errors[0]);
    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    if (!apiModalOpen && !serverModalOpen && !deleteTarget) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (deleteTarget && !deleteTarget.deleting) setDeleteTarget(null);
      else if (apiModalOpen && !submittingApi) setApiModalOpen(false);
      else if (serverModalOpen && !submittingServer) setServerModalOpen(false);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [apiModalOpen, serverModalOpen, deleteTarget, submittingApi, submittingServer]);

  const uniqueNamespaces = useMemo(() => {
    return Array.from(new Set(tools.map((t) => t.namespace))).sort((a, b) => a.localeCompare(b));
  }, [tools]);

  const [methodFilter, setMethodFilter] = useState('all');
  const methods = Array.from(new Set(tools.map(t => t.httpBinding?.method.toUpperCase()).filter((m): m is string => !!m))).sort();
  const matchingTools = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tools.filter((tool) => {
      if (methodFilter !== 'all' && tool.httpBinding?.method.toUpperCase() !== methodFilter) return false;
      if (namespaceFilter !== 'all' && tool.namespace !== namespaceFilter) return false;
      if (!q) return true;
      return (
        tool.name.toLowerCase().includes(q) ||
        tool.namespace.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q) ||
        tool.tags.some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [tools, searchQuery, methodFilter, namespaceFilter]);

  const counts = { all: matchingTools.length, auto: 0, confirm: 0, deny: 0 };
  for (const tool of matchingTools) counts[tool.policy]++;
  const filteredTools = matchingTools.filter(t => policyFilter === 'all' || t.policy === policyFilter);
  const hasFilters = searchQuery || [namespaceFilter, methodFilter, policyFilter].some(v => v !== 'all');
  function clearToolFilters() {
    setSearchQuery('');
    setNamespaceFilter('all');
    setMethodFilter('all');
    setPolicyFilter('all');
  }

  async function handlePolicyChange(tool: EffectiveToolItem, nextPolicy: ToolPolicy) {
    if (tool.policy === nextPolicy) return;
    setUpdatingToolName(tool.name);
    try {
      await updateToolPolicy(tool.name, {
        policy: nextPolicy,
        ownerAppId: tool.ownerAppId ?? null,
      });
      setTools((prev) =>
        prev.map((item) => (item.name === tool.name ? { ...item, policy: nextPolicy } : item)),
      );
      toast.success('อัปเดตสิทธิ์เครื่องมือแล้ว', `${tool.name} → ${nextPolicy}`);
    } catch (err) {
      toast.error(
        'อัปเดตสิทธิ์ไม่สำเร็จ',
        err instanceof ApiError ? err.message : 'กรุณาลองใหม่อีกครั้ง',
      );
    } finally {
      setUpdatingToolName(null);
    }
  }

  function editApi(api: ApiSpecItem) {
    setEditingApi(api);
    setApiNamespace(api.namespace);
    setApiMode(api.format);
    setApiBaseUrlOverride(api.baseUrl);
    setOpenApiText(typeof api.spec === 'string' ? api.spec : JSON.stringify(api.spec, null, 2));
    setApiAuth({
      type: api.authConfig.type,
      headerName: api.authConfig.headerName ?? '',
      scheme: api.authConfig.scheme ?? '',
      allowedHeadersText: api.authConfig.allowedHeaders?.join(', ') ?? '',
      serviceSecret: '',
    });
    setApiFormError(null);
    setApiModalOpen(true);
  }

  function openApiModal() {
    setEditingApi(null);
    setApiMode('manifest');
    setApiNamespace('');
    setApiBaseUrl('');
    setApiBaseUrlOverride('');
    setApiAuth(createEmptyAuthDraft());
    setEndpoints([createEndpointDraft()]);
    setOpenApiText('');
    setApiFormError(null);
    setApiModalOpen(true);
  }

  function fillTaskFlowSample() {
    setApiFormError(null);
    setApiNamespace('taskflow');
    setApiBaseUrl('http://localhost:4001');
    setApiAuth({ ...createEmptyAuthDraft(), type: 'forward_user_token' });
    setEndpoints(TASKFLOW_SAMPLE_ENDPOINTS.map((ep) => createEndpointDraft(ep)));
  }

  function fillOpenApiSample() {
    setApiFormError(null);
    if (!apiNamespace.trim()) setApiNamespace('taskflow');
    setOpenApiText(OPENAPI_SAMPLE_YAML);
  }

  async function handleSubmitApiSpec(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setApiFormError(null);

    const ns = apiNamespace.trim();
    if (!ns) {
      setApiFormError('กรุณาระบุ Namespace (เช่น taskflow หรือ crm)');
      return;
    }

    if (apiAuth.type === 'service_secret' && !apiAuth.serviceSecret.trim() && !editingApi?.hasSecret) {
      setApiFormError('กรุณาระบุ Service Secret เมื่อเลือกโหมด service_secret');
      return;
    }

    const { authConfig, serviceSecret } = buildAuthPayload(apiAuth);
    let payload: UpdateApiSpecInput;

    if (editingApi) {
      const url = apiBaseUrlOverride.trim();
      if (!isValidHttpUrl(url)) {
        setApiFormError('กรุณาระบุ Base URL ที่ขึ้นต้นด้วย http:// หรือ https://');
        return;
      }
      payload = { authConfig, ...(serviceSecret ? { serviceSecret } : {}) };
      if (ns !== editingApi.namespace) payload.namespace = ns;
      if (url !== editingApi.baseUrl) payload.baseUrlOverride = url;
      const original = typeof editingApi.spec === 'string' ? editingApi.spec : JSON.stringify(editingApi.spec, null, 2);
      if (openApiText !== original) {
        if (!openApiText.trim()) {
          setApiFormError('กรุณาระบุสเปก API');
          return;
        }
        if (editingApi.format === 'manifest') {
          try {
            const manifest = JSON.parse(openApiText);
            if (!Array.isArray(manifest?.endpoints) || !manifest.endpoints.length) throw new Error();
            payload.spec = manifest;
          } catch {
            setApiFormError('กรุณาระบุ JSON ที่มีรายการ endpoints อย่างน้อย 1 รายการ');
            return;
          }
        } else payload.spec = openApiText;
      }
    } else if (apiMode === 'manifest') {
      const baseUrl = apiBaseUrl.trim();
      if (!baseUrl || !isValidHttpUrl(baseUrl)) {
        setApiFormError('กรุณาระบุ Base URL ที่ถูกต้อง (ขึ้นต้นด้วย http:// หรือ https://)');
        return;
      }
      const validEndpoints: ManifestEndpoint[] = [];
      for (const row of endpoints) {
        const path = row.path.trim();
        const name = row.name.trim();
        if (!path || !name) {
          setApiFormError('กรุณากรอก Path และชื่อ Tool ให้ครบทุกแถว Endpoint');
          return;
        }
        validEndpoints.push({
          method: row.method,
          path,
          name,
          ...(row.description.trim() ? { description: row.description.trim() } : {}),
          policy: defaultPolicyForMethod(row.method),
        });
      }
      payload = {
        namespace: ns,
        format: 'manifest',
        baseUrl,
        authConfig,
        ...(serviceSecret ? { serviceSecret } : {}),
        endpoints: validEndpoints,
      };
    } else {
      const rawSpec = openApiText.trim();
      if (!rawSpec) {
        setApiFormError('กรุณาวางสเปก OpenAPI (YAML หรือ JSON)');
        return;
      }
      const override = apiBaseUrlOverride.trim();
      if (override && !isValidHttpUrl(override)) {
        setApiFormError('Base URL Override ต้องขึ้นต้นด้วย http:// หรือ https://');
        return;
      }
      payload = {
        namespace: ns,
        format: 'openapi',
        ...(override ? { baseUrlOverride: override } : {}),
        authConfig,
        ...(serviceSecret ? { serviceSecret } : {}),
        spec: rawSpec,
      };
    }

    setSubmittingApi(true);
    try {
      const created = editingApi
        ? await updateApiSpec(editingApi.id, payload)
        : await createApiSpec({ ...payload, namespace: ns, format: apiMode });
      setApiModalOpen(false);
      toast.success(
        editingApi ? 'แก้ไข API เรียบร้อยแล้ว' : 'ลงทะเบียน API เป็น MCP เรียบร้อยแล้ว',
        `เครื่องมือ ${created.tools.length} รายการใน "${created.namespace}"`,
      );
      await loadAll(true);
    } catch (err) {
      setApiFormError(err instanceof ApiError ? err.message : 'ไม่สามารถบันทึก API Spec ได้');
    } finally {
      setSubmittingApi(false);
    }
  }

  function openServerModal() {
    setServerNamespace('');
    setServerUrl('');
    setServerAuth(createEmptyAuthDraft());
    setServerDefaultPolicy('confirm');
    setServerFormError(null);
    setServerModalOpen(true);
  }

  async function handleSubmitServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setServerFormError(null);

    const ns = serverNamespace.trim();
    const url = serverUrl.trim();
    if (!ns) {
      setServerFormError('กรุณาระบุ Namespace สำหรับ MCP Server');
      return;
    }
    if (!url || !isValidHttpUrl(url)) {
      setServerFormError('กรุณาระบุ Streamable HTTP URL ที่ถูกต้อง (http:// หรือ https://)');
      return;
    }
    if (serverAuth.type === 'service_secret' && !serverAuth.serviceSecret.trim()) {
      setServerFormError('กรุณาระบุ Service Secret เมื่อเลือกโหมด service_secret');
      return;
    }

    const { authConfig, serviceSecret } = buildAuthPayload(serverAuth);
    setSubmittingServer(true);
    try {
      const created = await createMcpServer({
        namespace: ns,
        transport: 'streamable-http',
        url,
        authConfig,
        ...(serviceSecret ? { serviceSecret } : {}),
        defaultPolicy: serverDefaultPolicy,
      });
      setServerModalOpen(false);
      toast.success(
        'เชื่อมต่อ MCP Server แล้ว',
        `${created.namespace} (พบ ${created.cachedTools.length} เครื่องมือ)`,
      );
      await loadAll(true);
    } catch (err) {
      setServerFormError(err instanceof ApiError ? err.message : 'ไม่สามารถเชื่อมต่อ MCP Server ได้');
    } finally {
      setSubmittingServer(false);
    }
  }

  async function handleRefreshServer(server: McpServerItem) {
    setRefreshingServerId(server.id);
    try {
      const updated = await refreshMcpServer(server.id);
      setServers((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      toast.success('รีเฟรชรายการ Tools สำเร็จ', `พบ ${updated.cachedTools.length} เครื่องมือใน ${updated.namespace}`);
      const toolsRes = await listMcpTools();
      setTools(toolsRes.tools);
    } catch (err) {
      toast.error(
        'รีเฟรช MCP Server ไม่สำเร็จ',
        err instanceof ApiError ? err.message : 'ไม่สามารถเชื่อมต่อปลายทางได้',
      );
    } finally {
      setRefreshingServerId(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleteTarget((prev) => (prev ? { ...prev, deleting: true, error: undefined } : null));
    try {
      if (deleteTarget.kind === 'api') {
        await deleteApiSpec(deleteTarget.id);
        toast.success('ลบ API Spec เรียบร้อยแล้ว', deleteTarget.label);
      } else {
        await deleteMcpServer(deleteTarget.id);
        toast.success('ลบ MCP Server เรียบร้อยแล้ว', deleteTarget.label);
      }
      setDeleteTarget(null);
      await loadAll(true);
    } catch (err) {
      setDeleteTarget((prev) =>
        prev
          ? {
              ...prev,
              deleting: false,
              error: err instanceof ApiError ? err.message : 'ไม่สามารถลบรายการได้',
            }
          : null,
      );
    }
  }

  const tabs: Array<{ id: CapabilitySubTab; label: string; count: number }> = [
    { id: 'tools', label: 'รายการเครื่องมือทั้งหมด', count: tools.length },
    { id: 'apis', label: 'แปลง API เป็น MCP', count: apis.length },
    { id: 'servers', label: 'MCP Server ภายนอก', count: servers.length },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <section className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-bold text-slate-900">แปลง API เป็น MCP &amp; จัดการเครื่องมือ</h2>
          <p className="mt-1 text-sm text-slate-500">
            ลงทะเบียน REST API หรือเชื่อม MCP Server ภายนอก พร้อมตั้งสิทธิ์อนุญาต/ขอยืนยันรายเครื่องมือได้ทันที
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void loadAll(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw className={`h-4 w-4 text-slate-500 ${refreshing ? 'animate-spin' : ''}`} />
            <span>รีเฟรช</span>
          </button>

          {activeTab === 'servers' ? (
            <button
              type="button"
              onClick={openServerModal}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              <span>เชื่อม MCP Server</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={openApiModal}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              <span>ลงทะเบียน API เป็น MCP</span>
            </button>
          )}
        </div>
      </section>

      {loadError ? (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3.5 text-sm text-rose-700 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadAll(true)}
            className="inline-flex shrink-0 items-center self-start rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 sm:self-center"
          >
            ลองโหลดใหม่
          </button>
        </div>
      ) : null}

      {/* 3 Sub-Tabs */}
      <div className="flex flex-wrap gap-2 rounded-2xl border border-slate-200 bg-white p-2 shadow-sm">
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold transition-colors ${
                active
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-bold ${
                  active ? 'bg-white/20 text-white' : 'bg-slate-200/80 text-slate-700'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: All Effective MCP Tools */}
      {activeTab === 'tools' ? (
        <section className="space-y-4">
          <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-bold text-slate-900">สิทธิ์การใช้เครื่องมือ</h3>
              <div className="flex items-center gap-3 text-sm text-slate-600">
                <span aria-live="polite">แสดง {filteredTools.length} จาก {tools.length} รายการ</span>
                {hasFilters && (
                  <button type="button" onClick={clearToolFilters} className="font-semibold text-indigo-700 hover:underline">
                    ล้างตัวกรอง
                  </button>
                )}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
              {(Object.keys(toolPolicies) as PolicyFilter[]).map(key => {
                const { label, Icon, color } = toolPolicies[key];
                return (
                  <button key={key} type="button" aria-pressed={policyFilter === key}
                    onClick={() => setPolicyFilter(key)}
                    className={`flex items-center gap-2 rounded-xl border p-3 text-left transition hover:border-indigo-400 focus-visible:ring-2 focus-visible:ring-indigo-500 ${policyFilter === key ? 'border-indigo-500 bg-indigo-50 ring-1 ring-indigo-500' : 'border-slate-200 bg-white'}`}>
                    <span className={`hidden rounded-lg p-2 lg:inline-flex ${color}`}><Icon className="h-5 w-5" /></span>
                    <span className="flex flex-1 flex-wrap items-center justify-between gap-1">
                      <span className="text-sm font-medium text-slate-700">{label}</span>
                      <span className="text-xl font-bold tabular-nums text-slate-900">{counts[key]}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="grid grid-cols-2 gap-2 sm:flex">
              <div className="relative col-span-2 min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                <input type="search" aria-label="ค้นหาเครื่องมือ" value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)} placeholder="ค้นหาชื่อ คำอธิบาย หรือรหัสเครื่องมือ"
                  className="h-10 w-full rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm focus:bg-white focus:ring-2 focus:ring-indigo-500" />
              </div>
              <select aria-label="กรองตาม Namespace" value={namespaceFilter} onChange={e => setNamespaceFilter(e.target.value)}
                className="h-10 min-w-0 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700 sm:max-w-[30%]">
                <option value="all">ทุก Namespace</option>
                {uniqueNamespaces.map(ns => <option key={ns} value={ns}>{ns}</option>)}
              </select>
              <select aria-label="กรองตาม HTTP Method" value={methodFilter} onChange={e => setMethodFilter(e.target.value)}
                className="h-10 min-w-0 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700">
                <option value="all">ทุก Method</option>
                {methods.map(method => <option key={method}>{method}</option>)}
              </select>
            </div>
          </div>

          {loading ? (
            <div className="space-y-3">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-20 animate-pulse rounded-2xl border border-slate-200 bg-white" />
              ))}
            </div>
          ) : filteredTools.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                <Wrench className="h-6 w-6" />
              </div>
              <h3 className="mt-3 text-sm font-bold text-slate-900">
                {tools.length === 0 ? 'ยังไม่มีเครื่องมือ MCP ในระบบ' : 'ไม่พบเครื่องมือที่ตรงกับตัวกรอง'}
              </h3>
              <p className="mt-1 max-w-md text-xs text-slate-500">
                {tools.length === 0
                  ? 'เริ่มต้นด้วยการแปลง REST API เป็น MCP หรือเชื่อมต่อกับ MCP Server ภายนอก'
                  : 'ลองล้างคำค้นหาหรือเปลี่ยนตัวกรองด้านบน'}
              </p>
              {tools.length === 0 ? (
                <button
                  type="button"
                  onClick={openApiModal}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  <Plus className="h-4 w-4" />
                  <span>ลงทะเบียน API เป็น MCP</span>
                </button>
              ) : null}
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
              <div className="hidden grid-cols-[minmax(0,1fr)_10rem_12rem] gap-4 border-b border-slate-200 bg-slate-50 px-5 py-3 text-sm font-semibold text-slate-600 md:grid">
                <span>เครื่องมือ <span className="ml-2 text-xs font-normal">กดชื่อเพื่อดูรายละเอียด</span></span>
                <span>แหล่งที่มา</span>
                <span>สิทธิ์การใช้งาน</span>
              </div>
              <div className="divide-y divide-slate-100">
                {filteredTools.map(tool => {
                  const method = tool.httpBinding?.method.toUpperCase();
                  const source = tool.sourceType === 'api' ? 'API' : tool.sourceType === 'mcp_server' ? 'MCP' : 'META';
                  const { color, Icon } = toolPolicies[tool.policy];
                  const title = tool.description.split(' — ')[0].trim() || tool.name;
                  return (
                    <div key={tool.name} className="grid grid-cols-2 items-start gap-3 px-4 py-4 hover:bg-slate-50 md:grid-cols-[minmax(0,1fr)_10rem_12rem] md:gap-4 md:px-5">
                      <details className="group col-span-2 min-w-0 md:col-span-1">
                        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg focus-visible:ring-2 focus-visible:ring-indigo-500 [&::-webkit-details-marker]:hidden">
                          <ChevronRight className="h-4 w-4 shrink-0 text-slate-500 transition-transform group-open:rotate-90" />
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            <span className="block text-[15px] font-semibold leading-6 text-slate-900 group-hover:text-indigo-700">{title}</span>
                            {title !== tool.name && <code className="block text-xs leading-5 text-slate-500">{tool.name}</code>}
                          </span>
                        </summary>
                        <div className="ml-6 mt-3 space-y-2 rounded-xl bg-slate-100 p-3 text-sm leading-relaxed text-slate-700 [overflow-wrap:anywhere]">
                          <p>{tool.description || 'ไม่มีคำอธิบาย'}</p>
                          <p>Namespace · <code>{tool.namespace}</code></p>
                          {tool.tags.length > 0 && <p>แท็ก · {tool.tags.join(', ')}</p>}
                        </div>
                      </details>
                      <div className="flex min-h-10 flex-wrap items-center gap-2 text-xs font-medium text-slate-600">
                        <span>{source}</span>
                        {method && <code className={`rounded-md px-2 py-1 font-bold ${method === 'GET' ? 'bg-sky-50 text-sky-800' : 'bg-violet-50 text-violet-800'}`}>{method}</code>}
                      </div>
                      <div className={`relative flex h-10 items-center rounded-xl border ${color}`}>
                        {updatingToolName === tool.name
                          ? <Loader2 className="pointer-events-none absolute left-3 h-4 w-4 animate-spin" />
                          : <Icon className="pointer-events-none absolute left-3 hidden h-4 w-4 sm:block" />}
                        <select aria-label={`สิทธิ์ของ ${tool.name}`} value={tool.policy}
                          disabled={updatingToolName !== null}
                          onChange={e => void handlePolicyChange(tool, e.target.value as ToolPolicy)}
                          className="h-full w-full min-w-0 rounded-xl bg-transparent pl-2 text-sm font-semibold focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-60 sm:pl-9">
                          {POLICY_SELECT_OPTIONS.map(opt => (
                            <option key={opt.value} value={opt.value} className="bg-white text-slate-900">{toolPolicies[opt.value].label}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      ) : null}

      {/* Tab 2: API Specs */}
      {activeTab === 'apis' ? (
        <section className="space-y-4">
          {loading ? (
            <div className="grid gap-4 md:grid-cols-2">
              {[1, 2].map((i) => (
                <div key={i} className="h-36 animate-pulse rounded-2xl border border-slate-200 bg-white" />
              ))}
            </div>
          ) : apis.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                <Code2 className="h-6 w-6" />
              </div>
              <h3 className="mt-3 text-sm font-bold text-slate-900">ยังไม่ได้ลงทะเบียน API เป็น MCP</h3>
              <p className="mt-1 max-w-md text-xs text-slate-500">
                แปลง REST API ของคุณให้เป็นเครื่องมือ MCP ด้วยแบบฟอร์มกรอก Endpoint ง่ายๆ หรือวางสเปก OpenAPI
              </p>
              <button
                type="button"
                onClick={openApiModal}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <Plus className="h-4 w-4" />
                <span>ลงทะเบียน API เป็น MCP</span>
              </button>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {apis.map((api) => (
                <article
                  key={api.id}
                  className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
                >
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-bold text-indigo-700">
                          {api.namespace}
                        </span>
                        <span className="rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
                          {api.format === 'openapi' ? 'OpenAPI' : 'Manifest Form'}
                        </span>
                      </div>
                      <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700">
                        {api.tools.length} เครื่องมือ
                      </span>
                    </div>

                    <dl className="mt-3 space-y-1.5 rounded-xl border border-slate-100 bg-slate-50/70 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <dt className="shrink-0 text-slate-500">Base URL</dt>
                        <dd className="truncate font-mono text-slate-800" title={api.baseUrl}>
                          {api.baseUrl}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="shrink-0 text-slate-500">Auth</dt>
                        <dd className="font-medium text-slate-700">
                          {getAuthBadgeLabel(api.authConfig.type)}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  <div className="mt-4 flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
                    <button
                      type="button"
                      onClick={() => editApi(api)}
                      aria-label={`แก้ไข ${api.namespace}`}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-white px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      แก้ไข
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setDeleteTarget({
                          kind: 'api',
                          id: api.id,
                          label: api.namespace,
                          deleting: false,
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-600 transition-colors hover:bg-rose-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>ลบ</span>
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {/* Tab 3: External MCP Servers */}
      {activeTab === 'servers' ? (
        <section className="space-y-4">
          {loading ? (
            <div className="grid gap-4 md:grid-cols-2">
              {[1, 2].map((i) => (
                <div key={i} className="h-36 animate-pulse rounded-2xl border border-slate-200 bg-white" />
              ))}
            </div>
          ) : servers.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-50 text-violet-600">
                <Server className="h-6 w-6" />
              </div>
              <h3 className="mt-3 text-sm font-bold text-slate-900">ยังไม่มี MCP Server ภายนอก</h3>
              <p className="mt-1 max-w-md text-xs text-slate-500">
                เชื่อมต่อกับเซิร์ฟเวอร์ MCP ภายนอกผ่าน Streamable HTTP เพื่อดึงเครื่องมือเข้ามาใช้งานในผู้ช่วย Aimian
              </p>
              <button
                type="button"
                onClick={openServerModal}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <Plus className="h-4 w-4" />
                <span>เชื่อม MCP Server</span>
              </button>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {servers.map((server) => {
                const isRefreshing = refreshingServerId === server.id;
                return (
                  <article
                    key={server.id}
                    className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
                  >
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-xs font-bold text-violet-700">
                            {server.namespace}
                          </span>
                          <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                            streamable-http
                          </span>
                        </div>
                        <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700">
                          {server.cachedTools.length} เครื่องมือ
                        </span>
                      </div>

                      <dl className="mt-3 space-y-1.5 rounded-xl border border-slate-100 bg-slate-50/70 p-3 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <dt className="shrink-0 text-slate-500">URL</dt>
                          <dd className="truncate font-mono text-slate-800" title={server.url}>
                            {server.url}
                          </dd>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <dt className="shrink-0 text-slate-500">Auth</dt>
                          <dd className="font-medium text-slate-700">
                            {getAuthBadgeLabel(server.authConfig.type)}
                          </dd>
                        </div>
                      </dl>
                    </div>

                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
                      <button
                        type="button"
                        onClick={() => void handleRefreshServer(server)}
                        disabled={isRefreshing}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-60"
                      >
                        {isRefreshing ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5" />
                        )}
                        <span>รีเฟรช Tools</span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setDeleteTarget({
                            kind: 'server',
                            id: server.id,
                            label: server.namespace,
                            deleting: false,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-600 transition-colors hover:bg-rose-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>ลบ</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      {/* Modal: Register API -> MCP */}
      {apiModalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={() => !submittingApi && setApiModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="api-modal-title"
            className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h3 id="api-modal-title" className="text-base font-bold text-slate-900">
                  {editingApi ? `แก้ไข API · ${editingApi.namespace}` : 'ลงทะเบียน API เป็น MCP'}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  {editingApi ? 'แก้ไขการเชื่อมต่อและสเปกของรายการเดิม' : 'เลือกกรอกทีละ Endpoint แบบง่าย หรือวางสเปก OpenAPI (YAML / JSON)'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => !submittingApi && setApiModalOpen(false)}
                aria-label="ปิดหน้าต่าง"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSubmitApiSpec} className="flex-1 overflow-y-auto px-6 py-5" noValidate>
              <div className="space-y-4">
                {!editingApi && (
                <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-200 bg-slate-50 p-1">
                  <button
                    type="button"
                    onClick={() => setApiMode('manifest')}
                    className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                      apiMode === 'manifest'
                        ? 'bg-white text-indigo-700 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Plug className="h-3.5 w-3.5" />
                    <span>กรอก Endpoint ง่ายๆ</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setApiMode('openapi')}
                    className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                      apiMode === 'openapi'
                        ? 'bg-white text-indigo-700 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <FileCode2 className="h-3.5 w-3.5" />
                    <span>วางสเปก OpenAPI (YAML / JSON)</span>
                  </button>
                </div>

                )}
                {editingApi?.hasSecret && apiAuth.type === 'service_secret' && (
                  <p className="text-sm text-slate-600">เว้นช่อง Service Secret ว่างเพื่อใช้ค่าเดิม</p>
                )}
                {apiFormError ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                    <span>{apiFormError}</span>
                  </div>
                ) : null}

                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="api-ns" className="block text-sm font-medium text-slate-700">
                      Namespace
                    </label>
                    <input
                      id="api-ns"
                      type="text"
                      value={apiNamespace}
                      onChange={(e) => setApiNamespace(e.target.value)}
                      placeholder="เช่น taskflow หรือ orders"
                      disabled={submittingApi}
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                    />
                  </div>

                  {!editingApi && apiMode === 'manifest' ? (
                    <div>
                      <label htmlFor="api-base-url" className="block text-sm font-medium text-slate-700">
                        Base URL
                      </label>
                      <input
                        id="api-base-url"
                        type="url"
                        value={apiBaseUrl}
                        onChange={(e) => setApiBaseUrl(e.target.value)}
                        placeholder="http://localhost:4001"
                        disabled={submittingApi}
                        className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                      />
                    </div>
                  ) : (
                    <div>
                      <label htmlFor="api-base-override" className="block text-sm font-medium text-slate-700">
                        {editingApi ? 'Base URL' : 'Base URL Override (ไม่บังคับ)'}
                      </label>
                      <input
                        id="api-base-override"
                        type="url"
                        value={apiBaseUrlOverride}
                        onChange={(e) => setApiBaseUrlOverride(e.target.value)}
                        placeholder="เว้นว่างเพื่อใช้ servers[0].url จากสเปก"
                        disabled={submittingApi}
                        className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                      />
                    </div>
                  )}
                </div>

                <AuthConfigFields
                  idPrefix="api"
                  draft={apiAuth}
                  onChange={setApiAuth}
                  disabled={submittingApi}
                />

                {!editingApi && apiMode === 'manifest' ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-800">
                        รายการ Endpoints ({endpoints.length})
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={fillTaskFlowSample}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                          <span>ใส่ตัวอย่าง TaskFlow</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setEndpoints((prev) => [...prev, createEndpointDraft()])}
                          className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>เพิ่ม Endpoint</span>
                        </button>
                      </div>
                    </div>

                    <div className="space-y-3">
                      {endpoints.map((ep, idx) => {
                        const autoPol = defaultPolicyForMethod(ep.method);
                        return (
                          <div
                            key={ep.id}
                            className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-slate-600">#{idx + 1}</span>
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                    autoPol === 'auto'
                                      ? 'bg-emerald-100 text-emerald-700'
                                      : 'bg-amber-100 text-amber-700'
                                  }`}
                                >
                                  {autoPol === 'auto'
                                    ? '🟢 ค่าเริ่มต้น: ทำอัตโนมัติ (auto)'
                                    : '🟡 ค่าเริ่มต้น: ขอยืนยัน (confirm)'}
                                </span>
                              </div>
                              {endpoints.length > 1 ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setEndpoints((prev) => prev.filter((item) => item.id !== ep.id))
                                  }
                                  className="text-xs font-medium text-rose-600 hover:underline"
                                >
                                  ลบแถว
                                </button>
                              ) : null}
                            </div>

                            <div className="grid gap-2.5 sm:grid-cols-12">
                              <div className="sm:col-span-3">
                                <select
                                  aria-label="HTTP Method"
                                  value={ep.method}
                                  onChange={(e) =>
                                    setEndpoints((prev) =>
                                      prev.map((item) =>
                                        item.id === ep.id
                                          ? { ...item, method: e.target.value as HttpMethod }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 font-mono text-xs font-bold text-slate-800 focus:border-indigo-500 focus:outline-none"
                                >
                                  {(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).map((m) => (
                                    <option key={m} value={m}>
                                      {m}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="sm:col-span-5">
                                <input
                                  type="text"
                                  value={ep.path}
                                  onChange={(e) =>
                                    setEndpoints((prev) =>
                                      prev.map((item) =>
                                        item.id === ep.id ? { ...item, path: e.target.value } : item,
                                      ),
                                    )
                                  }
                                  placeholder="/api/v1/tasks"
                                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                                />
                              </div>
                              <div className="sm:col-span-4">
                                <input
                                  type="text"
                                  value={ep.name}
                                  onChange={(e) =>
                                    setEndpoints((prev) =>
                                      prev.map((item) =>
                                        item.id === ep.id ? { ...item, name: e.target.value } : item,
                                      ),
                                    )
                                  }
                                  placeholder="ชื่อ tool เช่น list_tasks"
                                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                                />
                              </div>
                            </div>

                            <input
                              type="text"
                              value={ep.description}
                              onChange={(e) =>
                                setEndpoints((prev) =>
                                  prev.map((item) =>
                                    item.id === ep.id ? { ...item, description: e.target.value } : item,
                                  ),
                                )
                              }
                              placeholder="คำอธิบายสั้นๆ เพื่อให้ AI เข้าใจว่าเครื่องมือนี้ใช้ทำอะไร"
                              className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                            />
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="openapi-spec" className="text-sm font-medium text-slate-700">
                        {apiMode === 'manifest' ? 'Manifest (JSON)' : 'สเปก OpenAPI (YAML หรือ JSON)'}
                      </label>
                      {!editingApi && (
                      <button
                        type="button"
                        onClick={fillOpenApiSample}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>ใส่ตัวอย่าง OpenAPI</span>
                      </button>
                      )}
                    </div>
                    <textarea
                      id="openapi-spec"
                      rows={9}
                      value={openApiText}
                      onChange={(e) => setOpenApiText(e.target.value)}
                      placeholder="วาง OpenAPI 3.0 YAML หรือ JSON ที่นี่..."
                      disabled={submittingApi}
                      className="w-full rounded-xl border border-slate-200 bg-white p-3.5 font-mono text-xs text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                )}
              </div>

              <div className="mt-6 flex items-center justify-end gap-2.5 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={() => setApiModalOpen(false)}
                  disabled={submittingApi}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  disabled={submittingApi}
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-60"
                >
                  {submittingApi ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>กำลังแปลงและบันทึก...</span>
                    </>
                  ) : (
                    <span>{editingApi ? 'บันทึกการแก้ไข' : 'บันทึกและสร้าง MCP Tools'}</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Modal: Connect External MCP Server */}
      {serverModalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={() => !submittingServer && setServerModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="server-modal-title"
            className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h3 id="server-modal-title" className="text-base font-bold text-slate-900">
                  เชื่อม MCP Server ภายนอก
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  เชื่อมต่อผ่าน Streamable HTTP แล้วดึงรายการ Tools มาใช้งานอัตโนมัติ
                </p>
              </div>
              <button
                type="button"
                onClick={() => !submittingServer && setServerModalOpen(false)}
                aria-label="ปิดหน้าต่าง"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSubmitServer} className="flex-1 overflow-y-auto px-6 py-5" noValidate>
              <div className="space-y-4">
                {serverFormError ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                    <span>{serverFormError}</span>
                  </div>
                ) : null}

                <div>
                  <label htmlFor="srv-ns" className="block text-sm font-medium text-slate-700">
                    Namespace
                  </label>
                  <input
                    id="srv-ns"
                    type="text"
                    value={serverNamespace}
                    onChange={(e) => setServerNamespace(e.target.value)}
                    placeholder="เช่น github หรือ notion"
                    disabled={submittingServer}
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label htmlFor="srv-url" className="block text-sm font-medium text-slate-700">
                    Streamable HTTP URL
                  </label>
                  <input
                    id="srv-url"
                    type="url"
                    value={serverUrl}
                    onChange={(e) => setServerUrl(e.target.value)}
                    placeholder="https://mcp.example.com/mcp"
                    disabled={submittingServer}
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                  />
                </div>

                <AuthConfigFields
                  idPrefix="srv"
                  draft={serverAuth}
                  onChange={setServerAuth}
                  disabled={submittingServer}
                />

                <div>
                  <label htmlFor="srv-policy" className="block text-sm font-medium text-slate-700">
                    สิทธิ์เริ่มต้นของ Tools จากเซิร์ฟเวอร์นี้
                  </label>
                  <select
                    id="srv-policy"
                    value={serverDefaultPolicy}
                    onChange={(e) => setServerDefaultPolicy(e.target.value as ToolPolicy)}
                    disabled={submittingServer}
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                  >
                    {POLICY_SELECT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="mt-6 flex items-center justify-end gap-2.5 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={() => setServerModalOpen(false)}
                  disabled={submittingServer}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  disabled={submittingServer}
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-60"
                >
                  {submittingServer ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>กำลังเชื่อมต่อ...</span>
                    </>
                  ) : (
                    <span>บันทึกและดึง Tools</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Delete Confirmation Modal */}
      {deleteTarget ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={() => !deleteTarget.deleting && setDeleteTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-cap-title"
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-600">
                <Trash2 className="h-5 w-5" />
              </div>
              <div>
                <h3 id="delete-cap-title" className="text-base font-bold text-slate-900">
                  {deleteTarget.kind === 'api' ? 'ยืนยันการลบ API Spec' : 'ยืนยันการลบ MCP Server'}
                </h3>
                <p className="mt-1.5 text-sm text-slate-600">
                  ต้องการลบ <span className="font-semibold text-slate-900">"{deleteTarget.label}"</span>{' '}
                  ออกจากระบบใช่หรือไม่? เครื่องมือทั้งหมดในกลุ่มนี้จะถูกนำออกทันที
                </p>
              </div>
            </div>

            {deleteTarget.error ? (
              <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {deleteTarget.error}
              </div>
            ) : null}

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                disabled={deleteTarget.deleting}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDelete()}
                disabled={deleteTarget.deleting}
                className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {deleteTarget.deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                <span>{deleteTarget.deleting ? 'กำลังลบ...' : 'ยืนยันการลบ'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
