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

  const statusTone =
    item.status === "approved"
      ? "emerald"
      : item.status === "rejected"
        ? "crimson"
        : "amber";

  return (
    <article
      className={cn(
        "relative rounded-md border border-violet-400/25 bg-[#131926]/90 p-4 transition-colors hover:border-violet-400/45",
        stamp === "APPROVED" && "border-emerald-400/50",
        stamp === "REJECTED" && "border-rose-500/50"
      )}
    >
      {stamp && (
        <div
          className={cn(
            "animate-hud-stamp pointer-events-none absolute right-4 top-3 rounded border-2 px-2.5 py-0.5 font-mono text-xs font-bold tracking-widest",
            stamp === "APPROVED"
              ? "border-emerald-400 bg-emerald-500/15 text-emerald-300"
              : "border-rose-400 bg-rose-500/15 text-rose-300"
          )}
        >
          {stamp}
        </div>
      )}

      <div className="flex flex-wrap items-start justify-between gap-2 pr-20">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={kindTone}>
            <Sparkles className="h-3 w-3" />
            {item.kind || "candidate"}
          </Badge>
          <Badge variant={statusTone}>{item.status || "pending"}</Badge>
          {(item.kind === "gap-fill-kb" || item.kind === "group-distill") && item.payload?.targetSourceId ? (
            <Badge variant="cyan">
              合并更新: {item.payload.targetSourceId} ({item.payload.mergeMode ?? "append"})
            </Badge>
          ) : null}
          <span className="font-mono text-[11px] tabular-nums text-slate-400">
            #{item.id}
          </span>
        </div>
        <span className="font-mono text-[11px] tabular-nums text-slate-400">
          {formatRelativeTime(item.createdAt)}
        </span>
      </div>

      {editing ? (
        <div className="mt-3 space-y-2.5">
          {!isTagEnrich ? (
            <div>
              <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-slate-400">
                Draft Title
              </label>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} />
            </div>
          ) : null}
          <div>
            <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-slate-400">
              {isTagEnrich ? "Tag Lines" : "Draft Markdown"}
            </label>
            <Textarea
              value={markdown}
              onChange={(e) => setMarkdown(e.target.value)}
              className="min-h-[130px] font-mono text-xs"
            />
          </div>
        </div>
      ) : (
        <div className="mt-2.5 space-y-1.5">
          <h4 className="text-sm font-semibold text-slate-100">{title}</h4>
          {markdown ? (
            <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded border border-cyan-400/10 bg-[#07090f]/80 p-2.5 font-mono text-[11px] leading-relaxed text-slate-300">
              {markdown}
            </pre>
          ) : (
            <p className="text-xs italic text-slate-500">No draft body provided.</p>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-cyan-400/10 pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {!isTagEnrich ? (
            <div className="w-36">
              <Select value={visibility} onValueChange={setVisibility} disabled={readonly || !isPending}>
                <SelectTrigger className="h-8 text-[11px] font-mono">
                  <SelectValue placeholder="Visibility" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="private">private</SelectItem>
                  <SelectItem value="public">public</SelectItem>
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
            {editing ? "Preview" : "Edit Draft"}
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
            {busy === "reject" ? "Rejecting..." : "Reject"}
          </TactileButton>
          <TactileButton
            type="button"
            variant="emerald"
            size="sm"
            disabled={readonly || !isPending || busy !== null}
            onClick={() => handleAction("approve")}
          >
            <Check className="h-3.5 w-3.5" />
            {busy === "approve" ? "Approving..." : "Approve"}
          </TactileButton>
        </div>
      </div>
    </article>
  );
}
