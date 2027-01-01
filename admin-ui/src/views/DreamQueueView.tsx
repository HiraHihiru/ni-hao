import * as React from "react";
import { ArrowRight, Clock, Play, RotateCcw, Save, Sparkles } from "lucide-react";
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
import { formatGroupDisplayName, formatRelativeTime } from "@/lib/utils";
import { HudFrame } from "@/components/sasuga/hud-frame";
import {
  DailyReportCard,
  type DreamReportLivePreview,
} from "@/components/sasuga/daily-report-card";
import { QuestCard } from "@/components/sasuga/quest-card";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { ScrollableRegion } from "@/components/ui/scrollable-region";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StatusBanner } from "@/components/ui/status-banner";
import { useToast } from "@/components/ui/toast";

interface DreamQueueViewProps {
  group: string;
  meta: MetaData | null;
  refreshTick: number;
}

export function DreamQueueView({ group, meta, refreshTick }: DreamQueueViewProps) {
  const { pushToast } = useToast();
  const readonly = Boolean(meta?.readonly);

  const [activeTab, setActiveTab] = React.useState<"queue" | "run" | "reports">("queue");
  const [statusFilter, setStatusFilter] = React.useState("pending");
  const [kindFilter, setKindFilter] = React.useState("all");
  const [gapSinceHours, setGapSinceHours] = React.useState("72");
  const [items, setItems] = React.useState<DreamQueueItem[]>([]);
  const [itemDetails, setItemDetails] = React.useState<Record<string, DreamQueueItem>>({});
  const itemDetailsRef = React.useRef<Record<string, DreamQueueItem>>({});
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
  const [confirmResetCursorOpen, setConfirmResetCursorOpen] = React.useState(false);
  const [runningDream, setRunningDream] = React.useState(false);
  const [runError, setRunError] = React.useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = React.useState(0);
  const runAbortRef = React.useRef<AbortController | null>(null);
  const [runOutput, setRunOutput] = React.useState<Record<string, unknown> | null>(null);
  const [reports, setReports] = React.useState<DreamReportItem[]>([]);
  const [reportMarkdownByRunId, setReportMarkdownByRunId] = React.useState<Record<string, string>>({});
  const reportCacheRef = React.useRef<Record<string, string>>({});
  const [loadingReports, setLoadingReports] = React.useState(false);
  const [livePreview, setLivePreview] = React.useState<DreamReportLivePreview | null>(null);
  const activeGroupRef = React.useRef(group);
  activeGroupRef.current = group;
  const activeTabRef = React.useRef(activeTab);
  activeTabRef.current = activeTab;
  const queueSeqRef = React.useRef(0);
  const reportsSeqRef = React.useRef(0);
  const scheduleSeqRef = React.useRef(0);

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
  const [schedIncludeReport, setSchedIncludeReport] = React.useState(true);
  const [savingSchedule, setSavingSchedule] = React.useState(false);

  const loadQueue = React.useCallback(async () => {
    const reqId = ++queueSeqRef.current;
    setLoading(true);
    try {
      const res = await api.dream.queue({
        group,
        status: statusFilter === "all" ? undefined : statusFilter,
        kind: kindFilter === "all" ? undefined : kindFilter,
        view: "summary",
        limit: 40,
        gapSinceHours: Number(gapSinceHours) || 72,
      });
      if (queueSeqRef.current !== reqId) return;
      itemDetailsRef.current = {};
      setItemDetails({});
      setItems(res.items);
      setCursor(res.cursor ?? null);
      setModelInfo(res.modelInfo ?? null);
      const count =
        typeof res.openGaps === "number"
          ? res.openGaps
          : (res.openGaps?.totalOpen ?? 0);
      setOpenGaps(count);
    } catch (err) {
      if (queueSeqRef.current !== reqId) return;
      setItems([]);
      setCursor(null);
      setOpenGaps(0);
      pushToast({
        tone: "error",
        title: "加载 Dream 队列失败",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      if (queueSeqRef.current === reqId) {
        setLoading(false);
      }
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
    setSchedIncludeReport(
      res.config.includeReport ?? (res.scope === "default" ? true : false)
    );
  }, []);

  const loadSchedule = React.useCallback(async () => {
    const reqId = ++scheduleSeqRef.current;
    try {
      const res = await api.dream.schedule(group);
      if (scheduleSeqRef.current !== reqId) return;
      hydrateSchedule(res);
    } catch {
      // keep quiet on initial load if unsupported
    }
  }, [group, hydrateSchedule]);

  const loadReports = React.useCallback(async () => {
    const reqId = ++reportsSeqRef.current;
    setLoadingReports(true);
    try {
      const res = await api.dream.reports({ group, limit: 15, includeReport: false });
      if (reportsSeqRef.current !== reqId) return;
      setReports(res.items);
    } catch {
      if (reportsSeqRef.current === reqId) {
        setReports([]);
      }
    } finally {
      if (reportsSeqRef.current === reqId) {
        setLoadingReports(false);
      }
    }
  }, [group]);

  const handleLoadItemDetail = React.useCallback(
    async (itemId: string): Promise<DreamQueueItem> => {
      const cached = itemDetailsRef.current[itemId];
      if (cached) return cached;
      const reqGroup = group;
      const res = await api.dream.itemDetail(itemId, { group: reqGroup });
      if (activeGroupRef.current === reqGroup) {
        itemDetailsRef.current = { ...itemDetailsRef.current, [itemId]: res.item };
        setItemDetails((prev) => ({ ...prev, [itemId]: res.item }));
      }
      return res.item;
    },
    [group]
  );

  const handleLoadReport = React.useCallback(
    async (runId: string): Promise<string> => {
      const cached = reportCacheRef.current[runId];
      if (cached !== undefined) return cached;
      const reqGroup = group;
      const res = await api.dream.reportDetail(runId, { group: reqGroup });
      const md = res.report.reportMarkdown;
      if (activeGroupRef.current === reqGroup) {
        reportCacheRef.current = { ...reportCacheRef.current, [runId]: md };
        setReportMarkdownByRunId((prev) => ({ ...prev, [runId]: md }));
      }
      return md;
    },
    [group]
  );

  React.useEffect(() => {
    queueSeqRef.current++;
    reportsSeqRef.current++;
    scheduleSeqRef.current++;
    setScheduleData(null);
    setLivePreview(null);
    setRunOutput(null);
    setRunError(null);
    itemDetailsRef.current = {};
    setItemDetails({});
    setItems([]);
    setCursor(null);
    setConfirmResetCursorOpen(false);
    setOpenGaps(0);
    reportCacheRef.current = {};
    setReportMarkdownByRunId({});
    setReports([]);
  }, [group]);

  React.useEffect(() => {
    void loadQueue();
  }, [loadQueue, refreshTick]);

  React.useEffect(() => {
    if (activeTab !== "reports") return;
    void loadReports();
  }, [activeTab, loadReports, refreshTick]);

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
        title: action === "approve" ? "已通过提案" : "已拒绝提案",
        detail: itemId,
      });
      await loadQueue();
    } catch (err) {
      pushToast({
        tone: "error",
        title: `审核操作失败 (${action})`,
        detail: err instanceof Error ? err.message : "Unknown error",
      });
      throw err;
    }
  };

  const handleDreamRun = async (e: React.FormEvent) => {
    e.preventDefault();
    const runGroup = group;
    setRunError(null);
    setRunningDream(true);
    const clampedSinceHours = Math.max(1, Math.min(720, Math.trunc(Number(sinceHours) || 24)));
    const controller = new AbortController();
    runAbortRef.current = controller;
    try {
      const res = await api.dream.run(
        {
          group: runGroup,
          mode: runMode,
          sinceHours: clampedSinceHours,
          dryRun,
          demo,
          includeReport,
          useCursor,
        },
        { signal: controller.signal }
      );
      if (activeGroupRef.current === runGroup) {
        setRunOutput(res);
        if (typeof res.reportMarkdown === "string" && res.reportMarkdown.trim().length > 0) {
          const previewRunId = typeof res.runId === "string" ? res.runId : String(Date.now());
          if (typeof res.runId === "string") {
            reportCacheRef.current = { ...reportCacheRef.current, [res.runId]: res.reportMarkdown };
            setReportMarkdownByRunId((prev) => ({ ...prev, [res.runId as string]: res.reportMarkdown as string }));
          }
          setLivePreview({
            id: previewRunId,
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
        if (activeTabRef.current === "reports") {
          await Promise.all([loadQueue(), loadReports()]);
        } else {
          await loadQueue();
        }
      }
      pushToast({
        tone: "success",
        title: dryRun ? "Dream 试运行完成" : "Dream 周期执行完成",
        detail: `模式: ${runMode}`,
      });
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
        if (activeGroupRef.current === runGroup) {
          setRunError(msg);
        }
        pushToast({
          tone: "error",
          title: "Dream 运行失败",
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
    let succeeded = false;
    try {
      await api.dream.resetCursor(group);
      succeeded = true;
      pushToast({
        tone: "info",
        title: "已重置群消息增量游标",
        detail: `群 ${group}`,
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
      if (succeeded) {
        setConfirmResetCursorOpen(false);
      }
    }
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    const saveGroup = group;
    setSavingSchedule(true);
    try {
      const res = await api.dream.updateSchedule({
        group: saveGroup,
        enabled: schedEnabled,
        frequency: schedFrequency,
        dailyTime: schedDailyTime || "03:00",
        intervalHours: Number(schedIntervalHours) || 6,
        mode: schedMode,
        sinceHours: Number(schedSinceHours) || 24,
        maxMessages: Number(schedMaxMessages) || 200,
        maxGaps: scheduleData?.config.maxGaps ?? 100,
        maxLlmCalls: scheduleData?.config.maxLlmCalls ?? 4,
        demo: schedDemo,
        includeReport: schedIncludeReport,
      });
      if (activeGroupRef.current === saveGroup) {
        hydrateSchedule(res);
      }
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

  const nextRunText = scheduleData?.runtime.nextRunAt
    ? new Date(scheduleData.runtime.nextRunAt).toLocaleString()
    : "暂无计划";
  const groupDisplayName = formatGroupDisplayName(group, meta?.groupAliases);
  const summaryScopeBadge =
    scheduleData?.scope === "group"
      ? { label: "本群独立", variant: "cyan" as const }
      : scheduleData?.scope === "global-fallback"
        ? { label: "继承全局", variant: "violet" as const }
        : { label: schedEnabled ? "已启用" : "已暂停", variant: "neutral" as const };
  const frameScopeBadge =
    scheduleData?.scope === "group"
      ? { label: "本群独立策略", variant: "cyan" as const }
      : scheduleData?.scope === "global-fallback"
        ? { label: "继承全局默认", variant: "violet" as const }
        : { label: "未配置", variant: "neutral" as const };

  return (
    <div className="space-y-4">
      {/* Top 4-card lightweight summary */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-default bg-surface p-3.5 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted">待处理盲区</span>
            <Badge variant={openGaps > 5 ? "amber" : openGaps > 0 ? "violet" : "emerald"}>
              {openGaps > 5 ? "偏高" : openGaps > 0 ? "待处理" : "已清空"}
            </Badge>
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-primary">
            {openGaps}
          </div>
          <p className="mt-1 text-xs text-muted">
            统计窗口：最近 <span className="font-mono tabular-nums">{gapSinceHours || 72}</span> 小时
          </p>
        </div>

        <div className="rounded-xl border border-default bg-surface p-3.5 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted">队列提案数</span>
            <Badge variant="violet">当前筛选</Badge>
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-primary">
            {items.length}
          </div>
          <p className="mt-1 text-xs text-muted">
            {statusFilter === "pending"
              ? "待审核提案"
              : statusFilter === "approved"
                ? "已通过提案"
                : "已拒绝提案"}
          </p>
        </div>

        <div className="rounded-xl border border-default bg-surface p-3.5 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted">增量游标状态</span>
            <Badge variant={cursor ? "cyan" : "neutral"}>{cursor ? "已建立" : "未建立"}</Badge>
          </div>
          <div className="mt-1.5 truncate text-sm font-semibold text-primary">
            {cursor ? (
              <span className="font-mono tabular-nums">
                #{cursor.lastMessageId ?? cursor.lastRowId}
              </span>
            ) : (
              "未建立游标"
            )}
          </div>
          <p className="mt-1 truncate text-xs text-muted">
            {cursor
              ? `已推进至 ${formatRelativeTime(cursor.lastReceivedAt)}`
              : "首次运行将从窗口起点顺序提炼"}
          </p>
        </div>

        <div className="rounded-xl border border-default bg-surface p-3.5 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted">本群自动定时</span>
            <Badge variant={summaryScopeBadge.variant}>{summaryScopeBadge.label}</Badge>
          </div>
          <div className="mt-1.5 text-sm font-semibold text-primary">
            {schedEnabled ? "运行中" : "已暂停"}
          </div>
          <p className="mt-1 truncate text-xs text-muted">
            下次运行：<span className="font-mono tabular-nums">{nextRunText}</span>
          </p>
        </div>
      </div>

      {/* Focused 3 Sub-Tabs */}
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as "queue" | "run" | "reports")}
      >
        <TabsList>
          <TabsTrigger value="queue">
            待审核提案
            <Badge variant="violet" className="ml-1 font-mono tabular-nums">
              {items.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="run">运行与定时</TabsTrigger>
          <TabsTrigger value="reports">
            群聊日报
            {reports.length > 0 || livePreview ? (
              <Badge variant="neutral" className="ml-1 font-mono tabular-nums">
                {reports.length + (livePreview && !reports.some((r) => r.runId === livePreview.id) ? 1 : 0)}
              </Badge>
            ) : null}
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Pending / Review Queue */}
        <TabsContent value="queue">
          <HudFrame
            tag="审核"
            title="Dream 提案审核队列"
            subtitle="审阅由群聊提炼、盲区补充与评测晋升生成的候选提案"
            rightSlot={
              <Badge variant="violet" className="font-mono tabular-nums">
                {items.length} 条
              </Badge>
            }
          >
            <div className="mb-4 grid gap-3 rounded-xl border border-default bg-subtle/50 p-3 sm:grid-cols-3">
              <FormField label="审核状态" className="space-y-1">
                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="pending">待审核</SelectItem>
                    <SelectItem value="approved">已通过</SelectItem>
                    <SelectItem value="rejected">已拒绝</SelectItem>
                  </SelectContent>
                </Select>
              </FormField>
              <FormField label="提案类型" className="space-y-1">
                <Select value={kindFilter} onValueChange={setKindFilter}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部</SelectItem>
                    <SelectItem value="gap-fill-kb">知识补充</SelectItem>
                    <SelectItem value="gap-promote-eval">评测晋升</SelectItem>
                    <SelectItem value="group-distill">群聊提炼</SelectItem>
                    <SelectItem value="source-tag-enrich">标签增强</SelectItem>
                  </SelectContent>
                </Select>
              </FormField>
              <FormField label="盲区统计窗口 (小时)" className="space-y-1">
                <Input
                  type="number"
                  min={1}
                  max={720}
                  value={gapSinceHours}
                  onChange={(e) => setGapSinceHours(e.target.value)}
                  className="h-8 font-mono text-xs tabular-nums"
                />
              </FormField>
            </div>

            {loading && !items.length ? (
              <StatusBanner tone="loading" className="items-center rounded-xl p-6">
                正在加载 Dream 候选提案...
              </StatusBanner>
            ) : !items.length ? (
              <div className="rounded-xl border border-dashed border-default bg-subtle/40 py-10 text-center text-xs text-muted">
                当前筛选条件下暂无 Dream 提案。
              </div>
            ) : (
              <div className="grid gap-4 xl:grid-cols-2">
                {items.map((item) => (
                  <QuestCard
                    key={item.id}
                    item={itemDetails[item.id] ?? item}
                    readonly={readonly}
                    onReview={handleReview}
                    onLoadDetail={handleLoadItemDetail}
                  />
                ))}
              </div>
            )}
          </HudFrame>
        </TabsContent>

        {/* Tab 2: Run & Schedule */}
        <TabsContent value="run" className="space-y-4">
          {/* Manual Dream Cycle */}
          <HudFrame
            tag="执行"
            title="手动执行 Dream 周期"
            subtitle="将近期群聊与盲区汇总为知识库草稿或生成群聊日报"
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
                <Sparkles className="h-4 w-4 text-violet-text" />
              </div>
            }
          >
            <form onSubmit={handleDreamRun} className="space-y-4">
              {/* Incremental Cursor Status Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-default bg-subtle px-3 py-2.5 text-xs">
                <div className="text-secondary">
                  <span className="mr-2 font-medium text-muted">群消息增量游标</span>
                  {cursor ? (
                    <span className="text-primary">
                      已推进至{" "}
                      <span className="font-mono tabular-nums">
                        {formatRelativeTime(cursor.lastReceivedAt)}
                      </span>{" "}
                      · 消息{" "}
                      <span className="font-mono tabular-nums">
                        #{cursor.lastMessageId ?? cursor.lastRowId}
                      </span>
                    </span>
                  ) : (
                    <span className="text-muted">未建立游标（首次将从窗口起点顺序提炼）</span>
                  )}
                </div>
                <TactileButton
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={readonly || resettingCursor || !cursor}
                  onClick={() => setConfirmResetCursorOpen(true)}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {resettingCursor ? "重置中..." : "重置游标"}
                </TactileButton>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <FormField label="执行模式" className="space-y-1">
                  <Select value={runMode} onValueChange={setRunMode} disabled={readonly}>
                    <SelectTrigger className="text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">全部 (all)</SelectItem>
                      <SelectItem value="gaps">仅盲区 (gaps)</SelectItem>
                      <SelectItem value="group">仅群聊 (group)</SelectItem>
                    </SelectContent>
                  </Select>
                </FormField>
                <FormField label="回溯小时数" className="space-y-1">
                  <Input
                    type="number"
                    min={1}
                    max={720}
                    value={sinceHours}
                    onChange={(e) => setSinceHours(e.target.value)}
                    disabled={readonly}
                    className="font-mono tabular-nums"
                  />
                </FormField>
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-secondary">
                <label className="flex min-h-6 cursor-pointer items-center gap-2 py-1">
                  <input
                    type="checkbox"
                    checked={dryRun}
                    onChange={(e) => setDryRun(e.target.checked)}
                    disabled={readonly}
                    className="accent-accent"
                  />
                  仅预览不入库 (dryRun)
                </label>
                <label className="flex min-h-6 cursor-pointer items-center gap-2 py-1">
                  <input
                    type="checkbox"
                    checked={demo}
                    onChange={(e) => setDemo(e.target.checked)}
                    disabled={readonly}
                    className="accent-accent"
                  />
                  演示模式 (demo)
                </label>
                <label className="flex min-h-6 cursor-pointer items-center gap-2 py-1">
                  <input
                    type="checkbox"
                    checked={includeReport}
                    onChange={(e) => setIncludeReport(e.target.checked)}
                    disabled={readonly}
                    className="accent-accent"
                  />
                  生成日报 (includeReport)
                </label>
                <label className="flex min-h-6 cursor-pointer items-center gap-2 py-1">
                  <input
                    type="checkbox"
                    checked={useCursor}
                    onChange={(e) => setUseCursor(e.target.checked)}
                    disabled={readonly}
                    className="accent-accent"
                  />
                  增量游标 (useCursor)
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <TactileButton type="submit" variant="violet" disabled={readonly || runningDream}>
                  <Play className="h-3.5 w-3.5" />
                  {runningDream ? `执行中... (${elapsedSec}s)` : "运行 Dream 周期"}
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
                <StatusBanner
                  tone="error"
                  className="p-3"
                  actions={
                    <>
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
                    </>
                  }
                >
                  <div className="break-all font-mono">{runError}</div>
                </StatusBanner>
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
                    const hasReport =
                      typeof runOutput.reportMarkdown === "string" &&
                      runOutput.reportMarkdown.trim().length > 0;
                    const hasProposals = (createdCount ?? 0) > 0 || previewCount > 0;

                    return (
                      <div
                        role="status"
                        aria-live="polite"
                        aria-atomic="true"
                        className="space-y-3 rounded-xl border border-default bg-subtle/60 p-3.5"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          {isDryRun ? <Badge variant="amber">试运行 · 未写入队列</Badge> : null}
                          <Badge variant="cyan" className="font-mono tabular-nums">
                            消息读取: {typeof messagesRead === "number" ? messagesRead : "—"}
                          </Badge>
                          {isDryRun ? (
                            <>
                              <Badge variant="amber" className="font-mono tabular-nums">
                                盲区扫描: {typeof runOutput.gapsRead === "number" ? runOutput.gapsRead : "—"}
                              </Badge>
                              <Badge variant="emerald" className="font-mono tabular-nums">
                                预览提案: {previewCount}
                              </Badge>
                            </>
                          ) : (
                            <>
                              <Badge variant="amber" className="font-mono tabular-nums">
                                盲区处理: {typeof gapsHandled === "number" ? gapsHandled : "—"}
                              </Badge>
                              <Badge variant="emerald" className="font-mono tabular-nums">
                                新增提案: {typeof createdCount === "number" ? createdCount : "—"}
                              </Badge>
                            </>
                          )}
                          <Badge variant="violet" className="font-mono tabular-nums">
                            剩余未读: {typeof remaining === "number" ? remaining : "—"}
                          </Badge>
                          {typeof modelLabel === "string" && modelLabel ? (
                            <Badge variant="neutral">模型: {modelLabel}</Badge>
                          ) : null}
                        </div>

                        {hasReport || hasProposals ? (
                          <div className="flex flex-wrap items-center gap-2">
                            {hasReport ? (
                              <TactileButton
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => setActiveTab("reports")}
                              >
                                查看群聊日报
                                <ArrowRight className="h-3.5 w-3.5" />
                              </TactileButton>
                            ) : null}
                            {hasProposals ? (
                              <TactileButton
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => setActiveTab("queue")}
                              >
                                查看待审核提案
                                <ArrowRight className="h-3.5 w-3.5" />
                              </TactileButton>
                            ) : null}
                          </div>
                        ) : null}

                        {isDryRun ? (
                          <div className="text-xs text-warn-text">
                            当前为 dryRun 预览模式，不会写入待审队列或保存日报；取消勾选“仅预览不入库”后再次运行即可正式入库。
                          </div>
                        ) : null}

                        <details className="group">
                          <summary className="cursor-pointer select-none text-xs text-muted hover:text-primary">
                            查看原始运行 JSON
                          </summary>
                          <ScrollableRegion
                            as="pre"
                            aria-label="Dream 运行原始 JSON"
                            className="mt-2 max-h-48 overflow-auto rounded-lg border border-default bg-surface p-3 font-mono text-[11px] text-secondary"
                          >
                            {JSON.stringify(sanitizedRunOutput, null, 2)}
                          </ScrollableRegion>
                        </details>
                      </div>
                    );
                  })()
                : null}
            </form>
          </HudFrame>

          {/* Auto Dream Schedule */}
          <HudFrame
            tag="定时"
            title="定时自动执行策略"
            subtitle={`管理台运行期间将针对「${groupDisplayName}」按本群策略自动增量运行`}
            status={schedEnabled ? "online" : "neutral"}
            rightSlot={
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={frameScopeBadge.variant}>{frameScopeBadge.label}</Badge>
                <Badge variant={schedEnabled ? "emerald" : "neutral"}>
                  {schedEnabled ? "已启用" : "已暂停"}
                </Badge>
                <Clock className="h-4 w-4 text-muted" />
              </div>
            }
          >
            <form onSubmit={handleSaveSchedule} className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-default bg-subtle px-3 py-2.5">
                <label className="flex min-h-6 cursor-pointer items-center gap-2 py-1 text-xs font-medium text-primary">
                  <input
                    type="checkbox"
                    checked={schedEnabled}
                    onChange={(e) => setSchedEnabled(e.target.checked)}
                    disabled={readonly}
                    className="h-4 w-4 accent-accent"
                  />
                  启用定时自动运行
                </label>
                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex min-h-6 cursor-pointer items-center gap-2 py-1 text-xs text-secondary">
                    <input
                      type="checkbox"
                      checked={schedIncludeReport}
                      onChange={(e) => setSchedIncludeReport(e.target.checked)}
                      disabled={readonly}
                      className="accent-accent"
                    />
                    自动生成群聊日报 (includeReport)
                  </label>
                  <label className="flex min-h-6 cursor-pointer items-center gap-2 py-1 text-xs text-secondary">
                    <input
                      type="checkbox"
                      checked={schedDemo}
                      onChange={(e) => setSchedDemo(e.target.checked)}
                      disabled={readonly}
                      className="accent-accent"
                    />
                    演示模式 (demo)
                  </label>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <FormField label="执行频率" className="space-y-1">
                  <Select
                    value={schedFrequency}
                    onValueChange={(v) => setSchedFrequency(v as DreamScheduleFrequency)}
                    disabled={readonly}
                  >
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="daily">每日定时</SelectItem>
                      <SelectItem value="interval">每 N 小时</SelectItem>
                    </SelectContent>
                  </Select>
                </FormField>

                {schedFrequency === "daily" ? (
                  <FormField label="每日运行时间 (HH:MM)" className="space-y-1">
                    <Input
                      type="time"
                      value={schedDailyTime}
                      onChange={(e) => setSchedDailyTime(e.target.value)}
                      disabled={readonly}
                      className="h-9 font-mono text-xs tabular-nums"
                    />
                  </FormField>
                ) : (
                  <FormField label="间隔小时数" className="space-y-1">
                    <Input
                      type="number"
                      min={1}
                      max={168}
                      value={schedIntervalHours}
                      onChange={(e) => setSchedIntervalHours(e.target.value)}
                      disabled={readonly}
                      className="h-9 font-mono text-xs tabular-nums"
                    />
                  </FormField>
                )}

                <FormField label="运行模式" className="space-y-1">
                  <Select
                    value={schedMode}
                    onValueChange={(v) => setSchedMode(v as "all" | "gaps" | "group")}
                    disabled={readonly}
                  >
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">全部 (all)</SelectItem>
                      <SelectItem value="gaps">仅盲区 (gaps)</SelectItem>
                      <SelectItem value="group">仅群聊 (group)</SelectItem>
                    </SelectContent>
                  </Select>
                </FormField>

                <FormField label="回溯窗口 (小时)" className="space-y-1">
                  <Input
                    type="number"
                    min={1}
                    max={720}
                    value={schedSinceHours}
                    onChange={(e) => setSchedSinceHours(e.target.value)}
                    disabled={readonly}
                    className="h-9 font-mono text-xs tabular-nums"
                  />
                </FormField>

                <FormField label="单批最大消息数" className="space-y-1">
                  <Input
                    type="number"
                    min={1}
                    max={500}
                    value={schedMaxMessages}
                    onChange={(e) => setSchedMaxMessages(e.target.value)}
                    disabled={readonly}
                    className="h-9 font-mono text-xs tabular-nums"
                  />
                </FormField>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-default pt-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
                    <span>
                      上次运行：{" "}
                      <span className="font-mono tabular-nums text-primary">
                        {scheduleData?.config.lastRunAt
                          ? formatRelativeTime(scheduleData.config.lastRunAt)
                          : "—"}
                      </span>
                    </span>
                    <span className="text-border-strong">|</span>
                    <span className="flex items-center gap-1.5">
                      上次状态：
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
                        <span className="text-primary">—</span>
                      )}
                    </span>
                    <span className="text-border-strong">|</span>
                    <span>
                      下次预计：{" "}
                      <span className="font-mono tabular-nums text-primary">
                        {scheduleData?.runtime.nextRunAt
                          ? new Date(scheduleData.runtime.nextRunAt).toLocaleString()
                          : "—"}
                      </span>
                    </span>
                  </div>
                  {scheduleData?.config.lastSummary ? (
                    <div className="text-xs text-secondary">
                      最近摘要：{scheduleData.config.lastSummary}
                    </div>
                  ) : null}
                </div>

                <TactileButton type="submit" size="sm" disabled={readonly || savingSchedule}>
                  <Save className="h-3.5 w-3.5" />
                  {savingSchedule ? "保存中..." : "保存定时策略"}
                </TactileButton>
              </div>
            </form>
          </HudFrame>
        </TabsContent>

        {/* Tab 3: Daily Reports */}
        <TabsContent value="reports">
          <DailyReportCard
            reports={reports}
            reportMarkdownByRunId={reportMarkdownByRunId}
            onLoadReport={handleLoadReport}
            livePreview={livePreview}
            loading={loadingReports}
          />
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        open={confirmResetCursorOpen}
        onOpenChange={setConfirmResetCursorOpen}
        title="确认重置群消息增量游标"
        description={
          <>
            即将重置群 <span className="font-medium text-primary">{groupDisplayName}</span> 当前位于{" "}
            <code className="font-mono text-xs tabular-nums">
              #{cursor?.lastMessageId ?? cursor?.lastRowId ?? "—"}
            </code>{" "}
            的增量游标。重置后，下次 Dream 运行将从回溯窗口起点重新扫描群消息。
          </>
        }
        confirmLabel="确认重置游标"
        busyLabel="重置中..."
        cancelLabel="取消"
        confirmVariant="amber"
        busy={resettingCursor}
        onConfirm={handleResetCursor}
      />
    </div>
  );
}
