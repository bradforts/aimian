import {
  AlertCircle,
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Cpu,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  User,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useToast } from '../components/Toast';
import {
  ApiError,
  confirmApproval,
  createApiKey,
  createRuntimeSession,
  listAssistants,
  listProviders,
  rejectApproval,
  runDecision,
  sendSessionMessage,
  type ApprovalItem,
  type AssistantItem,
  type DecisionQuestion,
  type DecisionResult,
  type OrchestratorResponse,
  type ProviderItem,
  type ToolTraceItem,
  type UpstreamAuthMap,
} from '../lib/api';

interface PlaygroundPageProps {
  initialAssistantId?: string | null;
}

type PlaygroundSubTab = 'chat' | 'decision';

interface ChatMessageEntry {
  id: string;
  role: 'user' | 'assistant' | 'system-note';
  text: string;
  createdAt: string;
  toolTraces?: ToolTraceItem[];
  skippedByDecision?: boolean;
  decisionDegraded?: boolean;
  model?: string;
  totalTokens?: number;
}

interface UpstreamAuthRow {
  id: string;
  namespace: string;
  bearerToken: string;
}

interface EditableQuestion {
  id: string;
  key: string;
  type: 'noul' | 'choice';
  instructions: string;
  criteria: Array<{ id: string; label: string; description: string }>;
}

const SAMPLE_THAI_DECISION_INPUT = 'ช่วยสร้างงานทำหน้า Login ให้กวิน ส่งพรุ่งนี้ 16:00';

const STALE_APPROVAL_ERROR_CODES = new Set([
  'approval_expired',
  'approval_conflict',
  'approval_not_found',
]);

const RUNTIME_KEY_STORAGE_PREFIX = 'aimian_playground_runtime_key:';

function readStoredRuntimeKey(appId: string): string {
  if (!appId || typeof window === 'undefined') return '';
  try {
    return window.sessionStorage.getItem(`${RUNTIME_KEY_STORAGE_PREFIX}${appId}`) ?? '';
  } catch {
    return '';
  }
}

function writeStoredRuntimeKey(appId: string, key: string): void {
  if (!appId || typeof window === 'undefined') return;
  try {
    if (key) {
      window.sessionStorage.setItem(`${RUNTIME_KEY_STORAGE_PREFIX}${appId}`, key);
    } else {
      window.sessionStorage.removeItem(`${RUNTIME_KEY_STORAGE_PREFIX}${appId}`);
    }
  } catch {
    // Ignore sessionStorage failures (e.g. private browsing restrictions)
  }
}

function createInitialDecisionQuestions(): EditableQuestion[] {
  return [
    {
      id: 'q-1',
      key: 'needs_tools',
      type: 'noul',
      instructions:
        'Return true if the user message requires looking up data or creating/updating records in the system rather than being casual small talk.',
      criteria: [],
    },
    {
      id: 'q-2',
      key: 'intent_type',
      type: 'choice',
      instructions: 'Classify the primary user intent for this message.',
      criteria: [
        {
          id: 'c-1',
          label: 'create_or_update',
          description: 'User wants to create, assign, update, or delete a task/record.',
        },
        {
          id: 'c-2',
          label: 'read_query',
          description: 'User is asking to view, search, or summarize existing data.',
        },
        {
          id: 'c-3',
          label: 'small_talk',
          description: 'Greeting, thanks, or general chat that needs no tools.',
        },
      ],
    },
  ];
}

function formatTraceStatus(trace: ToolTraceItem): { label: string; className: string } {
  switch (trace.status) {
    case 'executed':
      return trace.ok === false
        ? { label: 'ล้มเหลว', className: 'border-rose-200 bg-rose-50 text-rose-700' }
        : { label: 'สำเร็จ', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' };
    case 'awaiting_approval':
      return { label: 'รอยืนยัน', className: 'border-amber-200 bg-amber-50 text-amber-800' };
    case 'blocked_by_guardrail':
      return { label: 'ถูกบล็อกโดย Guardrail', className: 'border-rose-200 bg-rose-50 text-rose-700' };
    case 'denied':
      return { label: 'ไม่อนุญาต', className: 'border-rose-200 bg-rose-50 text-rose-700' };
    case 'rejected':
      return { label: 'ถูกปฏิเสธ', className: 'border-slate-200 bg-slate-100 text-slate-600' };
    case 'skipped':
      return { label: 'ข้าม', className: 'border-slate-200 bg-slate-100 text-slate-600' };
    default:
      return { label: 'ข้อผิดพลาด', className: 'border-rose-200 bg-rose-50 text-rose-700' };
  }
}

function extractAssistantText(res: OrchestratorResponse): string {
  if (typeof res.content === 'string' && res.content.trim().length > 0) {
    return res.content;
  }
  const blockText = res.message?.content
    ?.filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (blockText) return blockText;
  if (res.status === 'awaiting_approval' && res.approval) {
    return `คำสั่ง "${res.approval.toolName}" ต้องได้รับการยืนยันจากคุณก่อนดำเนินการ`;
  }
  return '(ไม่มีข้อความตอบกลับ)';
}

function buildUpstreamAuthMap(rows: UpstreamAuthRow[]): UpstreamAuthMap | undefined {
  const map: UpstreamAuthMap = {};
  for (const row of rows) {
    const ns = row.namespace.trim();
    const token = row.bearerToken.trim();
    if (ns && token) {
      map[ns] = { bearerToken: token };
    }
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

function formatExpiryTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('th-TH', { timeStyle: 'short', dateStyle: 'short' });
}

export function PlaygroundPage({ initialAssistantId }: PlaygroundPageProps) {
  const toast = useToast();
  const [subTab, setSubTab] = useState<PlaygroundSubTab>('chat');

  const [assistants, setAssistants] = useState<AssistantItem[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [loadingInit, setLoadingInit] = useState(true);
  const [initError, setInitError] = useState<string | null>(null);

  // Selected assistant & shared runtime key state (per appId)
  const [selectedAssistantId, setSelectedAssistantId] = useState<string>('');
  const [runtimeKeyByApp, setRuntimeKeyByApp] = useState<Record<string, string>>({});
  const [showRuntimeKey, setShowRuntimeKey] = useState(false);
  const [generatingKey, setGeneratingKey] = useState(false);

  // Chat state
  const [externalUserId, setExternalUserId] = useState('console-user');
  const [upstreamAuthOpen, setUpstreamAuthOpen] = useState(false);
  const [upstreamRows, setUpstreamRows] = useState<UpstreamAuthRow[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [creatingSession, setCreatingSession] = useState(false);
  const [messages, setMessages] = useState<ChatMessageEntry[]>([]);
  const [composerText, setComposerText] = useState('');
  const [sendingMessage, setSendingMessage] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);

  // Pending approval card state
  const [pendingApproval, setPendingApproval] = useState<ApprovalItem | null>(null);
  const [editArgsOpen, setEditArgsOpen] = useState(false);
  const [editedArgsJson, setEditedArgsJson] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [resolvingApproval, setResolvingApproval] = useState<'confirm' | 'reject' | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement | null>(null);

  // Decision 2 Tester state
  const [decisionProviderId, setDecisionProviderId] = useState('');
  const [decisionInput, setDecisionInput] = useState(SAMPLE_THAI_DECISION_INPUT);
  const [questions, setQuestions] = useState<EditableQuestion[]>(createInitialDecisionQuestions);
  const [runningDecision, setRunningDecision] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionResult, setDecisionResult] = useState<DecisionResult | null>(null);

  const loadInitialData = useCallback(async () => {
    setLoadingInit(true);
    setInitError(null);
    const [astRes, prvRes] = await Promise.allSettled([listAssistants(), listProviders()]);

    if (astRes.status === 'fulfilled') {
      const list = astRes.value.assistants;
      setAssistants(list);
      setSelectedAssistantId((prev) => {
        if (initialAssistantId && list.some((a) => a.id === initialAssistantId)) {
          return initialAssistantId;
        }
        if (prev && list.some((a) => a.id === prev)) {
          return prev;
        }
        return list[0]?.id ?? '';
      });

      const hydratedKeys: Record<string, string> = {};
      for (const ast of list) {
        const stored = readStoredRuntimeKey(ast.appId);
        if (stored) {
          hydratedKeys[ast.appId] = stored;
        }
      }
      const platformStored = readStoredRuntimeKey('platform');
      if (platformStored) hydratedKeys.platform = platformStored;
      setRuntimeKeyByApp((prev) => ({ ...hydratedKeys, ...prev }));
    } else {
      setInitError(
        astRes.reason instanceof ApiError ? astRes.reason.message : 'โหลดรายการผู้ช่วยไม่สำเร็จ',
      );
    }

    if (prvRes.status === 'fulfilled') {
      setProviders(prvRes.value.providers);
    }

    setLoadingInit(false);
  }, [initialAssistantId]);

  useEffect(() => {
    void loadInitialData();
  }, [loadInitialData]);

  // Sync if caller passes a new initialAssistantId while mounted
  useEffect(() => {
    if (initialAssistantId && assistants.some((a) => a.id === initialAssistantId)) {
      setSelectedAssistantId(initialAssistantId);
    }
  }, [initialAssistantId, assistants]);

  const selectedAssistant = useMemo(
    () => assistants.find((a) => a.id === selectedAssistantId) ?? null,
    [assistants, selectedAssistantId],
  );

  const activeAppId = selectedAssistant?.appId ?? 'platform';
  const activeRuntimeKey = runtimeKeyByApp[activeAppId] ?? '';

  const decisionProviders = useMemo(
    () => providers.filter((p) => p.role === 'decision'),
    [providers],
  );

  // Reset session & pending approval if assistant changes
  useEffect(() => {
    setSessionId(null);
    setMessages([]);
    setPendingApproval(null);
    setChatError(null);
    setApprovalError(null);
  }, [selectedAssistantId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, pendingApproval]);

  function setRuntimeKeyForActiveApp(nextKey: string) {
    setRuntimeKeyByApp((prev) => ({ ...prev, [activeAppId]: nextKey }));
    writeStoredRuntimeKey(activeAppId, nextKey.trim());
  }

  async function handleAutoCreateRuntimeKey() {
    setGeneratingKey(true);
    try {
      const created = await createApiKey({
        appId: activeAppId,
        name: `Console Playground (${activeAppId})`,
        scopes: ['runtime'],
        allowedNamespaces: ['*'],
      });
      setRuntimeKeyByApp((prev) => ({ ...prev, [activeAppId]: created.key }));
      writeStoredRuntimeKey(activeAppId, created.key);
      toast.success(`สร้าง Runtime Key สำหรับ "${activeAppId}" เรียบร้อยแล้ว`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'สร้างคีย์ทดสอบอัตโนมัติไม่สำเร็จ');
    } finally {
      setGeneratingKey(false);
    }
  }

  function applyOrchestratorResult(res: OrchestratorResponse) {
    if (res.sessionId) {
      setSessionId(res.sessionId);
    }

    if (res.status === 'awaiting_approval' && res.approval) {
      setPendingApproval(res.approval);
      setEditArgsOpen(false);
      setEditedArgsJson(JSON.stringify(res.approval.arguments ?? {}, null, 2));
      setRejectReason('');
      setApprovalError(null);

      // Show any intermediate note/toolTraces if present
      if (res.toolTraces.length > 0 || res.content) {
        setMessages((prev) => [
          ...prev,
          {
            id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            role: 'assistant',
            text: extractAssistantText(res),
            createdAt: new Date().toISOString(),
            toolTraces: res.toolTraces,
            skippedByDecision: res.skippedByDecision,
            decisionDegraded: res.decisionDegraded,
            model: res.model,
            totalTokens: res.usage?.totalTokens,
          },
        ]);
      }
      return;
    }

    setPendingApproval(null);
    setMessages((prev) => [
      ...prev,
      {
        id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        role: 'assistant',
        text: extractAssistantText(res),
        createdAt: new Date().toISOString(),
        toolTraces: res.toolTraces,
        skippedByDecision: res.skippedByDecision,
        decisionDegraded: res.decisionDegraded,
        model: res.model,
        totalTokens: res.usage?.totalTokens,
      },
    ]);
  }

  async function handleStartNewSession() {
    if (!selectedAssistant) return;
    const key = activeRuntimeKey.trim();
    if (!key) {
      toast.error('กรุณาสร้างหรือกรอก Runtime API Key ก่อนเริ่มห้องคุยใหม่');
      return;
    }
    const extUser = externalUserId.trim() || 'console-user';

    setCreatingSession(true);
    setChatError(null);
    setPendingApproval(null);
    setApprovalError(null);
    setMessages([]);
    try {
      const created = await createRuntimeSession(
        {
          assistantId: selectedAssistant.id,
          externalUserId: extUser,
        },
        key,
      );
      setSessionId(created.sessionId || created.id);
      toast.success('เริ่มห้องคุยใหม่เรียบร้อยแล้ว');
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'สร้างห้องสนทนาไม่สำเร็จ';
      setChatError(msg);
      toast.error(msg);
    } finally {
      setCreatingSession(false);
    }
  }

  async function handleSendMessage() {
    const trimmed = composerText.trim();
    if (!trimmed || !selectedAssistant || sendingMessage || pendingApproval) return;

    const key = activeRuntimeKey.trim();
    if (!key) {
      setChatError('กรุณากด "สร้างคีย์ทดสอบให้อัตโนมัติ" หรือกรอก Runtime API Key ก่อนส่งข้อความ');
      return;
    }

    const extUser = externalUserId.trim() || 'console-user';
    const upstreamAuth = buildUpstreamAuthMap(upstreamRows);

    setChatError(null);
    setSendingMessage(true);
    setComposerText('');
    setMessages((prev) => [
      ...prev,
      {
        id: `usr_${Date.now()}`,
        role: 'user',
        text: trimmed,
        createdAt: new Date().toISOString(),
      },
    ]);

    try {
      let activeSessionId = sessionId;
      if (!activeSessionId) {
        const created = await createRuntimeSession(
          { assistantId: selectedAssistant.id, externalUserId: extUser },
          key,
        );
        activeSessionId = created.sessionId || created.id;
        setSessionId(activeSessionId);
      }

      const res = await sendSessionMessage(
        activeSessionId,
        {
          message: trimmed,
          externalUserId: extUser,
          ...(upstreamAuth ? { upstreamAuth } : {}),
        },
        key,
      );

      applyOrchestratorResult(res);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'ส่งข้อความไม่สำเร็จ';
      setComposerText((prev) => (prev === '' ? trimmed : prev));
      setChatError(msg);
      toast.error(msg);
    } finally {
      setSendingMessage(false);
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendMessage();
    }
  }

  function clearPendingApprovalCard() {
    setPendingApproval(null);
    setApprovalError(null);
    setEditArgsOpen(false);
    setRejectReason('');
  }

  function handleApprovalResolutionError(err: unknown, toolName: string, fallbackMessage: string) {
    const msg = err instanceof ApiError ? err.message : fallbackMessage;
    if (err instanceof ApiError && STALE_APPROVAL_ERROR_CODES.has(err.code)) {
      clearPendingApprovalCard();
      setMessages((prev) => [
        ...prev,
        {
          id: `note_${Date.now()}`,
          role: 'system-note',
          text: `ไม่สามารถดำเนินการคำสั่ง ${toolName} ได้: ${msg}`,
          createdAt: new Date().toISOString(),
        },
      ]);
      toast.error(msg);
      return;
    }
    setApprovalError(msg);
    toast.error(msg);
  }

  async function handleConfirmPendingApproval() {
    if (!pendingApproval) return;
    const key = activeRuntimeKey.trim();
    if (!key) {
      setApprovalError('ไม่พบ Runtime API Key กรุณาตรวจสอบคีย์ด้านบน');
      return;
    }

    let parsedEditedArgs: Record<string, unknown> | undefined;
    const originalJson = JSON.stringify(pendingApproval.arguments ?? {}, null, 2);
    if (editArgsOpen && editedArgsJson.trim() !== originalJson.trim()) {
      try {
        const parsed = JSON.parse(editedArgsJson);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          setApprovalError('พารามิเตอร์ JSON ต้องเป็น Object ({ ... })');
          return;
        }
        parsedEditedArgs = parsed as Record<string, unknown>;
      } catch {
        setApprovalError('รูปแบบ JSON พารามิเตอร์ไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง');
        return;
      }
    }

    const extUser = pendingApproval.externalUserId || externalUserId.trim() || 'console-user';
    const upstreamAuth = buildUpstreamAuthMap(upstreamRows);

    setResolvingApproval('confirm');
    setApprovalError(null);
    try {
      const res = await confirmApproval(
        pendingApproval.id,
        {
          externalUserId: extUser,
          ...(parsedEditedArgs ? { editedArguments: parsedEditedArgs } : {}),
          ...(upstreamAuth ? { upstreamAuth } : {}),
          ...(selectedAssistant ? { assistantId: selectedAssistant.id } : {}),
        },
        key,
      );

      setMessages((prev) => [
        ...prev,
        {
          id: `note_${Date.now()}`,
          role: 'system-note',
          text: `อนุมัติคำสั่ง ${pendingApproval.toolName} แล้ว`,
          createdAt: new Date().toISOString(),
        },
      ]);
      applyOrchestratorResult(res);
      toast.success('อนุมัติและดำเนินการคำสั่งเรียบร้อยแล้ว');
    } catch (err) {
      handleApprovalResolutionError(err, pendingApproval.toolName, 'อนุมัติคำสั่งไม่สำเร็จ');
    } finally {
      setResolvingApproval(null);
    }
  }

  async function handleRejectPendingApproval() {
    if (!pendingApproval) return;
    const key = activeRuntimeKey.trim();
    if (!key) {
      setApprovalError('ไม่พบ Runtime API Key กรุณาตรวจสอบคีย์ด้านบน');
      return;
    }

    const extUser = pendingApproval.externalUserId || externalUserId.trim() || 'console-user';
    const upstreamAuth = buildUpstreamAuthMap(upstreamRows);
    const reasonText = rejectReason.trim();

    setResolvingApproval('reject');
    setApprovalError(null);
    try {
      const res = await rejectApproval(
        pendingApproval.id,
        {
          externalUserId: extUser,
          ...(reasonText ? { reason: reasonText } : {}),
          ...(upstreamAuth ? { upstreamAuth } : {}),
          ...(selectedAssistant ? { assistantId: selectedAssistant.id } : {}),
        },
        key,
      );

      setMessages((prev) => [
        ...prev,
        {
          id: `note_${Date.now()}`,
          role: 'system-note',
          text: `ปฏิเสธคำสั่ง ${pendingApproval.toolName}${reasonText ? ` (${reasonText})` : ''}`,
          createdAt: new Date().toISOString(),
        },
      ]);
      applyOrchestratorResult(res);
      toast.info('ปฏิเสธคำสั่งเรียบร้อยแล้ว');
    } catch (err) {
      handleApprovalResolutionError(err, pendingApproval.toolName, 'ปฏิเสธคำสั่งไม่สำเร็จ');
    } finally {
      setResolvingApproval(null);
    }
  }

  // Upstream Auth row helpers
  function addUpstreamAuthRow() {
    setUpstreamRows((prev) => [
      ...prev,
      { id: `ua_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, namespace: '', bearerToken: '' },
    ]);
  }

  function updateUpstreamAuthRow(id: string, patch: Partial<UpstreamAuthRow>) {
    setUpstreamRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }

  function removeUpstreamAuthRow(id: string) {
    setUpstreamRows((prev) => prev.filter((r) => r.id !== id));
  }

  // Decision Tester helpers
  function addQuestion(type: 'noul' | 'choice') {
    const idx = questions.length + 1;
    setQuestions((prev) => [
      ...prev,
      {
        id: `q_${Date.now()}_${idx}`,
        key: `question_${idx}`,
        type,
        instructions:
          type === 'noul'
            ? 'Return true if the condition holds for the input text.'
            : 'Choose the best matching category.',
        criteria:
          type === 'choice'
            ? [
                { id: `c_${Date.now()}_1`, label: 'option_a', description: 'First option' },
                { id: `c_${Date.now()}_2`, label: 'option_b', description: 'Second option' },
              ]
            : [],
      },
    ]);
  }

  function updateQuestion(id: string, patch: Partial<EditableQuestion>) {
    setQuestions((prev) => prev.map((q) => (q.id === id ? { ...q, ...patch } : q)));
  }

  function removeQuestion(id: string) {
    setQuestions((prev) => prev.filter((q) => q.id !== id));
  }

  function addChoiceCriterion(questionId: string) {
    setQuestions((prev) =>
      prev.map((q) =>
        q.id === questionId
          ? {
              ...q,
              criteria: [
                ...q.criteria,
                {
                  id: `c_${Date.now()}_${q.criteria.length + 1}`,
                  label: `option_${q.criteria.length + 1}`,
                  description: '',
                },
              ],
            }
          : q,
      ),
    );
  }

  function updateChoiceCriterion(
    questionId: string,
    criterionId: string,
    patch: { label?: string; description?: string },
  ) {
    setQuestions((prev) =>
      prev.map((q) =>
        q.id === questionId
          ? {
              ...q,
              criteria: q.criteria.map((c) => (c.id === criterionId ? { ...c, ...patch } : c)),
            }
          : q,
      ),
    );
  }

  function removeChoiceCriterion(questionId: string, criterionId: string) {
    setQuestions((prev) =>
      prev.map((q) =>
        q.id === questionId
          ? { ...q, criteria: q.criteria.filter((c) => c.id !== criterionId) }
          : q,
      ),
    );
  }

  async function handleRunDecisionTest() {
    setDecisionError(null);
    const key = activeRuntimeKey.trim();
    if (!key) {
      setDecisionError('กรุณากด "สร้างคีย์ทดสอบให้อัตโนมัติ" หรือกรอก Runtime API Key ก่อนทดสอบ');
      return;
    }

    const builtQuestions: Record<string, DecisionQuestion> = {};
    for (const q of questions) {
      const qKey = q.key.trim();
      const instructions = q.instructions.trim();
      if (!qKey || !instructions) {
        setDecisionError('กรุณากรอกชื่อคำถาม (Key) และคำอธิบายเกณฑ์ (Instructions) ให้ครบทุกข้อ');
        return;
      }
      if (q.type === 'noul') {
        builtQuestions[qKey] = { type: 'noul', instructions };
      } else {
        const criteriaObj: Record<string, string> = {};
        for (const c of q.criteria) {
          if (c.label.trim() && c.description.trim()) {
            criteriaObj[c.label.trim()] = c.description.trim();
          }
        }
        if (Object.keys(criteriaObj).length === 0) {
          setDecisionError(`คำถาม "${qKey}" แบบ Choice ต้องมีตัวเลือกอย่างน้อย 1 รายการ`);
          return;
        }
        builtQuestions[qKey] = {
          type: 'choice',
          instructions,
          criteria: criteriaObj,
        };
      }
    }

    if (Object.keys(builtQuestions).length === 0) {
      setDecisionError('กรุณาเพิ่มคำถามอย่างน้อย 1 ข้อ');
      return;
    }

    setRunningDecision(true);
    try {
      const res = await runDecision(
        {
          ...(decisionProviderId ? { providerId: decisionProviderId } : {}),
          input: decisionInput,
          questions: builtQuestions,
          externalUserId: externalUserId.trim() || 'console-user',
        },
        key,
      );
      setDecisionResult(res);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'ทดสอบ Decision 2 ไม่สำเร็จ';
      setDecisionError(msg);
      toast.error(msg);
    } finally {
      setRunningDecision(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Sub-tabs header */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:px-6 sm:py-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="inline-flex rounded-xl border border-slate-200 bg-slate-100/80 p-1">
            <button
              type="button"
              onClick={() => setSubTab('chat')}
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-all ${
                subTab === 'chat'
                  ? 'bg-white text-indigo-700 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <MessageSquare className="h-4 w-4" />
              <span>ทดลองแชตกับผู้ช่วย</span>
            </button>
            <button
              type="button"
              onClick={() => setSubTab('decision')}
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-all ${
                subTab === 'decision'
                  ? 'bg-white text-indigo-700 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Zap className="h-4 w-4" />
              <span>ทดสอบตัวคัดกรอง (Decision 2)</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => void loadInitialData()}
            disabled={loadingInit}
            className="inline-flex items-center gap-1.5 self-start rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 sm:self-auto"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-slate-500 ${loadingInit ? 'animate-spin' : ''}`} />
            <span>โหลดผู้ช่วย &amp; โมเดลใหม่</span>
          </button>
        </div>
      </section>

      {initError ? (
        <div
          role="alert"
          className="flex items-center gap-2.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{initError}</span>
        </div>
      ) : null}

      {/* Shared Setup Bar: Assistant + Runtime API Key */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="grid gap-4 lg:grid-cols-12">
          {/* Assistant Selector */}
          <div className="lg:col-span-4">
            <label htmlFor="pg-assistant" className="block text-xs font-semibold text-slate-700">
              เลือกผู้ช่วย (Assistant)
            </label>
            {loadingInit ? (
              <div className="mt-1.5 flex h-10 items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>กำลังโหลด...</span>
              </div>
            ) : assistants.length === 0 ? (
              <div className="mt-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                ยังไม่มีผู้ช่วยในระบบ (ใช้ appId: <code className="font-mono">platform</code> สำหรับทดสอบ Decision 2)
              </div>
            ) : (
              <select
                id="pg-assistant"
                value={selectedAssistantId}
                onChange={(e) => setSelectedAssistantId(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-900 focus:border-indigo-500 focus:outline-none"
              >
                {assistants.map((ast) => (
                  <option key={ast.id} value={ast.id}>
                    {ast.name} ({ast.appId})
                  </option>
                ))}
              </select>
            )}
            {selectedAssistant ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                <span>appId:</span>
                <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">
                  {selectedAssistant.appId}
                </code>
                {selectedAssistant.allowedNamespaces.length > 0 ? (
                  <span>
                    · Tools: {selectedAssistant.allowedNamespaces.join(', ')}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Runtime API Key Setup */}
          <div className="lg:col-span-5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="pg-runtime-key" className="block text-xs font-semibold text-slate-700">
                Runtime API Key สำหรับทดสอบ (appId:{' '}
                <code className="font-mono text-indigo-700">{activeAppId}</code>)
              </label>
              {activeRuntimeKey ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                  <CheckCircle2 className="h-3 w-3" />
                  <span>พร้อมใช้งาน</span>
                </span>
              ) : (
                <span className="text-[11px] font-medium text-amber-600">ยังไม่มีคีย์</span>
              )}
            </div>

            <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <input
                  id="pg-runtime-key"
                  type={showRuntimeKey ? 'text' : 'password'}
                  value={activeRuntimeKey}
                  onChange={(e) => setRuntimeKeyForActiveApp(e.target.value)}
                  placeholder="วาง aim_... หรือกดสร้างอัตโนมัติ"
                  className="w-full rounded-xl border border-slate-200 bg-white py-2 pl-3 pr-9 font-mono text-xs text-slate-900 placeholder:font-sans focus:border-indigo-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowRuntimeKey((prev) => !prev)}
                  aria-label={showRuntimeKey ? 'ซ่อนคีย์' : 'แสดงคีย์'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  {showRuntimeKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>

              <button
                type="button"
                onClick={() => void handleAutoCreateRuntimeKey()}
                disabled={generatingKey}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-60"
              >
                {generatingKey ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <KeyRound className="h-3.5 w-3.5" />
                )}
                <span>สร้างคีย์ทดสอบให้อัตโนมัติ</span>
              </button>
            </div>
          </div>

          {/* External User ID */}
          <div className="lg:col-span-3">
            <label htmlFor="pg-ext-user" className="block text-xs font-semibold text-slate-700">
              External User ID
            </label>
            <input
              id="pg-ext-user"
              type="text"
              value={externalUserId}
              onChange={(e) => setExternalUserId(e.target.value)}
              placeholder="console-user"
              className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-slate-400">
              ใช้แยกประวัติคุยและสิทธิ์อนุมัติคำสั่ง
            </p>
          </div>
        </div>

        {/* Collapsible Upstream Auth & Session Controls (shown for Chat tab) */}
        {subTab === 'chat' ? (
          <div className="mt-4 flex flex-col gap-3 border-t border-slate-100 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setUpstreamAuthOpen((prev) => !prev)}
                className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                <span>ส่งสิทธิ์ผู้ใช้ปลายทาง (Upstream Auth — ไม่บังคับ)</span>
                {upstreamRows.some((r) => r.namespace.trim() && r.bearerToken.trim()) ? (
                  <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-bold text-indigo-700">
                    ตั้งค่าแล้ว {upstreamRows.filter((r) => r.namespace.trim() && r.bearerToken.trim()).length}
                  </span>
                ) : null}
                {upstreamAuthOpen ? (
                  <ChevronUp className="h-3.5 w-3.5 text-slate-400" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                )}
              </button>

              <div className="flex flex-wrap items-center gap-2.5">
                {sessionId ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] text-slate-600">
                    Session: {sessionId.slice(0, 14)}...
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={() => void handleStartNewSession()}
                  disabled={!selectedAssistant || creatingSession}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
                >
                  {creatingSession ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5 text-slate-500" />
                  )}
                  <span>เริ่มห้องคุยใหม่</span>
                </button>
              </div>
            </div>

            {upstreamAuthOpen ? (
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-xs text-slate-600">
                    สำหรับ API ที่ตั้งค่าแบบ <code className="font-mono">forward_user_token</code>{' '}
                    (ส่งผ่านหน่วยความจำชั่วคราวเท่านั้น ไม่มีการบันทึกลงฐานข้อมูล)
                  </p>
                  <button
                    type="button"
                    onClick={addUpstreamAuthRow}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>เพิ่ม Namespace</span>
                  </button>
                </div>

                {upstreamRows.length === 0 ? (
                  <p className="mt-2.5 text-xs text-slate-400">
                    ยังไม่มีรายการ Token — กด "เพิ่ม Namespace" เพื่อระบุสิทธิ์ปลายทาง
                  </p>
                ) : (
                  <div className="mt-3 space-y-2">
                    {upstreamRows.map((row) => (
                      <div key={row.id} className="flex flex-col gap-2 sm:flex-row sm:items-center">
                        <input
                          type="text"
                          value={row.namespace}
                          onChange={(e) =>
                            updateUpstreamAuthRow(row.id, { namespace: e.target.value })
                          }
                          placeholder="Namespace (เช่น taskflow)"
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-900 sm:w-48"
                        />
                        <input
                          type="password"
                          value={row.bearerToken}
                          onChange={(e) =>
                            updateUpstreamAuthRow(row.id, { bearerToken: e.target.value })
                          }
                          placeholder="Bearer Token ของผู้ใช้ปลายทาง"
                          className="flex-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-900"
                        />
                        <button
                          type="button"
                          onClick={() => removeUpstreamAuthRow(row.id)}
                          aria-label="ลบรายการ Token"
                          className="self-end rounded-lg border border-slate-200 bg-white p-1.5 text-slate-400 hover:text-rose-600 sm:self-auto"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* TAB 1: CHAT PLAYGROUND */}
      {subTab === 'chat' ? (
        <section className="flex min-h-[520px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          {/* Messages Stream */}
          <div className="flex-1 space-y-4 overflow-y-auto bg-slate-50/60 p-4 sm:p-6">
            {!selectedAssistant ? (
              <div className="flex h-full min-h-[300px] flex-col items-center justify-center text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
                  <Bot className="h-6 w-6" />
                </div>
                <h3 className="mt-3 text-sm font-bold text-slate-900">ยังไม่มีผู้ช่วยสำหรับทดลองคุย</h3>
                <p className="mt-1 max-w-sm text-xs text-slate-500">
                  กรุณาไปที่หน้า "ผู้ช่วย" เพื่อสร้างผู้ช่วย AI อย่างน้อย 1 ตัวก่อนเริ่มทดลองแชต
                </p>
              </div>
            ) : messages.length === 0 && !pendingApproval ? (
              <div className="flex h-full min-h-[300px] flex-col items-center justify-center text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                  <MessageSquare className="h-6 w-6" />
                </div>
                <h3 className="mt-3 text-sm font-bold text-slate-900">
                  พร้อมสนทนากับ "{selectedAssistant.name}"
                </h3>
                <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500">
                  พิมพ์ข้อความด้านล่างเพื่อทดสอบการตอบกลับ การเรียกเครื่องมือ MCP และขั้นตอนการขออนุมัติคำสั่ง
                </p>
                {!activeRuntimeKey ? (
                  <button
                    type="button"
                    onClick={() => void handleAutoCreateRuntimeKey()}
                    disabled={generatingKey}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    <span>สร้างคีย์ทดสอบให้อัตโนมัติเพื่อเริ่มคุย</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                {messages.map((msg) => {
                  if (msg.role === 'system-note') {
                    return (
                      <div key={msg.id} className="flex justify-center">
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-600 shadow-sm">
                          <CheckCircle2 className="h-3.5 w-3.5 text-indigo-500" />
                          <span>{msg.text}</span>
                        </span>
                      </div>
                    );
                  }

                  if (msg.role === 'user') {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="flex max-w-[85%] items-end gap-2 sm:max-w-[75%]">
                          <div className="rounded-2xl rounded-br-sm bg-indigo-600 px-4 py-3 text-sm leading-relaxed text-white shadow-sm">
                            <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                          </div>
                          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-indigo-700">
                            <User className="h-3.5 w-3.5" />
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div key={msg.id} className="flex justify-start">
                      <div className="flex max-w-[90%] items-start gap-2.5 sm:max-w-[80%]">
                        <div className="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-indigo-600 shadow-sm">
                          <Bot className="h-4 w-4" />
                        </div>

                        <div className="space-y-2 rounded-2xl rounded-tl-sm border border-slate-200 bg-white px-4 py-3 shadow-sm">
                          {/* Tool traces & decision badges */}
                          {(msg.toolTraces && msg.toolTraces.length > 0) ||
                          msg.skippedByDecision ||
                          msg.decisionDegraded ? (
                            <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 pb-2">
                              {msg.skippedByDecision ? (
                                <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-[11px] font-semibold text-violet-700">
                                  <Zap className="h-3 w-3" />
                                  <span>ตอบด่วนโดย Decision 2 (ประหยัดโมเดลหลัก)</span>
                                </span>
                              ) : null}

                              {msg.decisionDegraded ? (
                                <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                                  <AlertTriangle className="h-3 w-3" />
                                  <span>Decision Degraded</span>
                                </span>
                              ) : null}

                              {msg.toolTraces?.map((trace, index) => {
                                const statusInfo = formatTraceStatus(trace);
                                return (
                                  <span
                                    key={`${trace.toolCallId}-${index}`}
                                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusInfo.className}`}
                                  >
                                    <Wrench className="h-3 w-3" />
                                    <span className="font-mono">{trace.toolName}</span>
                                    <span>·</span>
                                    <span>{statusInfo.label}</span>
                                    {typeof trace.latencyMs === 'number' ? (
                                      <span className="opacity-75">({trace.latencyMs}ms)</span>
                                    ) : null}
                                  </span>
                                );
                              })}
                            </div>
                          ) : null}

                          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-800">
                            {msg.text}
                          </p>

                          {msg.model || msg.totalTokens ? (
                            <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-slate-400">
                              {msg.model ? <span className="font-mono">{msg.model}</span> : null}
                              {msg.totalTokens ? <span>· {msg.totalTokens} tokens</span> : null}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}

                {/* Pending Approval Card */}
                {pendingApproval ? (
                  <div className="mx-auto max-w-2xl rounded-2xl border-2 border-amber-300 bg-amber-50/95 p-5 shadow-sm">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div className="flex items-start gap-2.5">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700">
                          <ShieldAlert className="h-5 w-5" />
                        </div>
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-amber-950">
                              🟡 รอการยืนยันคำสั่ง:{' '}
                              <code className="font-mono">{pendingApproval.toolName}</code>
                            </span>
                          </div>
                          {pendingApproval.summary ? (
                            <p className="mt-1 text-xs text-amber-900/90">
                              {pendingApproval.summary}
                            </p>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 self-start">
                        <div className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-white px-2.5 py-1 text-[11px] font-medium text-amber-800">
                          <Clock className="h-3 w-3" />
                          <span>หมดอายุ {formatExpiryTime(pendingApproval.expiresAt)}</span>
                        </div>
                        <button
                          type="button"
                          onClick={clearPendingApprovalCard}
                          disabled={resolvingApproval !== null}
                          className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-white/80 px-2.5 py-1 text-[11px] font-medium text-amber-800 transition-colors hover:bg-white hover:text-amber-950 disabled:opacity-50"
                        >
                          <X className="h-3 w-3" />
                          <span>ปิดการ์ด</span>
                        </button>
                      </div>
                    </div>

                    {/* Arguments preview / editor */}
                    <div className="mt-4 rounded-xl border border-amber-200 bg-white p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-700">
                          พารามิเตอร์คำสั่ง (Arguments JSON)
                        </span>
                        <button
                          type="button"
                          onClick={() => setEditArgsOpen((prev) => !prev)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          <Pencil className="h-3 w-3" />
                          <span>{editArgsOpen ? 'ซ่อนตัวแก้ไข' : 'แก้พารามิเตอร์ก่อนยืนยัน'}</span>
                        </button>
                      </div>

                      {editArgsOpen ? (
                        <textarea
                          rows={6}
                          value={editedArgsJson}
                          onChange={(e) => setEditedArgsJson(e.target.value)}
                          disabled={resolvingApproval !== null}
                          className="mt-2.5 w-full rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none"
                        />
                      ) : (
                        <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-50 p-2.5 font-mono text-xs text-slate-700">
                          {editedArgsJson}
                        </pre>
                      )}
                    </div>

                    {/* Optional Reject Reason */}
                    <div className="mt-3">
                      <input
                        type="text"
                        value={rejectReason}
                        onChange={(e) => setRejectReason(e.target.value)}
                        placeholder="เหตุผลหากต้องการปฏิเสธ (ไม่บังคับ)"
                        disabled={resolvingApproval !== null}
                        className="w-full rounded-xl border border-amber-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-400 focus:outline-none"
                      />
                    </div>

                    {approvalError ? (
                      <div
                        role="alert"
                        className="mt-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700"
                      >
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{approvalError}</span>
                      </div>
                    ) : null}

                    <div className="mt-4 flex flex-wrap items-center justify-end gap-2.5">
                      <button
                        type="button"
                        onClick={() => void handleRejectPendingApproval()}
                        disabled={resolvingApproval !== null}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-white px-4 py-2 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-50 disabled:opacity-60"
                      >
                        {resolvingApproval === 'reject' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <XCircle className="h-3.5 w-3.5" />
                        )}
                        <span>❌ ปฏิเสธ</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleConfirmPendingApproval()}
                        disabled={resolvingApproval !== null}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-60"
                      >
                        {resolvingApproval === 'confirm' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        )}
                        <span>✅ อนุมัติและดำเนินการ</span>
                      </button>
                    </div>
                  </div>
                ) : null}

                {sendingMessage ? (
                  <div className="flex justify-start">
                    <div className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-3 text-xs font-medium text-slate-500 shadow-sm">
                      <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
                      <span>ผู้ช่วยกำลังคิดและตรวจสอบเครื่องมือ...</span>
                    </div>
                  </div>
                ) : null}
              </>
            )}
            <div ref={chatEndRef} />
          </div>

          {/* Chat Error Banner */}
          {chatError ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 border-t border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-700"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{chatError}</span>
              </div>
              <button
                type="button"
                onClick={() => setChatError(null)}
                className="text-rose-600 hover:underline"
              >
                ปิด
              </button>
            </div>
          ) : null}

          {/* Bottom Composer */}
          <div className="border-t border-slate-200 bg-white p-4">
            <div className="flex items-end gap-3">
              <textarea
                rows={2}
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                onKeyDown={handleComposerKeyDown}
                disabled={!selectedAssistant || sendingMessage || Boolean(pendingApproval)}
                placeholder={
                  pendingApproval
                    ? 'กรุณายืนยันหรือปฏิเสธคำสั่งที่รออยู่ด้านบนก่อนส่งข้อความใหม่...'
                    : 'พิมพ์ข้อความถึงผู้ช่วย... (กด Enter เพื่อส่ง, Shift+Enter ขึ้นบรรทัดใหม่)'
                }
                className="flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
              />
              <button
                type="button"
                onClick={() => void handleSendMessage()}
                disabled={
                  !selectedAssistant ||
                  !composerText.trim() ||
                  sendingMessage ||
                  Boolean(pendingApproval)
                }
                className="inline-flex h-[46px] shrink-0 items-center gap-2 rounded-xl bg-indigo-600 px-5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sendingMessage ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                <span>ส่ง</span>
              </button>
            </div>
          </div>
        </section>
      ) : (
        /* TAB 2: DECISION 2 TESTER */
        <div className="grid gap-6 lg:grid-cols-12">
          {/* Left: Configuration & Questions */}
          <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm lg:col-span-7">
            <div>
              <h3 className="text-base font-bold text-slate-900">
                ทดสอบตัวคัดกรอง (Decision 2 Tester)
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                ยิงคำขอไปยัง <code className="font-mono">/v1/decisions</code> เพื่อประเมินเจตนาและค่าความมั่นใจแบบ
                noul / choice ก่อนส่งให้แชตโมเดลใหญ่
              </p>
            </div>

            <div>
              <label htmlFor="dec-provider" className="block text-xs font-semibold text-slate-700">
                ตัวคัดกรอง Decision Provider <span className="font-normal text-slate-400">(ไม่บังคับ)</span>
              </label>
              <select
                id="dec-provider"
                value={decisionProviderId}
                onChange={(e) => setDecisionProviderId(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
              >
                <option value="">ใช้ค่าเริ่มต้นของระบบ (Default Decision Provider)</option>
                {decisionProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.adapter}
                    {p.isDefault ? ' · ค่าเริ่มต้น' : ''})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="dec-input" className="text-xs font-semibold text-slate-700">
                  ข้อความทดสอบ (Input Text)
                </label>
                <button
                  type="button"
                  onClick={() => setDecisionInput(SAMPLE_THAI_DECISION_INPUT)}
                  className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>ใส่ตัวอย่างภาษาไทย</span>
                </button>
              </div>
              <textarea
                id="dec-input"
                rows={3}
                value={decisionInput}
                onChange={(e) => setDecisionInput(e.target.value)}
                placeholder="พิมพ์ข้อความของผู้ใช้ที่ต้องการประเมิน..."
                className="mt-1.5 w-full rounded-xl border border-slate-200 p-3 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            {/* Editable Questions */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700">
                  ชุดคำถามสำหรับประเมิน ({questions.length} ข้อ)
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => addQuestion('noul')}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <Plus className="h-3 w-3" />
                    <span>+ noul</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => addQuestion('choice')}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <Plus className="h-3 w-3" />
                    <span>+ choice</span>
                  </button>
                </div>
              </div>

              <div className="space-y-3">
                {questions.map((q) => (
                  <div
                    key={q.id}
                    className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={q.key}
                        onChange={(e) => updateQuestion(q.id, { key: e.target.value })}
                        placeholder="question_key"
                        className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs font-semibold text-slate-900"
                      />
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${
                          q.type === 'noul'
                            ? 'border-sky-200 bg-sky-50 text-sky-700'
                            : 'border-violet-200 bg-violet-50 text-violet-700'
                        }`}
                      >
                        {q.type}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeQuestion(q.id)}
                        disabled={questions.length <= 1}
                        aria-label="ลบคำถาม"
                        className="rounded-lg p-1 text-slate-400 hover:bg-white hover:text-rose-600 disabled:opacity-30"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <input
                      type="text"
                      value={q.instructions}
                      onChange={(e) => updateQuestion(q.id, { instructions: e.target.value })}
                      placeholder="เกณฑ์การประเมิน (instructions)"
                      className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800"
                    />

                    {q.type === 'choice' ? (
                      <div className="space-y-1.5 border-t border-slate-200/80 pt-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-medium text-slate-500">
                            ตัวเลือก (Criteria)
                          </span>
                          <button
                            type="button"
                            onClick={() => addChoiceCriterion(q.id)}
                            className="text-[11px] font-semibold text-indigo-600 hover:underline"
                          >
                            + เพิ่มตัวเลือก
                          </button>
                        </div>
                        {q.criteria.map((c) => (
                          <div key={c.id} className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={c.label}
                              onChange={(e) =>
                                updateChoiceCriterion(q.id, c.id, { label: e.target.value })
                              }
                              placeholder="choice_key"
                              className="w-36 rounded-lg border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
                            />
                            <input
                              type="text"
                              value={c.description}
                              onChange={(e) =>
                                updateChoiceCriterion(q.id, c.id, { description: e.target.value })
                              }
                              placeholder="คำอธิบายตัวเลือก"
                              className="flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700"
                            />
                            <button
                              type="button"
                              onClick={() => removeChoiceCriterion(q.id, c.id)}
                              disabled={q.criteria.length <= 1}
                              aria-label="ลบตัวเลือก"
                              className="p-1 text-slate-400 hover:text-rose-600 disabled:opacity-30"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>

            {decisionError ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{decisionError}</span>
              </div>
            ) : null}

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => void handleRunDecisionTest()}
                disabled={runningDecision}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700 disabled:opacity-60"
              >
                {runningDecision ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>กำลังประเมิน...</span>
                  </>
                ) : (
                  <>
                    <Zap className="h-4 w-4" />
                    <span>ทดสอบ Decision 2</span>
                  </>
                )}
              </button>
            </div>
          </section>

          {/* Right: Visual Results */}
          <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm lg:col-span-5">
            <h3 className="text-base font-bold text-slate-900">ผลลัพธ์การประเมิน</h3>

            {!decisionResult ? (
              <div className="mt-8 flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/70 px-6 py-14 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                  <Cpu className="h-5 w-5" />
                </div>
                <p className="mt-3 text-sm font-semibold text-slate-800">ยังไม่มีผลการทดสอบ</p>
                <p className="mt-1 text-xs text-slate-500">
                  กดปุ่ม "ทดสอบ Decision 2" ทางซ้ายเพื่อดูคะแนนความมั่นใจ (Confidence) และเวลาตอบสนอง
                </p>
              </div>
            ) : (
              <div className="mt-4 space-y-5">
                {/* Summary metadata */}
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-white px-2.5 py-0.5 font-mono text-xs font-semibold text-indigo-700">
                    {decisionResult.provider}
                  </span>
                  <span className="inline-flex items-center rounded-full border border-slate-200 bg-white px-2.5 py-0.5 font-mono text-xs text-slate-700">
                    {decisionResult.model}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 font-mono text-xs font-semibold text-emerald-700">
                    <Clock className="h-3 w-3" />
                    <span>{decisionResult.latencyMs} ms</span>
                  </span>
                  {decisionResult.degraded ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      <span>degraded (ใช้ Fallback)</span>
                    </span>
                  ) : null}
                </div>

                {/* Confidence Bars */}
                <div className="space-y-4">
                  {Object.entries(decisionResult.answers).map(([qKey, ans]) => {
                    const score = ans.type === 'noul' ? ans.noul : ans.confidence;
                    const pct = Math.max(0, Math.min(100, Math.round(score * 100)));
                    const barColor =
                      pct >= 75
                        ? 'bg-emerald-500'
                        : pct >= 45
                          ? 'bg-amber-500'
                          : 'bg-rose-500';

                    return (
                      <div
                        key={qKey}
                        className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-xs font-bold text-slate-900">{qKey}</span>
                          <div className="flex items-center gap-2">
                            {ans.type === 'choice' ? (
                              <span className="rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 font-mono text-xs font-semibold text-violet-700">
                                {ans.choice}
                              </span>
                            ) : (
                              <span className="rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 font-mono text-xs font-semibold text-sky-700">
                                noul
                              </span>
                            )}
                            <span className="font-mono text-sm font-bold tabular-nums text-slate-900">
                              {pct}%
                            </span>
                          </div>
                        </div>

                        <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${barColor}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        <div className="mt-1.5 flex justify-between text-[11px] text-slate-400">
                          <span>0%</span>
                          <span className="font-mono">score: {score.toFixed(3)}</span>
                          <span>100%</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
