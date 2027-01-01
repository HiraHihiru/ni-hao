import * as React from "react";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  Inbox,
  Search,
} from "lucide-react";
import type {
  MessageLedgerState,
  MetaData,
  OpsDiagnoseData,
  RecentMessageItem,
  TraceDetailView,
  TraceFileItem,
} from "@/types/api";
import { api } from "@/lib/api";
import {
  cn,
  formatBytes,
  formatDurationMs,
  formatGroupDisplayName,
  formatRelativeTime,
} from "@/lib/utils";
import {
  ModelTelemetryStrip,
  StageTimeline,
  TraceDetailPanel,
} from "@/components/sasuga/diagnostic-timeline";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import {
  DataTable,
  DataTableBody,
  DataTableCaption,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  DataTableRowTrigger,
} from "@/components/ui/data-table";
import { ScrollableRegion } from "@/components/ui/scrollable-region";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { LiveStatus } from "@/components/ui/live-status";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SegmentedControl, ToggleButton } from "@/components/ui/toggle-button";
import { useToast } from "@/components/ui/toast";

interface DiagnosticsViewProps {
  group: string;
  meta: MetaData | null;
  refreshTick: number;
}

const PAGE_LIMIT = 15;

const STATE_FILTERS: Array<{ value: "all" | MessageLedgerState; label: string }> = [
  { value: "all", label: "全部" },
  { value: "sent", label: "已发送 sent" },
  { value: "failed", label: "失败 failed" },
  { value: "uncertain", label: "未知/待确认 uncertain" },
  { value: "processing", label: "处理中 processing" },
  { value: "sending", label: "发送中 sending" },
];

function stateBadgeVariant(state: string): BadgeProps["variant"] {
  switch (state) {
    case "sent":
      return "emerald";
    case "failed":
      return "crimson";
    case "uncertain":
      return "amber";
    case "processing":
    case "sending":
      return "cyan";
    default:
      return "neutral";
  }
}

function ledgerStateLabel(state: unknown): string {
  switch (state) {
    case "sent":
      return "已发送";
    case "failed":
      return "失败";
    case "uncertain":
      return "待确认";
    case "processing":
      return "处理中";
    case "sending":
      return "发送中";
    default:
      return "—";
  }
}

function runtimeStatusLabel(status: string | undefined): string {
  switch (status) {
    case "observed-live":
      return "在线运行";
    case "stale":
      return "心跳过期";
    case "not-running":
      return "未运行";
    case "process-replaced":
      return "进程已替换";
    case "different-database":
      return "库路径不匹配";
    case "schema-incomplete":
      return "库表未就绪";
    case "unavailable":
      return "不可探测";
    case "not-recorded":
      return "无记录";
    default:
      return "—";
  }
}

function connectionLabel(conn: string | undefined): string {
  switch (conn) {
    case "connected":
      return "已连接";
    case "connecting":
      return "连接中";
    case "disconnected":
      return "已断开";
    case "unknown":
      return "未知";
    default:
      return "—";
  }
}

export function DiagnosticsView({ group, meta, refreshTick }: DiagnosticsViewProps) {
  const { pushToast } = useToast();
  const [activeTab, setActiveTab] = React.useState<"pipeline" | "traces">("pipeline");
  const [messageId, setMessageId] = React.useState("");
  const [selectedMessageId, setSelectedMessageId] = React.useState<string | null>(null);
  const [diagnosing, setDiagnosing] = React.useState(false);
  const [diagnosis, setDiagnosis] = React.useState<OpsDiagnoseData | null>(null);
  const diagnoseSeqRef = React.useRef(0);
  const messagesSeqRef = React.useRef(0);
  const tracesSeqRef = React.useRef(0);
  const inspectorRef = React.useRef<HTMLDivElement | null>(null);

  const [stateFilter, setStateFilter] = React.useState<"all" | MessageLedgerState>("all");
  const [offset, setOffset] = React.useState(0);
  const [recentMessages, setRecentMessages] = React.useState<RecentMessageItem[]>([]);
  const [totalMessages, setTotalMessages] = React.useState(0);
  const [hasMoreMessages, setHasMoreMessages] = React.useState(false);
  const [loadingMessages, setLoadingMessages] = React.useState(false);

  const [traceScope, setTraceScope] = React.useState<"current" | "all">("current");
  const [traces, setTraces] = React.useState<TraceFileItem[]>([]);
  const [totalTraces, setTotalTraces] = React.useState<number | null>(null);
  const [loadingTraces, setLoadingTraces] = React.useState(false);
  const [selectedTraceName, setSelectedTraceName] = React.useState<string | null>(null);
  const [traceDetail, setTraceDetail] = React.useState<Record<string, unknown> | null>(null);
  const [loadingTraceDetail, setLoadingTraceDetail] = React.useState(false);

  const tracesEnabled = meta?.capabilities?.traces ?? true;

  React.useEffect(() => {
    diagnoseSeqRef.current++;
    messagesSeqRef.current++;
    tracesSeqRef.current++;
    setOffset(0);
    setMessageId("");
    setSelectedMessageId(null);
    setDiagnosis(null);
    setDiagnosing(false);
    setRecentMessages([]);
    setTotalMessages(0);
    setHasMoreMessages(false);
    setTraces([]);
    setTotalTraces(null);
    setSelectedTraceName(null);
    setTraceDetail(null);
  }, [group]);

  React.useEffect(() => {
    setOffset(0);
  }, [stateFilter]);

  const loadRecentMessages = React.useCallback(async () => {
    const reqId = ++messagesSeqRef.current;
    setLoadingMessages(true);
    try {
      const res = await api.ops.messages({
        group,
        state: stateFilter === "all" ? undefined : stateFilter,
        offset,
        limit: PAGE_LIMIT,
      });
      if (messagesSeqRef.current !== reqId) return;
      setRecentMessages(res.items);
      setTotalMessages(res.total);
      setHasMoreMessages(res.hasMore);
    } catch (err) {
      if (messagesSeqRef.current !== reqId) return;
      setRecentMessages([]);
      setTotalMessages(0);
      setHasMoreMessages(false);
      pushToast({
        tone: "error",
        title: "加载最近消息失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      if (messagesSeqRef.current === reqId) {
        setLoadingMessages(false);
      }
    }
  }, [group, stateFilter, offset, pushToast]);

  React.useEffect(() => {
    if (activeTab !== "pipeline") return;
    void loadRecentMessages();
  }, [activeTab, loadRecentMessages, refreshTick]);

  const loadTraces = React.useCallback(async () => {
    if (!tracesEnabled) return;
    const reqId = ++tracesSeqRef.current;
    setLoadingTraces(true);
    try {
      const res = await api.ops.traces(traceScope === "current" ? group : undefined);
      if (tracesSeqRef.current !== reqId) return;
      setTraces(res.files);
      setTotalTraces(res.total);
    } catch (err) {
      if (tracesSeqRef.current !== reqId) return;
      pushToast({
        tone: "error",
        title: "加载 Trace 文件失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      if (tracesSeqRef.current === reqId) {
        setLoadingTraces(false);
      }
    }
  }, [tracesEnabled, traceScope, group, pushToast]);

  React.useEffect(() => {
    if (activeTab !== "traces") return;
    void loadTraces();
  }, [activeTab, loadTraces, refreshTick]);

  const runDiagnose = React.useCallback(
    async (rawId: string) => {
      const targetId = rawId.trim();
      if (!targetId) return;
      const reqId = ++diagnoseSeqRef.current;
      setSelectedMessageId(targetId);
      setDiagnosing(true);
      try {
        const res = await api.ops.diagnose(group, targetId);
        if (diagnoseSeqRef.current !== reqId) return;
        setDiagnosis(res);
      } catch (err) {
        if (diagnoseSeqRef.current !== reqId) return;
        pushToast({
          tone: "error",
          title: "消息诊断失败",
          detail: err instanceof Error ? err.message : "未知错误",
        });
      } finally {
        if (diagnoseSeqRef.current === reqId) {
          setDiagnosing(false);
        }
      }
    },
    [group, pushToast]
  );

  const handleDiagnoseSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runDiagnose(messageId);
  };

  const handleSelectRecentMessage = (item: RecentMessageItem) => {
    setMessageId(item.messageId);
    void runDiagnose(item.messageId);
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      inspectorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const openTrace = async (fileName: string) => {
    setSelectedTraceName(fileName);
    setTraceDetail(null);
    setLoadingTraceDetail(true);
    try {
      const detail = await api.ops.traceDetail(fileName);
      setTraceDetail(detail);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "读取 Trace 详情失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setLoadingTraceDetail(false);
    }
  };

  return (
    <div className="space-y-4">
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v === "traces" ? "traces" : "pipeline")}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList className="w-full sm:w-auto">
            <TabsTrigger value="pipeline" className="flex-1 sm:flex-initial">
              <Activity className="h-3.5 w-3.5" />
              消息流水诊断
            </TabsTrigger>
            <TabsTrigger value="traces" className="flex-1 sm:flex-initial">
              <FileText className="h-3.5 w-3.5" />
              <span>脱敏 Trace 文件</span>
              {totalTraces !== null ? (
                <span className="rounded-full bg-subtle px-1.5 py-0.5 text-[11px] tabular-nums text-muted">
                  {totalTraces}
                </span>
              ) : null}
            </TabsTrigger>
          </TabsList>

          {meta?.links?.phoenixUiUrl ? (
            <TactileButton
              href={meta.links.phoenixUiUrl}
              size="sm"
              variant="outline"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              打开 Phoenix UI
            </TactileButton>
          ) : null}
        </div>

        {/* Tab 1: 消息流水诊断 */}
        <TabsContent value="pipeline" className="mt-4 space-y-4">
          {/* 顶部查询栏 + 状态筛选胶囊 */}
          <div className="rounded-xl border border-default bg-surface p-4 shadow-[var(--shadow-card)] space-y-3">
            <form onSubmit={handleDiagnoseSubmit} className="flex flex-col gap-2.5 sm:flex-row">
              <FormField label="OneBot 消息 ID" hideLabel className="flex-1">
                <Input
                  value={messageId}
                  onChange={(e) => setMessageId(e.target.value)}
                  placeholder="输入 OneBot 数字 messageId（例如 9001）"
                  className="font-mono tabular-nums"
                />
              </FormField>
              <TactileButton type="submit" disabled={diagnosing || !messageId.trim()}>
                <Search className="h-3.5 w-3.5" />
                {diagnosing ? "诊断中..." : "诊断"}
              </TactileButton>
            </form>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="消息状态筛选">
                {STATE_FILTERS.map((f) => {
                  const active = stateFilter === f.value;
                  return (
                    <ToggleButton
                      key={f.value}
                      pressed={active}
                      variant="pill"
                      size="sm"
                      onClick={() => setStateFilter(f.value)}
                    >
                      {f.label}
                    </ToggleButton>
                  );
                })}
              </div>
              <span className="text-xs text-muted tabular-nums">
                共 {totalMessages} 条记录
              </span>
            </div>
          </div>

          {/* 桌面端主从双栏布局 */}
          <div className="grid gap-5 lg:grid-cols-12 lg:items-start">
            {/* 左侧：最近消息列表 */}
            <div className="lg:col-span-5 rounded-xl border border-default bg-surface shadow-[var(--shadow-card)] overflow-hidden">
              <div className="flex items-center justify-between border-b border-default px-4 py-3">
                <div>
                  <h2 className="text-sm font-semibold text-primary">最近消息列表</h2>
                  <p className="text-xs text-muted">点击任意记录自动加载右侧诊断详情</p>
                </div>
                {offset > 0 || hasMoreMessages ? (
                  <div className="flex items-center gap-1.5">
                    <TactileButton
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={offset === 0 || loadingMessages}
                      onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
                      aria-label="上一页"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      上一页
                    </TactileButton>
                    <TactileButton
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!hasMoreMessages || loadingMessages}
                      onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
                      aria-label="下一页"
                    >
                      下一页
                      <ChevronRight className="h-3.5 w-3.5" />
                    </TactileButton>
                  </div>
                ) : null}
              </div>

              <div className="p-3">
                <LiveStatus
                  variant="centered"
                  loading={loadingMessages && !recentMessages.length}
                  message={
                    loadingMessages && !recentMessages.length ? "正在读取群聊消息账本..." : null
                  }
                />
                {loadingMessages && !recentMessages.length ? null : !recentMessages.length ? (
                  <div className="py-10 text-center text-xs text-muted">
                    {stateFilter === "all"
                      ? "当前群暂无消息记录；可在上方输入 messageId 手动查询。"
                      : `当前筛选（${stateFilter}）下暂无消息记录。`}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {recentMessages.map((item) => {
                      const selected = selectedMessageId === item.messageId;
                      return (
                        <button
                          key={item.messageId}
                          type="button"
                          aria-current={selected ? "true" : undefined}
                          onClick={() => handleSelectRecentMessage(item)}
                          className={cn(
                            "w-full cursor-pointer rounded-lg border p-3 text-left transition-colors focus-ring",
                            selected
                              ? "border-accent-border border-l-[3px] border-l-accent bg-accent-soft forced-colors:border-[Highlight]"
                              : "border-control-border bg-subtle/50 hover:border-strong hover:bg-hover"
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              {selected ? (
                                <Check
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 shrink-0 text-accent-fg"
                                />
                              ) : null}
                              <Badge variant={stateBadgeVariant(item.state)}>{item.state}</Badge>
                              <span className="truncate font-mono text-xs font-medium tabular-nums text-primary">
                                #{item.messageId}
                              </span>
                            </div>
                            <span className="shrink-0 text-[11px] tabular-nums text-muted">
                              {item.lastRecordedAt
                                ? formatRelativeTime(item.lastRecordedAt)
                                : "—"}
                            </span>
                          </div>

                          <div className="mt-1.5 line-clamp-2 text-xs text-secondary">
                            {item.questionPreview || "（空内容）"}
                          </div>

                          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
                            <span className="tabular-nums">
                              {item.stageCount} 步 · {formatDurationMs(item.totalDurationMs)}
                            </span>
                            {item.lastErrorCategory ? (
                              <Badge variant="crimson">{item.lastErrorCategory}</Badge>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* 右侧：选中消息的诊断详情面板 */}
            <div
              ref={inspectorRef}
              className="lg:col-span-7 rounded-xl border border-default bg-surface shadow-[var(--shadow-card)] overflow-hidden"
            >
              <div className="flex items-center justify-between border-b border-default px-4 py-3">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-primary">
                    {selectedMessageId ? (
                      <span className="flex items-center gap-2">
                        <span>消息诊断详情</span>
                        <span className="font-mono text-xs tabular-nums text-accent-fg">
                          #{selectedMessageId}
                        </span>
                      </span>
                    ) : (
                      "消息诊断详情"
                    )}
                  </h2>
                  <p className="text-xs text-muted">
                    查看账本状态、运行态指标、处理阶段时间线与模型调用明细
                  </p>
                </div>
                {diagnosing ? (
                  <Badge variant="cyan">诊断中...</Badge>
                ) : diagnosis ? (
                  <Badge variant={stateBadgeVariant(diagnosis.status)}>{diagnosis.status}</Badge>
                ) : null}
              </div>

              <div className="p-4">
                <LiveStatus
                  variant="centered"
                  loading={diagnosing && !diagnosis}
                  message={diagnosing && !diagnosis ? "正在获取消息诊断数据..." : null}
                />
                {!diagnosis && !diagnosing ? (
                  <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-default bg-subtle/40 px-6 py-14 text-center">
                    <Inbox className="h-8 w-8 text-muted" />
                    <div className="mt-3 text-sm font-medium text-primary">
                      尚未选择要诊断的消息
                    </div>
                    <p className="mt-1 max-w-sm text-xs text-muted">
                      请从左侧「最近消息列表」点击任意消息，或在上方输入框填入 OneBot messageId 开始诊断。
                    </p>
                  </div>
                ) : diagnosis ? (
                  <div className="space-y-4">
                    {/* 4 个指标芯片 */}
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <div className="rounded-lg border border-default bg-subtle p-3">
                        <div className="text-[11px] text-muted">账本状态</div>
                        <div className="mt-1 text-xs font-semibold text-primary">
                          {ledgerStateLabel(diagnosis.ledgerState)}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-muted">
                          {diagnosis.ledgerState ? String(diagnosis.ledgerState) : diagnosis.status}
                        </div>
                      </div>
                      <div className="rounded-lg border border-default bg-subtle p-3">
                        <div className="text-[11px] text-muted">运行态</div>
                        <div className="mt-1 text-xs font-semibold text-primary">
                          {runtimeStatusLabel(diagnosis.runtimeStatus)}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-muted">
                          {diagnosis.runtimeStatus ?? "—"}
                        </div>
                      </div>
                      <div className="rounded-lg border border-default bg-subtle p-3">
                        <div className="text-[11px] text-muted">心跳延迟</div>
                        <div className="mt-1 text-xs font-semibold tabular-nums text-primary">
                          {formatDurationMs(diagnosis.heartbeatAgeMs)}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] tabular-nums text-muted">
                          {typeof diagnosis.attempts === "number"
                            ? `尝试 ${diagnosis.attempts} 次`
                            : "—"}
                        </div>
                      </div>
                      <div className="rounded-lg border border-default bg-subtle p-3">
                        <div className="text-[11px] text-muted">OneBot 连接</div>
                        <div className="mt-1 text-xs font-semibold text-primary">
                          {connectionLabel(diagnosis.connection)}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-muted">
                          {diagnosis.connection ?? "—"}
                        </div>
                      </div>
                    </div>

                    {/* 模型遥测概览 */}
                    <ModelTelemetryStrip
                      modelUsage={diagnosis.modelUsage}
                      modelProgress={diagnosis.modelProgress}
                    />

                    {/* 处理阶段时间线 */}
                    {diagnosis.stages && diagnosis.stages.length > 0 ? (
                      <StageTimeline stages={diagnosis.stages} />
                    ) : null}

                    {/* 默认折叠的原始状态 JSON */}
                    <details className="group rounded-lg border border-default bg-subtle/40">
                      <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2.5 text-xs font-medium text-secondary hover:text-primary">
                        <span>原始状态 JSON（stages / ledgerState / attempts / modelUsage）</span>
                        <ChevronDown className="h-4 w-4 text-muted transition-transform group-open:rotate-180" />
                      </summary>
                      <ScrollableRegion
                        as="pre"
                        aria-label="消息诊断原始状态 JSON"
                        className="max-h-80 overflow-auto border-t border-default bg-canvas p-3 font-mono text-[11px] leading-relaxed text-secondary"
                      >
                        {JSON.stringify(
                          {
                            ledgerState: diagnosis.ledgerState,
                            attempts: diagnosis.attempts,
                            stages: diagnosis.stages,
                            modelUsage: diagnosis.modelUsage,
                            modelProgress: diagnosis.modelProgress,
                          },
                          null,
                          2
                        )}
                      </ScrollableRegion>
                    </details>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </TabsContent>

        {/* Tab 2: 脱敏 Trace 文件 */}
        <TabsContent value="traces" className="mt-4">
          <div className="rounded-xl border border-default bg-surface shadow-[var(--shadow-card)] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-default px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-primary">脱敏 Trace 文件</h2>
                <p className="text-xs text-muted">点击任意文件在右侧抽屉查看脱敏后的链路 JSON</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <SegmentedControl
                  aria-label="Trace 范围筛选"
                  value={traceScope}
                  onValueChange={setTraceScope}
                  options={[
                    { value: "current", label: "仅当前群" },
                    { value: "all", label: "全部群" },
                  ]}
                />
                {totalTraces !== null ? <Badge variant="neutral">{totalTraces} 个文件</Badge> : null}
              </div>
            </div>

            <div className="p-4">
              <LiveStatus
                variant="centered"
                loading={tracesEnabled && loadingTraces && !traces.length}
                message={
                  tracesEnabled && loadingTraces && !traces.length
                    ? "正在扫描 Trace 目录..."
                    : null
                }
                className="py-8"
              />
              {!tracesEnabled ? (
                <div className="py-6 text-center text-xs text-muted">
                  当前服务端未开启 Trace 文件查看能力。
                </div>
              ) : loadingTraces && !traces.length ? null : !traces.length ? (
                <div className="py-8 text-center text-xs text-muted">
                  暂无已记录的 Trace 文件。
                </div>
              ) : (
                <>
                  <ScrollableRegion
                    aria-label="Trace 文件列表"
                    className="hidden overflow-x-auto md:block"
                  >
                    <DataTable className="text-xs">
                      <DataTableCaption srOnly>Trace 文件列表</DataTableCaption>
                      <DataTableHeader>
                        <DataTableRow className="border-b border-default text-xs font-medium text-muted">
                          <DataTableHead className="py-2.5 pr-3">Trace 文件</DataTableHead>
                          <DataTableHead className="py-2.5 px-3">所属群</DataTableHead>
                          <DataTableHead className="py-2.5 px-3 text-right">大小</DataTableHead>
                          <DataTableHead className="py-2.5 pl-3 text-right">更新时间</DataTableHead>
                        </DataTableRow>
                      </DataTableHeader>
                      <DataTableBody className="divide-y divide-default">
                        {traces.map((file) => (
                          <DataTableRow
                            key={file.name}
                            onRowClick={() => void openTrace(file.name)}
                            className="transition-colors hover:bg-hover"
                          >
                            <DataTableCell className="py-2.5 pr-3">
                              <DataTableRowTrigger
                                onClick={() => void openTrace(file.name)}
                                className="font-mono text-primary"
                              >
                                {file.name}
                              </DataTableRowTrigger>
                            </DataTableCell>
                            <DataTableCell className="py-2.5 px-3">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={file.group ? "cyan" : "neutral"}>
                                  {file.group
                                    ? formatGroupDisplayName(file.group, meta?.groupAliases)
                                    : "未标注"}
                                </Badge>
                                {file.messageId ? (
                                  <span className="font-mono text-[11px] tabular-nums text-muted">
                                    #{file.messageId}
                                  </span>
                                ) : null}
                              </div>
                            </DataTableCell>
                            <DataTableCell className="py-2.5 px-3 text-right tabular-nums text-secondary">
                              {formatBytes(file.bytes)}
                            </DataTableCell>
                            <DataTableCell className="py-2.5 pl-3 text-right tabular-nums text-muted">
                              {formatRelativeTime(file.updatedAt)}
                            </DataTableCell>
                          </DataTableRow>
                        ))}
                      </DataTableBody>
                    </DataTable>
                  </ScrollableRegion>

                  <div className="space-y-2 md:hidden">
                    {traces.map((file) => (
                      <button
                        key={file.name}
                        type="button"
                        onClick={() => void openTrace(file.name)}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-default bg-subtle/50 p-3 text-left transition-colors hover:bg-hover"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 truncate font-mono text-xs text-primary">
                            <FileText className="h-3.5 w-3.5 shrink-0 text-muted" />
                            <span className="truncate">{file.name}</span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            <Badge variant={file.group ? "cyan" : "neutral"}>
                              {file.group
                                ? formatGroupDisplayName(file.group, meta?.groupAliases)
                                : "未标注"}
                            </Badge>
                            {file.messageId ? (
                              <span className="font-mono text-[11px] tabular-nums text-muted">
                                #{file.messageId}
                              </span>
                            ) : null}
                            <span className="text-[11px] tabular-nums text-muted">
                              {formatRelativeTime(file.updatedAt)}
                            </span>
                          </div>
                        </div>
                        <span className="shrink-0 text-xs tabular-nums text-secondary">
                          {formatBytes(file.bytes)}
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>

      {/* Trace JSON Sheet */}
      <Sheet
        open={selectedTraceName !== null}
        onOpenChange={(open) => !open && setSelectedTraceName(null)}
      >
        <SheetContent>
          <SheetHeader>
            <SheetTitle className="font-mono text-sm">{selectedTraceName}</SheetTitle>
            <SheetDescription className="text-xs text-muted">
              脱敏后的链路追踪 JSON 详情，用于排查各阶段耗时与模型调用。
            </SheetDescription>
          </SheetHeader>
          <ScrollableRegion aria-label="Trace 详情内容" className="min-h-0 flex-1 overflow-auto pr-1">
            <LiveStatus
              variant="centered"
              loading={loadingTraceDetail}
              message={loadingTraceDetail ? "正在加载脱敏 Trace..." : null}
            />
            {loadingTraceDetail ? null : (
              <TraceDetailPanel detail={traceDetail as TraceDetailView | null} />
            )}
          </ScrollableRegion>
        </SheetContent>
      </Sheet>
    </div>
  );
}
