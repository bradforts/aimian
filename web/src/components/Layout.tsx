import {
  Blocks,
  Bot,
  Brain,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  Plug,
  Sparkles,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { ConsoleUser } from '../lib/api';

export type ConsoleTabId =
  | 'overview'
  | 'providers'
  | 'capabilities'
  | 'skills'
  | 'assistants'
  | 'playground'
  | 'api-keys';

export interface NavTabDefinition {
  id: ConsoleTabId;
  path: string;
  label: string;
  description: string;
  icon: LucideIcon;
}

export const CONSOLE_NAV_TABS: NavTabDefinition[] = [
  {
    id: 'overview',
    path: '/',
    label: 'ภาพรวม',
    description: 'สรุปสถานะระบบและขั้นตอนเริ่มต้นใช้งานอย่างรวดเร็ว',
    icon: LayoutDashboard,
  },
  {
    id: 'providers',
    path: '/providers',
    label: 'โมเดล AI',
    description: 'จัดการผู้ให้บริการโมเดลแชตหลักและตัวคัดกรองเร็ว Decision Layer',
    icon: Bot,
  },
  {
    id: 'capabilities',
    path: '/capabilities',
    label: 'API → MCP',
    description: 'แปลง REST API เป็นเครื่องมือ MCP เชื่อมต่อเซิร์ฟเวอร์ภายนอก และตั้งสิทธิ์รายเส้น',
    icon: Plug,
  },
  {
    id: 'skills',
    path: '/skills',
    label: 'Skills',
    description: 'สร้างความสามารถ ทดลอง และนำไปใช้กับผู้ช่วยในแอปเดียวกัน',
    icon: Blocks,
  },
  {
    id: 'assistants',
    path: '/assistants',
    label: 'ผู้ช่วย',
    description: 'สร้างและปรับแต่งโปรไฟล์ผู้ช่วย AI พร้อมเลือกเครื่องมือและคำสั่งระบบ',
    icon: Brain,
  },
  {
    id: 'playground',
    path: '/playground',
    label: 'ทดลองแชต',
    description: 'สนทนาทดสอบผู้ช่วยจริง ตรวจการทำงานของเครื่องมือ อนุมัติคำขอ และทดสอบ Decision 2',
    icon: MessageSquare,
  },
  {
    id: 'api-keys',
    path: '/api-keys',
    label: 'API Keys',
    description: 'ออกและจัดการคีย์สำหรับให้แอปพลิเคชันภายนอกเรียกใช้งาน Aimian',
    icon: KeyRound,
  },
];

export type ServerHealthState = 'healthy' | 'checking' | 'unhealthy';

interface LayoutProps {
  activeTab: ConsoleTabId;
  onSelectTab: (tab: ConsoleTabId) => void;
  user: ConsoleUser;
  healthState: ServerHealthState;
  loggingOut: boolean;
  onLogout: () => void;
  children: ReactNode;
}

function HealthBadge({ state }: { state: ServerHealthState }) {
  if (state === 'healthy') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
        <span className="h-2 w-2 rounded-full bg-emerald-500" />
        <span>ระบบพร้อมใช้งาน</span>
      </span>
    );
  }
  if (state === 'checking') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-700">
        <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" />
        <span>กำลังตรวจสอบระบบ</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700">
      <span className="h-2 w-2 rounded-full bg-rose-500" />
      <span>ขาดการเชื่อมต่อเซิร์ฟเวอร์</span>
    </span>
  );
}

export function Layout({
  activeTab,
  onSelectTab,
  user,
  healthState,
  loggingOut,
  onLogout,
  children,
}: LayoutProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const currentTab =
    CONSOLE_NAV_TABS.find((tab) => tab.id === activeTab) ?? CONSOLE_NAV_TABS[0];

  function handleSelect(tabId: ConsoleTabId) {
    onSelectTab(tabId);
    setMobileMenuOpen(false);
  }

  const sidebarContent = (
    <div className="flex h-full flex-col bg-white">
      <div className="flex h-16 items-center justify-between border-b border-slate-200 px-5">
        <button
          type="button"
          onClick={() => handleSelect('overview')}
          className="flex items-center gap-2.5 text-left"
        >
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-sm shadow-indigo-600/20">
            <Sparkles className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm font-bold tracking-tight text-slate-900">Aimian</div>
            <div className="text-[11px] font-medium text-slate-400">Admin Console</div>
          </div>
        </button>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          aria-label="ปิดเมนู"
          className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 lg:hidden"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-4" aria-label="เมนูหลัก">
        {CONSOLE_NAV_TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => handleSelect(tab.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm font-medium transition-colors ${
                isActive
                  ? 'bg-indigo-50 text-indigo-700'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <Icon
                className={`h-[18px] w-[18px] shrink-0 ${
                  isActive ? 'text-indigo-600' : 'text-slate-400'
                }`}
              />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="border-t border-slate-200 p-4">
        <div className="rounded-xl border border-slate-200/80 bg-slate-50 px-3.5 py-3">
          <p className="text-xs font-medium text-slate-700">Aimian Gateway v1.0</p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
            API-to-MCP &amp; Decision Layer
          </p>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 lg:flex">
      {/* Desktop sidebar */}
      <aside className="hidden lg:sticky lg:top-0 lg:block lg:h-screen lg:w-64 lg:shrink-0 lg:border-r lg:border-slate-200">
        {sidebarContent}
      </aside>

      {/* Mobile slide-over sidebar */}
      {mobileMenuOpen ? (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div
            className="fixed inset-0 bg-slate-900/30 backdrop-blur-[1px]"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-50 h-full w-72 max-w-[85vw] border-r border-slate-200 shadow-xl">
            {sidebarContent}
          </aside>
        </div>
      ) : null}

      {/* Main area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="เปิดเมนูนำทาง"
              className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50 lg:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-base font-bold text-slate-900 sm:text-lg">
                {currentTab.label}
              </h1>
              <p className="hidden truncate text-xs text-slate-500 md:block">
                {currentTab.description}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5 sm:gap-3">
            <HealthBadge state={healthState} />

            <div className="hidden items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-700 sm:flex">
              <span className="h-2 w-2 rounded-full bg-indigo-500" />
              <span className="max-w-[180px] truncate">{user.email}</span>
            </div>

            <button
              type="button"
              onClick={onLogout}
              disabled={loggingOut}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <LogOut className="h-3.5 w-3.5 text-slate-500" />
              <span>{loggingOut ? 'กำลังออก...' : 'ออกจากระบบ'}</span>
            </button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
