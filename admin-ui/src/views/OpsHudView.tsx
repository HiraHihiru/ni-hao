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
import { cn, formatDurationMs, formatGroupDisplayName, formatRelativeTime } from "@/lib/utils";
import { HudFrame, type HudStatus } from "@/components/sasuga/hud-frame";
import { ChippingGauge } from "@/components/sasuga/chipping-gauge";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { StatusBeacon } from "@/components/sasuga/status-beacon";
import { Badge } from "@/components/ui/badge";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { StatusBanner } from "@/components/ui/status-banner";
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
  if (probing && !qq) return "检测中";
  if (!qq || qq.state === "not-configured") return "未配置";
  if (qq.state === "online") return "QQ 在线";
  if (qq.state === "offline") return "已掉线";
  if (qq.state === "auth-failed") return "鉴权失败";
  if (qq.state === "timeout") return "连接超时";
  if (qq.state === "unreachable") return "无法连接";
  return "状态异常";
}

function runtimeStatusLabel(rtStatus: string, loading: boolean, hasHealth: boolean): string {
  if (loading && !hasHealth) return "检测中";
  if (
    rtStatus === "observed-live" ||
    rtStatus === "online" ||
    rtStatus === "running" ||
    rtStatus === "healthy"
  ) {
    return "在线";
  }
  if (
    rtStatus === "stale" ||
    rtStatus === "unavailable" ||
    rtStatus === "degraded" ||
    rtStatus === "starting"
  ) {
    return "异常";
  }
  if (rtStatus === "not-running" || rtStatus === "stopped" || rtStatus === "offline") {
    return "未运行";
  }
  return "未知";
}

function lifecycleActionLabel(action: LifecycleAction | null): string {
  if (action === "start") return "启动 Bot";
  if (action === "restart") return "重启 Bot";
  if (action === "stop") return "停止 Bot";
  if (action === "check-model") return "检查模型连通性";
  return "";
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
  const healthSeqRef = React.useRef(0);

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

  React.useEffect(() => {
    healthSeqRef.current++;
    setHealth(null);
    setError(null);
  }, [group]);

  const loadHealth = React.useCallback(async () => {
    const reqId = ++healthSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await api.ops.health(group);
      if (healthSeqRef.current !== reqId) return;
      setHealth(data);
    } catch (err) {
      if (healthSeqRef.current !== reqId) return;
      setHealth(null);
      setError(err instanceof Error ? err.message : "加载运行状态失败");
    } finally {
      if (healthSeqRef.current === reqId) {
        setLoading(false);
      }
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
        detail: err instanceof Error ? err.message : "未知错误",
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

  const executeLifecycle = async (action: LifecycleAction) => {
    setActionBusy(action);
    try {
      const res = await api.ops.lifecycle(action);
      pushToast({
        tone: "success",
        title: `${lifecycleActionLabel(action)}成功`,
        detail: typeof res.message === "string" ? res.message : "操作已完成。",
      });
      await loadHealth();
      if (qqStatusEnabled) {
        await loadQqStatus();
      }
    } catch (err) {
      pushToast({
        tone: "error",
        title: `${lifecycleActionLabel(action)}失败`,
        detail: err instanceof Error ? err.message : "未知错误",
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
      const res = await api.ops.backup();
      setLastBackup(res);
      pushToast({
        tone: "success",
        title: "数据库快照已创建",
        detail: `${res.filename} (${res.integrity})`,
      });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "创建数据库快照失败",
        detail: err instanceof Error ? err.message : "未知错误",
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
  const rtStatusLabel = runtimeStatusLabel(rtStatus, loading, Boolean(health));
  const errCount = db?.states ? (db.states.failed ?? 0) + (db.states.uncertain ?? 0) : null;

  return (
    <div className="space-y-5">
      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-danger-border bg-danger-bg px-4 py-3 text-xs text-danger-text"
        >
          {error}
        </div>
      ) : null}

      {!onebotEnabled && meta ? (
        <div className="flex flex-col gap-3 rounded-xl border border-info-border bg-info-bg px-4 py-3.5 text-primary sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <Radio className="mt-0.5 h-5 w-5 shrink-0 text-info-text" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-info-text">
                当前处于本地知识库模式（未接入 OneBot 协议端）
              </div>
              <div className="mt-0.5 text-xs text-secondary">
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
            "flex flex-col gap-3 rounded-xl border px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between",
            activeAlert.severity === "crimson"
              ? "border-danger-border bg-danger-bg text-danger-text"
              : "border-warn-border bg-warn-bg text-warn-text"
          )}
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold">{activeAlert.title}</div>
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
            {effectiveOnebotUrl ? (
              <TactileButton
                href={effectiveOnebotUrl}
                size="sm"
                variant={activeAlert.severity === "crimson" ? "destructive" : "amber"}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                打开协议端 WebUI
              </TactileButton>
            ) : (
              <TactileButton
                type="button"
                size="sm"
                variant={activeAlert.severity === "crimson" ? "destructive" : "amber"}
                onClick={openOnebotConfig}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                配置协议端 WebUI
              </TactileButton>
            )}
          </div>
        </div>
      ) : null}

      {/* 4-Column KPI Overview */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {/* KPI 1: Bot Runtime Status */}
        <div className="rounded-xl border border-default bg-surface p-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted">Bot 运行状态</span>
            <StatusBeacon
              label={rtStatusLabel}
              tone={isOnline ? "online" : isWarn ? "warn" : "offline"}
              icon={Activity}
            />
          </div>
          <div className="mt-2.5 text-xl font-semibold text-primary">{rtStatusLabel}</div>
          <div className="mt-1.5 flex items-center gap-2 text-xs text-secondary">
            <span className="truncate">{rt?.process ?? "—"}</span>
            <span className="text-muted">·</span>
            <span className="font-mono tabular-nums text-muted">
              PID {rt?.runtime?.pid ?? "—"}
            </span>
          </div>
        </div>

        {/* KPI 2: QQ Online Status */}
        <div className="rounded-xl border border-default bg-surface p-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted">QQ 在线状态</span>
            {qqStatusEnabled ? (
              <TactileButton
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                disabled={qqProbing}
                onClick={() => void loadQqStatus({ manual: true })}
              >
                <RefreshCw className={cn("h-3 w-3", qqProbing && "animate-spin")} />
                {qqProbing ? "检测中" : "一键检测"}
              </TactileButton>
            ) : (
              <Badge variant="neutral">未启用</Badge>
            )}
          </div>
          <div className="mt-2.5 flex items-center gap-2">
            <span className="text-xl font-semibold text-primary">
              {qqStateLabel(qqStatus, qqProbing)}
            </span>
            <Badge variant={qqBadgeVariant(qqStatus)}>
              <Radio className="h-3 w-3" />
              {qqStatus?.state === "online" ? "正常" : qqStatus?.configured ? "异常" : "未配置"}
            </Badge>
          </div>
          <div className="mt-1.5 text-xs text-muted tabular-nums">
            {qqStatus?.checkedAt
              ? `上次检测 ${formatRelativeTime(qqStatus.checkedAt)}`
              : "尚未执行在线探活"}
          </div>
        </div>

        {/* KPI 3: Knowledge Base Scale */}
        <div className="rounded-xl border border-default bg-surface p-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted">本群知识库规模</span>
            <Database className="h-4 w-4 text-muted" />
          </div>
          <div className="mt-2.5 text-xl font-semibold tabular-nums text-primary">
            {db?.sources !== undefined ? `${db.sources} 个来源` : "—"}
          </div>
          <div className="mt-1.5 text-xs tabular-nums text-secondary">
            {db?.chunks !== undefined ? `${db.chunks} 个知识切片` : "暂无切片统计"}
            {db?.total && (meta?.groups?.length ?? 0) > 1 ? (
              <span className="text-muted"> · 全库共 {db.total.sources} 个来源</span>
            ) : null}
          </div>
        </div>

        {/* KPI 4: Message Processing Stats */}
        <div className="rounded-xl border border-default bg-surface p-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted">本群消息处理统计</span>
            <Activity className="h-4 w-4 text-muted" />
          </div>
          <div className="mt-2.5 text-xl font-semibold tabular-nums text-primary">
            {db?.messages !== undefined ? `${db.messages} 条消息` : "—"}
          </div>
          <div className="mt-1.5 text-xs tabular-nums text-secondary">
            {db?.states
              ? `已发送 ${db.states.sent ?? 0} · 异常 ${errCount ?? 0}`
              : "暂无投递统计"}
            {db?.total && (meta?.groups?.length ?? 0) > 1 ? (
              <span className="text-muted"> · 全库共 {db.total.messages} 条消息</span>
            ) : null}
          </div>
        </div>
      </div>

      {/* 2:1 Main Grid */}
      <div className="grid gap-5 lg:grid-cols-3">
        {/* Left: Process & Runtime Control */}
        <HudFrame
          title="进程与运行控制"
          subtitle={rt?.runtime?.instanceId ? `实例 ${rt.runtime.instanceId}` : "实时守护进程遥测"}
          status={qqStatus?.state === "offline" || qqStatus?.state === "unreachable" ? "offline" : hudStatus}
          className="lg:col-span-2"
          rightSlot={
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={qqBadgeVariant(qqStatus)}>
                <Radio className="h-3 w-3" />
                {qqStateLabel(qqStatus, qqProbing)}
              </Badge>
              <StatusBeacon
                label={rtStatusLabel}
                tone={isOnline ? "online" : isWarn ? "warn" : "offline"}
                icon={Activity}
              />
            </div>
          }
        >
          <div className="space-y-4">
            <ChippingGauge
              label="心跳健康度"
              value={hbVitality}
              readout={hbMs !== null ? `${formatDurationMs(hbMs)}前` : "无信号"}
              tone={hbVitality >= 70 ? "emerald" : hbVitality >= 35 ? "amber" : "crimson"}
            />

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-default bg-subtle p-3">
                <div className="text-xs text-muted">进程名称</div>
                <div className="mt-1 truncate text-sm font-semibold text-primary">
                  {rt?.process ?? "—"}
                </div>
              </div>
              <div className="rounded-lg border border-default bg-subtle p-3">
                <div className="text-xs text-muted">进程 PID</div>
                <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-primary">
                  {rt?.runtime?.pid ?? "—"}
                </div>
              </div>
              <div className="rounded-lg border border-default bg-subtle p-3">
                <div className="text-xs text-muted">OneBot 连接</div>
                <div className="mt-1 truncate text-sm font-semibold text-primary">
                  {rt?.connection === "connected"
                    ? "已连接"
                    : rt?.connection === "disconnected"
                      ? "未连接"
                      : rt?.connection ?? "—"}
                </div>
              </div>
              <div className="rounded-lg border border-default bg-subtle p-3">
                <div className="text-xs text-muted">QQ 登录态</div>
                <div
                  className={cn(
                    "mt-1 text-sm font-semibold",
                    qqStatus?.state === "online"
                      ? "text-success-text"
                      : qqStatus && qqStatus.state !== "not-configured"
                        ? "text-danger-text"
                        : "text-secondary"
                  )}
                >
                  {qqStatus?.configured
                    ? qqStatus.online === true && qqStatus.good === true
                      ? "在线且正常"
                      : qqStateLabel(qqStatus, false)
                    : "未配置探针"}
                </div>
                {qqStatus?.checkedAt ? (
                  <div className="mt-1 font-mono text-[11px] tabular-nums text-muted">
                    {new Date(qqStatus.checkedAt).toLocaleTimeString([], { hour12: false })} (
                    {formatRelativeTime(qqStatus.checkedAt)})
                  </div>
                ) : null}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-default bg-subtle px-3.5 py-2.5 text-xs text-secondary">
              <div className="flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-accent-fg" />
                <span className="text-muted">当前模型：</span>
                <span className="font-mono font-medium text-primary">
                  {rt?.runtime?.provider ? `${rt.runtime.provider}/` : ""}
                  {rt?.runtime?.model ?? "—"}
                </span>
              </div>
              <span className="text-border-strong">|</span>
              <div className="flex items-center gap-1.5">
                <span className="text-muted">启动时间：</span>
                <span className="tabular-nums text-primary">
                  {formatRelativeTime(rt?.runtime?.startedAt)}
                </span>
              </div>
              <span className="text-border-strong">|</span>
              <div className="flex items-center gap-1.5">
                <span className="text-muted">代码版本：</span>
                <span className="font-mono tabular-nums text-primary">
                  {rt?.runtime?.gitRevision ? rt.runtime.gitRevision.slice(0, 8) : "—"}
                </span>
                {rt?.runtime?.gitDirty ? <Badge variant="amber">有未提交修改</Badge> : null}
              </div>
            </div>

            {/* Lifecycle & Quick Controls */}
            <div className="flex flex-wrap items-center gap-2 border-t border-default pt-3.5">
              <TactileButton
                size="sm"
                variant="emerald"
                disabled={!canLifecycle || actionBusy !== null}
                onClick={() => handleLifecycleClick("start")}
              >
                <Play className="h-3.5 w-3.5" />
                启动
              </TactileButton>
              <TactileButton
                size="sm"
                variant="amber"
                disabled={!canLifecycle || actionBusy !== null}
                onClick={() => handleLifecycleClick("restart")}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重启
              </TactileButton>
              <TactileButton
                size="sm"
                variant="destructive"
                disabled={!canLifecycle || actionBusy !== null}
                onClick={() => handleLifecycleClick("stop")}
              >
                <Square className="h-3.5 w-3.5" />
                停止
              </TactileButton>
              <TactileButton
                size="sm"
                variant="violet"
                disabled={!canLifecycle || actionBusy !== null}
                onClick={() => handleLifecycleClick("check-model")}
              >
                <Zap className="h-3.5 w-3.5" />
                检查模型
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
                <span className="text-xs text-muted">服务端未开启生命周期控制</span>
              ) : readonly ? (
                <span className="text-xs text-warn-text">当前处于只读模式</span>
              ) : null}
            </div>
          </div>
        </HudFrame>

        {/* Right: Storage & Backup */}
        <HudFrame
          title="存储与备份"
          subtitle={`当前群：${formatGroupDisplayName(group, meta?.groupAliases)}`}
          status={dbOk ? "online" : db ? "warn" : "neutral"}
          rightSlot={<Database className="h-4 w-4 text-muted" />}
        >
          <div className="space-y-4">
            <ChippingGauge
              label="数据库完整性"
              value={dbScore}
              readout={dbOk ? "正常" : db?.integrity ?? "未知"}
              tone={dbOk ? "emerald" : "amber"}
            />

            <div className="grid grid-cols-2 gap-2.5">
              <div className="rounded-lg border border-default bg-subtle p-2.5">
                <div className="text-xs text-muted">来源数</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-primary">
                  {db?.sources ?? "—"}
                </div>
              </div>
              <div className="rounded-lg border border-default bg-subtle p-2.5">
                <div className="text-xs text-muted">切片数</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-primary">
                  {db?.chunks ?? "—"}
                </div>
              </div>
              <div className="rounded-lg border border-default bg-subtle p-2.5">
                <div className="text-xs text-muted">消息总数</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-primary">
                  {db?.messages ?? "—"}
                </div>
              </div>
              <div className="rounded-lg border border-default bg-subtle p-2.5">
                <div className="text-xs text-muted">已发送 / 异常</div>
                <div className="mt-1 text-sm font-semibold tabular-nums text-primary">
                  {db?.states ? `${db.states.sent ?? 0} / ${errCount ?? 0}` : "—"}
                </div>
              </div>
            </div>

            {db?.reason ? (
              <StatusBanner tone="warn" className="p-2.5">
                {db.reason}
              </StatusBanner>
            ) : null}

            <div className="border-t border-default pt-3.5">
              <TactileButton
                size="sm"
                className="w-full"
                disabled={!canBackup || actionBusy !== null}
                onClick={handleBackup}
              >
                <Archive className="h-3.5 w-3.5" />
                {actionBusy === "backup" ? "正在创建快照..." : "创建数据库快照"}
              </TactileButton>
              <p className="mt-1.5 text-center text-[11px] text-muted">
                数据库快照包含全库所有群数据
              </p>
              {lastBackup ? (
                <StatusBanner
                  tone="success"
                  className="mt-2.5 p-2.5"
                  title={<span className="block truncate font-mono font-medium">{lastBackup.filename}</span>}
                  detail={
                    <span className="tabular-nums">
                      {lastBackup.kind} · {lastBackup.sources} 个来源 · {lastBackup.chunks} 个切片
                    </span>
                  }
                />
              ) : null}
            </div>
          </div>
        </HudFrame>
      </div>

      {/* Bottom: External Services & Protocol Matrix */}
      <HudFrame
        title="外部服务与协议端矩阵"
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
              <TactileButton href={effectiveOnebotUrl} size="sm" variant="outline">
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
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
              {effectiveOnebotUrl ? "修改地址" : "配置快捷地址"}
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
                ? "未配置"
                : health?.services?.ready
                  ? "全部就绪"
                  : "请检查探针"}
            </Badge>
          </div>
        }
      >
        {health?.services?.configured === false ? (
          <div className="flex items-center gap-2 py-2 text-xs text-secondary">
            <Server className="h-4 w-4 shrink-0 text-muted" />
            <span>
              未配置 <code className="font-mono">--inventory</code>（传入{" "}
              <code className="font-mono">services.json</code> 可展示 OneBot 协议端与依赖服务路径及 TCP
              探活状态）。
            </span>
          </div>
        ) : !groupedServices.length ? (
          <div className="flex items-center gap-2 py-2 text-xs text-secondary">
            <Server className="h-4 w-4 shrink-0 text-muted" />
            <span>清单未返回任何检查项。</span>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {groupedServices.map((svc) => (
                <div
                  key={svc.service}
                  className="rounded-lg border border-default bg-subtle p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-primary">{svc.service}</div>
                    <Badge variant={svc.ok ? "emerald" : "crimson"}>
                      {svc.ok ? "就绪" : "异常"}
                    </Badge>
                  </div>
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {svc.checks.map((obs, idx) => (
                      <Badge
                        key={`${obs.service}-${obs.check}-${idx}`}
                        variant={observationTone(obs)}
                        className="font-mono text-[11px]"
                      >
                        {obs.check}: {obs.status}
                      </Badge>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <p className="text-xs text-muted">
              说明：静态路径与 TCP 探活仅表示端口可达，不代表 QQ 已登录；登录态以上方 OneBot{" "}
              <code className="font-mono">get_status</code> 探测结果为准。
            </p>
          </div>
        )}
      </HudFrame>

      {/* Lifecycle Confirmation Dialog */}
      <Dialog open={pendingAction !== null} onOpenChange={(open) => !open && setPendingAction(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-warn-text" />
              确认执行：{lifecycleActionLabel(pendingAction)}
            </DialogTitle>
            <DialogDescription>
              {pendingAction === "check-model"
                ? "执行模型检查将向当前配置的模型服务商发起 1 次真实 API 调用，以验证推理连通性。"
                : pendingAction === "stop"
                  ? "停止 Bot 守护进程后，QQ 群消息监听将暂停，直到重新启动。"
                  : "重启 Bot 守护进程期间，正在进行的群消息处理会短暂中断。"}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <TactileButton
              variant="outline"
              size="sm"
              disabled={actionBusy !== null}
              onClick={() => setPendingAction(null)}
            >
              取消
            </TactileButton>
            <TactileButton
              variant={pendingAction === "stop" ? "destructive" : pendingAction === "check-model" ? "violet" : "amber"}
              size="sm"
              disabled={actionBusy !== null}
              onClick={() => pendingAction && void executeLifecycle(pendingAction)}
            >
              {actionBusy ? "正在执行..." : `确认${lifecycleActionLabel(pendingAction)}`}
            </TactileButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* OneBot WebUI URL Configuration Dialog */}
      <Dialog open={onebotDialogOpen} onOpenChange={setOnebotDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ExternalLink className="h-4 w-4 text-accent-fg" />
              配置协议端 WebUI 快捷入口
            </DialogTitle>
            <DialogDescription>
              保存本地浏览器快捷地址（仅支持 http/https，不会发送到服务器）；也可在设置页或服务端配置下发默认地址。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={saveOnebotUrl} className="space-y-3">
            <FormField label="协议端 WebUI 地址" error={onebotUrlError}>
              <Input
                value={onebotDraftUrl}
                onChange={(e) => {
                  setOnebotDraftUrl(e.target.value);
                  setOnebotUrlError(null);
                }}
                placeholder="http://127.0.0.1:6099/webui"
                className="font-mono text-xs"
              />
            </FormField>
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
