import {
  AlertCircle,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Star,
  Pencil,
  Trash2,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useToast } from '../components/Toast';
import {
  ApiError,
  createProvider,
  deleteProvider,
  listProviders,
  testProvider,
  updateProvider,
  type CreateProviderInput,
  type ProviderItem,
  type ProviderOptions,
  type ProviderRole,
  type ProviderTestResult,
} from '../lib/api';

interface ProviderPreset {
  id: string;
  label: string;
  badge: string;
  defaultName: string;
  role: ProviderRole;
  adapter: string;
  baseUrl: string;
  defaultModel: string;
  isDefault: boolean;
  options: {
    stripChinese?: boolean;
    noTemperature?: boolean;
    noJsonMode?: boolean;
  };
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    badge: 'Chat',
    defaultName: 'DeepSeek',
    role: 'chat',
    adapter: 'openai-compat',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    isDefault: false,
    options: { stripChinese: true },
  },
  {
    id: 'openai',
    label: 'OpenAI',
    badge: 'Chat',
    defaultName: 'OpenAI',
    role: 'chat',
    adapter: 'openai-compat',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    isDefault: false,
    options: {},
  },
  {
    id: 'anthropic',
    label: 'Claude (Anthropic)',
    badge: 'Chat',
    defaultName: 'Claude (Anthropic)',
    role: 'chat',
    adapter: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
    isDefault: false,
    options: { noTemperature: true },
  },
  {
    id: 'gemini',
    label: 'Gemini',
    badge: 'Chat',
    defaultName: 'Gemini',
    role: 'chat',
    adapter: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    isDefault: false,
    options: {},
  },
  {
    id: 'ollama',
    label: 'Ollama (Local)',
    badge: 'Local',
    defaultName: 'Ollama (Local)',
    role: 'chat',
    adapter: 'openai-compat',
    baseUrl: 'http://host.docker.internal:11434/v1',
    defaultModel: 'llama3.1',
    isDefault: false,
    options: {},
  },
  {
    id: 'gemini-decision-2',
    label: 'Gemini Decision 2',
    badge: 'Decision',
    defaultName: 'Gemini Decision 2',
    role: 'decision',
    adapter: 'gemini-decision-2',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-decision-2',
    isDefault: true,
    options: {},
  },
  {
    id: 'llm-decision-fallback',
    label: 'LLM Decision Fallback',
    badge: 'Decision',
    defaultName: 'LLM Decision Fallback',
    role: 'decision',
    adapter: 'llm-decision-fallback',
    baseUrl: '',
    defaultModel: '',
    isDefault: false,
    options: {},
  },
  {
    id: 'custom-openai',
    label: 'Custom OpenAI-Compat',
    badge: 'Custom',
    defaultName: '',
    role: 'chat',
    adapter: 'openai-compat',
    baseUrl: '',
    defaultModel: '',
    isDefault: false,
    options: {},
  },
];

const ADAPTER_BADGE_MAP: Record<string, { label: string; className: string }> = {
  'openai-compat': {
    label: 'OpenAI-compat',
    className: 'border-sky-200 bg-sky-50 text-sky-700',
  },
  anthropic: {
    label: 'Anthropic',
    className: 'border-orange-200 bg-orange-50 text-orange-700',
  },
  gemini: {
    label: 'Gemini',
    className: 'border-indigo-200 bg-indigo-50 text-indigo-700',
  },
  'gemini-decision-2': {
    label: 'Gemini Decision 2',
    className: 'border-violet-200 bg-violet-50 text-violet-700',
  },
  'llm-decision-fallback': {
    label: 'LLM Decision Fallback',
    className: 'border-amber-200 bg-amber-50 text-amber-700',
  },
};

interface TestState {
  loading: boolean;
  result?: ProviderTestResult;
  errorMessage?: string;
}

interface DeleteDialogState {
  provider: ProviderItem;
  requireForce: boolean;
  assistantCount?: number;
  deleting: boolean;
  error?: string;
}

interface AddProviderFormState {
  presetId: string;
  name: string;
  role: ProviderRole;
  adapter: string;
  baseUrl: string;
  defaultModel: string;
  apiKey: string;
  isDefault: boolean;
  stripChinese: boolean;
  noTemperature: boolean;
  noJsonMode: boolean;
  geminiThoughtSignature: boolean;
  fallbackChatProviderId: string;
}

function buildFormFromPreset(preset: ProviderPreset, chatProviders: ProviderItem[]): AddProviderFormState {
  return {
    presetId: preset.id,
    name: preset.defaultName,
    role: preset.role,
    adapter: preset.adapter,
    baseUrl: preset.baseUrl,
    defaultModel: preset.defaultModel,
    apiKey: '',
    isDefault: preset.isDefault,
    stripChinese: Boolean(preset.options.stripChinese),
    noTemperature: Boolean(preset.options.noTemperature),
    noJsonMode: Boolean(preset.options.noJsonMode),
    geminiThoughtSignature: true,
    fallbackChatProviderId: chatProviders[0]?.id ?? '',
  };
}

function getAdapterMeta(adapter: string) {
  return (
    ADAPTER_BADGE_MAP[adapter] ?? {
      label: adapter,
      className: 'border-slate-200 bg-slate-100 text-slate-700',
    }
  );
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function SignatureSetting({ enabled, disabled, onChange }: {
  enabled: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <label className="mt-3 block rounded-xl border border-indigo-100 bg-indigo-50/60 p-3">
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold text-slate-800">Thought Signature</span>
        <select aria-label="Gemini Thought Signature" value={enabled ? 'auto' : 'off'}
          disabled={disabled} onChange={e => onChange(e.target.value === 'auto')}
          className="rounded-lg border border-indigo-200 bg-white px-2 py-2 text-sm text-indigo-800 disabled:opacity-50">
          <option value="auto">อัตโนมัติ (แนะนำ)</option>
          <option value="off">ปิด</option>
        </select>
      </span>
      <span className="mt-2 block text-xs leading-relaxed text-slate-600">
        {enabled ? 'ส่งลายเซ็นที่ Gemini ให้มากลับไปพร้อมผลการเรียกเครื่องมือ' : 'การปิดอาจทำให้ Gemini ปฏิเสธคำขอหลังใช้เครื่องมือ'}
      </span>
    </label>
  );
}

export function ProvidersPage() {
  const toast = useToast();
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [testStates, setTestStates] = useState<Record<string, TestState>>({});
  const [updatingDefaultId, setUpdatingDefaultId] = useState<string | null>(null);

  const [editing, setEditing] = useState<ProviderItem | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [submittingAdd, setSubmittingAdd] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [form, setForm] = useState<AddProviderFormState>(() =>
    buildFormFromPreset(PROVIDER_PRESETS[0], []),
  );

  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogState | null>(null);

  const fetchProviders = useCallback(async (isManualRefresh = false) => {
    if (isManualRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setLoadError(null);

    try {
      const res = await listProviders();
      setProviders(res.providers);
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : 'ไม่สามารถโหลดรายการโมเดล AI ได้';
      setLoadError(message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchProviders(false);
  }, [fetchProviders]);

  const chatProviders = providers.filter((p) => p.role === 'chat');
  const decisionProviders = providers.filter((p) => p.role === 'decision');

  const openAddModal = useCallback(
    (presetId = 'deepseek') => {
      const preset =
        PROVIDER_PRESETS.find((item) => item.id === presetId) ?? PROVIDER_PRESETS[0];
      setEditing(null);
      setForm(buildFormFromPreset(preset, chatProviders));
      setShowApiKey(false);
      setFormError(null);
      setAddModalOpen(true);
    },
    [chatProviders],
  );

  const closeAddModal = useCallback(() => {
    if (submittingAdd) return;
    setAddModalOpen(false);
  }, [submittingAdd]);

  useEffect(() => {
    if (!addModalOpen && !deleteDialog) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (deleteDialog && !deleteDialog.deleting) {
          setDeleteDialog(null);
        } else if (addModalOpen && !submittingAdd) {
          setAddModalOpen(false);
        }
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [addModalOpen, deleteDialog, submittingAdd]);

  function openEditModal(provider: ProviderItem) {
    const options = provider.options ?? {};
    setEditing(provider);
    setForm({
      presetId: '',
      name: provider.name,
      role: provider.role,
      adapter: provider.adapter,
      baseUrl: provider.baseUrl,
      defaultModel: provider.defaultModel,
      apiKey: '',
      isDefault: provider.isDefault,
      stripChinese: !!options.stripChinese,
      noTemperature: !!options.noTemperature,
      noJsonMode: !!options.noJsonMode,
      geminiThoughtSignature: options.geminiThoughtSignature !== false,
      fallbackChatProviderId: options.fallbackChatProviderId ?? '',
    });
    setFormError(null);
    setShowApiKey(false);
    setAddModalOpen(true);
  }

  function handleSelectPreset(preset: ProviderPreset) {
    setFormError(null);
    setForm((prev) => {
      const previousPreset = PROVIDER_PRESETS.find((p) => p.id === prev.presetId);
      const shouldReplaceName =
        !prev.name.trim() || prev.name.trim() === (previousPreset?.defaultName ?? '');
      const next = buildFormFromPreset(preset, chatProviders);
      return {
        ...next,
        name: shouldReplaceName ? preset.defaultName : prev.name,
        apiKey: prev.apiKey,
      };
    });
  }

  async function handleSubmitAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const trimmedName = form.name.trim();
    const trimmedBaseUrl = form.baseUrl.trim();
    const trimmedModel = form.defaultModel.trim();
    const isFallback = form.adapter === 'llm-decision-fallback';

    if (!trimmedName) {
      setFormError('กรุณาระบุชื่อที่แสดงของโมเดล AI');
      return;
    }

    if (isFallback) {
      if (!form.fallbackChatProviderId) {
        setFormError('กรุณาเลือกโมเดลแชตหลักสำหรับ LLM Decision Fallback');
        return;
      }
    } else if (form.role === 'chat') {
      if (!trimmedBaseUrl || !isValidHttpUrl(trimmedBaseUrl)) {
        setFormError('กรุณาระบุ Base URL ที่ถูกต้อง (ขึ้นต้นด้วย http:// หรือ https://)');
        return;
      }
      if (!trimmedModel) {
        setFormError('กรุณาระบุชื่อ Model');
        return;
      }
    } else if (trimmedBaseUrl && !isValidHttpUrl(trimmedBaseUrl)) {
      setFormError('Base URL ต้องขึ้นต้นด้วย http:// หรือ https://');
      return;
    }

    if (editing?.hasApiKey && !isFallback && !form.apiKey.trim() && trimmedBaseUrl !== editing.baseUrl &&
        (!isValidHttpUrl(editing.baseUrl) || !trimmedBaseUrl ||
          new URL(trimmedBaseUrl).origin !== new URL(editing.baseUrl).origin)) {
      setFormError('เมื่อเปลี่ยนเซิร์ฟเวอร์ กรุณากรอก API Key สำหรับปลายทางใหม่');
      return;
    }

    const options: ProviderOptions = { ...editing?.options };
    if (isFallback) {
      options.fallbackChatProviderId = form.fallbackChatProviderId;
    } else if (form.role === 'chat') {
      if (form.stripChinese || options.stripChinese) options.stripChinese = form.stripChinese;
      if (form.noTemperature || options.noTemperature) options.noTemperature = form.noTemperature;
      if (form.adapter === 'gemini') options.geminiThoughtSignature = form.geminiThoughtSignature;
      if (form.noJsonMode || options.noJsonMode) options.noJsonMode = form.noJsonMode;
    }

    const payload: CreateProviderInput = {
      name: trimmedName,
      role: form.role,
      adapter: form.adapter,
      baseUrl: isFallback ? '' : trimmedBaseUrl,
      defaultModel: trimmedModel,
      ...(form.apiKey.trim() && !isFallback ? { apiKey: form.apiKey.trim() } : {}),
      isDefault: form.isDefault,
      options,
    };

    setSubmittingAdd(true);
    try {
      if (editing) {
        const updated = await updateProvider(editing.id, {
          name: payload.name,
          defaultModel: payload.defaultModel,
          ...(!isFallback ? { baseUrl: payload.baseUrl } : {}),
          ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
          options,
        });
        setProviders(prev => prev.map(item => item.id === updated.id ? updated : item));
        setTestStates(prev => {
          const next = { ...prev };
          delete next[updated.id];
          return next;
        });
        setAddModalOpen(false);
        setEditing(null);
        toast.success('บันทึกการแก้ไขแล้ว', updated.name);
        return;
      }
      const created = await createProvider(payload);
      setProviders((prev) => [...prev, created]);
      setAddModalOpen(false);
      toast.success('เพิ่มโมเดล AI เรียบร้อยแล้ว', `บันทึก "${created.name}" พร้อมใช้งาน`);
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : 'ไม่สามารถบันทึกโมเดล AI ได้ กรุณาลองใหม่';
      setFormError(message);
    } finally {
      setSubmittingAdd(false);
    }
  }

  async function handleTestProvider(provider: ProviderItem) {
    setTestStates((prev) => ({
      ...prev,
      [provider.id]: { loading: true },
    }));

    try {
      const result = await testProvider(provider.id);
      setTestStates((prev) => ({
        ...prev,
        [provider.id]: {
          loading: false,
          result,
          errorMessage: result.ok
            ? undefined
            : result.error || 'การเชื่อมต่อไม่สำเร็จ กรุณาตรวจสอบข้อมูล',
        },
      }));
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : 'ไม่สามารถทดสอบการเชื่อมต่อได้';
      setTestStates((prev) => ({
        ...prev,
        [provider.id]: {
          loading: false,
          errorMessage: message,
        },
      }));
    }
  }

  const [savingSignature, setSavingSignature] = useState<string | null>(null);
  async function saveSignature(provider: ProviderItem, enabled: boolean) {
    setSavingSignature(provider.id);
    try {
      const updated = await updateProvider(provider.id, {
        options: { ...provider.options, geminiThoughtSignature: enabled },
      });
      setProviders(prev => prev.map(item => item.id === updated.id ? updated : item));
      toast.success('บันทึก Thought Signature แล้ว', provider.name);
    } catch (err) {
      toast.error('บันทึกไม่สำเร็จ', err instanceof ApiError ? err.message : 'กรุณาลองใหม่อีกครั้ง');
    } finally {
      setSavingSignature(null);
    }
  }

  async function handleSetDefault(provider: ProviderItem) {
    setUpdatingDefaultId(provider.id);
    try {
      const siblingDefaults = providers.filter(
        (p) =>
          p.id !== provider.id &&
          p.role === provider.role &&
          p.ownerAppId === provider.ownerAppId &&
          p.isDefault,
      );
      await Promise.all(
        siblingDefaults.map((item) => updateProvider(item.id, { isDefault: false })),
      );
      const updated = await updateProvider(provider.id, { isDefault: true });
      setProviders((prev) =>
        prev.map((item) => {
          if (item.id === updated.id) return updated;
          if (siblingDefaults.some((s) => s.id === item.id)) {
            return { ...item, isDefault: false };
          }
          return item;
        }),
      );
      toast.success('อัปเดตค่าเริ่มต้นแล้ว', `ตั้ง "${updated.name}" เป็นค่าเริ่มต้น`);
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : 'ไม่สามารถตั้งเป็นค่าเริ่มต้นได้';
      toast.error('อัปเดตไม่สำเร็จ', message);
      void fetchProviders(true);
    } finally {
      setUpdatingDefaultId(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteDialog) return;
    const { provider, requireForce } = deleteDialog;
    setDeleteDialog((prev) => (prev ? { ...prev, deleting: true, error: undefined } : null));

    try {
      await deleteProvider(provider.id, requireForce);
      setProviders((prev) => prev.filter((item) => item.id !== provider.id));
      setTestStates((prev) => {
        const next = { ...prev };
        delete next[provider.id];
        return next;
      });
      setDeleteDialog(null);
      toast.success(
        requireForce ? 'บังคับลบโมเดล AI เรียบร้อยแล้ว' : 'ลบโมเดล AI เรียบร้อยแล้ว',
        provider.name,
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'provider_in_use')) {
        setDeleteDialog({
          provider,
          requireForce: true,
          assistantCount: err.details?.assistantCount,
          deleting: false,
        });
        return;
      }

      const message =
        err instanceof ApiError ? err.message : 'ไม่สามารถลบโมเดล AI ได้ กรุณาลองใหม่';
      setDeleteDialog((prev) => (prev ? { ...prev, deleting: false, error: message } : null));
    }
  }

  function renderProviderCard(provider: ProviderItem) {
    const adapterMeta = getAdapterMeta(provider.adapter);
    const testState = testStates[provider.id];
    const isFallback = provider.adapter === 'llm-decision-fallback';
    const fallbackTarget = isFallback
      ? providers.find((p) => p.id === provider.options?.fallbackChatProviderId)
      : undefined;

    return (
      <article
        key={provider.id}
        className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition-shadow hover:shadow-md"
      >
        <div>
          {/* Card Header */}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="truncate text-base font-bold text-slate-900">{provider.name}</h4>
                {provider.isDefault ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700">
                    <Star className="h-3 w-3 fill-amber-500 text-amber-500" />
                    <span>ค่าเริ่มต้น</span>
                  </span>
                ) : null}
              </div>
            </div>

            <span
              className={`inline-flex shrink-0 items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${adapterMeta.className}`}
            >
              {adapterMeta.label}
            </span>
          </div>

          {/* Key & Option Status Pills */}
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {isFallback ? (
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  fallbackTarget
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                    : 'border-rose-200 bg-rose-50 text-rose-700'
                }`}
              >
                {fallbackTarget
                  ? `เชื่อมกับ: ${fallbackTarget.name}`
                  : 'ไม่พบโมเดลแชตปลายทาง'}
              </span>
            ) : provider.hasApiKey ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
                🔑 ตั้งค่าคีย์แล้ว
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600">
                ไม่ได้ใส่ API Key
              </span>
            )}

            {provider.options?.stripChinese ? (
              <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
                กรองอักษรจีน
              </span>
            ) : null}
            {provider.options?.noTemperature ? (
              <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
                ไม่ส่ง temperature
              </span>
            ) : null}
            {provider.options?.noJsonMode ? (
              <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
                ปิด JSON mode
              </span>
            ) : null}
          </div>

          {provider.role === 'chat' && provider.adapter === 'gemini' && (
            <SignatureSetting enabled={provider.options?.geminiThoughtSignature !== false}
              disabled={savingSignature !== null} onChange={enabled => void saveSignature(provider, enabled)} />
          )}

          {/* Model & Base URL Details */}
          <dl className="mt-4 space-y-2 rounded-xl border border-slate-100 bg-slate-50/70 p-3 text-xs">
            <div className="flex items-center justify-between gap-3">
              <dt className="shrink-0 font-medium text-slate-500">Model</dt>
              <dd className="truncate font-mono font-semibold text-slate-800">
                {provider.defaultModel || (isFallback ? 'ใช้ตามโมเดลแชตหลัก' : '-')}
              </dd>
            </div>
            {!isFallback ? (
              <div className="flex items-center justify-between gap-3">
                <dt className="shrink-0 font-medium text-slate-500">Base URL</dt>
                <dd
                  className="truncate font-mono text-slate-600"
                  title={provider.baseUrl || undefined}
                >
                  {provider.baseUrl || '-'}
                </dd>
              </div>
            ) : null}
          </dl>

          {/* Inline Connection Test Feedback */}
          {testState?.loading ? (
            <div className="mt-3 flex items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-medium text-indigo-700">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>กำลังทดสอบการเชื่อมต่อกับผู้ให้บริการ...</span>
            </div>
          ) : testState?.result?.ok ? (
            <div className="mt-3 flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">
                  เชื่อมต่อสำเร็จ ({testState.result.latencyMs} ms)
                </p>
                {testState.result.model ? (
                  <p className="mt-0.5 truncate font-mono text-[11px] text-emerald-600">
                    Model: {testState.result.model}
                  </p>
                ) : null}
              </div>
            </div>
          ) : testState?.errorMessage ? (
            <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">
                  เชื่อมต่อไม่สำเร็จ
                  {typeof testState.result?.latencyMs === 'number'
                    ? ` (${testState.result.latencyMs} ms)`
                    : ''}
                </p>
                <p className="mt-0.5 break-words text-[11px] leading-relaxed text-rose-600">
                  {testState.errorMessage}
                </p>
              </div>
            </div>
          ) : null}
        </div>

        {/* Action Buttons */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleTestProvider(provider)}
              disabled={Boolean(testState?.loading)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {testState?.loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Wifi className="h-3.5 w-3.5" />
              )}
              <span>ทดสอบการเชื่อมต่อ</span>
            </button>

            {!provider.isDefault ? (
              <button
                type="button"
                onClick={() => void handleSetDefault(provider)}
                disabled={updatingDefaultId === provider.id}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {updatingDefaultId === provider.id ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Star className="h-3.5 w-3.5 text-slate-400" />
                )}
                <span>ตั้งเป็นค่าเริ่มต้น</span>
              </button>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label={`แก้ไข ${provider.name}`}
            onClick={() => openEditModal(provider)}
            disabled={savingSignature === provider.id || updatingDefaultId === provider.id}
            className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-white px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
          >
            <Pencil className="h-3.5 w-3.5" />
            แก้ไข
          </button>
          <button
            type="button"
            onClick={() =>
              setDeleteDialog({
                provider,
                requireForce: false,
                deleting: false,
              })
            }
            className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-600 transition-colors hover:bg-rose-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>ลบ</span>
          </button>
          </div>
        </div>
      </article>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Action Header */}
      <section className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-bold text-slate-900">เชื่อมต่อโมเดล AI (Providers)</h2>
          <p className="mt-1 text-sm text-slate-500">
            จัดการโมเดลแชตหลักและตัวคัดกรองเร็ว Decision Layer พร้อมทดสอบการเชื่อมต่อได้ในคลิกเดียว
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void fetchProviders(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <RefreshCw className={`h-4 w-4 text-slate-500 ${refreshing ? 'animate-spin' : ''}`} />
            <span>รีเฟรช</span>
          </button>

          <button
            type="button"
            onClick={() => openAddModal('deepseek')}
            className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            <span>เพิ่มโมเดล AI</span>
          </button>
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
            onClick={() => void fetchProviders(true)}
            className="inline-flex shrink-0 items-center self-start rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 sm:self-center"
          >
            ลองโหลดใหม่
          </button>
        </div>
      ) : null}

      {/* Section 1: Chat Models */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-slate-900">
                  ส่วนที่ 1: โมเดลแชตหลัก (Chat Models)
                </h3>
                <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-xs font-semibold text-slate-700">
                  {chatProviders.length}
                </span>
              </div>
              <p className="text-xs text-slate-500">
                ใช้สำหรับสนทนา วิเคราะห์ข้อมูล และเรียกใช้งานเครื่องมือ MCP
              </p>
            </div>
          </div>
        </div>

        {loading ? (
          <div className="grid gap-4 md:grid-cols-2">
            {[1, 2].map((idx) => (
              <div
                key={idx}
                className="h-52 animate-pulse rounded-2xl border border-slate-200 bg-white p-5"
              />
            ))}
          </div>
        ) : chatProviders.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-10 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
              <Bot className="h-6 w-6" />
            </div>
            <h4 className="mt-3 text-sm font-bold text-slate-900">ยังไม่มีโมเดลแชตหลัก</h4>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500">
              เริ่มต้นด้วยการเลือกผู้ให้บริการยอดนิยม เช่น DeepSeek, OpenAI, Claude, Gemini หรือ Ollama
            </p>
            <button
              type="button"
              onClick={() => openAddModal('deepseek')}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              <span>เพิ่มโมเดลแชตตัวแรก</span>
            </button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">{chatProviders.map(renderProviderCard)}</div>
        )}
      </section>

      {/* Section 2: Decision Layer */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-violet-50 text-violet-600">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-slate-900">
                  ส่วนที่ 2: ตัวคัดกรองเร็ว (Decision Layer — Gemini Decision 2 / Fallback)
                </h3>
                <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-xs font-semibold text-slate-700">
                  {decisionProviders.length}
                </span>
              </div>
              <p className="text-xs text-slate-500">
                ช่วยคัดกรองคำถามที่ตอบได้ทันที จัดหมวดเครื่องมือ (Routing) และตรวจสอบความมั่นใจก่อนเรียกเครื่องมือเขียนข้อมูล
              </p>
            </div>
          </div>
        </div>

        {loading ? (
          <div className="grid gap-4 md:grid-cols-2">
            <div className="h-48 animate-pulse rounded-2xl border border-slate-200 bg-white p-5" />
          </div>
        ) : decisionProviders.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-9 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-50 text-violet-600">
              <Sparkles className="h-6 w-6" />
            </div>
            <h4 className="mt-3 text-sm font-bold text-slate-900">
              ยังไม่ได้เพิ่มตัวคัดกรองเร็ว (Decision Layer)
            </h4>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500">
              แนะนำเพิ่ม Gemini Decision 2 เพื่อช่วยคัดกรองและลดต้นทุน หรือใช้ LLM Decision Fallback จากโมเดลแชตที่มีอยู่
            </p>
            <button
              type="button"
              onClick={() => openAddModal('gemini-decision-2')}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl border border-violet-200 bg-violet-50 px-4 py-2 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-100"
            >
              <Plus className="h-4 w-4" />
              <span>เพิ่ม Gemini Decision 2</span>
            </button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {decisionProviders.map(renderProviderCard)}
          </div>
        )}
      </section>

      {/* Add Provider Modal */}
      {addModalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={closeAddModal}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-provider-title"
            className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h3 id="add-provider-title" className="text-base font-bold text-slate-900">
                  {editing ? `แก้ไขโมเดล AI · ${editing.name}` : 'เพิ่มโมเดล AI ใหม่'}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  {editing ? 'การแก้ไขมีผลกับผู้ช่วยทุกตัวที่ใช้โมเดลนี้' : 'เลือก Preset ด้านล่างเพื่อกรอกค่ามาตรฐานให้อัตโนมัติ หรือกำหนดเองได้ทันที'}
                </p>
              </div>
              <button
                type="button"
                onClick={closeAddModal}
                disabled={submittingAdd}
                aria-label="ปิดหน้าต่าง"
                className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Modal Body */}
            <form onSubmit={handleSubmitAdd} className="flex-1 overflow-y-auto px-6 py-5" noValidate>
              <div className="space-y-5">
                {!editing && (
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wide text-slate-500">
                    1-Click Presets (คลิกเพื่อกรอกค่าให้อัตโนมัติ)
                  </label>
                  <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {PROVIDER_PRESETS.map((preset) => {
                      const active = form.presetId === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => handleSelectPreset(preset)}
                          className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-all ${
                            active
                              ? 'border-indigo-500 bg-indigo-50 ring-2 ring-indigo-500/20'
                              : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50'
                          }`}
                        >
                          <span
                            className={`text-xs font-semibold ${
                              active ? 'text-indigo-800' : 'text-slate-800'
                            }`}
                          >
                            {preset.label}
                          </span>
                          <span
                            className={`mt-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              preset.role === 'decision'
                                ? 'bg-violet-100 text-violet-700'
                                : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {preset.badge}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                )}
                {formError ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-sm text-rose-700"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                    <span>{formError}</span>
                  </div>
                ) : null}

                {/* Selected Role & Adapter Summary */}
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600">
                  <span className="font-medium text-slate-700">ประเภทที่เลือก:</span>
                  <span className="rounded-md bg-white px-2 py-0.5 font-semibold text-slate-800 shadow-sm ring-1 ring-slate-200">
                    {form.role === 'chat' ? 'โมเดลแชตหลัก (chat)' : 'ตัวคัดกรองเร็ว (decision)'}
                  </span>
                  <span className="text-slate-400">·</span>
                  <span className="font-mono text-slate-700">adapter: {form.adapter}</span>
                </div>

                {/* Display Name */}
                <div>
                  <label htmlFor="provider-name" className="block text-sm font-medium text-slate-700">
                    ชื่อที่แสดง
                  </label>
                  <input
                    id="provider-name"
                    type="text"
                    value={form.name}
                    onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                    placeholder="เช่น DeepSeek หลัก หรือ Gemini Decision 2"
                    disabled={submittingAdd}
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10"
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    ชื่อสำหรับแสดงในการ์ดและใช้เลือกตอนสร้างผู้ช่วย (Assistant)
                  </p>
                </div>

                {form.adapter === 'llm-decision-fallback' ? (
                  <>
                    {/* Fallback Chat Provider Dropdown */}
                    <div>
                      <label
                        htmlFor="provider-fallback-chat"
                        className="block text-sm font-medium text-slate-700"
                      >
                        โมเดลแชตหลักที่ใช้ประมวลผล (Fallback Chat Provider)
                      </label>
                      {chatProviders.length === 0 ? (
                        <div className="mt-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-xs text-amber-800">
                          ยังไม่มีโมเดลแชตหลักในระบบ กรุณาเพิ่มโมเดลแชตอย่างน้อย 1 ตัวก่อนใช้ LLM Decision Fallback
                        </div>
                      ) : (
                        <select
                          id="provider-fallback-chat"
                          value={form.fallbackChatProviderId}
                          onChange={(e) =>
                            setForm((prev) => ({
                              ...prev,
                              fallbackChatProviderId: e.target.value,
                            }))
                          }
                          disabled={submittingAdd}
                          className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10"
                        >
                          {chatProviders.map((cp) => (
                            <option key={cp.id} value={cp.id}>
                              {cp.name} ({cp.defaultModel})
                            </option>
                          ))}
                        </select>
                      )}
                      <p className="mt-1 text-xs text-slate-500">
                        ระบบจะใช้ API Key และ Base URL ของโมเดลแชตที่เลือกในการคัดกรองคำถามแทน Gemini Decision 2
                      </p>
                    </div>

                    {/* Optional Model Override */}
                    <div>
                      <label
                        htmlFor="provider-model-override"
                        className="block text-sm font-medium text-slate-700"
                      >
                        Model (ไม่บังคับ)
                      </label>
                      <input
                        id="provider-model-override"
                        type="text"
                        value={form.defaultModel}
                        onChange={(e) =>
                          setForm((prev) => ({ ...prev, defaultModel: e.target.value }))
                        }
                        placeholder="เว้นว่างไว้เพื่อใช้ Model ของโมเดลแชตที่เลือก"
                        disabled={submittingAdd}
                        className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10"
                      />
                      <p className="mt-1 text-xs text-slate-500">
                        ระบุชื่อโมเดลที่เล็กกว่าหรือเร็วกว่าได้ หากต้องการใช้แยกจากโมเดลแชตหลัก
                      </p>
                    </div>
                  </>
                ) : (
                  <>
                    {/* API Key */}
                    <div>
                      <label
                        htmlFor="provider-api-key"
                        className="block text-sm font-medium text-slate-700"
                      >
                        API Key
                      </label>
                      <div className="relative mt-1.5">
                        <input
                          id="provider-api-key"
                          type={showApiKey ? 'text' : 'password'}
                          value={form.apiKey}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, apiKey: e.target.value }))
                          }
                          placeholder={
                            editing?.hasApiKey ? 'เว้นว่างเพื่อใช้ API Key เดิม' : form.presetId === 'ollama'
                              ? 'เว้นว่างได้สำหรับ Ollama บนเครื่อง'
                              : 'วาง API Key ของผู้ให้บริการ (เช่น sk-...)'
                          }
                          disabled={submittingAdd}
                          autoComplete="off"
                          className="w-full rounded-xl border border-slate-200 bg-white py-2.5 pl-3.5 pr-11 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10"
                        />
                        <button
                          type="button"
                          onClick={() => setShowApiKey((prev) => !prev)}
                          aria-label={showApiKey ? 'ซ่อน API Key' : 'แสดง API Key'}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                        >
                          {showApiKey ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                        </button>
                      </div>
                      <p className="mt-1 text-xs text-slate-500">
                        {form.presetId === 'ollama'
                          ? 'Ollama ในเครื่องปกติไม่ต้องใช้ API Key สามารถเว้นว่างได้'
                          : 'ระบบจะเข้ารหัส API Key ก่อนบันทึกและไม่ส่งค่าจริงกลับมายังเบราว์เซอร์อีก'}
                      </p>
                    </div>

                    {/* Model & Base URL */}
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor="provider-model"
                          className="block text-sm font-medium text-slate-700"
                        >
                          Model
                        </label>
                        <input
                          id="provider-model"
                          type="text"
                          value={form.defaultModel}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, defaultModel: e.target.value }))
                          }
                          placeholder="เช่น deepseek-chat, gpt-4.1-mini"
                          disabled={submittingAdd}
                          className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10"
                        />
                        <p className="mt-1 text-xs text-slate-500">
                          ชื่อโมเดลเริ่มต้นที่ต้องการส่งให้ผู้ให้บริการ
                        </p>
                      </div>

                      <div>
                        <label
                          htmlFor="provider-base-url"
                          className="block text-sm font-medium text-slate-700"
                        >
                          Base URL
                        </label>
                        <input
                          id="provider-base-url"
                          type="url"
                          value={form.baseUrl}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, baseUrl: e.target.value }))
                          }
                          placeholder="https://api.example.com/v1"
                          disabled={submittingAdd}
                          className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10"
                        />
                        <p className="mt-1 text-xs text-slate-500">
                          ที่อยู่ API ปลายทาง (ต้องขึ้นต้นด้วย http:// หรือ https://)
                        </p>
                      </div>
                    </div>
                  </>
                )}

                {/* Options */}
                <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                  <p className="text-xs font-semibold text-slate-700">ตัวเลือกเสริม</p>

                  {!editing && (
                  <label className="flex cursor-pointer items-start gap-2.5 select-none">
                    <input
                      type="checkbox"
                      checked={form.isDefault}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, isDefault: e.target.checked }))
                      }
                      disabled={submittingAdd}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <div>
                      <span className="block text-sm font-medium text-slate-800">
                        ตั้งเป็นค่าเริ่มต้น (Default)
                      </span>
                      <span className="block text-xs text-slate-500">
                        ใช้เป็นผู้ให้บริการหลักอัตโนมัติในหมวดเดียวกันเมื่อไม่ได้ระบุเฉพาะ
                      </span>
                    </div>
                  </label>

                  )}
                  {form.role === 'chat' ? (
                    <>
                      {form.adapter === 'gemini' && (
                        <SignatureSetting enabled={form.geminiThoughtSignature} disabled={submittingAdd}
                          onChange={enabled => setForm(prev => ({ ...prev, geminiThoughtSignature: enabled }))} />
                      )}
                      <label className="flex cursor-pointer items-start gap-2.5 select-none">
                        <input
                          type="checkbox"
                          checked={form.stripChinese}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, stripChinese: e.target.checked }))
                          }
                          disabled={submittingAdd}
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <div>
                          <span className="block text-sm font-medium text-slate-800">
                            กรองอักษรจีนออกจากคำตอบ (stripChinese)
                          </span>
                          <span className="block text-xs text-slate-500">
                            แนะนำสำหรับ DeepSeek เพื่อลบอักษรจีนที่อาจปะปนในคำตอบภาษาไทยโดยอัตโนมัติ
                          </span>
                        </div>
                      </label>

                      <label className="flex cursor-pointer items-start gap-2.5 select-none">
                        <input
                          type="checkbox"
                          checked={form.noTemperature}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, noTemperature: e.target.checked }))
                          }
                          disabled={submittingAdd}
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <div>
                          <span className="block text-sm font-medium text-slate-800">
                            ไม่ส่งค่า temperature (noTemperature)
                          </span>
                          <span className="block text-xs text-slate-500">
                            แนะนำสำหรับ Claude หรือโมเดลเหตุผลที่ไม่รองรับการปรับค่า temperature
                          </span>
                        </div>
                      </label>

                      <label className="flex cursor-pointer items-start gap-2.5 select-none">
                        <input
                          type="checkbox"
                          checked={form.noJsonMode}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, noJsonMode: e.target.checked }))
                          }
                          disabled={submittingAdd}
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <div>
                          <span className="block text-sm font-medium text-slate-800">
                            ปิดโหมด JSON อัตโนมัติ (noJsonMode)
                          </span>
                          <span className="block text-xs text-slate-500">
                            เปิดใช้งานหาก API ปลายทางไม่รองรับพารามิเตอร์ response_format แบบ JSON
                          </span>
                        </div>
                      </label>
                    </>
                  ) : null}
                </div>
              </div>

              {/* Modal Footer */}
              <div className="mt-6 flex items-center justify-end gap-2.5 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={closeAddModal}
                  disabled={submittingAdd}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  disabled={
                    submittingAdd ||
                    (form.adapter === 'llm-decision-fallback' && chatProviders.length === 0)
                  }
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {submittingAdd ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>กำลังบันทึก...</span>
                    </>
                  ) : (
                    <span>{editing ? 'บันทึกการแก้ไข' : 'บันทึกโมเดล AI'}</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Delete / Force-Delete Confirmation Modal */}
      {deleteDialog ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={() => !deleteDialog.deleting && setDeleteDialog(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-provider-title"
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3.5">
              <div
                className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                  deleteDialog.requireForce
                    ? 'bg-amber-100 text-amber-600'
                    : 'bg-rose-100 text-rose-600'
                }`}
              >
                {deleteDialog.requireForce ? (
                  <AlertTriangle className="h-5 w-5" />
                ) : (
                  <Trash2 className="h-5 w-5" />
                )}
              </div>

              <div className="min-w-0 flex-1">
                <h3 id="delete-provider-title" className="text-base font-bold text-slate-900">
                  {deleteDialog.requireForce
                    ? 'โมเดลนี้กำลังถูกใช้งานโดยผู้ช่วยอยู่'
                    : 'ยืนยันการลบโมเดล AI'}
                </h3>

                {deleteDialog.requireForce ? (
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                    มีผู้ช่วย
                    {typeof deleteDialog.assistantCount === 'number'
                      ? ` ${deleteDialog.assistantCount} รายการ`
                      : ''}{' '}
                    กำลังอ้างอิงโมเดล{' '}
                    <span className="font-semibold text-slate-900">
                      "{deleteDialog.provider.name}"
                    </span>{' '}
                    อยู่ หากบังคับลบ ผู้ช่วยเหล่านี้อาจทำงานต่อไม่ได้จนกว่าจะเปลี่ยนโมเดลใหม่
                    ต้องการบังคับลบหรือไม่?
                  </p>
                ) : (
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                    ต้องการลบโมเดล{' '}
                    <span className="font-semibold text-slate-900">
                      "{deleteDialog.provider.name}"
                    </span>{' '}
                    ออกจากระบบใช่หรือไม่? การลบไม่สามารถย้อนกลับได้
                  </p>
                )}
              </div>
            </div>

            {deleteDialog.error ? (
              <div
                role="alert"
                className="mt-4 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                <span>{deleteDialog.error}</span>
              </div>
            ) : null}

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setDeleteDialog(null)}
                disabled={deleteDialog.deleting}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDelete()}
                disabled={deleteDialog.deleting}
                className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {deleteDialog.deleting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>กำลังลบ...</span>
                  </>
                ) : (
                  <span>
                    {deleteDialog.requireForce ? 'ยืนยันบังคับลบ' : 'ยืนยันการลบ'}
                  </span>
                )}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
