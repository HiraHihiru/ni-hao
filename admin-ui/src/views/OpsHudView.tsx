import * as React from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  Cpu,
  Database,
  ExternalLink,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Server,
  Settings,
  Settings2,
  Square,
  Zap,
} from "lucide-react";
import type {
  LifecycleAction,
  MetaData,
  OpsBackupData,
  OpsHealthData,
  OpsServiceObservation,
  QqOnlineStatusData,
} from "@/types/api";
import { api } from "@/lib/api";
import { cn, formatDurationMs, formatRelativeTime } from "@/lib/utils";
import { HudFrame, type HudStatus } from "@/components/sasuga/hud-frame";
import { ChippingGauge } from "@/components/sasuga/chipping-gauge";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { StatusBeacon } from "@/components/sasuga/status-beacon";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";

interface OpsHudViewProps {
  group: string;
  meta: MetaData | null;
  refreshTick: number;
  onNavigateSettings?: () => void;
}

const ONEBOT_WEBUI_STORAGE_KEY = "qqbot_admin_onebot_webui_url";

function sanitizeHttpUrl(raw: string | undefined | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function groupServiceObservations(observations: OpsServiceObservation[] | undefined) {
  const grouped = new Map<string, OpsServiceObservation[]>();
  for (const obs of observations ?? []) {
    const list = grouped.get(obs.service) ?? [];
    list.push(obs);
    grouped.set(obs.service, list);
  }
  return Array.from(grouped.entries()).map(([service, checks]) => {
    const hasFailure = checks.some(
      (c) => !c.informational && c.status !== "present" && c.status !== "reachable"
    );
    return { service, checks, ok: !hasFailure };
  });
}

function observationTone(obs: OpsServiceObservation): "emerald" | "amber" | "crimson" | "neutral" {
  if (obs.status === "present" || obs.status === "reachable") return "emerald";
  if (obs.informational) return "neutral";
  if (obs.status === "unknown" || obs.status === "not-configured") return "amber";
  return "crimson";
}

function qqStateLabel(qq: QqOnlineStatusData | null, probing: boolean): string {
  if (probing && !qq) return "PROBING";
  if (!qq || qq.state === "not-configured") return "NOT CONFIGURED";
  if (qq.state === "online") return "QQ ONLINE";
  if (qq.state === "offline") return "QQ OFFLINE";
  if (qq.state === "auth-failed") return "AUTH FAILED";
  if (qq.state === "timeout") return "TIMEOUT";
  if (qq.state === "unreachable") return "UNREACHABLE";
  return "ERROR";
}

function qqBadgeVariant(
  qq: QqOnlineStatusData | null
): "emerald" | "crimson" | "amber" | "neutral" {
  if (!qq || qq.state === "not-configured") return "neutral";
  if (qq.state === "online") return "emerald";
  if (qq.state === "auth-failed" || qq.state === "timeout") return "amber";
  return "crimson";
}

export function OpsHudView({ group, meta, refreshTick, onNavigateSettings }: OpsHudViewProps) {
  const { pushToast } = useToast();
  const [health, setHealth] = React.useState<OpsHealthData | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [pendingAction, setPendingAction] = React.useState<LifecycleAction | null>(null);
  const [actionBusy, setActionBusy] = React.useState<string | null>(null);
  const [lastBackup, setLastBackup] = React.useState<OpsBackupData | null>(null);

  const [qqStatus, setQqStatus] = React.useState<QqOnlineStatusData | null>(null);
  const [qqProbing, setQqProbing] = React.useState(false);

  const [localOnebotUrl, setLocalOnebotUrl] = React.useState<string | null>(() => {
    try {
      return sanitizeHttpUrl(window.localStorage.getItem(ONEBOT_WEBUI_STORAGE_KEY));
    } catch {
      return null;
    }
  });
  const [onebotDialogOpen, setOnebotDialogOpen] = React.useState(false);
  const [onebotDraftUrl, setOnebotDraftUrl] = React.useState("");
  const [onebotUrlError, setOnebotUrlError] = React.useState<string | null>(null);

  const serverOnebotUrl = sanitizeHttpUrl(meta?.links?.onebotWebuiUrl);
  const effectiveOnebotUrl = serverOnebotUrl ?? localOnebotUrl;
  const qqStatusEnabled = Boolean(meta?.capabilities?.qqStatus);
  const onebotEnabled =
    meta?.onebotEnabled ?? Boolean(meta?.capabilities?.lifecycle || meta?.capabilities?.qqStatus);

  const loadHealth = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.ops.health(group);
      setHealth(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load health telemetry");
    } finally {
      setLoading(false);
    }
  }, [group]);

  const loadQqStatus = React.useCallback(async (options?: { manual?: boolean }) => {
    setQqProbing(true);
    try {
      const data = await api.ops.qqStatus();
      setQqStatus(data);
      if (options?.manual === true) {
        if (data.state === "online") {
          pushToast({
            tone: "success",
            title: "QQ 在线检测：在线且健康",
            detail: "检测时间 " + new Date(data.checkedAt).toLocaleTimeString(),
          });
        } else if (data.state === "not-configured") {
          pushToast({
            tone: "warn",
            title: "QQ 在线检测：未配置 OneBot",
            detail: "请前往「设置 -> OneBot 与群聊」填写 WebSocket 地址",
          });
        } else if (data.state === "auth-failed" || data.state === "timeout") {
          pushToast({
            tone: "warn",
            title: "QQ 在线检测：" + qqStateLabel(data, false),
            detail: data.reason || data.state,
          });
        } else {
          pushToast({
            tone: "error",
            title: "QQ 在线检测：" + qqStateLabel(data, false),
            detail: data.reason || data.state,
          });
        }
      }
    } catch (err) {
      pushToast({
        tone: "error",
        title: "QQ 在线检测失败",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setQqProbing(false);
    }
  }, [pushToast]);

  React.useEffect(() => {
    void loadHealth();
  }, [loadHealth, refreshTick]);

  React.useEffect(() => {
    if (qqStatusEnabled) {
      void loadQqStatus();
    } else {
      setQqStatus(null);
    }
  }, [qqStatusEnabled, loadQqStatus, refreshTick]);

  const openOnebotConfig = () => {
    setOnebotDraftUrl(localOnebotUrl ?? serverOnebotUrl ?? "http://127.0.0.1:6099/webui");
    setOnebotUrlError(null);
    setOnebotDialogOpen(true);
  };

  const saveOnebotUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = onebotDraftUrl.trim();
    if (!trimmed) {
      try {
        window.localStorage.removeItem(ONEBOT_WEBUI_STORAGE_KEY);
      } catch {
        // ignore storage errors
      }
      setLocalOnebotUrl(null);
      setOnebotDialogOpen(false);
      pushToast({ tone: "info", title: "已清除本地协议端 WebUI 地址" });
      return;
    }
    const valid = sanitizeHttpUrl(trimmed);
    if (!valid) {
      setOnebotUrlError("请输入有效的 http:// 或 https:// 地址（不可包含账号密码）");
      return;
    }
    try {
      window.localStorage.setItem(ONEBOT_WEBUI_STORAGE_KEY, valid);
    } catch {
      // ignore storage errors
    }
    setLocalOnebotUrl(valid);
    setOnebotDialogOpen(false);
    pushToast({ tone: "success", title: "已保存协议端 WebUI 快捷地址", detail: valid });
  };

  const openOnebotWebUi = () => {
    if (!effectiveOnebotUrl) {
      openOnebotConfig();
      return;
    }
    window.open(effectiveOnebotUrl, "_blank", "noopener,noreferrer");
  };

  const executeLifecycle = async (action: LifecycleAction) => {
    setActionBusy(action);
    try {
      const res = await api.ops.lifecycle(action);
      pushToast({
        tone: "success",
        title: `Lifecycle: ${action.toUpperCase()}`,
        detail: typeof res.message === "string" ? res.message : "Command completed.",
      });
      await loadHealth();
      if (qqStatusEnabled) {
        await loadQqStatus();
      }
    } catch (err) {
      pushToast({
        tone: "error",
        title: `Lifecycle ${action} failed`,
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setActionBusy(null);
      setPendingAction(null);
    }
  };

  const handleLifecycleClick = (action: LifecycleAction) => {
    if (action === "start") {
      void executeLifecycle("start");
    } else {
      setPendingAction(action);
    }
  };

  const handleBackup = async () => {
    setActionBusy("backup");
    try {
      const res = await api.ops.backup(group);
      setLastBackup(res);
      pushToast({
        tone: "success",
        title: "Backup Snapshot Created",
        detail: `${res.filename} (${res.integrity})`,
      });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Backup failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setActionBusy(null);
    }
  };

  const readonly = Boolean(health?.readonly ?? meta?.readonly);
  const canLifecycle = Boolean(meta?.capabilities?.lifecycle) && !readonly;
  const canBackup = Boolean(meta?.capabilities?.backup) && !readonly;

  const rt = health?.runtime;
  const rtStatus = rt?.runtimeStatus || "unknown";
  const isOnline =
    rtStatus === "observed-live" ||
    rtStatus === "online" ||
    rtStatus === "running" ||
    rtStatus === "healthy";
  const isWarn =
    rtStatus === "stale" ||
    rtStatus === "unavailable" ||
    rtStatus === "degraded" ||
    rtStatus === "starting";
  const hudStatus: HudStatus = isOnline ? "online" : isWarn ? "warn" : rt ? "offline" : "neutral";

  const hbMs = rt?.heartbeatAgeMs ?? null;
  const hbVitality =
    hbMs === null ? 0 : hbMs <= 15_000 ? 100 : hbMs <= 45_000 ? 68 : hbMs <= 120_000 ? 35 : 10;

  const db = health?.database;
  const dbOk = db?.exists && (db.integrity === "ok" || db.integrity === "healthy");
  const dbScore = !db ? 0 : !db.exists ? 0 : dbOk ? 100 : 40;

  const groupedServices = React.useMemo(
    () => groupServiceObservations(health?.services?.observations),
    [health?.services?.observations]
  );

  // Determine alert banner state
  const qqAlert =
    onebotEnabled && qqStatus && qqStatus.state !== "online" && qqStatus.state !== "not-configured"
      ? {
          severity: qqStatus.state === "offline" || qqStatus.state === "unreachable" ? "crimson" : "amber",
          title:
            qqStatus.state === "offline"
              ? "QQ 账号已掉线 — 请打开协议端 WebUI 重新扫码登录"
              : qqStatus.state === "unreachable"
                ? "OneBot 协议端未连接 — 请检查协议端服务是否已启动"
                : qqStatus.state === "auth-failed"
                  ? "OneBot 鉴权失败 (401/403) — 请核对 OneBot Token"
                  : "QQ 在线状态探测超时或异常",
          detail: qqStatus.reason ?? `状态: ${qqStatus.state}`,
        }
      : null;

  const runtimeAlert =
    onebotEnabled &&
    !qqAlert &&
    rt &&
    (rt.connection === "disconnected" || rtStatus === "not-running" || rtStatus === "stale")
      ? {
          severity: rtStatus === "stale" ? "amber" : "crimson",
          title:
            rt.connection === "disconnected"
              ? "OneBot 协议端未连接 — Bot 当前无法收发 QQ 消息"
              : rtStatus === "stale"
                ? "Bot 进程心跳过期 — 请检查进程或重启"
                : "Bot 守护进程未运行",
          detail: `runtimeStatus=${rtStatus}, connection=${rt.connection}`,
        }
      : null;

  const preflightAlert =
    onebotEnabled &&
    !qqAlert &&
    !runtimeAlert &&
    health?.services?.configured !== false &&
    health?.services?.ready === false
      ? {
          severity: "amber",
          title: "外部服务预检未就绪 — 请检查协议端 / 依赖服务路径与端口",
          detail: "至少一项 required 服务检查未通过",
        }
      : null;

  const activeAlert = qqAlert ?? runtimeAlert ?? preflightAlert;

  return (
    <div className="space-y-4">
      {error ? (
        <div className="rounded-md border border-rose-500/45 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      ) : null}

      {!onebotEnabled && meta ? (
        <div className="flex flex-col gap-3 rounded-md border border-cyan-400/30 bg-cyan-500/8 px-4 py-3 text-slate-100 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <Radio className="mt-0.5 h-5 w-5 shrink-0 text-cyan-400" />
            <div className="min-w-0">
              <div className="text-sm font-semibold tracking-tight text-cyan-100">
                当前处于本地知识库模式（未接入 OneBot 协议端）
              </div>
              <div className="mt-0.5 text-xs text-slate-400">
                可直接使用知识库管理、文档导入与 Dream 审核；如需接入 QQ 群聊，可随时前往设置启用 OneBot v11。
              </div>
            </div>
          </div>
          {onNavigateSettings ? (
            <TactileButton
              size="sm"
              variant="outline"
              className="shrink-0"
              onClick={onNavigateSettings}
            >
              <Settings className="h-3.5 w-3.5" />
              前往设置接入 OneBot
            </TactileButton>
          ) : null}
        </div>
      ) : null}

      {activeAlert ? (
        <div
          role="alert"
          className={cn(
            "flex flex-col gap-3 rounded-md border px-4 py-3 sm:flex-row sm:items-center sm:justify-between",
            activeAlert.severity === "crimson"
              ? "border-rose-500/60 bg-rose-500/12 text-rose-100 shadow-[0_0_24px_rgba(244,63,94,0.18)]"
              : "border-amber-400/55 bg-amber-500/12 text-amber-100 shadow-[0_0_20px_rgba(251,191,36,0.14)]"
          )}
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              className={cn(
                "mt-0.5 h-5 w-5 shrink-0",
                activeAlert.severity === "crimson" ? "text-rose-400" : "text-amber-400"
              )}
            />
            <div className="min-w-0">
              <div className="text-sm font-semibold tracking-tight">{activeAlert.title}</div>
              <div className="mt-0.5 font-mono text-[11px] opacity-85">{activeAlert.detail}</div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {qqStatusEnabled ? (
              <TactileButton
                size="sm"
                variant="outline"
                disabled={qqProbing}
                onClick={() => void loadQqStatus({ manual: true })}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", qqProbing && "animate-spin")} />
                {qqProbing ? "检测中..." : "重新检测"}
              </TactileButton>
            ) : null}
            <TactileButton
              size="sm"
              variant={activeAlert.severity === "crimson" ? "destructive" : "amber"}
              onClick={openOnebotWebUi}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {effectiveOnebotUrl ? "打开协议端 WebUI" : "配置协议端 WebUI"}
            </TactileButton>
          </div>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-3">
        {/* Runtime & QQ Online Telemetry */}
        <HudFrame
          tag="RUNTIME"
          title="Bot Process & QQ Session"
          subtitle={rt?.runtime?.instanceId ? `Instance ${rt.runtime.instanceId}` : "Live daemon telemetry"}
          status={qqStatus?.state === "offline" || qqStatus?.state === "unreachable" ? "offline" : hudStatus}
          className="lg:col-span-2"
          rightSlot={
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={qqBadgeVariant(qqStatus)}>
                <Radio className="h-3 w-3" />
                {qqStateLabel(qqStatus, qqProbing)}
              </Badge>
              <StatusBeacon
                label={loading && !health ? "POLLING" : rtStatus.toUpperCase()}
                tone={isOnline ? "online" : isWarn ? "warn" : "offline"}
                icon={Activity}
              />
            </div>
          }
        >
          <div className="space-y-4">
            <ChippingGauge
              label="Heartbeat Vitality"
              value={hbVitality}
              readout={hbMs !== null ? `${formatDurationMs(hbMs)} ago` : "NO SIGNAL"}
              tone={hbVitality >= 70 ? "emerald" : hbVitality >= 35 ? "amber" : "crimson"}
            />

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="font-mono text-[10px] uppercase text-slate-400">Process</div>
                <div className="mt-1 font-mono text-xs font-semibold text-slate-100">
                  {rt?.process ?? "—"}
                </div>
              </div>
              <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="font-mono text-[10px] uppercase text-slate-400">PID</div>
                <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-cyan-300">
                  {rt?.runtime?.pid ?? "—"}
                </div>
              </div>
              <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="font-mono text-[10px] uppercase text-slate-400">OneBot</div>
                <div className="mt-1 font-mono text-xs font-semibold text-slate-100">
                  {rt?.connection ?? "—"}
                </div>
              </div>
              <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="font-mono text-[10px] uppercase text-slate-400">QQ Login</div>
                <div
                  className={cn(
                    "mt-1 font-mono text-xs font-semibold",
                    qqStatus?.state === "online"
                      ? "text-emerald-300"
                      : qqStatus && qqStatus.state !== "not-configured"
                        ? "text-rose-300"
                        : "text-slate-400"
                  )}
                >
                  {qqStatus?.configured
                    ? qqStatus.online === true && qqStatus.good === true
                      ? "online & good"
                      : qqStatus.state
                    : "未配置探针"}
                </div>
                {qqStatus?.checkedAt ? (
                  <div className="mt-1 font-mono text-[10px] tabular-nums text-slate-500">
                    上次检测 {new Date(qqStatus.checkedAt).toLocaleTimeString([], { hour12: false })} ({formatRelativeTime(qqStatus.checkedAt)})
                  </div>
                ) : null}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 rounded border border-cyan-400/12 bg-[#131926]/70 px-3 py-2 text-[11px] font-mono">
              <Cpu className="h-3.5 w-3.5 text-cyan-400" />
              <span className="text-slate-400">Model:</span>
              <span className="text-cyan-200">
                {rt?.runtime?.provider ? `${rt.runtime.provider}/` : ""}
                {rt?.runtime?.model ?? "—"}
              </span>
              <span className="text-slate-600">|</span>
              <span className="text-slate-400">Started:</span>
              <span className="tabular-nums text-slate-200">
                {formatRelativeTime(rt?.runtime?.startedAt)}
              </span>
              <span className="text-slate-600">|</span>
              <span className="text-slate-400">Rev:</span>
              <span className="tabular-nums text-slate-200">
                {rt?.runtime?.gitRevision ? rt.runtime.gitRevision.slice(0, 8) : "—"}
              </span>
              {rt?.runtime?.gitDirty ? <Badge variant="amber">DIRTY</Badge> : null}
            </div>

            {/* Lifecycle & Quick Controls */}
            <div className="flex flex-wrap items-center gap-2 border-t border-cyan-400/12 pt-3">
              <TactileButton
                size="sm"
                variant="emerald"
                disabled={!canLifecycle || actionBusy !== null}
                onClick={() => handleLifecycleClick("start")}
              >
                <Play className="h-3.5 w-3.5" />
                Start
              </TactileButton>
              <TactileButton
                size="sm"
                variant="amber"
                disabled={!canLifecycle || actionBusy !== null}
                onClick={() => handleLifecycleClick("restart")}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Restart
              </TactileButton>
              <TactileButton
                size="sm"
                variant="destructive"
                disabled={!canLifecycle || actionBusy !== null}
                onClick={() => handleLifecycleClick("stop")}
              >
                <Square className="h-3.5 w-3.5" />
                Stop
              </TactileButton>
              <TactileButton
                size="sm"
                variant="violet"
                disabled={!canLifecycle || actionBusy !== null}
                onClick={() => handleLifecycleClick("check-model")}
              >
                <Zap className="h-3.5 w-3.5" />
                Check Model
              </TactileButton>
              <TactileButton
                size="sm"
                variant="outline"
                disabled={qqProbing}
                onClick={() => void loadQqStatus({ manual: true })}
              >
                <Radio className={cn("h-3.5 w-3.5", qqProbing && "animate-pulse")} />
                {qqProbing ? "检测中..." : "检测 QQ 在线"}
              </TactileButton>
              {!meta?.capabilities?.lifecycle ? (
                <span className="font-mono text-[10px] text-slate-500">
                  Lifecycle disabled by server capability
                </span>
              ) : readonly ? (
                <span className="font-mono text-[10px] text-amber-400/80">
                  Read-only mode active
                </span>
              ) : null}
            </div>
          </div>
        </HudFrame>

        {/* Database & Backup */}
        <HudFrame
          tag="STORAGE"
          title="SQLite & Inventory"
          subtitle={`Group ${group}`}
          status={dbOk ? "online" : db ? "warn" : "neutral"}
          rightSlot={<Database className="h-4 w-4 text-cyan-400" />}
        >
          <div className="space-y-4">
            <ChippingGauge
              label="Database Integrity"
              value={dbScore}
              readout={db?.integrity?.toUpperCase() ?? "UNKNOWN"}
              tone={dbOk ? "emerald" : "amber"}
              segments={8}
            />

            <div className="grid grid-cols-2 gap-2.5">
              <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="font-mono text-[10px] uppercase text-slate-400">Sources</div>
                <div className="mt-1 font-mono text-base font-bold tabular-nums text-cyan-300">
                  {db?.sources ?? "—"}
                </div>
              </div>
              <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="font-mono text-[10px] uppercase text-slate-400">Chunks</div>
                <div className="mt-1 font-mono text-base font-bold tabular-nums text-emerald-300">
                  {db?.chunks ?? "—"}
                </div>
              </div>
              <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="font-mono text-[10px] uppercase text-slate-400">Messages</div>
                <div className="mt-1 font-mono text-base font-bold tabular-nums text-slate-100">
                  {db?.messages ?? "—"}
                </div>
              </div>
              <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="font-mono text-[10px] uppercase text-slate-400">Sent / Err</div>
                <div className="mt-1 font-mono text-sm font-bold tabular-nums text-slate-100">
                  {db?.states
                    ? `${db.states.sent ?? 0} / ${(db.states.failed ?? 0) + (db.states.uncertain ?? 0)}`
                    : "—"}
                </div>
              </div>
            </div>

            {db?.reason ? (
              <p className="rounded border border-amber-400/30 bg-amber-500/10 p-2 font-mono text-[11px] text-amber-200">
                {db.reason}
              </p>
            ) : null}

            <div className="border-t border-cyan-400/12 pt-3">
              <TactileButton
                size="sm"
                className="w-full"
                disabled={!canBackup || actionBusy !== null}
                onClick={handleBackup}
              >
                <Archive className="h-3.5 w-3.5" />
                {actionBusy === "backup" ? "Snapshotting..." : "Create DB Backup"}
              </TactileButton>
              {lastBackup ? (
                <div className="mt-2 rounded border border-emerald-400/25 bg-emerald-500/5 p-2 font-mono text-[10px] text-emerald-200">
                  <div className="truncate font-semibold">{lastBackup.filename}</div>
                  <div className="mt-0.5 tabular-nums text-slate-300">
                    {lastBackup.kind} · {lastBackup.sources} src · {lastBackup.chunks} chunks
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </HudFrame>
      </div>

      {/* Services Mesh & OneBot WebUI Quick Launch */}
      <HudFrame
        tag="SERVICES"
        title="Sidecar & OneBot Matrix"
        subtitle={
          health?.services?.configured === false
            ? "未传入 --inventory 静态清单"
            : "静态路径与本机 TCP 端口预检（非 QQ 登录态）"
        }
        status={
          health?.services?.configured === false
            ? "neutral"
            : health?.services?.ready
              ? "online"
              : "warn"
        }
        rightSlot={
          <div className="flex flex-wrap items-center gap-2">
            {effectiveOnebotUrl ? (
              <TactileButton size="sm" variant="outline" onClick={openOnebotWebUi}>
                <ExternalLink className="h-3.5 w-3.5" />
                打开协议端 WebUI
              </TactileButton>
            ) : null}
            <TactileButton
              size="sm"
              variant="ghost"
              onClick={openOnebotConfig}
              title="设置协议端 WebUI 快捷地址"
            >
              <Settings2 className="h-3.5 w-3.5" />
              {effectiveOnebotUrl ? "修改地址" : "配置协议端 WebUI"}
            </TactileButton>
            <Badge
              variant={
                health?.services?.configured === false
                  ? "neutral"
                  : health?.services?.ready
                    ? "emerald"
                    : "amber"
              }
            >
              {health?.services?.configured === false
                ? "NOT CONFIGURED"
                : health?.services?.ready
                  ? "ALL READY"
                  : "CHECK PROBES"}
            </Badge>
          </div>
        }
      >
        {health?.services?.configured === false ? (
          <div className="flex flex-wrap items-center justify-between gap-2 py-2 font-mono text-xs text-slate-400">
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-slate-500" />
              <span>未配置 `--inventory`（传入 `services.json` 可展示 OneBot 协议端 / 依赖服务路径与 TCP 探活状态）。</span>
            </div>
          </div>
        ) : !groupedServices.length ? (
          <div className="flex items-center gap-2 py-2 font-mono text-xs text-slate-400">
            <Server className="h-4 w-4 text-slate-500" />
            <span>清单未返回任何检查项。</span>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {groupedServices.map((svc) => (
                <div
                  key={svc.service}
                  className="rounded border border-cyan-400/15 bg-[#07090f] p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-mono text-xs font-semibold uppercase tracking-wide text-slate-100">
                      {svc.service}
                    </div>
                    <Badge variant={svc.ok ? "emerald" : "crimson"}>
                      {svc.ok ? "READY" : "ISSUE"}
                    </Badge>
                  </div>
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {svc.checks.map((obs, idx) => (
                      <Badge
                        key={`${obs.service}-${obs.check}-${idx}`}
                        variant={observationTone(obs)}
                        className="font-mono text-[10px]"
                      >
                        {obs.check}: {obs.status}
                      </Badge>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <p className="font-mono text-[10px] text-slate-500">
              说明：静态路径与 TCP 探活仅表示端口可达，不代表 QQ 已登录；登录态以上方 OneBot `get_status` 探测结果为准。
            </p>
          </div>
        )}
      </HudFrame>

      {/* Lifecycle Confirmation Dialog */}
      <Dialog open={pendingAction !== null} onOpenChange={(open) => !open && setPendingAction(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-400" />
              Confirm Lifecycle: {pendingAction?.toUpperCase()}
            </DialogTitle>
            <DialogDescription>
              {pendingAction === "check-model"
                ? "Running check-model will execute 1 live model API call against the configured provider to verify inference health."
                : pendingAction === "stop"
                  ? "Stopping the bot daemon will disconnect active QQ group listeners until started again."
                  : "Restarting the bot daemon will briefly interrupt active message handling."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <TactileButton
              variant="outline"
              size="sm"
              disabled={actionBusy !== null}
              onClick={() => setPendingAction(null)}
            >
              Cancel
            </TactileButton>
            <TactileButton
              variant={pendingAction === "stop" ? "destructive" : pendingAction === "check-model" ? "violet" : "amber"}
              size="sm"
              disabled={actionBusy !== null}
              onClick={() => pendingAction && void executeLifecycle(pendingAction)}
            >
              {actionBusy ? "Executing..." : `Confirm ${pendingAction}`}
            </TactileButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* OneBot WebUI URL Configuration Dialog */}
      <Dialog open={onebotDialogOpen} onOpenChange={setOnebotDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ExternalLink className="h-4 w-4 text-cyan-400" />
              配置协议端 WebUI 快捷入口
            </DialogTitle>
            <DialogDescription>
              保存本地浏览器快捷地址（仅支持 http/https，不会发送到服务器）；也可在设置页或服务端配置下发默认地址。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={saveOnebotUrl} className="space-y-3">
            <Input
              value={onebotDraftUrl}
              onChange={(e) => {
                setOnebotDraftUrl(e.target.value);
                setOnebotUrlError(null);
              }}
              placeholder="http://127.0.0.1:6099/webui"
              className="font-mono text-xs"
            />
            {onebotUrlError ? (
              <p className="font-mono text-[11px] text-rose-300">{onebotUrlError}</p>
            ) : null}
            <DialogFooter>
              <TactileButton
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setOnebotDialogOpen(false)}
              >
                取消
              </TactileButton>
              <TactileButton type="submit" size="sm">
                保存地址
              </TactileButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
