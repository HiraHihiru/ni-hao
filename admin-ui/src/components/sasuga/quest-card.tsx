import * as React from "react";
import { Check, Edit3, Eye, Sparkles, X } from "lucide-react";
import type { DreamQueueItem } from "@/types/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { LiveStatus } from "@/components/ui/live-status";
import { ScrollableRegion } from "@/components/ui/scrollable-region";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { formatScopedLabel } from "@/lib/a11y";
import { cn, formatRelativeTime } from "@/lib/utils";

interface QuestCardProps {
  item: DreamQueueItem;
  readonly?: boolean;
  onReview: (
    itemId: string,
    action: "approve" | "reject",
    overrides?: { title?: string; markdown?: string; visibility?: string }
  ) => Promise<void>;
  onLoadDetail?: (itemId: string) => Promise<DreamQueueItem>;
}

function deriveDreamPreview(item: DreamQueueItem): { title: string; body: string } {
  const p = item.payload;
  if (!p) {
    return { title: item.title || item.id, body: item.preview || "" };
  }
  if (item.kind === "source-tag-enrich") {
    const title = item.title || p?.sourceTitle || p?.sourceId || item.id;
    const lines: string[] = [];
    if (p?.sourceId) {
      lines.push(`目标来源: ${p.sourceId}${p.targetHeading ? ` · ${p.targetHeading}` : ""}`);
    }
    if (p?.tags?.length) {
      lines.push(...p.tags);
    }
    if (p?.faqQueries?.length) {
      lines.push(...p.faqQueries);
    }
    return { title, body: lines.join("\n") };
  }
  const title = item.title || p?.suggestedTitle || p?.topic || p?.question || item.id;
  if (p?.draftMarkdown) {
    return { title, body: p.draftMarkdown };
  }
  if (p?.question) {
    const lines = [`Q: ${p.question}`];
    if (p.expectedBehavior) lines.push(`Expected: ${p.expectedBehavior}`);
    if (p.context) lines.push(`Context: ${p.context}`);
    return { title, body: lines.join("\n\n") };
  }
  if (p?.qaPairs?.length) {
    return {
      title,
      body: p.qaPairs.map((qa) => `## ${qa.question}\n${qa.answer}`).join("\n\n"),
    };
  }
  return { title, body: p?.summary || "" };
}

const KIND_LABELS: Record<string, string> = {
  "gap-fill-kb": "知识补充",
  "gap-promote-eval": "评测晋升",
  "group-distill": "群聊提炼",
  "source-tag-enrich": "标签增强",
};

const STATUS_LABELS: Record<string, string> = {
  pending: "待审核",
  approved: "已通过",
  rejected: "已拒绝",
};

export function QuestCard({ item, readonly, onReview, onLoadDetail }: QuestCardProps) {
  const headingId = React.useId();
  const derived = deriveDreamPreview(item);
  const [editing, setEditing] = React.useState(false);
  const [title, setTitle] = React.useState(derived.title);
  const [markdown, setMarkdown] = React.useState(derived.body);
  const [visibility, setVisibility] = React.useState("private");
  const [busy, setBusy] = React.useState<"approve" | "reject" | null>(null);
  const [loadingDetail, setLoadingDetail] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [stamp, setStamp] = React.useState<"APPROVED" | "REJECTED" | null>(null);

  React.useEffect(() => {
    const next = deriveDreamPreview(item);
    setTitle(next.title);
    setMarkdown(next.body);
    setVisibility("private");
  }, [item]);

  const isTagEnrich = item.kind === "source-tag-enrich";
  const isSummaryOnly = !item.payload;
  const targetSourceId = item.payload?.targetSourceId ?? item.targetSourceId;
  const mergeMode = item.payload?.mergeMode ?? item.mergeMode;

  const ensureFullDetail = async (): Promise<boolean> => {
    if (!isSummaryOnly || !onLoadDetail) return true;
    setLoadingDetail(true);
    setDetailError(null);
    try {
      const fullItem = await onLoadDetail(item.id);
      const next = deriveDreamPreview(fullItem);
      setTitle(next.title);
      setMarkdown(next.body);
      return true;
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : "加载完整内容失败");
      return false;
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleToggleEdit = async () => {
    if (editing) {
      setEditing(false);
      return;
    }
    const ok = await ensureFullDetail();
    if (ok) setEditing(true);
  };

  const handleAction = async (action: "approve" | "reject") => {
    setBusy(action);
    try {
      const overrides =
        action === "approve"
          ? isTagEnrich
            ? editing
              ? { markdown }
              : undefined
            : {
                visibility,
                ...(editing ? { title: title.trim() || undefined, markdown } : {}),
              }
          : undefined;
      await onReview(item.id, action, overrides);
      setStamp(action === "approve" ? "APPROVED" : "REJECTED");
    } finally {
      setBusy(null);
    }
  };

  const isPending = item.status === "pending";
  const kindTone =
    item.kind === "gap-promote-eval"
      ? "amber"
      : item.kind === "group-distill"
        ? "violet"
        : item.kind === "source-tag-enrich"
          ? "emerald"
          : "cyan";

  const effectiveStatus =
    stamp === "APPROVED" ? "approved" : stamp === "REJECTED" ? "rejected" : item.status || "pending";

  const statusTone =
    effectiveStatus === "approved"
      ? "emerald"
      : effectiveStatus === "rejected"
        ? "crimson"
        : "amber";

  const itemTitle = title.trim() || item.id;
  const expandLabel = loadingDetail ? "正在加载全文..." : "展开全文";
  const editLabel = loadingDetail ? "加载中..." : editing ? "预览" : "编辑草稿";
  const rejectLabel = busy === "reject" ? "拒绝中..." : "拒绝";
  const approveLabel = busy === "approve" ? "通过中..." : "通过";

  return (
    <article
      aria-labelledby={!editing ? headingId : undefined}
      className={cn(
        "relative flex flex-col justify-between rounded-xl border border-default bg-surface p-4 shadow-[var(--shadow-card)] transition-colors hover:border-strong",
        effectiveStatus === "approved" && "border-success-border",
        effectiveStatus === "rejected" && "border-danger-border"
      )}
    >
      <div>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={kindTone}>
              <Sparkles className="h-3 w-3" />
              {KIND_LABELS[item.kind] ?? (item.kind || "候选提案")}
            </Badge>
            {(item.kind === "gap-fill-kb" || item.kind === "group-distill") &&
            targetSourceId ? (
              <Badge variant="cyan">
                合并更新: {targetSourceId} ({mergeMode ?? "append"})
              </Badge>
            ) : null}
            <span className="font-mono text-[11px] tabular-nums text-muted">
              #{item.id}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] tabular-nums text-muted">
              {formatRelativeTime(item.createdAt)}
            </span>
            <Badge variant={statusTone}>
              {STATUS_LABELS[effectiveStatus] ?? effectiveStatus}
            </Badge>
          </div>
        </div>

        {editing ? (
          <div className="mt-3 space-y-2.5">
            {!isTagEnrich ? (
              <FormField label="草稿标题" className="space-y-1">
                <Input value={title} onChange={(e) => setTitle(e.target.value)} />
              </FormField>
            ) : null}
            <FormField
              label={isTagEnrich ? "标签行" : "草稿内容 (Markdown)"}
              className="space-y-1"
            >
              <Textarea
                value={markdown}
                onChange={(e) => setMarkdown(e.target.value)}
                className="min-h-[140px] font-mono text-xs"
              />
            </FormField>
          </div>
        ) : (
          <div className="mt-3 space-y-2">
            <h3 id={headingId} className="text-sm font-semibold leading-snug text-primary">
              {title}
            </h3>
            {markdown ? (
              <ScrollableRegion
                aria-label="提案草稿正文"
                contextLabel={itemTitle}
                itemId={item.id}
                className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-default bg-subtle p-3 text-xs leading-relaxed text-secondary"
              >
                {markdown}
                {isSummaryOnly && item.previewTruncated ? "…" : ""}
              </ScrollableRegion>
            ) : (
              <p className="text-xs italic text-muted">暂无草稿正文。</p>
            )}
            {isSummaryOnly && item.previewTruncated && onLoadDetail ? (
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted">预览已截断</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-disabled={loadingDetail}
                  aria-busy={loadingDetail}
                  aria-label={formatScopedLabel(expandLabel, itemTitle, { itemId: item.id })}
                  onClick={() => {
                    if (!loadingDetail) {
                      void ensureFullDetail();
                    }
                  }}
                  className={cn(
                    "text-accent-fg hover:text-accent-fg hover:underline",
                    loadingDetail && "cursor-not-allowed opacity-50"
                  )}
                >
                  {expandLabel}
                </Button>
              </div>
            ) : null}
          </div>
        )}
        <LiveStatus
          politeness="assertive"
          variant="compact"
          message={detailError ? `加载完整内容失败：${detailError}` : null}
          className="mt-2 border-danger-border bg-danger-bg text-danger-text"
        />
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-default pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {!isTagEnrich ? (
            <div className="w-32">
              <Select value={visibility} onValueChange={setVisibility} disabled={readonly || !isPending}>
                <SelectTrigger
                  className="h-8 text-xs"
                  aria-label={formatScopedLabel("提案可见性", itemTitle, { itemId: item.id })}
                >
                  <SelectValue placeholder="可见性" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="private">群内私有</SelectItem>
                  <SelectItem value="public">公开可见</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <TactileButton
            type="button"
            variant="outline"
            size="sm"
            disabled={readonly || !isPending || busy !== null || loadingDetail}
            aria-label={formatScopedLabel(editLabel, itemTitle, { itemId: item.id })}
            onClick={() => void handleToggleEdit()}
          >
            {editing ? (
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {editLabel}
          </TactileButton>
        </div>

        <div className="flex items-center gap-2">
          <TactileButton
            type="button"
            variant="destructive"
            size="sm"
            disabled={readonly || !isPending || busy !== null}
            aria-label={formatScopedLabel(rejectLabel, itemTitle, { itemId: item.id })}
            onClick={() => handleAction("reject")}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            {rejectLabel}
          </TactileButton>
          <TactileButton
            type="button"
            variant="emerald"
            size="sm"
            disabled={readonly || !isPending || busy !== null}
            aria-label={formatScopedLabel(approveLabel, itemTitle, { itemId: item.id })}
            onClick={() => handleAction("approve")}
          >
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            {approveLabel}
          </TactileButton>
        </div>
      </div>
    </article>
  );
}
