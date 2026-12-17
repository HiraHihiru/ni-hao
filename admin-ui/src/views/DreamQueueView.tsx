import * as React from "react";
import { Clock, Play, RotateCcw, Save, Sparkles } from "lucide-react";
import type {
  DreamGroupCursorView,
  DreamModelInfoView,
  DreamQueueItem,
  DreamReportItem,
  DreamScheduleFrequency,
  DreamScheduleResponse,
  MetaData,
} from "@/types/api";
import { api } from "@/lib/api";
import { formatRelativeTime } from "@/lib/utils";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { ChippingGauge } from "@/components/sasuga/chipping-gauge";
import {
  DailyReportCard,
  type DreamReportLivePreview,
} from "@/components/sasuga/daily-report-card";
import { QuestCard } from "@/components/sasuga/quest-card";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/components/ui/toast";

interface DreamQueueViewProps {
  group: string;
  meta: MetaData | null;
  refreshTick: number;
}

export function DreamQueueView({ group, meta, refreshTick }: DreamQueueViewProps) {
  const { pushToast } = useToast();
  const readonly = Boolean(meta?.readonly);

  const [statusFilter, setStatusFilter] = React.useState("pending");
  const [kindFilter, setKindFilter] = React.useState("all");
  const [gapSinceHours, setGapSinceHours] = React.useState("72");
  const [items, setItems] = React.useState<DreamQueueItem[]>([]);
  const [openGaps, setOpenGaps] = React.useState(0);
  const [loading, setLoading] = React.useState(false);

  // Dream run controls
  const [runMode, setRunMode] = React.useState("all");
  const [sinceHours, setSinceHours] = React.useState("24");
  const [dryRun, setDryRun] = React.useState(true);
  const [demo, setDemo] = React.useState(false);
  const [includeReport, setIncludeReport] = React.useState(true);
  const [useCursor, setUseCursor] = React.useState(true);
  const [cursor, setCursor] = React.useState<DreamGroupCursorView | null>(null);
  const [modelInfo, setModelInfo] = React.useState<DreamModelInfoView | null>(null);
  const [resettingCursor, setResettingCursor] = React.useState(false);
  const [runningDream, setRunningDream] = React.useState(false);
  const [runError, setRunError] = React.useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = React.useState(0);
  const runAbortRef = React.useRef<AbortController | null>(null);
  const [runOutput, setRunOutput] = React.useState<Record<string, unknown> | null>(null);
  const [reports, setReports] = React.useState<DreamReportItem[]>([]);
  const [loadingReports, setLoadingReports] = React.useState(false);
  const [livePreview, setLivePreview] = React.useState<DreamReportLivePreview | null>(null);

  // Auto schedule controls
  const [scheduleData, setScheduleData] = React.useState<DreamScheduleResponse | null>(null);
  const [schedEnabled, setSchedEnabled] = React.useState(false);
  const [schedFrequency, setSchedFrequency] = React.useState<DreamScheduleFrequency>("daily");
  const [schedDailyTime, setSchedDailyTime] = React.useState("03:00");
  const [schedIntervalHours, setSchedIntervalHours] = React.useState("6");
  const [schedMode, setSchedMode] = React.useState<"all" | "gaps" | "group">("all");
  const [schedSinceHours, setSchedSinceHours] = React.useState("24");
  const [schedMaxMessages, setSchedMaxMessages] = React.useState("200");
  const [schedDemo, setSchedDemo] = React.useState(false);
  const [savingSchedule, setSavingSchedule] = React.useState(false);

  const loadQueue = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.dream.queue({
        group,
        status: statusFilter === "all" ? undefined : statusFilter,
        kind: kindFilter === "all" ? undefined : kindFilter,
        limit: 40,
        gapSinceHours: Number(gapSinceHours) || 72,
      });
      setItems(res.items);
      setCursor(res.cursor ?? null);
      setModelInfo(res.modelInfo ?? null);
      const count =
        typeof res.openGaps === "number"
          ? res.openGaps
          : (res.openGaps?.totalOpen ?? 0);
      setOpenGaps(count);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Failed to load Dream queue",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setLoading(false);
    }
  }, [group, statusFilter, kindFilter, gapSinceHours, pushToast]);

  const hydrateSchedule = React.useCallback((res: DreamScheduleResponse) => {
    setScheduleData(res);
    setSchedEnabled(res.config.enabled);
    setSchedFrequency(res.config.frequency);
    setSchedDailyTime(res.config.dailyTime || "03:00");
    setSchedIntervalHours(String(res.config.intervalHours || 6));
    setSchedMode(res.config.mode || "all");
    setSchedSinceHours(String(res.config.sinceHours || 24));
    setSchedMaxMessages(String(res.config.maxMessages || 200));
    setSchedDemo(Boolean(res.config.demo));
  }, []);

  const loadSchedule = React.useCallback(async () => {
    try {
      const res = await api.dream.schedule();
      hydrateSchedule(res);
    } catch {
      // keep quiet on initial load if unsupported
    }
  }, [hydrateSchedule]);

  const loadReports = React.useCallback(async () => {
    setLoadingReports(true);
    try {
      const res = await api.dream.reports({ group, limit: 15 });
      setReports(res.items);
    } catch {
      // keep quiet on initial load if unsupported
    } finally {
      setLoadingReports(false);
    }
  }, [group]);

  React.useEffect(() => {
    setLivePreview(null);
  }, [group]);

  React.useEffect(() => {
    void loadQueue();
  }, [loadQueue, refreshTick]);

  React.useEffect(() => {
    void loadReports();
  }, [loadReports, refreshTick]);

  React.useEffect(() => {
    void loadSchedule();
  }, [loadSchedule, refreshTick]);

  React.useEffect(() => {
    if (!runningDream) return;
    setElapsedSec(0);
    const timer = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [runningDream]);

  React.useEffect(() => {
    return () => {
      runAbortRef.current?.abort();
    };
  }, []);

  const handleReview = async (
    itemId: string,
    action: "approve" | "reject",
    overrides?: { title?: string; markdown?: string; visibility?: string }
  ) => {
    try {
      await api.dream.review(itemId, {
        group,
        action,
        ...overrides,
      });
      pushToast({
        tone: action === "approve" ? "success" : "warn",
        title: `Dream Item ${action === "approve" ? "Approved" : "Rejected"}`,
        detail: itemId,
      });
      await loadQueue();
    } catch (err) {
      pushToast({
        tone: "error",
        title: `Review ${action} failed`,
        detail: err instanceof Error ? err.message : "Unknown error",
      });
      throw err;
    }
  };

  const handleDreamRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setRunError(null);
    setRunningDream(true);
    const clampedSinceHours = Math.max(1, Math.min(720, Math.trunc(Number(sinceHours) || 24)));
    const controller = new AbortController();
    runAbortRef.current = controller;
    try {
      const res = await api.dream.run(
        {
          group,
          mode: runMode,
          sinceHours: clampedSinceHours,
          dryRun,
          demo,
          includeReport,
          useCursor,
        },
        { signal: controller.signal }
      );
      setRunOutput(res);
      if (typeof res.reportMarkdown === "string" && res.reportMarkdown.trim().length > 0) {
        setLivePreview({
          id: typeof res.runId === "string" ? res.runId : String(Date.now()),
          markdown: res.reportMarkdown,
          timestamp: Date.now(),
          date: typeof res.date === "string" ? res.date : new Date().toISOString().slice(0, 10),
          mode: typeof res.mode === "string" ? res.mode : runMode,
          messagesProcessed: typeof res.messagesRead === "number" ? res.messagesRead : undefined,
          gapsProcessed:
            typeof res.gapsTriaged === "number"
              ? res.gapsTriaged
              : typeof res.gapsRead === "number"
                ? res.gapsRead
                : undefined,
          dryRun,
        });
      } else {
        setLivePreview(null);
      }
      pushToast({
        tone: "success",
        title: dryRun ? "Dream Dry-Run Complete" : "Dream Cycle Complete",
        detail: `Mode: ${runMode}`,
      });
      await Promise.all([loadQueue(), loadReports()]);
    } catch (err) {
      if (
        (err instanceof DOMException && err.name === "AbortError") ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        pushToast({
          tone: "info",
          title: "已取消本次 Dream 运行",
        });
      } else {
        const msg = err instanceof Error ? err.message : "Unknown error";
        setRunError(msg);
        pushToast({
          tone: "error",
          title: "Dream run failed",
          detail: msg,
        });
      }
    } finally {
      runAbortRef.current = null;
      setRunningDream(false);
    }
  };

  const handleResetCursor = async () => {
    setResettingCursor(true);
    try {
      await api.dream.resetCursor(group);
      pushToast({
        tone: "info",
        title: "已重置群消息增量游标",
        detail: `Group ${group}`,
      });
      await loadQueue();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "重置游标失败",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setResettingCursor(false);
    }
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSchedule(true);
    try {
      const res = await api.dream.updateSchedule({
        enabled: schedEnabled,
        frequency: schedFrequency,
        dailyTime: schedDailyTime || "03:00",
        intervalHours: Number(schedIntervalHours) || 6,
        mode: schedMode,
        groups: scheduleData?.config.groups ?? [],
        sinceHours: Number(schedSinceHours) || 24,
        maxMessages: Number(schedMaxMessages) || 200,
        maxGaps: scheduleData?.config.maxGaps ?? 100,
        maxLlmCalls: scheduleData?.config.maxLlmCalls ?? 4,
        demo: schedDemo,
      });
      hydrateSchedule(res);
      pushToast({
        tone: "success",
        title: schedEnabled ? "已保存并启用定时自动 Dream" : "已保存定时 Dream 策略（已暂停）",
        detail: res.runtime.nextRunAt
          ? `下次预计 ${new Date(res.runtime.nextRunAt).toLocaleString()}`
          : undefined,
      });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "保存定时策略失败",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setSavingSchedule(false);
    }
  };

  const gapLoadPct = Math.min(100, openGaps * 10);

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-3">
        {/* Gap Telemetry */}
        <HudFrame
          tag="DREAM"
          title="Open Gap Load"
          subtitle={`Window: last ${gapSinceHours || 72}h`}
          status={openGaps > 5 ? "warn" : "neutral"}
          rightSlot={<Badge variant={openGaps > 0 ? "amber" : "emerald"}>{openGaps} OPEN</Badge>}
        >
          <div className="space-y-4">
            <ChippingGauge
              label="Unresolved Gap Pressure"
              value={gapLoadPct}
              readout={`${openGaps} gaps`}
              tone={openGaps > 5 ? "amber" : openGaps > 0 ? "violet" : "emerald"}
              segments={10}
            />
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                  Status
                </label>
                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger className="h-8 font-mono text-[11px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="pending">pending</SelectItem>
                    <SelectItem value="approved">approved</SelectItem>
                    <SelectItem value="rejected">rejected</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                  Kind
                </label>
                <Select value={kindFilter} onValueChange={setKindFilter}>
                  <SelectTrigger className="h-8 font-mono text-[11px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">all kinds</SelectItem>
                    <SelectItem value="gap-fill-kb">gap-fill-kb</SelectItem>
                    <SelectItem value="gap-promote-eval">gap-promote-eval</SelectItem>
                    <SelectItem value="group-distill">group-distill</SelectItem>
                    <SelectItem value="source-tag-enrich">source-tag-enrich</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div>
              <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                Gap Window (Hours)
              </label>
              <Input
                type="number"
                min={1}
                max={720}
                value={gapSinceHours}
                onChange={(e) => setGapSinceHours(e.target.value)}
                className="h-8 font-mono tabular-nums"
              />
            </div>
          </div>
        </HudFrame>

        {/* Dream Synthesis Trigger */}
        <HudFrame
          tag="SYNTHESIS"
          title="Trigger Dream Cycle"
          subtitle="Consolidate recent group conversations into KB drafts"
          className="lg:col-span-2"
          rightSlot={
            <div className="flex flex-wrap items-center gap-2">
              {modelInfo ? (
                modelInfo.source === "managed-dpapi" ? (
                  <Badge variant="emerald">
                    DPAPI: {modelInfo.profileLabel || modelInfo.profileId} ({modelInfo.model})
                  </Badge>
                ) : modelInfo.source === "env" ? (
                  <Badge variant="cyan">环境变量: {modelInfo.model}</Badge>
                ) : (
                  <Badge variant="amber">未配置模型（可使用 demo 或前往设置配置）</Badge>
                )
              ) : null}
              <Sparkles className="h-4 w-4 text-violet-400" />
            </div>
          }
        >
          <form onSubmit={handleDreamRun} className="space-y-3">
            {/* Incremental Cursor Status Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-cyan-400/15 bg-[#07090f] px-3 py-2 font-mono text-[11px]">
              <div className="text-slate-300">
                <span className="mr-2 text-[10px] uppercase text-slate-500">群消息增量游标</span>
                {cursor ? (
                  <span className="text-cyan-200">
                    已推进至 {formatRelativeTime(cursor.lastReceivedAt)} · 消息 #
                    {cursor.lastMessageId ?? cursor.lastRowId}
                  </span>
                ) : (
                  <span className="text-slate-400">未建立游标（首次将从窗口起点顺序提炼）</span>
                )}
              </div>
              <TactileButton
                type="button"
                size="sm"
                variant="outline"
                disabled={readonly || resettingCursor || !cursor}
                onClick={() => void handleResetCursor()}
              >
                <RotateCcw className="h-3 w-3" />
                {resettingCursor ? "重置中..." : "重置游标"}
              </TactileButton>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                  Mode
                </label>
                <Select value={runMode} onValueChange={setRunMode} disabled={readonly}>
                  <SelectTrigger className="font-mono text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">all</SelectItem>
                    <SelectItem value="gaps">gaps</SelectItem>
                    <SelectItem value="group">group</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                  Lookback Hours
                </label>
                <Input
                  type="number"
                  min={1}
                  max={720}
                  value={sinceHours}
                  onChange={(e) => setSinceHours(e.target.value)}
                  disabled={readonly}
                  className="font-mono tabular-nums"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1 font-mono text-xs text-slate-300">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={dryRun}
                  onChange={(e) => setDryRun(e.target.checked)}
                  disabled={readonly}
                  className="accent-violet-400"
                />
                dryRun (仅预览不入库)
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={demo}
                  onChange={(e) => setDemo(e.target.checked)}
                  disabled={readonly}
                  className="accent-violet-400"
                />
                demo
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeReport}
                  onChange={(e) => setIncludeReport(e.target.checked)}
                  disabled={readonly}
                  className="accent-violet-400"
                />
                includeReport
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={useCursor}
                  onChange={(e) => setUseCursor(e.target.checked)}
                  disabled={readonly}
                  className="accent-violet-400"
                />
                增量游标 (useCursor)
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <TactileButton type="submit" variant="violet" disabled={readonly || runningDream}>
                <Play className="h-3.5 w-3.5" />
                {runningDream ? `Synthesizing... (${elapsedSec}s)` : "Run Dream Cycle"}
              </TactileButton>
              <TactileButton
                type="button"
                variant="outline"
                disabled={!runningDream}
                onClick={() => runAbortRef.current?.abort()}
              >
                取消
              </TactileButton>
            </div>

            {runError !== null ? (
              <div className="space-y-2 rounded border border-rose-500/40 bg-rose-500/10 p-3 font-mono text-xs text-rose-200">
                <div className="break-all">{runError}</div>
                <div className="flex flex-wrap items-center gap-2">
                  <TactileButton
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(runError);
                        pushToast({ tone: "info", title: "已复制错误信息" });
                      } catch {
                        pushToast({ tone: "error", title: "复制失败" });
                      }
                    }}
                  >
                    复制错误
                  </TactileButton>
                  <TactileButton
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setRunError(null)}
                  >
                    关闭
                  </TactileButton>
                </div>
              </div>
            ) : null}

            {runOutput
              ? (() => {
                  const { reportMarkdown: _omittedReport, ...sanitizedRunOutput } = runOutput;
                  const isDryRun = runOutput.dryRun === true;
                  const messagesRead = runOutput.messagesRead;
                  const gapsHandled = runOutput.gapsTriaged ?? runOutput.gapsRead;
                  const createdCount = Array.isArray(runOutput.createdItems)
                    ? runOutput.createdItems.length
                    : typeof runOutput.createdItems === "number"
                      ? runOutput.createdItems
                      : runOutput.createdItems && typeof runOutput.createdItems === "object"
                        ? Object.values(runOutput.createdItems as Record<string, unknown>).reduce<number>(
                            (sum, val) => sum + (typeof val === "number" ? val : 0),
                            0
                          )
                        : undefined;
                  const previewCount = Array.isArray(runOutput.previewItems)
                    ? runOutput.previewItems.length
                    : 0;
                  const remaining = runOutput.remainingMessages;
                  const modelLabel = runOutput.modelName ?? runOutput.modelMode;
                  return (
                    <div className="space-y-2 rounded border border-violet-400/20 bg-[#07090f] p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        {isDryRun ? <Badge variant="amber">试运行 · 未写入队列</Badge> : null}
                        <Badge variant="cyan">
                          消息读取: {typeof messagesRead === "number" ? messagesRead : "—"}
                        </Badge>
                        {isDryRun ? (
                          <>
                            <Badge variant="amber">
                              盲区扫描: {typeof runOutput.gapsRead === "number" ? runOutput.gapsRead : "—"}
                            </Badge>
                            <Badge variant="emerald">预览提案: {previewCount}</Badge>
                          </>
                        ) : (
                          <>
                            <Badge variant="amber">
                              盲区处理: {typeof gapsHandled === "number" ? gapsHandled : "—"}
                            </Badge>
                            <Badge variant="emerald">
                              新增提案: {typeof createdCount === "number" ? createdCount : "—"}
                            </Badge>
                          </>
                        )}
                        <Badge variant="violet">
                          剩余未读: {typeof remaining === "number" ? remaining : "—"}
                        </Badge>
                        {typeof modelLabel === "string" && modelLabel ? (
                          <Badge variant="neutral">模型: {modelLabel}</Badge>
                        ) : null}
                      </div>
                      {isDryRun ? (
                        <div className="font-mono text-[11px] text-amber-200/90">
                          当前为 dryRun 预览模式，不会写入待审队列或保存日报；取消勾选 dryRun 后再次运行即可正式入库。
                        </div>
                      ) : null}
                      <details className="group">
                        <summary className="cursor-pointer select-none font-mono text-[11px] text-slate-400 hover:text-cyan-300">
                          查看原始运行 JSON
                        </summary>
                        <pre className="mt-2 max-h-48 overflow-auto rounded border border-violet-400/15 bg-[#05070c] p-2.5 font-mono text-[11px] text-violet-200">
                          {JSON.stringify(sanitizedRunOutput, null, 2)}
                        </pre>
                      </details>
                    </div>
                  );
                })()
              : null}
          </form>
        </HudFrame>
      </div>

      {/* Auto Dream Schedule */}
      <HudFrame
        tag="AUTO SCHEDULE"
        title="定时自动 Dream"
        subtitle="管理台运行期间将按策略自动增量运行，无需手动配置 Windows 任务计划程序"
        status={schedEnabled ? "online" : "neutral"}
        rightSlot={
          <div className="flex items-center gap-2">
            <Badge variant={schedEnabled ? "emerald" : "neutral"}>
              {schedEnabled ? "ENABLED" : "PAUSED"}
            </Badge>
            <Clock className="h-4 w-4 text-cyan-400" />
          </div>
        }
      >
        <form onSubmit={handleSaveSchedule} className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-cyan-400/15 bg-[#07090f] px-3 py-2">
            <label className="flex cursor-pointer items-center gap-2 font-mono text-xs text-slate-200">
              <input
                type="checkbox"
                checked={schedEnabled}
                onChange={(e) => setSchedEnabled(e.target.checked)}
                disabled={readonly}
                className="h-4 w-4 accent-cyan-400"
              />
              启用定时自动运行
            </label>
            <label className="flex cursor-pointer items-center gap-2 font-mono text-xs text-slate-300">
              <input
                type="checkbox"
                checked={schedDemo}
                onChange={(e) => setSchedDemo(e.target.checked)}
                disabled={readonly}
                className="accent-violet-400"
              />
              演示模式 (demo)
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div>
              <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                执行频率
              </label>
              <Select
                value={schedFrequency}
                onValueChange={(v) => setSchedFrequency(v as DreamScheduleFrequency)}
                disabled={readonly}
              >
                <SelectTrigger className="h-9 font-mono text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="daily">每日定时 (daily)</SelectItem>
                  <SelectItem value="interval">每 N 小时 (interval)</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {schedFrequency === "daily" ? (
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                  每日运行时间 (HH:MM)
                </label>
                <Input
                  type="time"
                  value={schedDailyTime}
                  onChange={(e) => setSchedDailyTime(e.target.value)}
                  disabled={readonly}
                  className="h-9 font-mono text-xs tabular-nums"
                />
              </div>
            ) : (
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                  间隔小时 (intervalHours)
                </label>
                <Input
                  type="number"
                  min={1}
                  max={168}
                  value={schedIntervalHours}
                  onChange={(e) => setSchedIntervalHours(e.target.value)}
                  disabled={readonly}
                  className="h-9 font-mono text-xs tabular-nums"
                />
              </div>
            )}

            <div>
              <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                模式 (mode)
              </label>
              <Select
                value={schedMode}
                onValueChange={(v) => setSchedMode(v as "all" | "gaps" | "group")}
                disabled={readonly}
              >
                <SelectTrigger className="h-9 font-mono text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">all</SelectItem>
                  <SelectItem value="gaps">gaps</SelectItem>
                  <SelectItem value="group">group</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div>
              <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                回溯窗口小时 (sinceHours)
              </label>
              <Input
                type="number"
                min={1}
                max={720}
                value={schedSinceHours}
                onChange={(e) => setSchedSinceHours(e.target.value)}
                disabled={readonly}
                className="h-9 font-mono text-xs tabular-nums"
              />
            </div>

            <div>
              <label className="mb-1 block font-mono text-[10px] uppercase text-slate-400">
                单批最大消息 (maxMessages)
              </label>
              <Input
                type="number"
                min={1}
                max={500}
                value={schedMaxMessages}
                onChange={(e) => setSchedMaxMessages(e.target.value)}
                disabled={readonly}
                className="h-9 font-mono text-xs tabular-nums"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-cyan-400/12 pt-3">
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-slate-400">
              <span>
                上次运行:{" "}
                <span className="text-slate-200">
                  {scheduleData?.config.lastRunAt
                    ? formatRelativeTime(scheduleData.config.lastRunAt)
                    : "—"}
                </span>
              </span>
              <span className="text-slate-600">|</span>
              <span className="flex items-center gap-1.5">
                上次状态:
                {scheduleData?.config.lastStatus ? (
                  <Badge
                    variant={
                      scheduleData.config.lastStatus === "ok"
                        ? "emerald"
                        : scheduleData.config.lastStatus === "error"
                          ? "crimson"
                          : "amber"
                    }
                  >
                    {scheduleData.config.lastStatus}
                  </Badge>
                ) : (
                  <span className="text-slate-200">—</span>
                )}
              </span>
              <span className="text-slate-600">|</span>
              <span>
                下次预计:{" "}
                <span className="tabular-nums text-cyan-200">
                  {scheduleData?.runtime.nextRunAt
                    ? new Date(scheduleData.runtime.nextRunAt).toLocaleString()
                    : "—"}
                </span>
              </span>
            </div>

            <TactileButton type="submit" size="sm" disabled={readonly || savingSchedule}>
              <Save className="h-3.5 w-3.5" />
              {savingSchedule ? "保存中..." : "保存定时策略"}
            </TactileButton>
          </div>
        </form>
      </HudFrame>

      {/* Daily Report Reader */}
      <DailyReportCard
        reports={reports}
        livePreview={livePreview}
        loading={loadingReports}
      />

      {/* Quest Bounty Review Queue */}
      <HudFrame
        tag="BOUNTY BOARD"
        title="Dream Review Queue"
        rightSlot={<Badge variant="violet">{items.length} ITEMS</Badge>}
      >
        {loading && !items.length ? (
          <div className="py-8 text-center font-mono text-xs text-slate-400">
            Loading Dream candidates...
          </div>
        ) : !items.length ? (
          <div className="py-8 text-center font-mono text-xs text-slate-500">
            No Dream items in this queue view.
          </div>
        ) : (
          <div className="grid gap-3 xl:grid-cols-2">
            {items.map((item) => (
              <QuestCard
                key={item.id}
                item={item}
                readonly={readonly}
                onReview={handleReview}
              />
            ))}
          </div>
        )}
      </HudFrame>
    </div>
  );
}
