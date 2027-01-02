import * as React from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  Database,
  Globe,
  Send,
  Sparkles,
} from "lucide-react";
import type {
  DiagnosticStageView,
  ModelProgressItemView,
  ModelUsageItemView,
  SearchMetaView,
  TraceDetailView,
} from "@/types/api";
import { cn, formatDurationMs } from "@/lib/utils";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DataTable,
  DataTableBody,
  DataTableCaption,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@/components/ui/data-table";
import { ScrollableRegion } from "@/components/ui/scrollable-region";
import { useOptionalToast } from "@/components/ui/toast";

interface StageMeta {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const STAGE_META: Record<string, StageMeta> = {
  retrieval: { label: "本地与记忆检索", icon: Database },
  model: { label: "模型推理决策", icon: Cpu },
  supplement: { label: "联网检索与读页", icon: Globe },
  send: { label: "消息发送回执", icon: Send },
};

const RESULT_META: Record<string, { label: string; variant: BadgeProps["variant"] }> = {
  ok: { label: "成功", variant: "emerald" },
  confirmed: { label: "已确认送达", variant: "emerald" },
  answered: { label: "已生成回答", variant: "emerald" },
  ready: { label: "就绪", variant: "emerald" },
  "need-more": { label: "继续调用工具", variant: "cyan" },
  started: { label: "进行中", variant: "cyan" },
  clarify: { label: "待澄清", variant: "amber" },
  empty: { label: "无命中", variant: "amber" },
  denied: { label: "策略拒绝", variant: "amber" },
  uncertain: { label: "送达不明", variant: "amber" },
  invalid: { label: "动作无效", variant: "crimson" },
  failed: { label: "失败", variant: "crimson" },
  rejected: { label: "被拒", variant: "crimson" },
  cancelled: { label: "已取消", variant: "neutral" },
  unknown: { label: "未知", variant: "neutral" },
};

const ERROR_CATEGORY_LABELS: Record<string, string> = {
  retrieval: "检索",
  model: "模型",
  supplement: "联网",
  send: "发送",
  citation: "引用",
  cancelled: "取消",
};

const FAILURE_PHASE_LABELS: Record<string, string> = {
  search: "搜索接口",
  page: "网页读取",
};

const FORMAT_REASON_LABELS: Record<string, string> = {
  "plain-text": "未调用工具（纯文本回复）",
  "unknown-tool": "未知工具名",
  "malformed-json": "参数 JSON 格式错误",
  "schema-invalid": "参数校验不通过",
  "batch-mixed": "终结/写工具不可并行",
  "batch-invalid": "并行批次含无效参数",
  "invalid-evidence-id": "引用了无效证据 ID",
  "invalid-history-id": "引用了无效历史 ID",
  "invalid-time-bound": "时间边界格式无效",
};

const SEND_REASON_LABELS: Record<string, string> = {
  acknowledged: "已回执",
  unavailable: "通道不可用",
  timeout: "发送超时",
  disconnected: "连接断开",
  closed: "连接已关闭",
  "write-error": "写入异常",
  rejected: "协议端拒绝",
  "invalid-ack": "无效回执",
};

const PORT_META: Array<{ key: string; label: string }> = [
  { key: "act", label: "模型动作" },
  { key: "retrieve", label: "本地/群聊/历史检索" },
  { key: "supplement", label: "联网搜索" },
  { key: "url-read", label: "网页深读" },
  { key: "send", label: "消息发送" },
  { key: "answer", label: "最终回复" },
];

function dotColorVar(result: string | null): string {
  switch (result) {
    case "ok":
    case "confirmed":
    case "answered":
    case "ready":
      return "var(--success-dot)";
    case "failed":
    case "invalid":
    case "rejected":
      return "var(--danger-dot)";
    case "empty":
    case "denied":
    case "uncertain":
    case "clarify":
      return "var(--warn-dot)";
    case "started":
    case "need-more":
      return "var(--info-dot)";
    default:
      return "var(--text-muted)";
  }
}

function barColorClass(result: string | null): string {
  switch (result) {
    case "failed":
    case "invalid":
    case "rejected":
      return "bg-[var(--danger-dot)]/70";
    case "empty":
    case "denied":
    case "uncertain":
    case "clarify":
      return "bg-[var(--warn-dot)]/70";
    case "ok":
    case "confirmed":
    case "answered":
    case "ready":
      return "bg-[var(--success-dot)]/70";
    default:
      return "bg-[var(--info-dot)]/70";
  }
}

function attemptVariant(status: string): BadgeProps["variant"] {
  if (status === "ok") return "emerald";
  if (status === "empty" || status === "skipped-cooldown") return "amber";
  if (status === "failed") return "crimson";
  return "neutral";
}

function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  return value.toLocaleString("en-US");
}

function asUsageArray(raw: unknown): ModelUsageItemView[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is ModelUsageItemView =>
      Boolean(item) && typeof item === "object" && "durationMs" in item
  );
}

function asProgressArray(raw: unknown): ModelProgressItemView[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is ModelProgressItemView =>
      Boolean(item) && typeof item === "object" && "durationMs" in item && "endReason" in item
  );
}

export interface ModelTelemetryStripProps {
  modelUsage?: unknown;
  modelProgress?: unknown;
  className?: string;
}

export function ModelTelemetryStrip({
  modelUsage,
  modelProgress,
  className,
}: ModelTelemetryStripProps) {
  const usageItems = asUsageArray(modelUsage);
  const progressItems = asProgressArray(modelProgress);
  if (usageItems.length === 0 && progressItems.length === 0) return null;

  const callCount = Math.max(usageItems.length, progressItems.length);
  const turnUsage = usageItems.filter((item) => item.kind !== "compaction");
  const compactionUsage = usageItems.filter((item) => item.kind === "compaction");
  const primaryUsage = turnUsage.length > 0 ? turnUsage : usageItems;

  const inputTokens = primaryUsage.reduce((sum, item) => sum + (item.inputTokens ?? 0), 0);
  const cachedTokens = primaryUsage.reduce((sum, item) => sum + (item.cachedInputTokens ?? 0), 0);
  const outputTokens = primaryUsage.reduce((sum, item) => sum + (item.outputTokens ?? 0), 0);
  const cacheRate = inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 100) : null;

  let turnSeq = 0;
  let prevTurnInput = 0;
  const rows = usageItems.map((item, idx) => {
    const isCompaction = item.kind === "compaction";
    const inTok = item.inputTokens ?? 0;
    const cachedTok = item.cachedInputTokens ?? 0;
    const rawPct = inTok > 0 && item.cachedInputTokens !== undefined ? Math.round((cachedTok / inTok) * 100) : null;
    let prefixPct: number | null = null;
    let stepIndex: number | null = null;
    if (!isCompaction) {
      turnSeq += 1;
      stepIndex = turnSeq;
      if (turnSeq >= 2 && prevTurnInput > 0 && item.cachedInputTokens !== undefined) {
        prefixPct = Math.min(100, Math.round((cachedTok / prevTurnInput) * 100));
      }
      prevTurnInput = inTok;
    }
    return { idx, item, isCompaction, stepIndex, inTok, cachedTok, rawPct, prefixPct };
  });

  const prefixValues = rows
    .map((row) => row.prefixPct)
    .filter((v): v is number => v !== null);
  const avgPrefixPct =
    prefixValues.length > 0
      ? Math.round(prefixValues.reduce((sum, v) => sum + v, 0) / prefixValues.length)
      : null;
  const cliffRow = rows.find((row) => row.prefixPct !== null && row.prefixPct < 60);

  const totalDurationMs =
    usageItems.length > 0
      ? usageItems.reduce((sum, item) => sum + (item.durationMs ?? 0), 0)
      : progressItems.reduce((sum, item) => sum + (item.durationMs ?? 0), 0);
  const firstEventValues = progressItems
    .map((item) => item.firstEventMs)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const avgFirstEventMs =
    firstEventValues.length > 0
      ? Math.round(firstEventValues.reduce((sum, v) => sum + v, 0) / firstEventValues.length)
      : null;

  const pctColor = (pct: number | null) =>
    pct === null
      ? "text-muted"
      : pct >= 85
        ? "text-success-text"
        : pct >= 60
          ? "text-warn-text"
          : "font-semibold text-danger-text";

  return (
    <div className={cn("space-y-2.5", className)}>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="rounded-lg border border-default bg-subtle/60 px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[11px] text-muted">
            <Sparkles className="h-3 w-3 text-accent-fg" />
            <span>模型调用</span>
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-1.5">
            <span className="text-sm font-semibold tabular-nums text-primary">{callCount} 次</span>
            {compactionUsage.length > 0 ? (
              <span className="text-[10px] text-muted">含压缩 {compactionUsage.length}</span>
            ) : null}
          </div>
        </div>

        <div className="rounded-lg border border-default bg-subtle/60 px-3 py-2.5">
          <div className="text-[11px] text-muted">主对话输入 / 缓存</div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-semibold tabular-nums text-primary">
              {primaryUsage.length > 0 ? formatTokenCount(inputTokens) : "—"}
            </span>
            {cacheRate !== null && cachedTokens > 0 ? (
              <Badge variant={cacheRate >= 80 ? "emerald" : cacheRate >= 60 ? "cyan" : "amber"} className="px-1.5 py-0 text-[10px]">
                总占比 {cacheRate}%
              </Badge>
            ) : null}
          </div>
          {avgPrefixPct !== null ? (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className={cn("text-[10px] tabular-nums", pctColor(avgPrefixPct))}>
                前缀复用 {avgPrefixPct}%
              </span>
              {cliffRow && cliffRow.stepIndex !== null ? (
                <Badge variant="crimson" className="px-1.5 py-0 text-[10px]">
                  第 {cliffRow.stepIndex} 步回落
                </Badge>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="rounded-lg border border-default bg-subtle/60 px-3 py-2.5">
          <div className="text-[11px] text-muted">主对话输出 Tokens</div>
          <div className="mt-1 text-sm font-semibold tabular-nums text-primary">
            {primaryUsage.length > 0 ? formatTokenCount(outputTokens) : "—"}
          </div>
        </div>

        <div className="rounded-lg border border-default bg-subtle/60 px-3 py-2.5">
          <div className="text-[11px] text-muted">模型耗时 / 首事件</div>
          <div className="mt-1 flex flex-wrap items-baseline gap-1.5">
            <span className="text-sm font-semibold tabular-nums text-primary">
              {formatDurationMs(totalDurationMs)}
            </span>
            {avgFirstEventMs !== null ? (
              <span className="text-[10px] tabular-nums text-muted">
                首事件 {formatDurationMs(avgFirstEventMs)}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      {rows.length > 0 ? (
        <details className="group rounded-lg border border-default bg-subtle/40">
          <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-[11px] font-medium text-secondary hover:text-primary">
            <span className="flex flex-wrap items-center gap-2">
              <span>展开 {rows.length} 次模型调用缓存明细</span>
              {cliffRow && cliffRow.stepIndex !== null ? (
                <Badge variant="crimson" className="px-1.5 py-0 text-[10px]">
                  第 {cliffRow.stepIndex} 步缓存回落至 {cliffRow.prefixPct}%
                </Badge>
              ) : null}
              {compactionUsage.length > 0 ? (
                <span className="text-[10px] font-normal text-muted">
                  已剔除异步压缩不计入主对话缓存率
                </span>
              ) : null}
            </span>
            <ChevronDown className="h-3.5 w-3.5 text-muted transition-transform group-open:rotate-180" />
          </summary>
          <ScrollableRegion
            aria-label="模型调用缓存明细表"
            className="overflow-x-auto border-t border-default bg-surface/60"
          >
            <DataTable className="min-w-[460px] text-[11px]">
              <DataTableCaption srOnly>模型调用缓存明细</DataTableCaption>
              <DataTableHeader className="border-b border-default bg-subtle/60 text-[10px] text-muted">
                <DataTableRow>
                  <DataTableHead className="py-1.5 pl-3 pr-2 font-medium">#</DataTableHead>
                  <DataTableHead className="py-1.5 px-2 font-medium">类型</DataTableHead>
                  <DataTableHead className="py-1.5 px-2 text-right font-medium">输入</DataTableHead>
                  <DataTableHead className="py-1.5 px-2 text-right font-medium">命中缓存</DataTableHead>
                  <DataTableHead className="py-1.5 px-2 text-right font-medium">总占比</DataTableHead>
                  <DataTableHead className="py-1.5 px-2 text-right font-medium">步间复用</DataTableHead>
                  <DataTableHead className="py-1.5 px-2 text-right font-medium">输出</DataTableHead>
                  <DataTableHead className="py-1.5 pl-2 pr-3 text-right font-medium">耗时</DataTableHead>
                </DataTableRow>
              </DataTableHeader>
              <DataTableBody className="divide-y divide-[var(--border-default)] font-mono tabular-nums">
                {rows.map((row) => (
                  <DataTableRow
                    key={row.idx}
                    className={cn(
                      row.prefixPct !== null && row.prefixPct < 60 && "bg-danger-bg/40"
                    )}
                  >
                    <DataTableCell className="py-1.5 pl-3 pr-2 text-muted">{row.idx + 1}</DataTableCell>
                    <DataTableCell className="py-1.5 px-2 font-sans">
                      {row.isCompaction ? (
                        <Badge variant="neutral" className="px-1.5 py-0 text-[10px]">
                          压缩
                        </Badge>
                      ) : (
                        <span className="text-secondary">主对话 #{row.stepIndex}</span>
                      )}
                    </DataTableCell>
                    <DataTableCell className="py-1.5 px-2 text-right text-primary">
                      {row.inTok > 0 ? row.inTok.toLocaleString("en-US") : "—"}
                    </DataTableCell>
                    <DataTableCell className="py-1.5 px-2 text-right text-secondary">
                      {row.item.cachedInputTokens !== undefined
                        ? row.cachedTok.toLocaleString("en-US")
                        : "—"}
                    </DataTableCell>
                    <DataTableCell className={cn("py-1.5 px-2 text-right", pctColor(row.rawPct))}>
                      {row.rawPct !== null ? `${row.rawPct}%` : "—"}
                    </DataTableCell>
                    <DataTableCell className={cn("py-1.5 px-2 text-right", pctColor(row.prefixPct))}>
                      {row.prefixPct !== null ? `${row.prefixPct}%` : "—"}
                    </DataTableCell>
                    <DataTableCell className="py-1.5 px-2 text-right text-secondary">
                      {row.item.outputTokens !== undefined
                        ? row.item.outputTokens.toLocaleString("en-US")
                        : "—"}
                    </DataTableCell>
                    <DataTableCell className="py-1.5 pl-2 pr-3 text-right text-muted">
                      {formatDurationMs(row.item.durationMs)}
                    </DataTableCell>
                  </DataTableRow>
                ))}
              </DataTableBody>
            </DataTable>
          </ScrollableRegion>
        </details>
      ) : null}
    </div>
  );
}

export interface StageTimelineProps {
  stages: DiagnosticStageView[];
  title?: string;
}

export function StageTimeline({ stages, title = "处理阶段时间线" }: StageTimelineProps) {
  const [expandedEvidenceIdx, setExpandedEvidenceIdx] = React.useState<Record<number, boolean>>({});
  const evidenceRegionBaseId = React.useId();

  React.useEffect(() => {
    setExpandedEvidenceIdx({});
  }, [stages]);

  if (stages.length === 0) return null;

  const maxDurationMs = Math.max(
    1,
    ...stages.map((st) => (typeof st.durationMs === "number" && st.durationMs > 0 ? st.durationMs : 0))
  );
  const totalDurationMs = stages.reduce(
    (sum, st) => sum + (typeof st.durationMs === "number" && st.durationMs > 0 ? st.durationMs : 0),
    0
  );

  return (
    <div className="rounded-lg border border-default bg-subtle/40 p-3.5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-primary">{title}</span>
          <Badge variant="neutral" className="px-2 py-0 text-[10px] tabular-nums">
            共 {stages.length} 步
          </Badge>
        </div>
        {totalDurationMs > 0 ? (
          <span className="text-[11px] tabular-nums text-muted">
            累计 {formatDurationMs(totalDurationMs)}
          </span>
        ) : null}
      </div>

      <div className="relative space-y-2.5 pl-5">
        <div
          aria-hidden="true"
          className="absolute bottom-3 left-[6px] top-3 w-px bg-[var(--border-default)]"
        />

        {stages.map((st, idx) => {
          const rawStage = String(st.stage ?? st.name ?? `step-${idx + 1}`);
          const meta = STAGE_META[rawStage];
          const Icon = meta?.icon ?? Cpu;
          const stageResult = typeof st.result === "string" ? st.result : null;
          const resultMeta = stageResult ? RESULT_META[stageResult] : undefined;
          const errorCat = typeof st.errorCategory === "string" ? st.errorCategory : null;
          const rawEvidenceIds = Array.isArray(st.evidenceIds)
            ? st.evidenceIds.filter((id): id is string => typeof id === "string")
            : [];
          const groupToolMarker =
            rawStage === "retrieval" &&
            (rawEvidenceIds[0] === "recent_group_context" || rawEvidenceIds[0] === "group_chat_search")
              ? rawEvidenceIds[0]
              : null;
          const displayLabel =
            groupToolMarker === "recent_group_context"
              ? "近期群聊读取"
              : groupToolMarker === "group_chat_search"
                ? "长期群聊检索"
                : (meta?.label ?? rawStage);
          const evidenceIds = groupToolMarker ? rawEvidenceIds.slice(1) : rawEvidenceIds;
          const rawSearchMeta = st.searchMeta;
          const searchMeta: SearchMetaView | null =
            rawStage === "supplement" &&
            rawSearchMeta &&
            typeof rawSearchMeta === "object" &&
            !Array.isArray(rawSearchMeta) &&
            ("provider" in rawSearchMeta || "attempts" in rawSearchMeta)
              ? rawSearchMeta
              : null;
          const searchAttempts = Array.isArray(searchMeta?.attempts) ? searchMeta.attempts : [];
          const failure =
            st.failure && typeof st.failure === "object" && !Array.isArray(st.failure)
              ? st.failure
              : null;
          const pageFailures = Array.isArray(st.pageFailures) ? st.pageFailures : [];
          const sendDiag =
            st.sendDiagnostic &&
            typeof st.sendDiagnostic === "object" &&
            !Array.isArray(st.sendDiagnostic)
              ? st.sendDiagnostic
              : null;

          const durationMs = typeof st.durationMs === "number" ? st.durationMs : null;
          const barPct =
            durationMs !== null && durationMs > 0
              ? Math.max(6, Math.min(100, Math.round((durationMs / maxDurationMs) * 100)))
              : 0;

          const hasMetaChips =
            evidenceIds.length > 0 ||
            Boolean(errorCat) ||
            Boolean(searchMeta?.provider) ||
            searchAttempts.length > 0;
          const evidenceExpanded = Boolean(expandedEvidenceIdx[idx]);
          const evidencePanelId = `${evidenceRegionBaseId}-evidence-${idx}`;

          return (
            <div key={idx} className="relative">
              <span
                aria-hidden="true"
                className="absolute -left-[19px] top-3.5 h-2.5 w-2.5 rounded-full ring-4 ring-surface"
                style={{ backgroundColor: dotColorVar(stageResult) }}
              />

              <div className="rounded-lg border border-default bg-surface px-3 py-2.5 text-xs transition-colors hover:border-strong">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-mono text-[10px] tabular-nums text-muted">
                      #{idx + 1}
                    </span>
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-subtle text-secondary">
                      <Icon className="h-3 w-3" />
                    </span>
                    <span className="font-medium text-primary">
                      {displayLabel}
                    </span>
                    {meta ? (
                      <span className="font-mono text-[10px] text-muted">{rawStage}</span>
                    ) : null}
                    {stageResult ? (
                      <Badge
                        variant={resultMeta?.variant ?? "neutral"}
                        className="px-2 py-0 text-[10px]"
                      >
                        {resultMeta?.label ?? stageResult}
                      </Badge>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-2">
                    {barPct > 0 ? (
                      <div
                        aria-hidden="true"
                        className="hidden h-1 w-14 overflow-hidden rounded-full bg-subtle sm:block"
                      >
                        <div
                          className={cn("h-full rounded-full", barColorClass(stageResult))}
                          style={{ width: `${barPct}%` }}
                        />
                      </div>
                    ) : null}
                    <span className="min-w-[3.25rem] text-right font-mono text-[11px] tabular-nums text-muted">
                      {durationMs !== null ? formatDurationMs(durationMs) : String(st.status ?? "")}
                    </span>
                  </div>
                </div>

                {hasMetaChips ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {evidenceIds.length > 0 ? (
                      <button
                        type="button"
                        aria-expanded={evidenceExpanded}
                        aria-controls={evidencePanelId}
                        onClick={() =>
                          setExpandedEvidenceIdx((prev) => ({
                            ...prev,
                            [idx]: !prev[idx],
                          }))
                        }
                        className="inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-full border border-violet-control-border bg-violet-bg px-2 py-0.5 text-[10px] font-medium tabular-nums text-violet-text transition-colors hover:border-violet-dot focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
                      >
                        <span>
                          {groupToolMarker
                            ? `命中 ${evidenceIds.length} 条群消息`
                            : `命中 ${evidenceIds.length} 条证据`}
                        </span>
                        <ChevronDown
                          aria-hidden="true"
                          className={cn(
                            "h-3 w-3 shrink-0 transition-transform",
                            evidenceExpanded && "rotate-180"
                          )}
                        />
                      </button>
                    ) : null}
                    {errorCat ? (
                      <Badge variant="crimson" className="px-2 py-0 text-[10px]">
                        错误类别: {ERROR_CATEGORY_LABELS[errorCat] ?? errorCat}
                      </Badge>
                    ) : null}
                    {searchMeta?.provider ? (
                      <Badge variant="cyan" className="px-2 py-0 text-[10px]">
                        主源: {searchMeta.provider}
                      </Badge>
                    ) : null}
                    {searchAttempts.map((attempt, ai) => (
                      <Badge
                        key={ai}
                        variant={attemptVariant(attempt.status)}
                        className="px-2 py-0 text-[10px]"
                      >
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
                ) : null}

                {evidenceIds.length > 0 && evidenceExpanded ? (
                  <div
                    id={evidencePanelId}
                    className="mt-2 rounded-md border border-violet-border bg-violet-bg/60 px-2.5 py-2 text-[11px] text-primary"
                  >
                    <div className="mb-1 text-[10px] font-medium text-violet-text">
                      {groupToolMarker ? "命中的群消息 ID" : "命中的证据 ID"}
                    </div>
                    <div className="flex flex-wrap gap-1.5 font-mono text-[10px] tabular-nums">
                      {evidenceIds.map((id, ei) => (
                        <span
                          key={`${id}-${ei}`}
                          className="break-all rounded border border-violet-border/70 bg-surface px-1.5 py-0.5 text-primary"
                        >
                          {id}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {failure ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-md border border-danger-border bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger-text">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span className="font-medium">
                      {failure.phase
                        ? `${FAILURE_PHASE_LABELS[failure.phase] ?? failure.phase} · `
                        : ""}
                      {failure.code}
                    </span>
                    {failure.httpStatus ? (
                      <span className="font-mono tabular-nums">HTTP {failure.httpStatus}</span>
                    ) : null}
                    {failure.errorType ? (
                      <span className="font-mono opacity-90">{failure.errorType}</span>
                    ) : null}
                    {failure.errorCode ? (
                      <span className="font-mono opacity-90">({failure.errorCode})</span>
                    ) : null}
                    {failure.tool ? (
                      <span className="font-mono opacity-90">{failure.tool}</span>
                    ) : null}
                    {failure.reason ? (
                      <span>{FORMAT_REASON_LABELS[failure.reason] ?? failure.reason}</span>
                    ) : null}
                    {failure.field ? (
                      <span className="font-mono opacity-90">({failure.field})</span>
                    ) : null}
                  </div>
                ) : null}

                {pageFailures.length > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {pageFailures.map((pf, pfi) => (
                      <Badge
                        key={pfi}
                        variant={pf.code === "no-readable-text" ? "amber" : "crimson"}
                        className="px-2 py-0 font-mono text-[10px]"
                      >
                        {`候选 #${pf.candidate}: ${pf.code}${pf.httpStatus ? ` (${pf.httpStatus})` : ""}`}
                      </Badge>
                    ))}
                  </div>
                ) : null}

                {sendDiag ? (
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-default pt-2 text-[11px] text-muted">
                    <span>
                      回执:{" "}
                      <span className="font-medium text-secondary">
                        {SEND_REASON_LABELS[sendDiag.reason] ?? sendDiag.reason}
                      </span>
                    </span>
                    {typeof sendDiag.retcode === "number" ? (
                      <span className="font-mono tabular-nums">retcode {sendDiag.retcode}</span>
                    ) : null}
                    {sendDiag.echo ? (
                      <span className="font-mono text-[10px]">{sendDiag.echo}</span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface TraceDetailPanelProps {
  detail: TraceDetailView | null;
}

export function TraceDetailPanel({ detail }: TraceDetailPanelProps) {
  const toast = useOptionalToast();
  const [copied, setCopied] = React.useState(false);
  const [rawJsonOpen, setRawJsonOpen] = React.useState(false);
  const rawJsonPanelId = React.useId();
  const copyTimerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (!detail) {
    return <div className="py-8 text-center text-xs text-muted">暂无 Trace 摘要数据</div>;
  }

  const byPort = detail.counts?.byPort ?? {};
  const stages = Array.isArray(detail.stages) ? detail.stages : [];
  const outcome = detail.outcome;
  const rawJson = JSON.stringify(detail, null, 2);

  const handleCopy = async () => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(rawJson);
      setCopied(true);
      toast?.pushToast({
        tone: "success",
        title: "Trace 摘要 JSON 已复制",
      });
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      toast?.pushToast({
        tone: "error",
        title: "复制失败",
        detail: "浏览器未授予剪贴板权限，请展开“脱敏原始摘要 JSON”手动复制",
      });
    }
  };

  return (
    <div className="space-y-4">
      {/* 概览状态 */}
      <div className="rounded-lg border border-default bg-subtle/50 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={detail.complete ? "emerald" : "amber"}>
              {detail.complete ? "采集完整" : "采集不完整"}
            </Badge>
            <Badge variant={detail.replayEligible ? "cyan" : "neutral"}>
              {detail.replayEligible ? "支持严格回放" : "不可回放"}
            </Badge>
            {detail.sourceCompatibility ? (
              <Badge variant={detail.sourceCompatibility === "matching" ? "emerald" : "amber"}>
                源码: {detail.sourceCompatibility}
              </Badge>
            ) : null}
            {detail.incompleteReason ? (
              <Badge variant="crimson">原因: {detail.incompleteReason}</Badge>
            ) : null}
          </div>
          {detail.runId ? (
            <span className="font-mono text-[10px] text-muted">{detail.runId}</span>
          ) : null}
        </div>

        {outcome ? (
          <div className="mt-3 grid grid-cols-3 gap-2 border-t border-default pt-2.5 text-xs">
            <div>
              <div className="text-[10px] text-muted">语义结果</div>
              <div className="mt-0.5 font-medium text-primary">{outcome.semantic ?? "—"}</div>
            </div>
            <div>
              <div className="text-[10px] text-muted">投递状态</div>
              <div className="mt-0.5 font-medium text-primary">{outcome.delivery ?? "—"}</div>
            </div>
            <div>
              <div className="text-[10px] text-muted">账本状态</div>
              <div className="mt-0.5 font-medium text-primary">{outcome.ledger ?? "—"}</div>
            </div>
          </div>
        ) : null}
      </div>

      {/* 端口调用分布 */}
      {Object.keys(byPort).length > 0 ? (
        <div className="rounded-lg border border-default bg-subtle/40 p-3.5">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="text-xs font-semibold text-primary">端口调用分布</span>
            <span className="text-[11px] tabular-nums text-muted">
              条目 {detail.counts?.entries ?? 0} · 观测 {detail.counts?.observations ?? 0}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {PORT_META.map((port) => {
              const count = Number(byPort[port.key] ?? 0);
              const active = count > 0;
              return (
                <div
                  key={port.key}
                  className={cn(
                    "rounded-lg border px-2.5 py-2",
                    active
                      ? "border-accent-border bg-accent-soft/60"
                      : "border-default bg-surface/60"
                  )}
                >
                  <div className="text-[10px] text-muted">{port.label}</div>
                  <div className="mt-0.5 flex items-baseline justify-between gap-1">
                    <span
                      className={cn(
                        "text-sm font-semibold tabular-nums",
                        active ? "text-accent-fg" : "text-secondary"
                      )}
                    >
                      {count}
                    </span>
                    <span className="font-mono text-[10px] text-muted">{port.key}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <ModelTelemetryStrip
        modelUsage={detail.modelUsage}
        modelProgress={detail.modelProgress}
      />

      {stages.length > 0 ? <StageTimeline stages={stages} title="Trace 阶段时间线" /> : null}

      {/* 折叠原始 JSON */}
      <div className="rounded-lg border border-default bg-subtle/40">
        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
          <button
            type="button"
            aria-expanded={rawJsonOpen}
            aria-controls={rawJsonPanelId}
            onClick={() => setRawJsonOpen((prev) => !prev)}
            className="flex flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-xs font-medium text-secondary transition-colors hover:text-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
          >
            <ChevronDown
              className={cn(
                "h-4 w-4 shrink-0 text-muted transition-transform",
                rawJsonOpen && "rotate-180"
              )}
              aria-hidden="true"
            />
            <span>脱敏原始摘要 JSON</span>
          </button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => void handleCopy()}
            className="shrink-0 gap-1 rounded-md text-secondary hover:bg-hover hover:text-primary"
          >
            {copied ? (
              <Check className="h-3 w-3 text-success-text" aria-hidden="true" />
            ) : (
              <Copy className="h-3 w-3" aria-hidden="true" />
            )}
            {copied ? "已复制" : "复制 JSON"}
          </Button>
        </div>
        <ScrollableRegion
          as="pre"
          id={rawJsonPanelId}
          hidden={!rawJsonOpen}
          aria-label="脱敏原始摘要 JSON"
          className="max-h-96 overflow-auto whitespace-pre-wrap border-t border-default bg-canvas p-3 font-mono text-[11px] leading-relaxed text-secondary"
        >
          {rawJson}
        </ScrollableRegion>
      </div>
    </div>
  );
}
