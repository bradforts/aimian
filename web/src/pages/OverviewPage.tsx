import {
  AlertCircle,
  ArrowRight,
  Bot,
  Brain,
  CheckCircle2,
  KeyRound,
  MessageSquare,
  Plug,
  RefreshCw,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { ConsoleTabId } from '../components/Layout';
import {
  ApiError,
  getHealth,
  listApiKeys,
  listAssistants,
  listMcpTools,
  listProviders,
  type ApiKeyItem,
  type AssistantItem,
  type EffectiveToolItem,
  type HealthResponse,
  type ProviderItem,
} from '../lib/api';

interface OverviewPageProps {
  onNavigate: (tab: ConsoleTabId) => void;
}

interface OverviewData {
  health: HealthResponse | null;
  providers: ProviderItem[];
  tools: EffectiveToolItem[];
  assistants: AssistantItem[];
  apiKeys: ApiKeyItem[];
}

interface SummaryBadge {
  label: string;
  className: string;
}

interface SummaryCardConfig {
  tabId: ConsoleTabId;
  title: string;
  count: number;
  icon: LucideIcon;
  iconWrapClass: string;
  badges: SummaryBadge[];
}

interface ChecklistStepConfig {
  stepNumber: number;
  title: string;
  description: string;
  done: boolean;
  doneLabel: string;
  primaryAction: {
    label: string;
    tabId: ConsoleTabId;
  };
  secondaryAction?: {
    label: string;
    tabId: ConsoleTabId;
  };
}

const INITIAL_DATA: OverviewData = {
  health: null,
  providers: [],
  tools: [],
  assistants: [],
  apiKeys: [],
};

function formatSettledError(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message;
  if (reason instanceof Error) return reason.message;
  return 'ไม่สามารถโหลดข้อมูลบางส่วนได้';
}

export function OverviewPage({ onNavigate }: OverviewPageProps) {
  const [data, setData] = useState<OverviewData>(INITIAL_DATA);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fetchOverview = useCallback(async (isManualRefresh = false) => {
    if (isManualRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setErrorMessage(null);

    const [healthRes, providersRes, toolsRes, assistantsRes, keysRes] = await Promise.allSettled([
      getHealth(),
      listProviders(),
      listMcpTools(),
      listAssistants(),
      listApiKeys(),
    ]);

    const errors: string[] = [];
    if (healthRes.status === 'rejected') errors.push(formatSettledError(healthRes.reason));
    if (providersRes.status === 'rejected') errors.push(formatSettledError(providersRes.reason));
    if (toolsRes.status === 'rejected') errors.push(formatSettledError(toolsRes.reason));
    if (assistantsRes.status === 'rejected') errors.push(formatSettledError(assistantsRes.reason));
    if (keysRes.status === 'rejected') errors.push(formatSettledError(keysRes.reason));

    setData((prev) => ({
      health: healthRes.status === 'fulfilled' ? healthRes.value : prev.health,
      providers: providersRes.status === 'fulfilled' ? providersRes.value.providers : prev.providers,
      tools: toolsRes.status === 'fulfilled' ? toolsRes.value.tools : prev.tools,
      assistants:
        assistantsRes.status === 'fulfilled' ? assistantsRes.value.assistants : prev.assistants,
      apiKeys: keysRes.status === 'fulfilled' ? keysRes.value.apiKeys : prev.apiKeys,
    }));

    if (errors.length > 0) {
      setErrorMessage(errors[0]);
    }

    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void fetchOverview(false);
  }, [fetchOverview]);

  const { health, providers, tools, assistants, apiKeys } = data;

  const chatProviderCount = providers.filter((p) => p.role === 'chat').length;
  const decisionProviderCount = providers.filter((p) => p.role === 'decision').length;

  const autoToolCount = tools.filter((t) => t.policy === 'auto').length;
  const confirmToolCount = tools.filter((t) => t.policy === 'confirm').length;
  const denyToolCount = tools.filter((t) => t.policy === 'deny').length;

  const decisionEnabledAssistants = assistants.filter((a) => Boolean(a.decisionProviderId)).length;
  const activeApiKeyCount = apiKeys.filter((k) => k.active).length;

  const summaryCards: SummaryCardConfig[] = [
    {
      tabId: 'providers',
      title: 'โมเดล AI',
      count: providers.length,
      icon: Bot,
      iconWrapClass:
        'bg-indigo-50 text-indigo-600 group-hover:bg-indigo-600 group-hover:text-white',
      badges: [
        { label: `Chat ${chatProviderCount}`, className: 'bg-indigo-50 text-indigo-700' },
        { label: `Decision 2 ${decisionProviderCount}`, className: 'bg-amber-50 text-amber-700' },
      ],
    },
    {
      tabId: 'capabilities',
      title: 'เครื่องมือ MCP',
      count: tools.length,
      icon: Plug,
      iconWrapClass:
        'bg-emerald-50 text-emerald-600 group-hover:bg-emerald-600 group-hover:text-white',
      badges: [
        { label: `auto ${autoToolCount}`, className: 'bg-emerald-50 text-emerald-700' },
        { label: `confirm ${confirmToolCount}`, className: 'bg-amber-50 text-amber-700' },
        ...(denyToolCount > 0
          ? [{ label: `deny ${denyToolCount}`, className: 'bg-rose-50 text-rose-700' }]
          : []),
      ],
    },
    {
      tabId: 'assistants',
      title: 'ผู้ช่วย (Assistants)',
      count: assistants.length,
      icon: Brain,
      iconWrapClass:
        'bg-violet-50 text-violet-600 group-hover:bg-violet-600 group-hover:text-white',
      badges: [
        {
          label: `ใช้ Decision ${decisionEnabledAssistants} ตัว`,
          className: 'bg-slate-100 text-slate-600',
        },
      ],
    },
    {
      tabId: 'api-keys',
      title: 'API Keys',
      count: apiKeys.length,
      icon: KeyRound,
      iconWrapClass: 'bg-sky-50 text-sky-600 group-hover:bg-sky-600 group-hover:text-white',
      badges: [
        { label: `ใช้งานได้ ${activeApiKeyCount} คีย์`, className: 'bg-emerald-50 text-emerald-700' },
      ],
    },
  ];

  const checklistSteps: ChecklistStepConfig[] = [
    {
      stepNumber: 1,
      title: '1. เพิ่มโมเดล AI (อย่างน้อย 1 ตัว)',
      description:
        'เชื่อมต่อโมเดลแชตหลัก เช่น DeepSeek, OpenAI, Claude, Gemini หรือ Ollama และเพิ่มตัวคัดกรองเร็ว Decision Layer',
      done: providers.length > 0,
      doneLabel: `เสร็จแล้ว (${providers.length} ตัว)`,
      primaryAction: { label: 'ไปเพิ่มโมเดล AI', tabId: 'providers' },
    },
    {
      stepNumber: 2,
      title: '2. เพิ่มความสามารถ API → MCP (อย่างน้อย 1 Tool)',
      description:
        'แปลง REST API (OpenAPI หรือกรอก Endpoint ง่ายๆ) เป็นเครื่องมือ MCP หรือเชื่อมต่อ MCP Server ภายนอก',
      done: tools.length > 0,
      doneLabel: `เสร็จแล้ว (${tools.length} Tools)`,
      primaryAction: { label: 'ไปเพิ่ม API → MCP', tabId: 'capabilities' },
    },
    {
      stepNumber: 3,
      title: '3. สร้างผู้ช่วย แล้วลองคุยในหน้าแชต',
      description:
        'สร้างโปรไฟล์ผู้ช่วย เลือกโมเดล AI และเครื่องมือที่อนุญาต แล้วลองทดสอบสนทนาในหน้าทดลองแชต',
      done: assistants.length > 0,
      doneLabel: `เสร็จแล้ว (${assistants.length} ผู้ช่วย)`,
      primaryAction: { label: 'ไปสร้างผู้ช่วย', tabId: 'assistants' },
      secondaryAction: { label: 'ไปทดลองแชต', tabId: 'playground' },
    },
  ];

  const completedSteps = checklistSteps.filter((step) => step.done).length;
  const progressPercent = Math.round((completedSteps / checklistSteps.length) * 100);
  const isHealthy = health?.status === 'ok';

  return (
    <div className="space-y-6">
      {/* Top Status Card */}
      <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              {loading && !health ? (
                <span className="inline-flex items-center gap-2 rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-700">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" />
                  <span>กำลังตรวจสอบสถานะระบบ Aimian...</span>
                </span>
              ) : isHealthy ? (
                <span className="inline-flex items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  <span>ระบบ Aimian พร้อมใช้งาน</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-2 rounded-full border border-rose-200 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-700">
                  <span className="h-2 w-2 rounded-full bg-rose-500" />
                  <span>ระบบ Aimian ขัดข้องหรือไม่ตอบสนอง</span>
                </span>
              )}

              {health?.version ? (
                <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs font-medium text-slate-600">
                  v{health.version}
                </span>
              ) : null}
            </div>

            <h2 className="mt-3 text-xl font-bold tracking-tight text-slate-900">
              ภาพรวมระบบ Aimian Gateway
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              ตรวจสอบสถานะเซิร์ฟเวอร์ จำนวนโมเดล AI เครื่องมือ API → MCP และความพร้อมในการเริ่มใช้งาน
            </p>
          </div>

          <button
            type="button"
            onClick={() => void fetchOverview(true)}
            disabled={refreshing}
            className="inline-flex shrink-0 items-center justify-center gap-2 self-start rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-60 sm:self-center"
          >
            <RefreshCw className={`h-4 w-4 text-slate-500 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{refreshing ? 'กำลังโหลด...' : 'รีเฟรชข้อมูล'}</span>
          </button>
        </div>
      </section>

      {errorMessage ? (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3.5 text-sm text-rose-700 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
            <span>โหลดข้อมูลบางส่วนไม่สำเร็จ: {errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => void fetchOverview(true)}
            className="inline-flex shrink-0 items-center self-start rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-100 sm:self-center"
          >
            ลองโหลดใหม่
          </button>
        </div>
      ) : null}

      {/* 4 Summary Cards */}
      <section aria-label="สรุปจำนวนทรัพยากรในระบบ" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {summaryCards.map((card) => {
          const Icon = card.icon;
          return (
            <button
              key={card.tabId}
              type="button"
              onClick={() => onNavigate(card.tabId)}
              className="group flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 text-left shadow-sm transition-all hover:border-indigo-300 hover:shadow-md"
            >
              <div className="flex items-start justify-between">
                <div
                  className={`flex h-11 w-11 items-center justify-center rounded-xl transition-colors ${card.iconWrapClass}`}
                >
                  <Icon className="h-5 w-5" />
                </div>
                <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-400 transition-colors group-hover:text-indigo-600">
                  <span>จัดการ</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </span>
              </div>

              <div className="mt-4">
                <p className="text-xs font-medium text-slate-500">{card.title}</p>
                {loading ? (
                  <div className="mt-1.5 h-8 w-14 animate-pulse rounded-lg bg-slate-100" />
                ) : (
                  <p className="mt-1 text-3xl font-bold tabular-nums text-slate-900">{card.count}</p>
                )}
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {card.badges.map((badge) => (
                  <span
                    key={badge.label}
                    className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                ))}
              </div>
            </button>
          );
        })}
      </section>

      {/* Quick Setup Checklist */}
      <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-base font-bold text-slate-900">คู่มือเริ่มใช้งาน 3 ขั้นตอน</h3>
            <p className="mt-0.5 text-sm text-slate-500">
              ตั้งค่าให้ครบ 3 ขั้นตอนเพื่อให้ผู้ช่วย AI พร้อมตอบคำถามและเรียกใช้ API ของคุณ
            </p>
          </div>
          <span
            className={`inline-flex shrink-0 items-center self-start rounded-full border px-3 py-1 text-xs font-semibold sm:self-center ${
              completedSteps === 3
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-indigo-200 bg-indigo-50 text-indigo-700'
            }`}
          >
            สำเร็จแล้ว {completedSteps} / 3 ขั้นตอน
          </span>
        </div>

        <div className="mt-4 h-2 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            className={`h-full rounded-full transition-all duration-300 ${
              completedSteps === 3 ? 'bg-emerald-500' : 'bg-indigo-600'
            }`}
            style={{ width: `${progressPercent}%` }}
          />
        </div>

        <div className="mt-5 divide-y divide-slate-100 rounded-xl border border-slate-200">
          {checklistSteps.map((step) => {
            const { secondaryAction } = step;
            return (
              <div
                key={step.stepNumber}
                className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
              >
                <div className="flex items-start gap-3.5">
                  {step.done ? (
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-600">
                      <CheckCircle2 className="h-4 w-4" />
                    </div>
                  ) : (
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-slate-300 bg-slate-50 text-xs font-bold text-slate-600">
                      {step.stepNumber}
                    </div>
                  )}
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900">{step.title}</span>
                      {step.done ? (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                          {step.doneLabel}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
                      {step.description}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onNavigate(step.primaryAction.tabId)}
                    className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition-colors ${
                      step.done
                        ? 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        : 'bg-indigo-600 text-white hover:bg-indigo-700'
                    }`}
                  >
                    <span>{step.primaryAction.label}</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                  {secondaryAction ? (
                    <button
                      type="button"
                      onClick={() => onNavigate(secondaryAction.tabId)}
                      className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100"
                    >
                      <MessageSquare className="h-3.5 w-3.5" />
                      <span>{secondaryAction.label}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
