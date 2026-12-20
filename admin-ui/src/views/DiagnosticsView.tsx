import * as React from "react";
import {
  Activity,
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
  SearchMetaView,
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
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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

function attemptVariant(status: string): BadgeProps["variant"] {
  if (status === "ok") return "emerald";
  if (status === "empty" || status === "skipped-cooldown") return "amber";
  if (status === "failed") return "crimson";
  return "neutral";
}

function stageResultVariant(result: string): BadgeProps["variant"] {
  switch (result) {
    case "ok":
      return "emerald";
    case "failed":
    case "invalid":
      return "crimson";
    case "empty":
      return "amber";
    default:
      return "neutral";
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
  const [totalTraces, setTotalTraces] = React.useState(0);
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
    setTotalTraces(0);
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
    void loadRecentMessages();
  }, [loadRecentMessages, refreshTick]);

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
    void loadTraces();
  }, [loadTraces, refreshTick]);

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
              <span className="rounded-full bg-subtle px-1.5 py-0.5 text-[11px] tabular-nums text-muted">
                {totalTraces}
              </span>
            </TabsTrigger>
          </TabsList>

          {meta?.links?.phoenixUiUrl ? (
            <TactileButton
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                window.open(meta.links!.phoenixUiUrl!, "_blank", "noopener,noreferrer")
              }
            >
              <ExternalLink className="h-3.5 w-3.5" />
              打开 Phoenix UI
            </TactileButton>
          ) : null}
        </div>

        {/* Tab 1: 消息流水诊断 */}
        <TabsContent value="pipeline" className="mt-4 space-y-4">
          {/* 顶部查询栏 + 状态筛选胶囊 */}
          <div className="rounded-xl border border-default bg-surface p-4 shadow-[var(--shadow-card)] space-y-3">
            <form onSubmit={handleDiagnoseSubmit} className="flex flex-col gap-2.5 sm:flex-row">
              <Input
                value={messageId}
                onChange={(e) => setMessageId(e.target.value)}
                placeholder="输入 OneBot 数字 messageId（例如 9001）"
                className="flex-1 font-mono tabular-nums"
              />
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
                    <button
                      key={f.value}
                      type="button"
                      onClick={() => setStateFilter(f.value)}
                      className={cn(
                        "cursor-pointer rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                        active
                          ? "border-accent-border bg-accent-soft text-accent-fg"
                          : "border-default bg-subtle text-secondary hover:bg-hover hover:text-primary"
                      )}
                    >
                      {f.label}
                    </button>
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
                {loadingMessages && !recentMessages.length ? (
                  <div className="py-10 text-center text-xs text-muted">
                    正在读取群聊消息账本...
                  </div>
                ) : !recentMessages.length ? (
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
                          onClick={() => handleSelectRecentMessage(item)}
                          className={cn(
                            "w-full cursor-pointer rounded-lg border p-3 text-left transition-colors",
                            selected
                              ? "border-accent-border bg-accent-soft"
                              : "border-default bg-subtle/50 hover:border-strong hover:bg-hover"
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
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
                        <div className="text-[11px] text-muted">状态</div>
                        <div className="mt-1 text-xs font-semibold text-primary">
                          {diagnosis.status}
                        </div>
                      </div>
                      <div className="rounded-lg border border-default bg-subtle p-3">
                        <div className="text-[11px] text-muted">运行态</div>
                        <div className="mt-1 text-xs font-semibold text-primary">
                          {diagnosis.runtimeStatus ?? "—"}
                        </div>
                      </div>
                      <div className="rounded-lg border border-default bg-subtle p-3">
                        <div className="text-[11px] text-muted">心跳延迟</div>
                        <div className="mt-1 text-xs font-semibold tabular-nums text-primary">
                          {formatDurationMs(diagnosis.heartbeatAgeMs)}
                        </div>
                      </div>
                      <div className="rounded-lg border border-default bg-subtle p-3">
                        <div className="text-[11px] text-muted">OneBot 连接</div>
                        <div className="mt-1 text-xs font-semibold text-primary">
                          {diagnosis.connection ?? "—"}
                        </div>
                      </div>
                    </div>

                    {/* 处理阶段时间线 */}
                    {diagnosis.stages && diagnosis.stages.length > 0 ? (
                      <div className="rounded-lg border border-default bg-subtle/50 p-3.5">
                        <div className="mb-2.5 text-xs font-semibold text-primary">
                          处理阶段时间线
                        </div>
                        <div className="space-y-2">
                          {diagnosis.stages.map((st, idx) => {
                            const stageName = String(st.stage ?? st.name ?? `阶段 ${idx + 1}`);
                            const stageResult = typeof st.result === "string" ? st.result : null;
                            const errorCat =
                              typeof st.errorCategory === "string" ? st.errorCategory : null;
                            const rawMeta = (st as Record<string, unknown>).searchMeta;
                            const searchMeta: SearchMetaView | null =
                              stageName === "supplement" &&
                              rawMeta &&
                              typeof rawMeta === "object" &&
                              !Array.isArray(rawMeta) &&
                              ("provider" in rawMeta || "attempts" in rawMeta)
                                ? (rawMeta as SearchMetaView)
                                : null;
                            const searchAttempts = Array.isArray(searchMeta?.attempts)
                              ? searchMeta.attempts
                              : [];
                            return (
                              <div
                                key={idx}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-default bg-surface px-3 py-2 text-xs"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-medium text-primary">{stageName}</span>
                                  {stageResult ? (
                                    <Badge variant={stageResultVariant(stageResult)}>
                                      {stageResult}
                                    </Badge>
                                  ) : null}
                                  {errorCat ? <Badge variant="crimson">{errorCat}</Badge> : null}
                                  {searchMeta?.provider ? (
                                    <Badge variant="cyan">来源: {searchMeta.provider}</Badge>
                                  ) : null}
                                  {searchAttempts.map((attempt, ai) => (
                                    <Badge key={ai} variant={attemptVariant(attempt.status)}>
                                      {`${attempt.provider}: ${attempt.status}${
                                        attempt.httpStatus
                                          ? ` (${attempt.httpStatus})`
                                          : attempt.candidateCount !== undefined &&
                                              attempt.status === "ok"
                                            ? ` (${attempt.candidateCount})`
                                            : attempt.code && attempt.status === "failed"
                                              ? ` (${attempt.code})`
                                              : ""
                                      }`}
                                    </Badge>
                                  ))}
                                </div>
                                <span className="tabular-nums text-muted">
                                  {typeof st.durationMs === "number"
                                    ? formatDurationMs(st.durationMs)
                                    : String(st.status ?? "")}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}

                    {/* 默认折叠的原始状态 JSON */}
                    <details className="group rounded-lg border border-default bg-subtle/40">
                      <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2.5 text-xs font-medium text-secondary hover:text-primary">
                        <span>原始状态 JSON（ledgerState / attempts / modelUsage）</span>
                        <ChevronDown className="h-4 w-4 text-muted transition-transform group-open:rotate-180" />
                      </summary>
                      <pre className="max-h-80 overflow-auto border-t border-default bg-canvas p-3 font-mono text-[11px] leading-relaxed text-secondary">
                        {JSON.stringify(
                          {
                            ledgerState: diagnosis.ledgerState,
                            attempts: diagnosis.attempts,
                            modelUsage: diagnosis.modelUsage,
                            modelProgress: diagnosis.modelProgress,
                          },
                          null,
                          2
                        )}
                      </pre>
                    </details>
                  </div>
                ) : (
                  <div className="py-10 text-center text-xs text-muted">
                    正在获取消息诊断数据...
                  </div>
                )}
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
                <div
                  className="inline-flex rounded-lg border border-default bg-subtle p-0.5 text-xs"
                  role="group"
                  aria-label="Trace 范围筛选"
                >
                  <button
                    type="button"
                    onClick={() => setTraceScope("current")}
                    className={cn(
                      "cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors",
                      traceScope === "current"
                        ? "bg-surface text-primary shadow-xs"
                        : "text-muted hover:text-primary"
                    )}
                  >
                    仅当前群
                  </button>
                  <button
                    type="button"
                    onClick={() => setTraceScope("all")}
                    className={cn(
                      "cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors",
                      traceScope === "all"
                        ? "bg-surface text-primary shadow-xs"
                        : "text-muted hover:text-primary"
                    )}
                  >
                    全部群
                  </button>
                </div>
                <Badge variant="neutral">{totalTraces} 个文件</Badge>
              </div>
            </div>

            <div className="p-4">
              {!tracesEnabled ? (
                <div className="py-6 text-center text-xs text-muted">
                  当前服务端未开启 Trace 文件查看能力。
                </div>
              ) : loadingTraces && !traces.length ? (
                <div className="py-8 text-center text-xs text-muted">
                  正在扫描 Trace 目录...
                </div>
              ) : !traces.length ? (
                <div className="py-8 text-center text-xs text-muted">
                  暂无已记录的 Trace 文件。
                </div>
              ) : (
                <>
                  <div className="hidden overflow-x-auto md:block">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-default text-xs font-medium text-muted">
                          <th className="py-2.5 pr-3">Trace 文件</th>
                          <th className="py-2.5 px-3">所属群</th>
                          <th className="py-2.5 px-3 text-right">大小</th>
                          <th className="py-2.5 pl-3 text-right">更新时间</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-default">
                        {traces.map((file) => (
                          <tr
                            key={file.name}
                            onClick={() => void openTrace(file.name)}
                            className="cursor-pointer transition-colors hover:bg-hover"
                          >
                            <td className="py-2.5 pr-3 font-mono text-primary">{file.name}</td>
                            <td className="py-2.5 px-3">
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
                            </td>
                            <td className="py-2.5 px-3 text-right tabular-nums text-secondary">
                              {formatBytes(file.bytes)}
                            </td>
                            <td className="py-2.5 pl-3 text-right tabular-nums text-muted">
                              {formatRelativeTime(file.updatedAt)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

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
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-default bg-canvas p-3">
            {loadingTraceDetail ? (
              <div className="text-xs text-muted">正在加载脱敏 Trace...</div>
            ) : (
              <pre className="whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-secondary">
                {JSON.stringify(traceDetail, null, 2)}
              </pre>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
