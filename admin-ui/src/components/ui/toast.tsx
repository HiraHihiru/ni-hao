import * as React from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export type ToastTone = "info" | "success" | "warn" | "error";

export interface ToastMessage {
  id: string;
  title: string;
  detail?: string;
  tone: ToastTone;
}

interface ToastContextValue {
  pushToast: (msg: Omit<ToastMessage, "id">) => void;
}

const ToastContext = React.createContext<ToastContextValue | null>(null);

const TOAST_STYLES: Record<ToastTone, { icon: typeof Info; box: string; iconColor: string }> = {
  success: { icon: CheckCircle2, box: "border-success-border", iconColor: "text-success-dot" },
  warn: { icon: AlertTriangle, box: "border-warn-border", iconColor: "text-warn-dot" },
  error: { icon: XCircle, box: "border-danger-border", iconColor: "text-danger-dot" },
  info: { icon: Info, box: "border-info-border", iconColor: "text-info-dot" },
};

const DEFAULT_AUTO_DISMISS_MS = 4200;

interface ToastTimerState {
  timerId: number | null;
  remainingMs: number;
  startedAt: number | null;
  pausedByHover: boolean;
  pausedByFocus: boolean;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = React.useState<ToastMessage[]>([]);
  const timersRef = React.useRef<Map<string, ToastTimerState>>(new Map());

  const clearTimer = React.useCallback((id: string) => {
    const entry = timersRef.current.get(id);
    if (!entry) return;
    if (entry.timerId !== null) {
      window.clearTimeout(entry.timerId);
    }
    timersRef.current.delete(id);
  }, []);

  const dismiss = React.useCallback(
    (id: string) => {
      clearTimer(id);
      setItems((prev) => prev.filter((item) => item.id !== id));
    },
    [clearTimer]
  );

  const scheduleTimer = React.useCallback(
    (id: string, entry: ToastTimerState) => {
      if (entry.timerId !== null) {
        window.clearTimeout(entry.timerId);
        entry.timerId = null;
      }
      if (entry.remainingMs <= 0) {
        dismiss(id);
        return;
      }
      entry.startedAt = Date.now();
      entry.timerId = window.setTimeout(() => {
        dismiss(id);
      }, entry.remainingMs);
    },
    [dismiss]
  );

  const pauseTimer = React.useCallback((id: string, reason: "hover" | "focus") => {
    const entry = timersRef.current.get(id);
    if (!entry) return;
    if (reason === "hover") {
      entry.pausedByHover = true;
    } else {
      entry.pausedByFocus = true;
    }
    if (entry.timerId !== null) {
      window.clearTimeout(entry.timerId);
      entry.timerId = null;
      if (entry.startedAt !== null) {
        const elapsed = Date.now() - entry.startedAt;
        entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
        entry.startedAt = null;
      }
    }
  }, []);

  const resumeTimer = React.useCallback(
    (id: string, reason: "hover" | "focus") => {
      const entry = timersRef.current.get(id);
      if (!entry) return;
      if (reason === "hover") {
        entry.pausedByHover = false;
      } else {
        entry.pausedByFocus = false;
      }
      if (!entry.pausedByHover && !entry.pausedByFocus && entry.timerId === null) {
        scheduleTimer(id, entry);
      }
    },
    [scheduleTimer]
  );

  const pushToast = React.useCallback(
    (msg: Omit<ToastMessage, "id">) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setItems((prev) => {
        const next = [...prev.slice(-3), { ...msg, id }];
        const activeIds = new Set(next.map((item) => item.id));
        for (const existingId of Array.from(timersRef.current.keys())) {
          if (!activeIds.has(existingId)) {
            clearTimer(existingId);
          }
        }
        return next;
      });

      if (msg.tone !== "error") {
        const entry: ToastTimerState = {
          timerId: null,
          remainingMs: DEFAULT_AUTO_DISMISS_MS,
          startedAt: null,
          pausedByHover: false,
          pausedByFocus: false,
        };
        timersRef.current.set(id, entry);
        scheduleTimer(id, entry);
      }
    },
    [clearTimer, scheduleTimer]
  );

  React.useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const entry of timers.values()) {
        if (entry.timerId !== null) {
          window.clearTimeout(entry.timerId);
        }
      }
      timers.clear();
    };
  }, []);

  const errorItems = items.filter((item) => item.tone === "error");
  const politeItems = items.filter((item) => item.tone !== "error");

  const renderToast = (item: ToastMessage) => {
    const style = TOAST_STYLES[item.tone];
    const Icon = style.icon;
    const isError = item.tone === "error";

    return (
      <div
        key={item.id}
        role={isError ? "alert" : "status"}
        onMouseEnter={isError ? undefined : () => pauseTimer(item.id, "hover")}
        onMouseLeave={isError ? undefined : () => resumeTimer(item.id, "hover")}
        onFocus={isError ? undefined : () => pauseTimer(item.id, "focus")}
        onBlur={
          isError
            ? undefined
            : (e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  resumeTimer(item.id, "focus");
                }
              }
        }
        className={cn(
          "pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-surface px-3.5 py-3 shadow-[var(--shadow-popover)]",
          style.box
        )}
      >
        <Icon aria-hidden="true" className={cn("mt-0.5 h-4 w-4 shrink-0", style.iconColor)} />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-primary">{item.title}</div>
          {item.detail ? (
            <div className="mt-0.5 break-words text-xs text-secondary">{item.detail}</div>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => dismiss(item.id)}
          className="shrink-0 rounded-md text-muted hover:text-primary"
          aria-label="关闭通知"
        >
          <X aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  };

  return (
    <ToastContext.Provider value={{ pushToast }}>
      {children}
      <div className="pointer-events-none fixed bottom-20 right-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 md:bottom-5">
        <div aria-live="assertive" aria-atomic="true" className="flex flex-col gap-2">
          {errorItems.map(renderToast)}
        </div>
        <div aria-live="polite" aria-atomic="true" className="flex flex-col gap-2">
          {politeItems.map(renderToast)}
        </div>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = React.useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast must be used within ToastProvider");
  }
  return ctx;
}

export function useOptionalToast(): ToastContextValue | null {
  return React.useContext(ToastContext);
}
