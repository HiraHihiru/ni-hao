import * as React from "react";
import {
  Activity,
  BookOpen,
  Lock,
  LogOut,
  RefreshCw,
  Settings,
  Shield,
  Sparkles,
  Stethoscope,
  Zap,
  ZapOff,
} from "lucide-react";
import type { AuthSessionData, MetaData } from "@/types/api";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ToastProvider, useToast } from "@/components/ui/toast";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { AuthGate } from "@/views/AuthGate";
import { OpsHudView } from "@/views/OpsHudView";
import { KnowledgeBaseView } from "@/views/KnowledgeBaseView";
import { DreamQueueView } from "@/views/DreamQueueView";
import { DiagnosticsView } from "@/views/DiagnosticsView";
import { SetupWizardView } from "@/views/SetupWizardView";
import { SettingsView } from "@/views/SettingsView";

type NavSection = "ops" | "kb" | "dream" | "diag" | "settings";

const NAV_ITEMS: Array<{ id: NavSection; label: string; shortLabel: string; icon: typeof Activity }> = [
  { id: "ops", label: "Ops HUD", shortLabel: "Ops", icon: Activity },
  { id: "kb", label: "Knowledge Base", shortLabel: "KB", icon: BookOpen },
  { id: "dream", label: "Dream Queue", shortLabel: "Dream", icon: Sparkles },
  { id: "diag", label: "Diagnostics & Trace", shortLabel: "Trace", icon: Stethoscope },
  { id: "settings", label: "Settings / 设置", shortLabel: "设置", icon: Settings },
];

const FX_STORAGE_KEY = "qqbot_hud_fx";

function AdminShell() {
  const { pushToast } = useToast();
  const [session, setSession] = React.useState<AuthSessionData | null>(null);
  const [booting, setBooting] = React.useState(true);
  const [meta, setMeta] = React.useState<MetaData | null>(null);
  const [activeGroup, setActiveGroup] = React.useState<string>("");
  const [section, setSection] = React.useState<NavSection>("ops");
  const [refreshTick, setRefreshTick] = React.useState(0);
  const [fxEnabled, setFxEnabled] = React.useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem(FX_STORAGE_KEY);
      return saved === null ? true : saved === "1";
    } catch {
      return true;
    }
  });

  const toggleFx = () => {
    setFxEnabled((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(FX_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const loadBootstrap = React.useCallback(async (preferredGroup?: string) => {
    try {
      const sess = await api.auth.session();
      setSession(sess);
      if (sess.authRequired && !sess.authenticated) {
        return;
      }
      const m = await api.meta.get(preferredGroup);
      setMeta(m);
      setActiveGroup(m.group);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Terminal bootstrap failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setBooting(false);
    }
  }, [pushToast]);

  React.useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  const handleGroupChange = async (nextGroup: string) => {
    setActiveGroup(nextGroup);
    try {
      const m = await api.meta.get(nextGroup);
      setMeta(m);
      setRefreshTick((t) => t + 1);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Group switch failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    }
  };

  const handleLogout = async () => {
    try {
      await api.auth.logout();
      setSession((prev) => (prev ? { ...prev, authenticated: false } : prev));
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Logout failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    }
  };

  if (booting) {
    return (
      <div className="hud-grid-bg flex min-h-screen items-center justify-center bg-[#07090f] font-mono text-xs text-cyan-300">
        INITIALIZING QQBOT // OPS TERMINAL...
      </div>
    );
  }

  if (session?.authRequired && !session.authenticated) {
    return (
      <AuthGate
        onAuthenticated={() => {
          setBooting(true);
          void loadBootstrap();
        }}
      />
    );
  }

  if (meta?.setupRequired) {
    return (
      <SetupWizardView
        meta={meta}
        onComplete={async () => {
          await loadBootstrap();
          setSection("ops");
        }}
      />
    );
  }

  const groups = meta?.groups ?? (activeGroup ? [activeGroup] : []);
  const aliases = meta?.groupAliases ?? {};
  const aliasByGroupId: Record<string, string> = {};
  for (const [aliasName, gid] of Object.entries(aliases)) {
    if (gid && !aliasByGroupId[gid]) {
      aliasByGroupId[gid] = aliasName;
    }
  }

  return (
    <div
      className={cn(
        "hud-grid-bg min-h-screen bg-[#07090f] text-slate-100",
        fxEnabled ? "fx-enabled" : "fx-calm"
      )}
    >
      {/* Desktop Left HUD Rail */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-cyan-400/20 bg-[#0d111a]/95 md:flex">
        <div className="flex h-14 items-center gap-2.5 border-b border-cyan-400/18 px-4">
          <div className="flex h-7 w-7 items-center justify-center rounded border border-cyan-400/45 bg-cyan-500/15 text-cyan-300">
            <Shield className="h-4 w-4" />
          </div>
          <div>
            <div className="font-mono text-xs font-bold tracking-wider text-cyan-200">
              QQBOT // HUD
            </div>
            <div className="font-mono text-[10px] text-slate-400">OPS TERMINAL</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Primary HUD Navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-md border px-3 py-2.5 text-left font-mono text-xs transition-colors cursor-pointer",
                  active
                    ? "border-cyan-400/45 bg-cyan-500/15 text-cyan-200 shadow-[0_0_16px_rgba(34,211,238,0.1)]"
                    : "border-transparent text-slate-400 hover:border-cyan-400/20 hover:bg-[#131926] hover:text-slate-200"
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-cyan-400/15 p-3 font-mono text-[10px] text-slate-500">
          GROUP: <span className="text-cyan-300">{activeGroup || "—"}</span>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-h-screen flex-col pb-20 md:pb-0 md:pl-60">
        {/* Sticky Top Bar */}
        <header className="sticky top-0 z-20 flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-cyan-400/20 bg-[#0d111a]/90 px-4 py-2 backdrop-blur-md">
          <div className="flex min-w-0 items-center gap-2">
            <span className="font-mono text-xs font-bold tracking-wider text-cyan-200 md:hidden">
              QQBOT
            </span>
            {groups.length > 0 ? (
              <div className="w-48 sm:w-64">
                <Select value={activeGroup} onValueChange={(v) => void handleGroupChange(v)}>
                  <SelectTrigger className="h-8 font-mono text-xs">
                    <SelectValue placeholder="Select group" />
                  </SelectTrigger>
                  <SelectContent>
                    {groups.map((gid) => (
                      <SelectItem key={gid} value={gid}>
                        {aliasByGroupId[gid] ? `${aliasByGroupId[gid]} (${gid})` : gid}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            {meta?.readonly ? (
              <Badge variant="amber">
                <Lock className="h-3 w-3" />
                READ-ONLY
              </Badge>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <TactileButton
              size="sm"
              variant="outline"
              onClick={() => setRefreshTick((t) => t + 1)}
              aria-label="Refresh telemetry"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Refresh</span>
            </TactileButton>

            <TactileButton
              size="sm"
              variant={fxEnabled ? "default" : "outline"}
              onClick={toggleFx}
              aria-label="Toggle HUD visual effects"
            >
              {fxEnabled ? <Zap className="h-3.5 w-3.5" /> : <ZapOff className="h-3.5 w-3.5" />}
              <span className="font-mono">{fxEnabled ? "FX ON" : "CALM"}</span>
            </TactileButton>

            {session?.authRequired ? (
              <TactileButton
                size="sm"
                variant="destructive"
                onClick={() => void handleLogout()}
                aria-label="Logout"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Logout</span>
              </TactileButton>
            ) : null}
          </div>
        </header>

        <main className="mx-auto w-full min-w-0 max-w-7xl flex-1 p-4">
          {section === "ops" && (
            <OpsHudView
              group={activeGroup}
              meta={meta}
              refreshTick={refreshTick}
              onNavigateSettings={() => setSection("settings")}
            />
          )}
          {section === "kb" && (
            <KnowledgeBaseView group={activeGroup} meta={meta} refreshTick={refreshTick} />
          )}
          {section === "dream" && (
            <DreamQueueView group={activeGroup} meta={meta} refreshTick={refreshTick} />
          )}
          {section === "diag" && (
            <DiagnosticsView group={activeGroup} meta={meta} refreshTick={refreshTick} />
          )}
          {section === "settings" && (
            <SettingsView
              meta={meta}
              refreshTick={refreshTick}
              onReloadBootstrap={() => loadBootstrap(activeGroup)}
            />
          )}
        </main>
      </div>

      {/* Mobile Bottom 5-Tab Tactical Dock (>= 44px touch targets) */}
      <nav
        aria-label="Mobile HUD Navigation"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-cyan-400/25 bg-[#0d111a]/95 backdrop-blur-md md:hidden"
      >
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={cn(
                "flex min-h-[52px] min-w-0 flex-col items-center justify-center gap-1 px-0.5 py-1.5 font-mono text-[10px] transition-colors",
                active ? "bg-cyan-500/15 text-cyan-200" : "text-slate-400"
              )}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="max-w-full truncate">{item.shortLabel}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AdminShell />
    </ToastProvider>
  );
}
