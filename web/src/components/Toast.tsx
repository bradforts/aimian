import { CheckCircle2, Info, X, XCircle } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

export type ToastVariant = 'success' | 'error' | 'info';

export interface ToastInput {
  variant?: ToastVariant;
  title: string;
  description?: string;
  durationMs?: number;
}

interface ToastEntry extends ToastInput {
  id: string;
  variant: ToastVariant;
}

interface ToastContextValue {
  showToast: (toast: ToastInput) => void;
  success: (title: string, description?: string) => void;
  error: (title: string, description?: string) => void;
  info: (title: string, description?: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const VARIANT_STYLES: Record<
  ToastVariant,
  { container: string; iconWrap: string; title: string; desc: string }
> = {
  success: {
    container: 'border-emerald-200 bg-white text-slate-900 shadow-lg shadow-emerald-950/5',
    iconWrap: 'bg-emerald-50 text-emerald-600',
    title: 'text-slate-900',
    desc: 'text-slate-600',
  },
  error: {
    container: 'border-rose-200 bg-white text-slate-900 shadow-lg shadow-rose-950/5',
    iconWrap: 'bg-rose-50 text-rose-600',
    title: 'text-slate-900',
    desc: 'text-slate-600',
  },
  info: {
    container: 'border-indigo-200 bg-white text-slate-900 shadow-lg shadow-indigo-950/5',
    iconWrap: 'bg-indigo-50 text-indigo-600',
    title: 'text-slate-900',
    desc: 'text-slate-600',
  },
};

function ToastIcon({ variant }: { variant: ToastVariant }) {
  if (variant === 'success') return <CheckCircle2 className="h-5 w-5" />;
  if (variant === 'error') return <XCircle className="h-5 w-5" />;
  return <Info className="h-5 w-5" />;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback(
    ({ variant = 'info', title, description, durationMs = 4200 }: ToastInput) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setToasts((prev) => [...prev.slice(-3), { id, variant, title, description }]);

      if (durationMs > 0) {
        window.setTimeout(() => {
          dismiss(id);
        }, durationMs);
      }
    },
    [dismiss],
  );

  const value = useMemo<ToastContextValue>(
    () => ({
      showToast,
      success: (title, description) => showToast({ variant: 'success', title, description }),
      error: (title, description) => showToast({ variant: 'error', title, description }),
      info: (title, description) => showToast({ variant: 'info', title, description }),
    }),
    [showToast],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="true"
        className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-full max-w-sm flex-col gap-2.5 px-4 sm:px-0"
      >
        {toasts.map((toast) => {
          const styles = VARIANT_STYLES[toast.variant];
          return (
            <div
              key={toast.id}
              role="status"
              className={`pointer-events-auto flex items-start gap-3 rounded-xl border p-3.5 transition-all ${styles.container}`}
            >
              <div className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${styles.iconWrap}`}>
                <ToastIcon variant={toast.variant} />
              </div>
              <div className="min-w-0 flex-1">
                <p className={`text-sm font-semibold ${styles.title}`}>{toast.title}</p>
                {toast.description ? (
                  <p className={`mt-0.5 text-xs leading-relaxed ${styles.desc}`}>{toast.description}</p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => dismiss(toast.id)}
                aria-label="ปิดการแจ้งเตือน"
                className="rounded-lg p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return ctx;
}
