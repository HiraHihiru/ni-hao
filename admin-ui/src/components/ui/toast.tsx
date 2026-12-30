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

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = React.useState<ToastMessage[]>([]);

  const pushToast = React.useCallback((msg: Omit<ToastMessage, "id">) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setItems((prev) => [...prev.slice(-3), { ...msg, id }]);
    window.setTimeout(() => {
      setItems((prev) => prev.filter((item) => item.id !== id));
    }, 4200);
  }, []);

  const dismiss = (id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  };

  return (
    <ToastContext.Provider value={{ pushToast }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed bottom-20 right-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 md:bottom-5"
      >
        {items.map((item) => {
          const style = TOAST_STYLES[item.tone];
          const Icon = style.icon;
          return (
            <div
              key={item.id}
              role={item.tone === "error" ? "alert" : "status"}
              className={cn(
                "pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-surface px-3.5 py-3 shadow-[var(--shadow-popover)]",
                style.box
              )}
            >
              <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", style.iconColor)} />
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
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          );
        })}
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
