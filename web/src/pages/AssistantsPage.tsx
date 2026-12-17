import { PromptEditor } from './PromptEditor';
import {
  AlertCircle,
  ArrowRight,
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useToast } from '../components/Toast';
import {
  ApiError,
  createAssistant,
  deleteAssistant,
  listAssistants,
  listSkills,
  type SkillItem,
  listMcpTools,
  listProviders,
  updateAssistant,
  type AssistantDecisionPolicy,
  type AssistantItem,
  type CreateAssistantInput,
  type EffectiveToolItem,
  type ProviderItem,
  type UpdateAssistantInput,
} from '../lib/api';

interface AssistantsPageProps {
  onOpenPlayground: (assistantId: string) => void;
}

interface AssistantFormState {
  skillIds: string[];
  name: string;
  appId: string;
  chatProviderId: string;
  modelOverride: string;
  decisionProviderId: string;
  allowedNamespaces: string[];
  systemPrompt: string;
  writeGuardrailEnabled: boolean;
  writeGuardrailMinConfidence: number;
  writeGuardrailInstructions: string;
  skipSmallTalkEnabled: boolean;
  skipThreshold: number;
  skipResponseText: string;
}

const DEFAULT_SYSTEM_PROMPT = `คุณคือผู้ช่วย AI ประจำระบบ TaskFlow ที่ตอบเป็นภาษาไทยอย่างสุภาพ กระชับ และชัดเจน
- ใช้เครื่องมือ MCP ที่ได้รับอนุญาตเพื่อดึงข้อมูลจริงก่อนตอบเสมอ ห้ามเดาข้อมูลเอง
- หากผู้ใช้ต้องการสร้าง แก้ไข หรือลบข้อมูล ให้ตรวจสอบรายละเอียดสำคัญให้ครบถ้วนก่อนดำเนินการ`;

const DEFAULT_GUARDRAIL_INSTRUCTIONS =
  'Return true only if the user explicitly intends to create, modify, or delete records with clear parameters.';

const DEFAULT_SKIP_QUESTION_KEY = 'is_small_talk';
const DEFAULT_SKIP_QUESTION_INSTRUCTIONS =
  'Return true if the user message is only a greeting, thanks, or casual small talk that does not require tools or task actions.';
const DEFAULT_SKIP_RESPONSE_TEXT =
  'สวัสดีครับ มีอะไรให้ช่วยจัดการงานหรือตรวจสอบข้อมูลในระบบไหมครับ?';

function buildInitialForm(
  chatProviders: ProviderItem[],
  assistant?: AssistantItem,
): AssistantFormState {
  if (!assistant) {
    const defaultChat = chatProviders.find((p) => p.isDefault) ?? chatProviders[0];
    return {
      name: '',
      appId: '',
      skillIds: [],
      chatProviderId: defaultChat?.id ?? '',
      modelOverride: '',
      decisionProviderId: '',
      allowedNamespaces: [],
      systemPrompt: '',
      writeGuardrailEnabled: false,
      writeGuardrailMinConfidence: 0.85,
      writeGuardrailInstructions: DEFAULT_GUARDRAIL_INSTRUCTIONS,
      skipSmallTalkEnabled: false,
      skipThreshold: 0.85,
      skipResponseText: DEFAULT_SKIP_RESPONSE_TEXT,
    };
  }

  const wg = assistant.decisionPolicy?.writeGuardrail;
  const sr = assistant.decisionPolicy?.skipRule;

  return {
    name: assistant.name,
    appId: assistant.appId,
    skillIds: assistant.skillIds ?? [],
    chatProviderId: assistant.chatProviderId,
    modelOverride: assistant.modelOverride ?? '',
    decisionProviderId: assistant.decisionProviderId ?? '',
    allowedNamespaces: [...assistant.allowedNamespaces],
    systemPrompt: assistant.systemPrompt,
    writeGuardrailEnabled: Boolean(wg),
    writeGuardrailMinConfidence: wg?.minConfidence ?? 0.85,
    writeGuardrailInstructions: wg?.instructions ?? DEFAULT_GUARDRAIL_INSTRUCTIONS,
    skipSmallTalkEnabled: Boolean(sr),
    skipThreshold: sr?.threshold ?? 0.85,
    skipResponseText: sr?.skipResponseText ?? DEFAULT_SKIP_RESPONSE_TEXT,
  };
}

function buildDecisionPolicy(
  form: AssistantFormState,
  existing?: AssistantDecisionPolicy,
): AssistantDecisionPolicy | undefined {
  const next: AssistantDecisionPolicy = {};
  if (existing?.injectHintPrompt !== undefined) {
    next.injectHintPrompt = existing.injectHintPrompt;
  }

  if (form.writeGuardrailEnabled) {
    const wgConf = Number(form.writeGuardrailMinConfidence);
    next.writeGuardrail = {
      instructions: form.writeGuardrailInstructions.trim() || DEFAULT_GUARDRAIL_INSTRUCTIONS,
      minConfidence: Math.min(1, Math.max(0, Number.isFinite(wgConf) ? wgConf : 0.85)),
    };
  }

  const existingQuestions = existing?.routing?.questions;
  if (form.skipSmallTalkEnabled && form.decisionProviderId) {
    const skipKey = existing?.skipRule?.questionKey || DEFAULT_SKIP_QUESTION_KEY;
    const skipThresh = Number(form.skipThreshold);
    next.skipRule = {
      questionKey: skipKey,
      threshold: Math.min(1, Math.max(0, Number.isFinite(skipThresh) ? skipThresh : 0.85)),
      ...(existing?.skipRule?.expectedChoice
        ? { expectedChoice: existing.skipRule.expectedChoice }
        : {}),
      skipResponseText: form.skipResponseText.trim() || DEFAULT_SKIP_RESPONSE_TEXT,
      persistSkipped: existing?.skipRule?.persistSkipped ?? false,
    };
    next.routing = {
      ...(existing?.routing ?? {}),
      questions: {
        ...(existingQuestions ?? {}),
        [skipKey]: existingQuestions?.[skipKey] ?? {
          type: 'noul',
          instructions: DEFAULT_SKIP_QUESTION_INSTRUCTIONS,
        },
      },
    };
  } else if (existing?.routing && Object.keys(existing.routing.questions).length > 0) {
    next.routing = existing.routing;
  }

  if (Object.keys(next).length === 0) {
    return undefined;
  }
  return next;
}

export function AssistantsPage({ onOpenPlayground }: AssistantsPageProps) {
  const toast = useToast();
  const [assistants, setAssistants] = useState<AssistantItem[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [tools, setTools] = useState<EffectiveToolItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [promptOpen, setPromptOpen] = useState(false);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAssistant, setEditingAssistant] = useState<AssistantItem | null>(null);
  const [form, setForm] = useState<AssistantFormState>(() => buildInitialForm([]));
  const [customNsInput, setCustomNsInput] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<AssistantItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  async function handleCopyId(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      toast.success('คัดลอก Assistant ID แล้ว', id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      toast.error('ไม่สามารถคัดลอกได้', 'กรุณาคลุมแล้วคัดลอกด้วยตนเอง');
    }
  }

  const loadAll = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);

    const [astRes, prvRes, toolsRes, skillRes] = await Promise.allSettled([
      listAssistants(),
      listProviders(),
      listMcpTools(),
      listSkills(),
    ]);

    const errors: string[] = [];
    if (skillRes.status === 'fulfilled') setSkills(skillRes.value.skills);
    else errors.push('โหลด Skills ไม่สำเร็จ');
    if (astRes.status === 'fulfilled') setAssistants(astRes.value.assistants);
    else errors.push(astRes.reason instanceof ApiError ? astRes.reason.message : 'โหลดรายการผู้ช่วยไม่สำเร็จ');

    if (prvRes.status === 'fulfilled') setProviders(prvRes.value.providers);
    else errors.push(prvRes.reason instanceof ApiError ? prvRes.reason.message : 'โหลดรายการโมเดล AI ไม่สำเร็จ');

    if (toolsRes.status === 'fulfilled') setTools(toolsRes.value.tools);

    if (errors.length > 0) setLoadError(errors[0]);
    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    if (promptOpen || (!modalOpen && !deleteTarget)) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (deleteTarget && !deleting) setDeleteTarget(null);
      else if (modalOpen && !submitting) setModalOpen(false);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [promptOpen, modalOpen, deleteTarget, submitting, deleting]);

  const chatProviders = useMemo(() => providers.filter((p) => p.role === 'chat'), [providers]);
  const decisionProviders = useMemo(() => providers.filter((p) => p.role === 'decision'), [providers]);
  const providerById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);

  const availableNamespaces = useMemo(() => {
    const set = new Set<string>(tools.map((t) => t.namespace));
    for (const ns of form.allowedNamespaces) set.add(ns);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [tools, form.allowedNamespaces]);

  function openCreateModal() {
    setEditingAssistant(null);
    setForm(buildInitialForm(chatProviders));
    setCustomNsInput('');
    setAdvancedOpen(false);
    setFormError(null);
    setModalOpen(true);
  }

  function openEditModal(assistant: AssistantItem) {
    setEditingAssistant(assistant);
    const initial = buildInitialForm(chatProviders, assistant);
    setForm(initial);
    setCustomNsInput('');
    setAdvancedOpen(initial.writeGuardrailEnabled || initial.skipSmallTalkEnabled);
    setFormError(null);
    setModalOpen(true);
  }

  function toggleNamespace(ns: string) {
    setForm((prev) => ({
      ...prev,
      allowedNamespaces: prev.allowedNamespaces.includes(ns)
        ? prev.allowedNamespaces.filter((item) => item !== ns)
        : [...prev.allowedNamespaces, ns],
    }));
  }

  function handleAddCustomNamespace() {
    const trimmed = customNsInput.trim();
    if (!trimmed) return;
    setForm((prev) => ({
      ...prev,
      allowedNamespaces: prev.allowedNamespaces.includes(trimmed)
        ? prev.allowedNamespaces
        : [...prev.allowedNamespaces, trimmed],
    }));
    setCustomNsInput('');
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const name = form.name.trim();
    const appId = form.appId.trim();
    if (!name) {
      setFormError('กรุณาระบุชื่อผู้ช่วย');
      return;
    }
    if (!appId) {
      setFormError('กรุณาระบุรหัสแอป (appId เช่น taskflow)');
      return;
    }
    if (!form.chatProviderId) {
      setFormError('กรุณาเลือกโมเดลแชตหลัก (Chat Provider)');
      return;
    }

    const decisionPolicy = buildDecisionPolicy(form, editingAssistant?.decisionPolicy);
    const trimmedModelOverride = form.modelOverride.trim();
    const basePayload = {
      name,
      appId,
      chatProviderId: form.chatProviderId,
      systemPrompt: form.systemPrompt,
      skillIds: form.skillIds,
      allowedNamespaces: form.allowedNamespaces,
    };

    setSubmitting(true);
    try {
      if (editingAssistant) {
        const updatePayload: UpdateAssistantInput = {
          ...basePayload,
          modelOverride: trimmedModelOverride || null,
          decisionProviderId: form.decisionProviderId || null,
          decisionPolicy: decisionPolicy ?? null,
        };
        const updated = await updateAssistant(editingAssistant.id, updatePayload);
        setAssistants((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
        toast.success('บันทึกการแก้ไขผู้ช่วยแล้ว', updated.name);
      } else {
        const createPayload: CreateAssistantInput = {
          ...basePayload,
          ...(trimmedModelOverride ? { modelOverride: trimmedModelOverride } : {}),
          ...(form.decisionProviderId ? { decisionProviderId: form.decisionProviderId } : {}),
          ...(decisionPolicy !== undefined ? { decisionPolicy } : {}),
        };
        const created = await createAssistant(createPayload);
        setAssistants((prev) => [...prev, created]);
        toast.success('สร้างผู้ช่วย AI เรียบร้อยแล้ว', created.name);
      }
      setModalOpen(false);
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'ไม่สามารถบันทึกข้อมูลผู้ช่วยได้');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteAssistant(deleteTarget.id);
      setAssistants((prev) => prev.filter((a) => a.id !== deleteTarget.id));
      toast.success('ลบผู้ช่วยเรียบร้อยแล้ว', deleteTarget.name);
      setDeleteTarget(null);
    } catch (err) {
      toast.error('ลบผู้ช่วยไม่สำเร็จ', err instanceof ApiError ? err.message : 'กรุณาลองใหม่');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <section className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-bold text-slate-900">ผู้ช่วย AI (Assistants)</h2>
          <p className="mt-1 text-sm text-slate-500">
            จับคู่โมเดลแชต ตัวคัดกรองเร็ว Decision 2 สิทธิ์เครื่องมือ MCP และคำสั่งระบบสำหรับแต่ละแอปพลิเคชัน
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

          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            <span>สร้างผู้ช่วยใหม่</span>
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
            onClick={() => void loadAll(true)}
            className="inline-flex shrink-0 items-center self-start rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 sm:self-center"
          >
            ลองโหลดใหม่
          </button>
        </div>
      ) : null}

      {/* Assistant Card Grid */}
      {loading ? (
        <div className="grid gap-4 md:grid-cols-2">
          {[1, 2].map((idx) => (
            <div key={idx} className="h-56 animate-pulse rounded-2xl border border-slate-200 bg-white p-5" />
          ))}
        </div>
      ) : assistants.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
            <Brain className="h-6 w-6" />
          </div>
          <h3 className="mt-3 text-sm font-bold text-slate-900">ยังไม่มีผู้ช่วย AI ในระบบ</h3>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500">
            สร้างผู้ช่วยแรกของคุณเพื่อกำหนดโมเดล AI เลือกกลุ่มเครื่องมือ MCP ที่อนุญาต แล้วนำไปทดลองแชตได้ทันที
          </p>
          <button
            type="button"
            onClick={openCreateModal}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            <span>สร้างผู้ช่วยตัวแรก</span>
          </button>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {assistants.map((assistant) => {
            const chatProvider = providerById.get(assistant.chatProviderId);
            const decisionProvider = assistant.decisionProviderId
              ? providerById.get(assistant.decisionProviderId)
              : undefined;
            const effectiveModel = assistant.modelOverride || chatProvider?.defaultModel;

            return (
              <article
                key={assistant.id}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition-shadow hover:shadow-md"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <h3 className="truncate text-base font-bold text-slate-900">{assistant.name}</h3>
                      <div className="mt-1 flex items-center gap-1.5">
                        <code className="truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600">
                          {assistant.id}
                        </code>
                        <button
                          type="button"
                          onClick={() => void handleCopyId(assistant.id)}
                          title="คัดลอก Assistant ID"
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900"
                        >
                          {copiedId === assistant.id ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-600" />
                              <span className="text-emerald-700">คัดลอกแล้ว</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              <span>คัดลอก ID</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                    <span className="shrink-0 rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 font-mono text-xs font-semibold text-slate-700">
                      {assistant.appId}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
                      {chatProvider
                        ? `${chatProvider.name}${effectiveModel ? ` · ${effectiveModel}` : ''}`
                        : 'ไม่พบโมเดลแชต'}
                    </span>

                    {assistant.decisionProviderId ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-xs font-medium text-violet-700">
                        <Sparkles className="h-3 w-3" />
                        <span>{decisionProvider ? decisionProvider.name : 'Decision Provider'}</span>
                      </span>
                    ) : null}

                    {assistant.decisionPolicy?.writeGuardrail ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                        <ShieldCheck className="h-3 w-3" />
                        <span>Guardrail</span>
                      </span>
                    ) : null}
                  </div>

                  {/* Allowed Namespaces */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-slate-400">MCP:</span>
                    {assistant.allowedNamespaces.length > 0 ? (
                      assistant.allowedNamespaces.map((ns) => (
                        <span
                          key={ns}
                          className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700"
                        >
                          {ns}
                        </span>
                      ))
                    ) : (
                      <span className="text-[11px] text-slate-400">ไม่ได้กำหนด Namespace</span>
                    )}
                  </div>

                  {/* 2-line System Prompt preview */}
                  <p className="line-clamp-2 rounded-xl border border-slate-100 bg-slate-50/70 px-3 py-2 text-xs leading-relaxed text-slate-600">
                    {assistant.systemPrompt.trim() || 'ไม่ได้กำหนด System Prompt'}
                  </p>
                </div>

                {/* Actions */}
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3.5">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => openEditModal(assistant)}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      <span>แก้ไข</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(assistant)}
                      className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-600 transition-colors hover:bg-rose-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>ลบ</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => onOpenPlayground(assistant.id)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-50 px-3.5 py-1.5 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100"
                  >
                    <span>ไปทดลองแชต</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Create / Edit Modal */}
      {modalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={() => !submitting && setModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="assistant-modal-title"
            className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h3 id="assistant-modal-title" className="text-base font-bold text-slate-900">
                  {editingAssistant ? `แก้ไขผู้ช่วย: ${editingAssistant.name}` : 'สร้างผู้ช่วย AI ใหม่'}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  กำหนดโมเดล สิทธิ์เครื่องมือ MCP และคำสั่งระบบโดยไม่ต้องเขียน JSON เอง
                </p>
              </div>
              <button
                type="button"
                onClick={() => !submitting && setModalOpen(false)}
                aria-label="ปิดหน้าต่าง"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-6 py-5" noValidate>
              <div className="space-y-4">
                {formError ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                    <span>{formError}</span>
                  </div>
                ) : null}

                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="ast-name" className="block text-sm font-medium text-slate-700">
                      ชื่อผู้ช่วย
                    </label>
                    <input
                      id="ast-name"
                      type="text"
                      value={form.name}
                      onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                      placeholder="เช่น ผู้ช่วยจัดการงาน TaskFlow"
                      disabled={submitting}
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="ast-appid" className="block text-sm font-medium text-slate-700">
                      รหัสแอป (appId)
                    </label>
                    <input
                      id="ast-appid"
                      type="text"
                      value={form.appId}
                      onChange={(e) => setForm((prev) => ({ ...prev, appId: e.target.value, skillIds: [] }))}
                      placeholder="เช่น taskflow"
                      disabled={submitting}
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>

                {/* Chat Provider & Optional Model Override */}
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="ast-chat" className="block text-sm font-medium text-slate-700">
                      โมเดลแชตหลัก
                    </label>
                    {chatProviders.length === 0 ? (
                      <div className="mt-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                        ยังไม่มีโมเดลแชต กรุณาเพิ่มที่แท็บ โมเดล AI ก่อน
                      </div>
                    ) : (
                      <select
                        id="ast-chat"
                        value={form.chatProviderId}
                        onChange={(e) => setForm((prev) => ({ ...prev, chatProviderId: e.target.value }))}
                        disabled={submitting}
                        className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                      >
                        <option value="">-- เลือกโมเดลแชต --</option>
                        {chatProviders.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.defaultModel})
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div>
                    <label htmlFor="ast-model-override" className="block text-sm font-medium text-slate-700">
                      Model Override (ไม่บังคับ)
                    </label>
                    <input
                      id="ast-model-override"
                      type="text"
                      value={form.modelOverride}
                      onChange={(e) => setForm((prev) => ({ ...prev, modelOverride: e.target.value }))}
                      placeholder="เว้นว่างเพื่อใช้รุ่นเริ่มต้นของโมเดล"
                      disabled={submitting}
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>

                {/* Decision 2 Provider */}
                <div>
                  <label htmlFor="ast-decision" className="block text-sm font-medium text-slate-700">
                    ตัวคัดกรองเร็ว Decision 2 (ไม่บังคับ)
                  </label>
                  <select
                    id="ast-decision"
                    value={form.decisionProviderId}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        decisionProviderId: e.target.value,
                        skipSmallTalkEnabled: e.target.value ? prev.skipSmallTalkEnabled : false,
                      }))
                    }
                    disabled={submitting}
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="">ไม่ใช้ตัวคัดกรองเร็ว (ปิดใช้งาน)</option>
                    {decisionProviders.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.adapter})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Allowed MCP Namespaces */}
                <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-800">
                      กลุ่มเครื่องมือ MCP ที่อนุญาต (Allowed Namespaces)
                    </span>
                    <span className="text-xs text-slate-500">
                      เลือกแล้ว {form.allowedNamespaces.length} กลุ่ม
                    </span>
                  </div>

                  {availableNamespaces.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {availableNamespaces.map((ns) => {
                        const checked = form.allowedNamespaces.includes(ns);
                        return (
                          <label
                            key={ns}
                            className={`inline-flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors select-none ${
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
                              className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                            />
                            <span className="font-mono">{ns}</span>
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">
                      ยังไม่มีเครื่องมือในระบบ สามารถพิมพ์เพิ่มชื่อ Namespace ล่วงหน้าได้ด้านล่าง
                    </p>
                  )}

                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={customNsInput}
                      onChange={(e) => setCustomNsInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAddCustomNamespace();
                        }
                      }}
                      placeholder="เพิ่ม Namespace อื่นๆ (เช่น crm, billing)"
                      disabled={submitting}
                      className="flex-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleAddCustomNamespace}
                      disabled={!customNsInput.trim() || submitting}
                      className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      เพิ่ม
                    </button>
                  </div>
                </div>

                <fieldset className="space-y-2 rounded-xl border border-slate-200 p-4">
                  <legend className="px-1 text-sm font-semibold">Skills · เลือกแล้ว {form.skillIds.length}/16</legend>
                  <p className="text-xs text-slate-500">เลือกตามลำดับที่ต้องการให้ต่อท้ายคำสั่งหลัก การเปลี่ยน App ID จะล้างตัวเลือก</p>
                  {!skills.some(s => s.appId === form.appId.trim()) && <p className="text-sm">ยังไม่มี Skill สำหรับแอปนี้ สร้างได้ที่เมนู Skills</p>}
                  {skills.filter(s => s.appId === form.appId.trim()).map(skill => {
                    const position = form.skillIds.indexOf(skill.id);
                    return <label key={skill.id} className="flex cursor-pointer items-center gap-3 rounded-lg bg-slate-50 p-3 text-sm">
                      <input type="checkbox" checked={position >= 0} disabled={submitting || (position < 0 && form.skillIds.length >= 16)}
                        onChange={() => setForm(prev => ({ ...prev, skillIds: position < 0
                          ? [...prev.skillIds, skill.id] : prev.skillIds.filter(id => id !== skill.id) }))} />
                      <span className="min-w-0 flex-1 break-words">{position >= 0 && (position + 1) + '. '}{skill.name}</span>
                      <span className="text-xs text-indigo-700">{!skill.enabled ? 'ปิดอยู่' : skill.command || 'ทุกข้อความ'}</span>
                    </label>;
                  })}
                </fieldset>
                <button
                  id="ast-prompt" type="button" aria-haspopup="dialog" disabled={submitting}
                  onClick={() => setPromptOpen(true)}
                  className="block w-full space-y-2 text-left focus-visible:ring-2 focus-visible:ring-indigo-500"
                >
                  <span className="flex items-center justify-between gap-2 text-sm font-medium text-slate-700">
                    คำสั่งระบบ (System Prompt)
                    <span className="inline-flex items-center gap-1 rounded-xl bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700">
                      <Pencil size={14} /> จัดการคำสั่ง
                    </span>
                  </span>
                  <span className="line-clamp-4 whitespace-pre-wrap rounded-xl border border-slate-200 p-3 text-sm leading-relaxed text-slate-700 hover:border-indigo-400 [overflow-wrap:anywhere]">
                    {form.systemPrompt || 'คลิกเพื่อเขียนคำสั่งหลักและเพิ่มหัวข้อย่อย'}
                  </span>
                </button>

                {/* Collapsible Advanced Decision Guardrail & Skip Rule */}
                <div className="rounded-xl border border-slate-200 bg-slate-50/70">
                  <button
                    type="button"
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                    className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-semibold text-slate-700 hover:text-slate-900"
                  >
                    <span>ตั้งค่าขั้นสูง (Decision Guardrail &amp; Skip Rule)</span>
                    {advancedOpen ? (
                      <ChevronUp className="h-4 w-4 text-slate-400" />
                    ) : (
                      <ChevronDown className="h-4 w-4 text-slate-400" />
                    )}
                  </button>

                  {advancedOpen ? (
                    <div className="space-y-4 border-t border-slate-200 px-4 py-4">
                      {/* Write Guardrail */}
                      <div className="space-y-2.5">
                        <label className="flex cursor-pointer items-start gap-2.5 select-none">
                          <input
                            type="checkbox"
                            checked={form.writeGuardrailEnabled}
                            onChange={(e) =>
                              setForm((prev) => ({
                                ...prev,
                                writeGuardrailEnabled: e.target.checked,
                              }))
                            }
                            disabled={submitting}
                            className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                          />
                          <div>
                            <span className="block text-sm font-medium text-slate-800">
                              เปิดใช้ Write Guardrail
                            </span>
                            <span className="block text-xs text-slate-500">
                              ให้ Decision Layer ตรวจเจตนาก่อนอนุญาตให้เรียกเครื่องมือประเภทแก้ไข/สร้างข้อมูล
                            </span>
                          </div>
                        </label>

                        {form.writeGuardrailEnabled ? (
                          <div className="ml-6 grid gap-3 rounded-xl border border-slate-200 bg-white p-3 sm:grid-cols-3">
                            <div>
                              <label htmlFor="ast-wg-conf" className="block text-xs font-medium text-slate-600">
                                minConfidence (0–1)
                              </label>
                              <input
                                id="ast-wg-conf"
                                type="number"
                                min={0}
                                max={1}
                                step={0.05}
                                value={form.writeGuardrailMinConfidence}
                                onChange={(e) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    writeGuardrailMinConfidence: Number(e.target.value),
                                  }))
                                }
                                className="mt-1 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 font-mono text-xs text-slate-900"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label htmlFor="ast-wg-inst" className="block text-xs font-medium text-slate-600">
                                เกณฑ์การตรวจสอบเจตนา (Instructions)
                              </label>
                              <input
                                id="ast-wg-inst"
                                type="text"
                                value={form.writeGuardrailInstructions}
                                onChange={(e) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    writeGuardrailInstructions: e.target.value,
                                  }))
                                }
                                className="mt-1 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-900"
                              />
                            </div>
                          </div>
                        ) : null}
                      </div>

                      {/* Skip Small Talk */}
                      <div className="space-y-2.5 border-t border-slate-200/80 pt-3">
                        <label
                          className={`flex items-start gap-2.5 select-none ${
                            form.decisionProviderId ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={form.skipSmallTalkEnabled}
                            disabled={!form.decisionProviderId || submitting}
                            onChange={(e) =>
                              setForm((prev) => ({
                                ...prev,
                                skipSmallTalkEnabled: e.target.checked,
                              }))
                            }
                            className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                          />
                          <div>
                            <span className="block text-sm font-medium text-slate-800">
                              ข้ามการเรียกโมเดลใหญ่เมื่อเป็นบทสนทนาทักทาย (Skip Small Talk)
                            </span>
                            <span className="block text-xs text-slate-500">
                              {form.decisionProviderId
                                ? 'ตอบกลับทันทีด้วยข้อความที่ตั้งไว้เมื่อผู้ใช้เพียงทักทายหรือขอบคุณ ช่วยประหยัดต้นทุน'
                                : 'กรุณาเลือกตัวคัดกรองเร็ว Decision 2 ด้านบนก่อนเพื่อเปิดใช้งาน'}
                            </span>
                          </div>
                        </label>

                        {form.skipSmallTalkEnabled && form.decisionProviderId ? (
                          <div className="ml-6 grid gap-3 rounded-xl border border-slate-200 bg-white p-3 sm:grid-cols-3">
                            <div>
                              <label htmlFor="ast-skip-thresh" className="block text-xs font-medium text-slate-600">
                                Threshold (0–1)
                              </label>
                              <input
                                id="ast-skip-thresh"
                                type="number"
                                min={0}
                                max={1}
                                step={0.05}
                                value={form.skipThreshold}
                                onChange={(e) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    skipThreshold: Number(e.target.value),
                                  }))
                                }
                                className="mt-1 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 font-mono text-xs text-slate-900"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label htmlFor="ast-skip-text" className="block text-xs font-medium text-slate-600">
                                ข้อความตอบกลับทันที
                              </label>
                              <input
                                id="ast-skip-text"
                                type="text"
                                value={form.skipResponseText}
                                onChange={(e) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    skipResponseText: e.target.value,
                                  }))
                                }
                                className="mt-1 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-900"
                              />
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="mt-6 flex items-center justify-end gap-2.5 border-t border-slate-200 pt-4">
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
                  disabled={submitting || chatProviders.length === 0}
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-60"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>กำลังบันทึก...</span>
                    </>
                  ) : (
                    <span>{editingAssistant ? 'บันทึกการแก้ไข' : 'สร้างผู้ช่วย'}</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {modalOpen && promptOpen && (
        <PromptEditor value={form.systemPrompt} sample={DEFAULT_SYSTEM_PROMPT}
          onCancel={() => setPromptOpen(false)}
          onApply={systemPrompt => {
            setForm(prev => ({ ...prev, systemPrompt }));
            setPromptOpen(false);
          }}
        />
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          onClick={() => !deleting && setDeleteTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-ast-title"
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-600">
                <Trash2 className="h-5 w-5" />
              </div>
              <div>
                <h3 id="delete-ast-title" className="text-base font-bold text-slate-900">
                  ยืนยันการลบผู้ช่วย AI
                </h3>
                <p className="mt-1.5 text-sm text-slate-600">
                  ต้องการลบผู้ช่วย <span className="font-semibold text-slate-900">"{deleteTarget.name}"</span>{' '}
                  ออกจากระบบใช่หรือไม่?
                </p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDelete()}
                disabled={deleting}
                className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                <span>{deleting ? 'กำลังลบ...' : 'ยืนยันการลบ'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
