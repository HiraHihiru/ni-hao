import * as React from "react";
import { KeyRound, Loader2, ShieldAlert } from "lucide-react";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { BrandMark } from "@/components/ui/brand-mark";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

interface AuthGateProps {
  onAuthenticated: () => void;
}

export function AuthGate({ onAuthenticated }: AuthGateProps) {
  const [token, setToken] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [shakeKey, setShakeKey] = React.useState(0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token.trim()) {
      setError("请输入管理员访问口令。");
      setShakeKey((k) => k + 1);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.auth.login(token.trim());
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "身份验证失败");
      setShakeKey((k) => k + 1);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-4 py-8 text-primary">
      <div
        key={shakeKey}
        className={cn("w-full max-w-md", error && "animate-hud-shake")}
      >
        <div className="rounded-xl border border-default bg-surface p-6 shadow-[var(--shadow-card)] sm:p-7">
          <div className="flex items-center gap-3">
            <BrandMark size="md" />
            <div>
              <h1 className="text-base font-semibold text-primary">QQBot 控制台</h1>
              <p className="text-xs text-muted">请验证管理员口令以继续访问</p>
            </div>
          </div>

          <p className="mt-4 rounded-lg border border-default bg-subtle px-3.5 py-2.5 text-xs leading-relaxed text-secondary">
            输入管理员访问口令，解锁运行总览、知识库管理与 Dream 记忆审核功能。
          </p>

          <form onSubmit={handleSubmit} className="mt-5 space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="ops-token-input"
                className="block text-xs font-medium text-secondary"
              >
                管理员口令
              </label>
              <Input
                id="ops-token-input"
                type="password"
                autoFocus
                autoComplete="current-password"
                placeholder="请输入访问口令"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                disabled={submitting}
                className="h-10 font-mono"
              />
            </div>

            {error ? (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger-text"
              >
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            ) : null}

            <TactileButton
              type="submit"
              className="h-10 w-full"
              disabled={submitting}
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <KeyRound className="h-4 w-4" />
              )}
              {submitting ? "正在验证..." : "登录控制台"}
            </TactileButton>
          </form>
        </div>
      </div>
    </main>
  );
}
