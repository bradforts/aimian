import { Loader2 } from 'lucide-react';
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
import { ApiKeysPage } from './pages/ApiKeysPage';
import { SkillsPage } from './pages/SkillsPage';
import { AssistantsPage } from './pages/AssistantsPage';
import { CapabilitiesPage } from './pages/CapabilitiesPage';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { PlaygroundPage } from './pages/PlaygroundPage';
import { ProvidersPage } from './pages/ProvidersPage';

function resolveTabFromPath(pathname: string): ConsoleTabId {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const matched = CONSOLE_NAV_TABS.find((tab) => tab.path === normalized);
  return matched ? matched.id : 'overview';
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
      ) : activeTab === 'skills' ? (
        <SkillsPage />
      ) : activeTab === 'assistants' ? (
        <AssistantsPage onOpenPlayground={handleOpenPlayground} />
      ) : activeTab === 'playground' ? (
        <PlaygroundPage initialAssistantId={selectedAssistantId} />
      ) : (
        <ApiKeysPage />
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
