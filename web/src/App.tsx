import { ArrowRight, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  CONSOLE_NAV_TABS,
  Layout,
  type ConsoleTabId,
  type ServerHealthState,
} from './components/Layout';
import { ToastProvider, useToast } from './components/Toast';
import {
  getConsoleMe,
  getHealth,
  isUnauthorizedError,
  logoutConsole,
  type ConsoleUser,
} from './lib/api';
import { AssistantsPage } from './pages/AssistantsPage';
import { CapabilitiesPage } from './pages/CapabilitiesPage';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { ProvidersPage } from './pages/ProvidersPage';

function resolveTabFromPath(pathname: string): ConsoleTabId {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const matched = CONSOLE_NAV_TABS.find((tab) => tab.path === normalized);
  return matched ? matched.id : 'overview';
}

function TabPlaceholder({
  tabId,
  onNavigate,
  selectedAssistantId,
}: {
  tabId: ConsoleTabId;
  onNavigate: (nextTab: ConsoleTabId) => void;
  selectedAssistantId: string | null;
}) {
  const current = CONSOLE_NAV_TABS.find((item) => item.id === tabId) ?? CONSOLE_NAV_TABS[0];
  const Icon = current.icon;

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-4">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
              <Icon className="h-6 w-6" />
            </div>
            <div>
              <div className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
                พร้อมเชื่อมต่อหน้าจัดการ
              </div>
              <h2 className="mt-2 text-lg font-bold text-slate-900">{current.label}</h2>
              <p className="mt-1 text-sm leading-relaxed text-slate-500">
                {current.description}
              </p>
              {tabId === 'playground' && selectedAssistantId ? (
                <p className="mt-2 inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 font-mono text-xs font-medium text-indigo-700">
                  ผู้ช่วยที่เลือกไว้: {selectedAssistantId}
                </p>
              ) : null}
            </div>
          </div>

          {tabId === 'overview' ? (
            <button
              type="button"
              onClick={() => onNavigate('providers')}
              className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-indigo-700"
            >
              <span>เริ่มตั้งค่าโมเดล AI</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onNavigate('overview')}
              className="inline-flex shrink-0 items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
            >
              <span>กลับหน้าภาพรวม</span>
            </button>
          )}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {CONSOLE_NAV_TABS.map((tab, index) => {
          const TabIcon = tab.icon;
          const isCurrent = tab.id === tabId;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onNavigate(tab.id)}
              className={`group flex flex-col justify-between rounded-2xl border p-5 text-left transition-all ${
                isCurrent
                  ? 'border-indigo-300 bg-indigo-50/40 shadow-sm'
                  : 'border-slate-200 bg-white hover:border-slate-300 hover:shadow-sm'
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <div
                    className={`flex h-10 w-10 items-center justify-center rounded-xl ${
                      isCurrent
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-100 text-slate-600 group-hover:bg-indigo-50 group-hover:text-indigo-600'
                    }`}
                  >
                    <TabIcon className="h-5 w-5" />
                  </div>
                  <span className="text-xs font-medium text-slate-400">0{index + 1}</span>
                </div>
                <h3 className="mt-4 text-sm font-semibold text-slate-900">{tab.label}</h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">{tab.description}</p>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ConsoleShell() {
  const toast = useToast();
  const [user, setUser] = useState<ConsoleUser | null>(null);
  const [booting, setBooting] = useState(true);
  const [loggingOut, setLoggingOut] = useState(false);
  const [activeTab, setActiveTab] = useState<ConsoleTabId>(() =>
    resolveTabFromPath(window.location.pathname),
  );
  const [selectedAssistantId, setSelectedAssistantId] = useState<string | null>(null);
  const [healthState, setHealthState] = useState<ServerHealthState>('checking');

  const checkHealth = useCallback(async () => {
    try {
      const res = await getHealth();
      setHealthState(res.status === 'ok' ? 'healthy' : 'unhealthy');
    } catch {
      setHealthState('unhealthy');
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      try {
        const me = await getConsoleMe();
        if (!cancelled) {
          setUser(me.user);
        }
      } catch (err) {
        if (!cancelled && !isUnauthorizedError(err)) {
          toast.error('ตรวจสอบสถานะการเข้าสู่ระบบไม่สำเร็จ');
        }
      } finally {
        if (!cancelled) {
          setBooting(false);
        }
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [toast]);

  useEffect(() => {
    void checkHealth();
    const timer = window.setInterval(() => {
      void checkHealth();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [checkHealth]);

  useEffect(() => {
    function handlePopState() {
      setActiveTab(resolveTabFromPath(window.location.pathname));
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const handleSelectTab = useCallback((nextTab: ConsoleTabId) => {
    setActiveTab(nextTab);
    const target = CONSOLE_NAV_TABS.find((t) => t.id === nextTab);
    if (target && window.location.pathname !== target.path) {
      window.history.pushState(null, '', target.path);
    }
  }, []);

  const handleOpenPlayground = useCallback(
    (assistantId: string) => {
      setSelectedAssistantId(assistantId);
      handleSelectTab('playground');
    },
    [handleSelectTab],
  );

  const handleLogout = useCallback(async () => {
    setLoggingOut(true);
    try {
      await logoutConsole();
      setUser(null);
      toast.info('ออกจากระบบเรียบร้อยแล้ว');
    } catch {
      toast.error('ออกจากระบบไม่สำเร็จ กรุณาลองใหม่อีกครั้ง');
    } finally {
      setLoggingOut(false);
    }
  }, [toast]);

  if (booting) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4">
        <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-600" />
          <span className="text-sm font-medium text-slate-700">กำลังโหลด Aimian Console...</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return <LoginPage onSuccess={setUser} />;
  }

  return (
    <Layout
      activeTab={activeTab}
      onSelectTab={handleSelectTab}
      user={user}
      healthState={healthState}
      loggingOut={loggingOut}
      onLogout={handleLogout}
    >
      {activeTab === 'overview' ? (
        <OverviewPage onNavigate={handleSelectTab} />
      ) : activeTab === 'providers' ? (
        <ProvidersPage />
      ) : activeTab === 'capabilities' ? (
        <CapabilitiesPage />
      ) : activeTab === 'assistants' ? (
        <AssistantsPage onOpenPlayground={handleOpenPlayground} />
      ) : (
        <TabPlaceholder
          tabId={activeTab}
          onNavigate={handleSelectTab}
          selectedAssistantId={selectedAssistantId}
        />
      )}
    </Layout>
  );
}

export function App() {
  return (
    <ToastProvider>
      <ConsoleShell />
    </ToastProvider>
  );
}

export default App;
