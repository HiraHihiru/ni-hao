import * as React from "react";
import { KeyRound, ShieldAlert, Terminal } from "lucide-react";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { StatusBeacon } from "@/components/sasuga/status-beacon";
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
      setError("Access token is required.");
      setShakeKey((k) => k + 1);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.auth.login(token.trim());
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
      setShakeKey((k) => k + 1);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="hud-grid-bg relative flex min-h-screen items-center justify-center bg-[#07090f] p-4">
      <div className="hud-scanline pointer-events-none fixed inset-0" />
      <div
        key={shakeKey}
        className={cn("relative z-10 w-full max-w-md", error && "animate-hud-shake")}
      >
        <HudFrame
          tag="AUTH GATE"
          title="QQBOT // OPS TERMINAL"
          subtitle="Encrypted operator clearance required"
          status={error ? "offline" : "neutral"}
          rightSlot={<StatusBeacon label="LOCKED" tone={error ? "offline" : "warn"} icon={KeyRound} />}
        >
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="rounded border border-cyan-400/15 bg-[#07090f] p-3 font-mono text-[11px] text-slate-400">
              <div className="flex items-center gap-2 text-cyan-300">
                <Terminal className="h-3.5 w-3.5" />
                <span>SESSION VERIFICATION</span>
              </div>
              <p className="mt-1 leading-relaxed">
                Enter your operator admin token to unlock telemetry, knowledge base controls, and Dream queue review.
              </p>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="ops-token-input"
                className="block font-mono text-[11px] uppercase tracking-wider text-slate-300"
              >
                Operator Token
              </label>
              <Input
                id="ops-token-input"
                type="password"
                autoFocus
                autoComplete="current-password"
                placeholder="••••••••••••••••"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                disabled={submitting}
                className="h-10 font-mono"
              />
            </div>

            {error ? (
              <div className="flex items-center gap-2 rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                <ShieldAlert className="h-4 w-4 shrink-0 text-rose-400" />
                <span>{error}</span>
              </div>
            ) : null}

            <TactileButton
              type="submit"
              className="h-10 w-full"
              disabled={submitting}
            >
              <KeyRound className="h-4 w-4" />
              {submitting ? "Verifying Clearance..." : "Unlock Terminal"}
            </TactileButton>
          </form>
        </HudFrame>
      </div>
    </div>
  );
}
