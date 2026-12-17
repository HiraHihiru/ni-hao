import * as React from "react";
import { Check, Edit3, Eye, Sparkles, X } from "lucide-react";
import type { DreamQueueItem } from "@/types/api";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { cn, formatRelativeTime } from "@/lib/utils";

interface QuestCardProps {
  item: DreamQueueItem;
  readonly?: boolean;
  onReview: (
    itemId: string,
    action: "approve" | "reject",
    overrides?: { title?: string; markdown?: string; visibility?: string }
  ) => Promise<void>;
}

function deriveDreamPreview(item: DreamQueueItem): { title: string; body: string } {
  const p = item.payload;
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

export function QuestCard({ item, readonly, onReview }: QuestCardProps) {
  const derived = deriveDreamPreview(item);
  const [editing, setEditing] = React.useState(false);
  const [title, setTitle] = React.useState(derived.title);
  const [markdown, setMarkdown] = React.useState(derived.body);
  const [visibility, setVisibility] = React.useState("private");
  const [busy, setBusy] = React.useState<"approve" | "reject" | null>(null);
  const [stamp, setStamp] = React.useState<"APPROVED" | "REJECTED" | null>(null);

  React.useEffect(() => {
    const next = deriveDreamPreview(item);
    setTitle(next.title);
    setMarkdown(next.body);
    setVisibility("private");
  }, [item]);

  const isTagEnrich = item.kind === "source-tag-enrich";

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

  return (
    <article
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
            item.payload?.targetSourceId ? (
              <Badge variant="cyan">
                合并更新: {item.payload.targetSourceId} ({item.payload.mergeMode ?? "append"})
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
              <div>
                <label className="mb-1 block text-xs font-medium text-secondary">
                  草稿标题
                </label>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>
            ) : null}
            <div>
              <label className="mb-1 block text-xs font-medium text-secondary">
                {isTagEnrich ? "标签行" : "草稿内容 (Markdown)"}
              </label>
              <Textarea
                value={markdown}
                onChange={(e) => setMarkdown(e.target.value)}
                className="min-h-[140px] font-mono text-xs"
              />
            </div>
          </div>
        ) : (
          <div className="mt-3 space-y-2">
            <h4 className="text-sm font-semibold leading-snug text-primary">{title}</h4>
            {markdown ? (
              <div className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-default bg-subtle p-3 text-xs leading-relaxed text-secondary">
                {markdown}
              </div>
            ) : (
              <p className="text-xs italic text-muted">暂无草稿正文。</p>
            )}
          </div>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-default pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {!isTagEnrich ? (
            <div className="w-32">
              <Select value={visibility} onValueChange={setVisibility} disabled={readonly || !isPending}>
                <SelectTrigger className="h-8 text-xs">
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
            disabled={readonly || !isPending || busy !== null}
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? <Eye className="h-3.5 w-3.5" /> : <Edit3 className="h-3.5 w-3.5" />}
            {editing ? "预览" : "编辑草稿"}
          </TactileButton>
        </div>

        <div className="flex items-center gap-2">
          <TactileButton
            type="button"
            variant="destructive"
            size="sm"
            disabled={readonly || !isPending || busy !== null}
            onClick={() => handleAction("reject")}
          >
            <X className="h-3.5 w-3.5" />
            {busy === "reject" ? "拒绝中..." : "拒绝"}
          </TactileButton>
          <TactileButton
            type="button"
            variant="emerald"
            size="sm"
            disabled={readonly || !isPending || busy !== null}
            onClick={() => handleAction("approve")}
          >
            <Check className="h-3.5 w-3.5" />
            {busy === "approve" ? "通过中..." : "通过"}
          </TactileButton>
        </div>
      </div>
    </article>
  );
}
