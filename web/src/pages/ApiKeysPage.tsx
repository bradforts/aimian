import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useToast } from '../components/Toast';
import {
  ApiError,
  createApiKey,
  deleteApiKey,
  revealApiKey,
  listApiKeys,
  listAssistants,
  listMcpTools,
  type ApiKeyItem,
  type ApiKeyScope,
  type CreatedApiKey,
} from '../lib/api';

interface ApiKeyFormState {
  name: string;
  appId: string;
  scopes: ApiKeyScope[];
  allowAllNamespaces: boolean;
  selectedNamespaces: string[];
  customNamespace: string;
  rateLimitPerMin: string;
}

function buildInitialForm(): ApiKeyFormState {
  return {
    name: '',
    appId: '',
    scopes: ['runtime'],
    allowAllNamespaces: true,
    selectedNamespaces: [],
    customNamespace: '',
    rateLimitPerMin: '',
  };
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('th-TH', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function buildCurlExample(apiKey: CreatedApiKey): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://localhost:4000';
  return [
    `curl -X POST "${origin}/v1/sessions" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "X-Aimian-Api-Key: ${apiKey.key}" \\`,
    `  -d '{"assistantId":"ast_...","externalUserId":"user-123"}'`,
  ].join('\n');
}

export function ApiKeysPage() {
  const toast = useToast();
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([]);
  const [knownNamespaces, setKnownNamespaces] = useState<string[]>([]);
  const [knownAppIds, setKnownAppIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filterAppId, setFilterAppId] = useState<string>('');

  const [newlyCreatedKey, setNewlyCreatedKey] = useState<CreatedApiKey | null>(null);
  const [allowReveal, setAllowReveal] = useState(false);
  const [replacement, setReplacement] = useState<ApiKeyItem | null>(null);
  const [visible, setVisible] = useState(false);
  const [revealed, setRevealed] = useState<{ id: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!visible && !revealed) return;
    const hide = () => { setVisible(false); setRevealed(null); };
    const timer = window.setTimeout(hide, 30000);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [visible, revealed]);

  async function showKey(item: ApiKeyItem) {
    setVisible(false);
    setRevealed(null);
    setBusy(true);
    try {
      const key = newlyCreatedKey?.id === item.id ? newlyCreatedKey.key : (await revealApiKey(item.id)).key;
      if (!document.hidden) setRevealed({ id: item.id, key });
    } catch {
      toast.error('เปิดดูคีย์ไม่ได้ กรุณารีเฟรชแล้วลองอีกครั้ง');
    } finally {
      setBusy(false);
    }
  }

  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<ApiKeyFormState>(buildInitialForm);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<ApiKeyItem | null>(null);
  const [revoking, setRevoking] = useState(false);

  const loadData = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);

    const [keysRes, toolsRes, astRes] = await Promise.allSettled([
      listApiKeys(),
      listMcpTools(),
      listAssistants(),
    ]);

    if (keysRes.status === 'fulfilled') {
      setApiKeys(keysRes.value.apiKeys);
    } else {
      const msg =
        keysRes.reason instanceof ApiError
          ? keysRes.reason.message
          : 'โหลดรายการ API Keys ไม่สำเร็จ';
      setLoadError(msg);
    }

    if (toolsRes.status === 'fulfilled') {
      const nsSet = new Set<string>();
      for (const tool of toolsRes.value.tools) {
        if (tool.namespace && tool.namespace !== 'aimian') {
          nsSet.add(tool.namespace);
        }
      }
      setKnownNamespaces([...nsSet].sort());
    }

    if (astRes.status === 'fulfilled') {
      const appSet = new Set<string>();
      for (const ast of astRes.value.assistants) {
        if (ast.appId) appSet.add(ast.appId);
      }
      setKnownAppIds([...appSet].sort());
    }

    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const appIdOptions = useMemo(() => {
    const set = new Set<string>(knownAppIds);
    for (const k of apiKeys) {
      if (k.appId) set.add(k.appId);
    }
    return [...set].sort();
  }, [apiKeys, knownAppIds]);

  const filteredKeys = useMemo(() => {
    if (!filterAppId) return apiKeys;
    return apiKeys.filter((k) => k.appId === filterAppId);
  }, [apiKeys, filterAppId]);

  function openReplacement(item: ApiKeyItem) {
    setReplacement(item);
    setAllowReveal(false);
    setRevealed(null);
    setVisible(false);
    setKnownNamespaces(prev => [...new Set([...prev, ...item.allowedNamespaces.filter(ns => ns !== '*')])]);
    setForm({
      name: item.name + ' (ใหม่)', appId: item.appId, scopes: [...item.scopes],
      allowAllNamespaces: item.allowedNamespaces.includes('*'),
      selectedNamespaces: item.allowedNamespaces.filter(ns => ns !== '*'),
      customNamespace: '', rateLimitPerMin: item.rateLimitPerMin?.toString() ?? '',
    });
    setFormError(null);
    setModalOpen(true);
  }

  function openCreateModal() {
    setReplacement(null);
    setAllowReveal(false);
    setVisible(false);
    setRevealed(null);
    setForm(buildInitialForm());
    setFormError(null);
    setModalOpen(true);
  }

  function toggleScope(scope: ApiKeyScope) {
    setForm((prev) => {
      const exists = prev.scopes.includes(scope);
      const next = exists ? prev.scopes.filter((s) => s !== scope) : [...prev.scopes, scope];
      return { ...prev, scopes: next };
    });
  }

  function toggleNamespace(ns: string) {
    setForm((prev) => {
      const exists = prev.selectedNamespaces.includes(ns);
      const next = exists
        ? prev.selectedNamespaces.filter((item) => item !== ns)
        : [...prev.selectedNamespaces, ns];
      return { ...prev, selectedNamespaces: next };
    });
  }

  function handleAddCustomNamespace() {
    const cleaned = form.customNamespace.trim();
    if (!cleaned) return;
    if (cleaned === '*') {
      setForm((prev) => ({
        ...prev,
        allowAllNamespaces: true,
        customNamespace: '',
      }));
      return;
    }
    if (!knownNamespaces.includes(cleaned)) {
      setKnownNamespaces((prev) => [...prev, cleaned].sort());
    }
    setForm((prev) => ({
      ...prev,
      allowAllNamespaces: false,
      selectedNamespaces: prev.selectedNamespaces.includes(cleaned)
        ? prev.selectedNamespaces
        : [...prev.selectedNamespaces, cleaned],
      customNamespace: '',
    }));
  }

  async function handleCopyText(text: string, type: 'key' | 'curl') {
    try {
      await navigator.clipboard.writeText(text);
      if (type === 'key') {
        setCopiedKey(true);
        window.setTimeout(() => setCopiedKey(false), 2000);
        toast.success('คัดลอก API Key เรียบร้อยแล้ว');
      } else {
        setCopiedCurl(true);
        window.setTimeout(() => setCopiedCurl(false), 2000);
        toast.success('คัดลอกตัวอย่างคำสั่ง curl แล้ว');
      }
    } catch {
      toast.error('เบราว์เซอร์ไม่อนุญาตให้คัดลอกอัตโนมัติ กรุณาเลือกข้อความและคัดลอกเอง');
    }
  }

  async function handleCreateSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setFormError(null);

    const name = form.name.trim();
    const appId = form.appId.trim();
    if (!name) {
      setFormError('กรุณาระบุชื่อคีย์');
      return;
    }
    if (!appId) {
      setFormError('กรุณาระบุรหัสแอป (appId)');
      return;
    }
    if (form.scopes.length === 0) {
      setFormError('กรุณาเลือกสิทธิ์ (Scopes) อย่างน้อย 1 รายการ');
      return;
    }

    const allowedNamespaces = form.allowAllNamespaces ? ['*'] : form.selectedNamespaces;
    if (allowedNamespaces.length === 0) {
      setFormError('กรุณาเลือกกลุ่ม API ที่อนุญาต หรือเลือกอนุญาตทุกกลุ่ม (*)');
      return;
    }

    let rateLimitPerMin: number | undefined;
    if (form.rateLimitPerMin.trim()) {
      const parsed = Number(form.rateLimitPerMin.trim());
      if (!Number.isInteger(parsed) || parsed <= 0) {
        setFormError('Rate limit ต้องเป็นจำนวนเต็มมากกว่า 0');
        return;
      }
      rateLimitPerMin = parsed;
    }

    setSubmitting(true);
    try {
      const created = await createApiKey({
        allowReveal: allowReveal && !form.scopes.includes('admin'),
        name,
        appId,
        scopes: form.scopes,
        allowedNamespaces,
        ...(rateLimitPerMin !== undefined ? { rateLimitPerMin } : {}),
        active: true,
      });

      setVisible(false);
      setRevealed(null);
      setFilterAppId('');
      setNewlyCreatedKey(created);
      setCopiedKey(false);
      setCopiedCurl(false);
      setModalOpen(false);
      toast.success(`สร้างคีย์ "${created.name}" สำเร็จ`);
      await loadData(true);
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'สร้าง API Key ไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleConfirmRevoke() {
    if (!revokeTarget) return;
    setRevoking(true);
    try {
      setRevealed(null);
      await deleteApiKey(revokeTarget.id);
      toast.success(`ยกเลิกคีย์ "${revokeTarget.name}" เรียบร้อยแล้ว`);
      if (newlyCreatedKey?.id === revokeTarget.id) {
        setNewlyCreatedKey(null);
      }
      setRevokeTarget(null);
      await loadData(true);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'ยกเลิกคีย์ไม่สำเร็จ');
    } finally {
      setRevoking(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header card */}
      <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-bold text-slate-900">จัดการ API Keys</h2>
            <p className="mt-1 text-sm text-slate-500">
              ออกคีย์สำหรับให้แอปพลิเคชันภายนอกเรียกใช้งาน Aimian Runtime API หรือจัดการระบบ
              โดยแยกสิทธิ์ตาม appId
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => void loadData(true)}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
            >
              <RefreshCw className={`h-4 w-4 text-slate-500 ${refreshing ? 'animate-spin' : ''}`} />
              <span>รีเฟรช</span>
            </button>
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              <span>สร้าง API Key ใหม่</span>
            </button>
          </div>
        </div>
      </section>

      {/* One-Time Key Banner */}
      {newlyCreatedKey ? (
        <section
          role="region"
          aria-label="คีย์ที่สร้างใหม่"
          className="rounded-2xl border-2 border-emerald-300 bg-emerald-50/90 p-6 shadow-sm"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white">
                <KeyRound className="h-5 w-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-bold text-emerald-950">
                    สร้าง API Key สำเร็จ: {newlyCreatedKey.name}
                  </h3>
                  <span className="rounded-full border border-emerald-300 bg-white px-2.5 py-0.5 font-mono text-xs font-semibold text-emerald-800">
                    {newlyCreatedKey.appId}
                  </span>
                </div>
                <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-lg bg-amber-100/80 px-2.5 py-1 text-xs font-semibold text-amber-900">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-700" />
                  <span>{newlyCreatedKey.canReveal ? 'เปิดดูได้อีกครั้งจากรายการคีย์ด้านล่าง' : 'คัดลอกเก็บไว้ก่อนปิดหน้านี้หรือสร้างคีย์ถัดไป เพราะจะดูย้อนหลังไม่ได้'}</span>
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setNewlyCreatedKey(null)}
              aria-label="ปิดแบนเนอร์คีย์ใหม่"
              className="self-end rounded-lg p-1.5 text-emerald-700 transition-colors hover:bg-emerald-100 sm:self-start"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Plaintext Key Box */}
          <div className="mt-4 flex flex-col gap-2 rounded-xl border border-emerald-200 bg-white p-3.5 sm:flex-row sm:items-center sm:justify-between">
            <code className="break-all font-mono text-sm font-semibold text-slate-900 select-all">
              {visible ? newlyCreatedKey.key : newlyCreatedKey.keyPrefix + '••••••••'}
            </code>
            <button type="button" className="shrink-0 text-sm text-indigo-700"
              onClick={() => { setRevealed(null); setVisible(!visible); }}>
              {visible ? 'ซ่อนคีย์' : 'ดูคีย์'}
            </button>
            <button
              type="button"
              onClick={() => void handleCopyText(newlyCreatedKey.key, 'key')}
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700"
            >
              {copiedKey ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copiedKey ? 'คัดลอกแล้ว' : 'คัดลอกคีย์'}</span>
            </button>
          </div>

          {/* Curl Example */}
          <div className="mt-4 rounded-xl border border-emerald-200 bg-slate-900 p-4 text-slate-100">
            <div className="flex items-center justify-between gap-2 border-b border-slate-700/80 pb-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
                <Terminal className="h-3.5 w-3.5 text-emerald-400" />
                <span>ตัวอย่างการเรียกใช้งานจากแอปภายนอก (curl)</span>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyText(buildCurlExample(newlyCreatedKey), 'curl')}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
              >
                {copiedCurl ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                <span>{copiedCurl ? 'คัดลอกแล้ว' : 'คัดลอก curl'}</span>
              </button>
            </div>
            <pre className="mt-2.5 overflow-x-auto font-mono text-xs leading-relaxed text-emerald-300">
              {buildCurlExample(visible ? newlyCreatedKey : { ...newlyCreatedKey, key: '<API_KEY>' })}
            </pre>
          </div>
        </section>
      ) : null}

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
            onClick={() => void loadData(true)}
            className="self-start rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 sm:self-center"
          >
            ลองโหลดใหม่
          </button>
        </div>
      ) : null}

      {/* Filter + Key List */}
      <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-slate-400" />
            <h3 className="text-sm font-bold text-slate-900">
              รายการคีย์ทั้งหมด ({filteredKeys.length})
            </h3>
          </div>

          {appIdOptions.length > 0 ? (
            <div className="flex items-center gap-2">
              <label htmlFor="filter-appid" className="text-xs font-medium text-slate-500">
                กรองตามแอป:
              </label>
              <select
                id="filter-appid"
                value={filterAppId}
                onChange={(e) => setFilterAppId(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 focus:border-indigo-500 focus:outline-none"
              >
                <option value="">ทุกแอปพลิเคชัน</option>
                {appIdOptions.map((app) => (
                  <option key={app} value={app}>
                    {app}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </div>

        {loading ? (
          <div className="flex items-center justify-center gap-2.5 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-600" />
            <span>กำลังโหลดรายการ API Keys...</span>
          </div>
        ) : filteredKeys.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
              <KeyRound className="h-6 w-6" />
            </div>
            <h4 className="mt-4 text-sm font-bold text-slate-900">
              {filterAppId ? `ไม่พบคีย์ของแอป "${filterAppId}"` : 'ยังไม่มี API Key ในระบบ'}
            </h4>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500">
              สร้าง API Key ใหม่เพื่อให้เว็บแอปภายนอกหรือหน้าทดลองแชตสามารถเรียกใช้งาน Aimian Runtime API ได้
            </p>
            <button
              type="button"
              onClick={openCreateModal}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              <span>สร้าง API Key ใหม่</span>
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-500">
                  <th className="px-6 py-3.5">ชื่อคีย์ &amp; คำนำหน้า</th>
                  <th className="px-4 py-3.5">รหัสแอป (appId)</th>
                  <th className="px-4 py-3.5">สิทธิ์ (Scopes)</th>
                  <th className="px-4 py-3.5">กลุ่ม API ที่อนุญาต</th>
                  <th className="px-4 py-3.5">Rate Limit</th>
                  <th className="px-4 py-3.5">สถานะ</th>
                  <th className="min-w-44 px-6 py-3.5 text-right">จัดการ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredKeys.map((item) => (
                  <tr key={item.id} className="transition-colors hover:bg-slate-50/60">
                    <td className="px-6 py-4">
                      <div className="font-semibold text-slate-900">{item.name}</div>
                      <div className="mt-1 flex items-center gap-2">
                        <code className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs text-slate-700">
                          {item.keyPrefix}...
                        </code>
                        <span className="text-[11px] text-slate-400">
                          สร้างเมื่อ {formatDateTime(item.createdAt)}
                        </span>
                      </div>
                      {!item.canReveal && newlyCreatedKey?.id !== item.id && (
                        <p className="mt-1 text-xs text-slate-500">เก็บเฉพาะแฮช ดูคีย์เดิมไม่ได้</p>
                      )}
                      {revealed?.id === item.id && (
                        <div className="mt-2 max-w-xs rounded-lg bg-indigo-50 p-3">
                          <code className="block select-all break-all text-xs">{revealed.key}</code>
                          <button type="button" onClick={() => void handleCopyText(revealed.key, 'key')}
                            className="mt-2 text-xs font-semibold text-indigo-700">คัดลอกคีย์</button>
                          <span className="ml-2 text-xs text-slate-500">ซ่อนใน 30 วินาที</span>
                        </div>
                      )}
                    </td>

                    <td className="px-4 py-4">
                      <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 font-mono text-xs font-medium text-indigo-700">
                        {item.appId}
                      </span>
                    </td>

                    <td className="px-4 py-4">
                      <div className="flex flex-wrap gap-1.5">
                        {item.scopes.map((scope) => (
                          <span
                            key={scope}
                            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                              scope === 'admin'
                                ? 'border-amber-200 bg-amber-50 text-amber-800'
                                : 'border-sky-200 bg-sky-50 text-sky-700'
                            }`}
                          >
                            {scope}
                          </span>
                        ))}
                      </div>
                    </td>

                    <td className="px-4 py-4">
                      {item.allowedNamespaces.length === 0 ? (
                        <span className="text-xs text-slate-400">ไม่ระบุ</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {item.allowedNamespaces.map((ns) => (
                            <span
                              key={ns}
                              className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs text-slate-700"
                            >
                              {ns === '*' ? '* (ทุกกลุ่ม)' : ns}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>

                    <td className="px-4 py-4 text-xs text-slate-600">
                      {item.rateLimitPerMin ? (
                        <span className="font-mono font-medium text-slate-800">
                          {item.rateLimitPerMin.toLocaleString()} / นาที
                        </span>
                      ) : (
                        <span className="text-slate-400">ค่าเริ่มต้นระบบ</span>
                      )}
                    </td>

                    <td className="px-4 py-4">
                      {item.active ? (
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                          <span>ใช้งานได้</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-500">
                          <span className="h-1.5 w-1.5 rounded-full bg-slate-400" />
                          <span>ปิดใช้งาน</span>
                        </span>
                      )}
                    </td>

                    <td className="px-6 py-4 text-right">
                      <div className="flex flex-wrap justify-end gap-2">
                      {item.active && (item.canReveal || newlyCreatedKey?.id === item.id) && (
                        <button type="button" disabled={busy} onClick={() => revealed?.id === item.id ? setRevealed(null) : void showKey(item)}
                          className="inline-flex items-center gap-1 rounded-xl border border-indigo-200 px-3 py-1.5 text-xs font-semibold text-indigo-700">
                          {revealed?.id === item.id ? <><EyeOff size={15} /> ซ่อน</> : <><Eye size={15} /> ดูคีย์</>}
                        </button>
                      )}
                      {item.active && (
                        <button type="button" onClick={() => openReplacement(item)}
                          className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                          สร้างทดแทน
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setRevokeTarget(item)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>ยกเลิกคีย์</span>
                      </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Create API Key Modal */}
      {modalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={() => !submitting && setModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-apikey-title"
            className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h3 id="create-apikey-title" className="text-base font-bold text-slate-900">
                  {replacement ? 'สร้างคีย์ทดแทน' : 'สร้าง API Key ใหม่'}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  {replacement ? 'คีย์เดิมยังใช้ได้ เปลี่ยนคีย์ในแอปและทดสอบก่อนยกเลิกคีย์เดิม' : 'กำหนดชื่อ สิทธิ์ และขอบเขตแอปพลิเคชันที่อนุญาตให้ใช้งานคีย์นี้'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                disabled={submitting}
                aria-label="ปิดหน้าต่าง"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleCreateSubmit(e)} className="space-y-4 p-6">
              {formError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{formError}</span>
                </div>
              ) : null}

              <div>
                <label htmlFor="key-name" className="block text-sm font-medium text-slate-700">
                  ชื่อคีย์ <span className="text-rose-500">*</span>
                </label>
                <input
                  id="key-name"
                  type="text"
                  required
                  value={form.name}
                  onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                  placeholder="เช่น TaskFlow Web"
                  disabled={submitting}
                  className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="key-appid" className="block text-sm font-medium text-slate-700">
                  รหัสแอป (appId) <span className="text-rose-500">*</span>
                </label>
                <input
                  id="key-appid"
                  type="text"
                  required
                  value={form.appId}
                  onChange={(e) => setForm((prev) => ({ ...prev, appId: e.target.value }))}
                  placeholder="เช่น taskflow"
                  disabled={submitting}
                  className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                />
                {appIdOptions.length > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-slate-400">แอปที่มีอยู่:</span>
                    {appIdOptions.map((app) => (
                      <button
                        key={app}
                        type="button"
                        onClick={() => setForm((prev) => ({ ...prev, appId: app }))}
                        className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
                      >
                        {app}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Scopes */}
              <div className="space-y-2">
                <span className="block text-sm font-medium text-slate-700">
                  สิทธิ์การใช้งาน (Scopes) <span className="text-rose-500">*</span>
                </span>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <label
                    className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors select-none ${
                      form.scopes.includes('runtime')
                        ? 'border-indigo-500 bg-indigo-50/70'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={form.scopes.includes('runtime')}
                      onChange={() => toggleScope('runtime')}
                      disabled={submitting}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <div>
                      <span className="block font-mono text-xs font-bold text-slate-900">
                        runtime
                      </span>
                      <span className="block text-[11px] text-slate-500">
                        แชต อนุมัติคำสั่ง และใช้ Decision 2
                      </span>
                    </div>
                  </label>

                  <label
                    className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors select-none ${
                      form.scopes.includes('admin')
                        ? 'border-amber-500 bg-amber-50/70'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={form.scopes.includes('admin')}
                      onChange={() => toggleScope('admin')}
                      disabled={submitting}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
                    />
                    <div>
                      <span className="block font-mono text-xs font-bold text-slate-900">
                        admin
                      </span>
                      <span className="block text-[11px] text-slate-500">
                        จัดการโมเดล ผู้ช่วย และ API Keys
                      </span>
                    </div>
                  </label>
                </div>
              </div>

              {/* Allowed Namespaces */}
              <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                <span className="block text-sm font-medium text-slate-800">
                  กลุ่ม API ที่อนุญาต (Allowed Namespaces)
                </span>

                <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 select-none">
                  <input
                    type="checkbox"
                    checked={form.allowAllNamespaces}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, allowAllNamespaces: e.target.checked }))
                    }
                    disabled={submitting}
                    className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>อนุญาตทุกกลุ่ม API (* — ค่าเริ่มต้น)</span>
                </label>

                {!form.allowAllNamespaces ? (
                  <div className="space-y-2.5 pt-1">
                    {knownNamespaces.length > 0 ? (
                      <div className="flex flex-wrap gap-2">
                        {knownNamespaces.map((ns) => {
                          const checked = form.selectedNamespaces.includes(ns);
                          return (
                            <label
                              key={ns}
                              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium select-none ${
                                checked
                                  ? 'border-indigo-500 bg-indigo-50 text-indigo-800'
                                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleNamespace(ns)}
                                disabled={submitting}
                                className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
                              />
                              <span className="font-mono">{ns}</span>
                            </label>
                          );
                        })}
                      </div>
                    ) : null}

                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={form.customNamespace}
                        onChange={(e) =>
                          setForm((prev) => ({ ...prev, customNamespace: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddCustomNamespace();
                          }
                        }}
                        placeholder="เพิ่มชื่อ Namespace (เช่น taskflow)"
                        disabled={submitting}
                        className="flex-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={handleAddCustomNamespace}
                        disabled={!form.customNamespace.trim() || submitting}
                        className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                      >
                        เพิ่ม
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              <div>
                <label htmlFor="key-ratelimit" className="block text-sm font-medium text-slate-700">
                  Rate limit / นาที <span className="text-xs font-normal text-slate-400">(ไม่บังคับ)</span>
                </label>
                <input
                  id="key-ratelimit"
                  type="number"
                  min={1}
                  step={1}
                  value={form.rateLimitPerMin}
                  onChange={(e) => setForm((prev) => ({ ...prev, rateLimitPerMin: e.target.value }))}
                  placeholder="เว้นว่างเพื่อใช้ค่าเริ่มต้นของระบบ"
                  disabled={submitting}
                  className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              {form.scopes.includes('admin') ? (
                <p className="text-sm text-amber-800">คีย์ Admin ดูได้ครั้งเดียวเมื่อสร้างเท่านั้น</p>
              ) : (
                <label className="flex items-start gap-3 rounded-xl bg-indigo-50 p-4 text-sm text-indigo-950">
                  <input type="checkbox" checked={allowReveal} disabled={submitting}
                    onChange={e => setAllowReveal(e.target.checked)} className="mt-1" />
                  <span>อนุญาตให้ผู้ดูแลดูคีย์ Runtime ย้อนหลัง
                    <span className="mt-1 block text-xs leading-relaxed">เก็บสำเนาเข้ารหัสใน Aimian หากไม่เลือกจะดูได้เฉพาะตอนสร้าง</span>
                  </span>
                </label>
              )}

              <div className="flex items-center justify-end gap-2.5 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  disabled={submitting}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-60"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>กำลังสร้างคีย์...</span>
                    </>
                  ) : (
                    <span>สร้าง API Key</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Revoke Confirmation Modal */}
      {revokeTarget ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={() => !revoking && setRevokeTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="revoke-apikey-title"
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-600">
                <Trash2 className="h-5 w-5" />
              </div>
              <div>
                <h3 id="revoke-apikey-title" className="text-base font-bold text-slate-900">
                  ยืนยันการยกเลิก API Key
                </h3>
                <p className="mt-1.5 text-sm text-slate-600">
                  ต้องการยกเลิกคีย์{' '}
                  <span className="font-semibold text-slate-900">"{revokeTarget.name}"</span> (
                  <code className="font-mono text-xs">{revokeTarget.keyPrefix}...</code>) ใช่หรือไม่?
                  แอปที่ใช้งานคีย์นี้อยู่จะไม่สามารถเรียก Aimian ได้ทันที
                </p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setRevokeTarget(null)}
                disabled={revoking}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmRevoke()}
                disabled={revoking}
                className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {revoking ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                <span>{revoking ? 'กำลังยกเลิก...' : 'ยืนยันยกเลิกคีย์'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
