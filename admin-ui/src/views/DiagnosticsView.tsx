import * as React from "react";
import { Activity, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, FileText, Search } from "lucide-react";
import type {
  MessageLedgerState,
  MetaData,
  OpsDiagnoseData,
  RecentMessageItem,
  SearchMetaView,
  TraceFileItem,
} from "@/types/api";
import { api } from "@/lib/api";
import { cn, formatBytes, formatDurationMs, formatRelativeTime } from "@/lib/utils";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useToast } from "@/components/ui/toast";

interface DiagnosticsViewProps {
  group: string;
  meta: MetaData | null;
  refreshTick: number;
}

const PAGE_LIMIT = 15;

const STATE_FILTERS: Array<{ value: "all" | MessageLedgerState; label: string }> = [
  { value: "all", label: "全部" },
  { value: "sent", label: "sent" },
  { value: "failed", label: "failed" },
  { value: "uncertain", label: "uncertain" },
  { value: "processing", label: "processing" },
  { value: "sending", label: "sending" },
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
  const [messageId, setMessageId] = React.useState("");
  const [selectedMessageId, setSelectedMessageId] = React.useState<string | null>(null);
  const [diagnosing, setDiagnosing] = React.useState(false);
  const [diagnosis, setDiagnosis] = React.useState<OpsDiagnoseData | null>(null);
  const diagnoseSeqRef = React.useRef(0);
  const inspectorRef = React.useRef<HTMLDivElement | null>(null);

  const [stateFilter, setStateFilter] = React.useState<"all" | MessageLedgerState>("all");
  const [offset, setOffset] = React.useState(0);
  const [recentMessages, setRecentMessages] = React.useState<RecentMessageItem[]>([]);
  const [totalMessages, setTotalMessages] = React.useState(0);
  const [hasMoreMessages, setHasMoreMessages] = React.useState(false);
  const [loadingMessages, setLoadingMessages] = React.useState(false);

  const [traces, setTraces] = React.useState<TraceFileItem[]>([]);
  const [totalTraces, setTotalTraces] = React.useState(0);
  const [loadingTraces, setLoadingTraces] = React.useState(false);
  const [selectedTraceName, setSelectedTraceName] = React.useState<string | null>(null);
  const [traceDetail, setTraceDetail] = React.useState<Record<string, unknown> | null>(null);
  const [loadingTraceDetail, setLoadingTraceDetail] = React.useState(false);

  const [recentExpanded, setRecentExpanded] = React.useState(true);
  const [tracesExpanded, setTracesExpanded] = React.useState(false);

  const tracesEnabled = meta?.capabilities?.traces ?? true;

  React.useEffect(() => {
    setOffset(0);
  }, [group, stateFilter]);

  const loadRecentMessages = React.useCallback(async () => {
    setLoadingMessages(true);
    try {
      const res = await api.ops.messages({
        group,
        state: stateFilter === "all" ? undefined : stateFilter,
        offset,
        limit: PAGE_LIMIT,
      });
      setRecentMessages(res.items);
      setTotalMessages(res.total);
      setHasMoreMessages(res.hasMore);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "加载最近消息失败",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setLoadingMessages(false);
    }
  }, [group, stateFilter, offset, pushToast]);

  React.useEffect(() => {
    void loadRecentMessages();
  }, [loadRecentMessages, refreshTick]);

  const loadTraces = React.useCallback(async () => {
    if (!tracesEnabled) return;
    setLoadingTraces(true);
    try {
      const res = await api.ops.traces();
      setTraces(res.files);
      setTotalTraces(res.total);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Failed to load traces",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setLoadingTraces(false);
    }
  }, [tracesEnabled, pushToast]);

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
          title: "Diagnosis failed",
          detail: err instanceof Error ? err.message : "Unknown error",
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
    inspectorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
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
        title: "Failed to read trace",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setLoadingTraceDetail(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Message Diagnose */}
      <div ref={inspectorRef}>
        <HudFrame
          tag="DIAGNOSE"
          title="Message Pipeline Inspector"
          subtitle="Inspect per-message ledger state, stages, and model usage"
          rightSlot={<Activity className="h-4 w-4 text-cyan-400" />}
        >
          <form onSubmit={handleDiagnoseSubmit} className="flex flex-col gap-2.5 sm:flex-row">
            <Input
              value={messageId}
              onChange={(e) => setMessageId(e.target.value)}
              placeholder="Enter numeric OneBot messageId (e.g. 9001)"
              className="flex-1 font-mono"
            />
            <TactileButton type="submit" disabled={diagnosing || !messageId.trim()}>
              <Search className="h-3.5 w-3.5" />
              {diagnosing ? "Tracing..." : "Diagnose"}
            </TactileButton>
          </form>

          {diagnosis ? (
            <div className="mt-4 space-y-3">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                  <div className="font-mono text-[10px] uppercase text-slate-400">Status</div>
                  <div className="mt-1 font-mono text-xs font-semibold text-cyan-200">
                    {diagnosis.status}
                  </div>
                </div>
                <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                  <div className="font-mono text-[10px] uppercase text-slate-400">Runtime</div>
                  <div className="mt-1 font-mono text-xs font-semibold text-slate-100">
                    {diagnosis.runtimeStatus ?? "—"}
                  </div>
                </div>
                <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                  <div className="font-mono text-[10px] uppercase text-slate-400">Heartbeat</div>
                  <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-slate-100">
                    {formatDurationMs(diagnosis.heartbeatAgeMs)}
                  </div>
                </div>
                <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                  <div className="font-mono text-[10px] uppercase text-slate-400">Connection</div>
                  <div className="mt-1 font-mono text-xs font-semibold text-slate-100">
                    {diagnosis.connection ?? "—"}
                  </div>
                </div>
              </div>

              {diagnosis.stages && diagnosis.stages.length > 0 ? (
                <div className="rounded border border-cyan-400/15 bg-[#07090f] p-3">
                  <div className="mb-2 font-mono text-[10px] uppercase tracking-wider text-slate-400">
                    Stage Timeline
                  </div>
                  <div className="space-y-1.5">
                    {diagnosis.stages.map((st, idx) => {
                      const stageName = String(st.stage ?? st.name ?? `Stage ${idx + 1}`);
                      const stageResult = typeof st.result === "string" ? st.result : null;
                      const errorCat = typeof st.errorCategory === "string" ? st.errorCategory : null;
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
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-cyan-400/10 bg-[#131926]/60 px-2.5 py-1.5 font-mono text-[11px]"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-cyan-200">{stageName}</span>
                            {stageResult ? (
                              <Badge variant={stageResultVariant(stageResult)}>{stageResult}</Badge>
                            ) : null}
                            {errorCat ? <Badge variant="crimson">{errorCat}</Badge> : null}
                            {searchMeta?.provider ? (
                              <Badge variant="cyan">source: {searchMeta.provider}</Badge>
                            ) : null}
                            {searchAttempts.map((attempt, ai) => (
                              <Badge key={ai} variant={attemptVariant(attempt.status)}>
                                {`${attempt.provider}: ${attempt.status}${
                                  attempt.httpStatus
                                    ? ` (${attempt.httpStatus})`
                                    : attempt.candidateCount !== undefined && attempt.status === "ok"
                                      ? ` (${attempt.candidateCount})`
                                      : attempt.code && attempt.status === "failed"
                                        ? ` (${attempt.code})`
                                        : ""
                                }`}
                              </Badge>
                            ))}
                          </div>
                          <span className="tabular-nums text-slate-300">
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

              <pre className="max-h-72 overflow-auto rounded border border-cyan-400/15 bg-[#07090f] p-3 font-mono text-[11px] text-slate-300">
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
            </div>
          ) : null}
        </HudFrame>
      </div>

      {/* Recent Messages List */}
      <HudFrame
        tag="RECENT MESSAGES"
        title="最近消息列表"
        subtitle="点击任意记录即可自动诊断，无需翻日志手输 messageId"
        collapsed={!recentExpanded}
        rightSlot={
          <div className="flex items-center gap-2">
            <Badge variant="cyan">{totalMessages} 条</Badge>
            <button
              type="button"
              aria-expanded={recentExpanded}
              aria-controls="diagnostics-recent-messages-panel"
              aria-label={recentExpanded ? "收起最近消息列表" : "展开最近消息列表"}
              title={recentExpanded ? "收起" : "展开"}
              onClick={() => setRecentExpanded((v) => !v)}
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-cyan-500/10 hover:text-cyan-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
            >
              <ChevronDown
                className={cn(
                  "h-4 w-4 transition-transform duration-200",
                  recentExpanded && "rotate-180"
                )}
              />
            </button>
          </div>
        }
      >
        <div id="diagnostics-recent-messages-panel">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="消息状态筛选">
              {STATE_FILTERS.map((f) => {
                const active = stateFilter === f.value;
                return (
                  <button
                    key={f.value}
                    type="button"
                    onClick={() => setStateFilter(f.value)}
                    className={cn(
                      "cursor-pointer rounded border px-2.5 py-1 font-mono text-[11px] transition-colors",
                      active
                        ? "border-cyan-400/60 bg-cyan-500/15 text-cyan-200"
                        : "border-cyan-400/15 bg-[#07090f] text-slate-400 hover:border-cyan-400/35 hover:text-slate-200"
                    )}
                  >
                    {f.label}
                  </button>
                );
              })}
            </div>

            {offset > 0 || hasMoreMessages ? (
              <div className="flex items-center gap-1.5">
                <TactileButton
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={offset === 0 || loadingMessages}
                  onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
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
                >
                  下一页
                  <ChevronRight className="h-3.5 w-3.5" />
                </TactileButton>
              </div>
            ) : null}
          </div>

          {loadingMessages && !recentMessages.length ? (
            <div className="py-6 text-center font-mono text-xs text-slate-400">
              正在读取群聊消息账本...
            </div>
          ) : !recentMessages.length ? (
            <div className="py-6 text-center font-mono text-xs text-slate-500">
              {stateFilter === "all"
                ? "当前群暂无消息记录；可在上方手动输入 messageId 查询。"
                : `当前筛选 (${stateFilter}) 下暂无消息记录。`}
            </div>
          ) : (
            <>
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-cyan-400/15 font-mono text-[10px] uppercase tracking-wider text-slate-400">
                      <th className="py-2 pr-3">状态</th>
                      <th className="py-2 px-3">消息 ID</th>
                      <th className="py-2 px-3">问题摘要（已脱敏）</th>
                      <th className="py-2 px-3 text-right">阶段 / 耗时</th>
                      <th className="py-2 pl-3 text-right">时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-cyan-400/10">
                    {recentMessages.map((item) => {
                      const selected = selectedMessageId === item.messageId;
                      return (
                        <tr
                          key={item.messageId}
                          onClick={() => handleSelectRecentMessage(item)}
                          className={cn(
                            "cursor-pointer transition-colors",
                            selected
                              ? "bg-cyan-500/14"
                              : "hover:bg-cyan-500/8"
                          )}
                        >
                          <td className="py-2 pr-3 whitespace-nowrap">
                            <Badge variant={stateBadgeVariant(item.state)}>{item.state}</Badge>
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums text-cyan-200 whitespace-nowrap">
                            {item.messageId}
                          </td>
                          <td className="max-w-md py-2 px-3 text-slate-200">
                            <div className="flex items-center gap-2">
                              <span className="truncate">
                                {item.questionPreview || "（空内容）"}
                              </span>
                              {item.lastErrorCategory ? (
                                <Badge variant="crimson" className="shrink-0">
                                  {item.lastErrorCategory}
                                </Badge>
                              ) : null}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                            {item.stageCount} 步 · {formatDurationMs(item.totalDurationMs)}
                          </td>
                          <td className="py-2 pl-3 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                            {item.lastRecordedAt
                              ? formatRelativeTime(item.lastRecordedAt)
                              : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="space-y-2 md:hidden">
                {recentMessages.map((item) => {
                  const selected = selectedMessageId === item.messageId;
                  return (
                    <button
                      key={item.messageId}
                      type="button"
                      onClick={() => handleSelectRecentMessage(item)}
                      className={cn(
                        "w-full rounded border p-3 text-left transition-colors",
                        selected
                          ? "border-cyan-400/55 bg-cyan-500/12"
                          : "border-cyan-400/18 bg-[#07090f]"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Badge variant={stateBadgeVariant(item.state)}>{item.state}</Badge>
                          <span className="font-mono text-xs tabular-nums text-cyan-200">
                            #{item.messageId}
                          </span>
                        </div>
                        <span className="font-mono text-[10px] tabular-nums text-slate-400">
                          {item.lastRecordedAt ? formatRelativeTime(item.lastRecordedAt) : "—"}
                        </span>
                      </div>
                      <div className="mt-1.5 line-clamp-2 text-xs text-slate-200">
                        {item.questionPreview || "（空内容）"}
                      </div>
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] tabular-nums text-slate-400">
                        <span>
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
            </>
          )}
        </div>
      </HudFrame>

      {/* Trace Explorer */}
      <HudFrame
        tag="TRACES"
        title="Redacted Trace Files"
        collapsed={!tracesExpanded}
        rightSlot={
          <div className="flex items-center gap-2">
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
            <Badge variant="cyan">{totalTraces} FILES</Badge>
            <button
              type="button"
              aria-expanded={tracesExpanded}
              aria-controls="diagnostics-traces-panel"
              aria-label={tracesExpanded ? "收起 Trace 文件列表" : "展开 Trace 文件列表"}
              title={tracesExpanded ? "收起" : "展开"}
              onClick={() => setTracesExpanded((v) => !v)}
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-cyan-500/10 hover:text-cyan-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
            >
              <ChevronDown
                className={cn(
                  "h-4 w-4 transition-transform duration-200",
                  tracesExpanded && "rotate-180"
                )}
              />
            </button>
          </div>
        }
      >
        <div id="diagnostics-traces-panel">
          {!tracesEnabled ? (
            <div className="py-4 font-mono text-xs text-slate-500">
              Trace inspection is disabled by server capabilities.
            </div>
          ) : loadingTraces && !traces.length ? (
            <div className="py-6 text-center font-mono text-xs text-slate-400">
              Scanning trace directory...
            </div>
          ) : !traces.length ? (
            <div className="py-6 text-center font-mono text-xs text-slate-500">
              No trace files recorded yet.
            </div>
          ) : (
            <>
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-cyan-400/15 font-mono text-[10px] uppercase tracking-wider text-slate-400">
                      <th className="py-2 pr-3">Trace File</th>
                      <th className="py-2 px-3 text-right">Size</th>
                      <th className="py-2 pl-3 text-right">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-cyan-400/10">
                    {traces.map((file) => (
                      <tr
                        key={file.name}
                        onClick={() => void openTrace(file.name)}
                        className="cursor-pointer transition-colors hover:bg-cyan-500/8"
                      >
                        <td className="py-2 pr-3 font-mono text-cyan-200">{file.name}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-300">
                          {formatBytes(file.bytes)}
                        </td>
                        <td className="py-2 pl-3 text-right font-mono tabular-nums text-slate-400">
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
                    className="flex w-full items-center justify-between gap-2 rounded border border-cyan-400/18 bg-[#07090f] p-3 text-left"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 truncate font-mono text-xs text-cyan-200">
                        <FileText className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{file.name}</span>
                      </div>
                      <div className="mt-1 font-mono text-[10px] text-slate-400">
                        {formatRelativeTime(file.updatedAt)}
                      </div>
                    </div>
                    <span className="font-mono text-xs tabular-nums text-slate-300">
                      {formatBytes(file.bytes)}
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </HudFrame>

      {/* Trace JSON Sheet */}
      <Sheet
        open={selectedTraceName !== null}
        onOpenChange={(open) => !open && setSelectedTraceName(null)}
      >
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{selectedTraceName}</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-auto rounded border border-cyan-400/15 bg-[#07090f] p-3">
            {loadingTraceDetail ? (
              <div className="font-mono text-xs text-slate-400">Loading redacted trace...</div>
            ) : (
              <pre className="whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-slate-200">
                {JSON.stringify(traceDetail, null, 2)}
              </pre>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
