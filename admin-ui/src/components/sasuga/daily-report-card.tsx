import * as React from "react";
import { Check, Code2, Copy, Eye, FileText, History, Sparkles } from "lucide-react";
import type { DreamReportItem } from "@/types/api";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

export interface DreamReportLivePreview {
  id: string;
  markdown: string;
  timestamp: number;
  date: string;
  mode: string;
  messagesProcessed?: number;
  gapsProcessed?: number;
  dryRun?: boolean;
}

interface DailyReportCardProps {
  reports: DreamReportItem[];
  livePreview?: DreamReportLivePreview | null;
  loading?: boolean;
}

type ReportEntry =
  | {
      key: string;
      isLive: true;
      date: string;
      timestamp: number;
      mode: string;
      messagesProcessed?: number;
      gapsProcessed?: number;
      dryRun?: boolean;
      markdown: string;
    }
  | {
      key: string;
      isLive: false;
      date: string;
      timestamp: number;
      mode: string;
      messagesProcessed: number;
      gapsProcessed: number;
      markdown: string;
    };

type MarkdownBlock =
  | { type: "h3"; text: string }
  | { type: "ul"; items: string[] }
  | { type: "p"; text: string };

interface MarkdownSection {
  heading: string | null;
  blocks: MarkdownBlock[];
}

interface ParsedMarkdownDoc {
  title: string | null;
  sections: MarkdownSection[];
}

function formatHHMM(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "--:--";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function getModeVariant(mode: string): "cyan" | "amber" | "violet" | "neutral" {
  if (mode === "all") return "cyan";
  if (mode === "gaps") return "amber";
  if (mode === "group") return "violet";
  return "neutral";
}

function renderInlineCode(text: string): React.ReactNode {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return (
        <code
          key={idx}
          className="mx-0.5 inline-block max-w-full break-all rounded border border-cyan-400/25 bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[11px] text-cyan-200"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function parseReportMarkdown(markdown: string): ParsedMarkdownDoc {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let title: string | null = null;
  const sections: MarkdownSection[] = [];
  let current: MarkdownSection = { heading: null, blocks: [] };
  let pendingList: string[] | null = null;

  const flushList = () => {
    if (pendingList && pendingList.length > 0) {
      current.blocks.push({ type: "ul", items: pendingList });
    }
    pendingList = null;
  };

  const pushSectionIfNonEmpty = () => {
    flushList();
    if (current.heading !== null || current.blocks.length > 0) {
      sections.push(current);
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushList();
      continue;
    }

    if (trimmed.startsWith("# ") && !trimmed.startsWith("## ")) {
      flushList();
      if (title === null && current.heading === null && current.blocks.length === 0) {
        title = trimmed.slice(2).trim();
      } else {
        pushSectionIfNonEmpty();
        current = { heading: trimmed.slice(2).trim(), blocks: [] };
      }
      continue;
    }

    if (trimmed.startsWith("## ") && !trimmed.startsWith("### ")) {
      pushSectionIfNonEmpty();
      current = { heading: trimmed.slice(3).trim(), blocks: [] };
      continue;
    }

    if (trimmed.startsWith("### ")) {
      flushList();
      current.blocks.push({ type: "h3", text: trimmed.slice(4).trim() });
      continue;
    }

    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      if (!pendingList) pendingList = [];
      pendingList.push(trimmed.slice(2).trim());
      continue;
    }

    flushList();
    current.blocks.push({ type: "p", text: trimmed });
  }

  pushSectionIfNonEmpty();
  return { title, sections };
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}

export function DailyReportCard({
  reports,
  livePreview,
  loading = false,
}: DailyReportCardProps) {
  const { pushToast } = useToast();
  const [viewMode, setViewMode] = React.useState<"formatted" | "raw">("formatted");
  const [copied, setCopied] = React.useState(false);

  const entries = React.useMemo<ReportEntry[]>(() => {
    const list: ReportEntry[] = [];
    const persistedMatch = livePreview ? reports.some((r) => r.runId === livePreview.id) : false;
    if (livePreview && livePreview.markdown.trim() && !persistedMatch) {
      list.push({
        key: `live:${livePreview.id}`,
        isLive: true,
        date: livePreview.date,
        timestamp: livePreview.timestamp,
        mode: livePreview.mode,
        messagesProcessed: livePreview.messagesProcessed,
        gapsProcessed: livePreview.gapsProcessed,
        dryRun: livePreview.dryRun,
        markdown: livePreview.markdown,
      });
    }
    for (const r of reports) {
      if (!r.reportMarkdown?.trim()) continue;
      list.push({
        key: `run:${r.runId}`,
        isLive: false,
        date: r.date,
        timestamp: r.finishedAt || r.startedAt,
        mode: r.mode,
        messagesProcessed: r.messagesProcessed,
        gapsProcessed: r.gapsProcessed,
        markdown: r.reportMarkdown,
      });
    }
    return list;
  }, [livePreview, reports]);

  const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
  const lastLiveIdRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (livePreview && livePreview.id !== lastLiveIdRef.current) {
      lastLiveIdRef.current = livePreview.id;
      const persistedMatch = reports.some((r) => r.runId === livePreview.id);
      setSelectedKey(persistedMatch ? `run:${livePreview.id}` : `live:${livePreview.id}`);
      return;
    }
    if (!livePreview) {
      lastLiveIdRef.current = null;
    }
    if (!entries.length) {
      setSelectedKey(null);
      return;
    }
    if (!selectedKey || !entries.some((e) => e.key === selectedKey)) {
      setSelectedKey(entries[0].key);
    }
  }, [entries, livePreview, reports, selectedKey]);

  const activeEntry = React.useMemo(
    () => entries.find((e) => e.key === selectedKey) ?? entries[0] ?? null,
    [entries, selectedKey]
  );

  const activeMarkdown = activeEntry?.markdown ?? "";
  const parsedDoc = React.useMemo(
    () => (activeMarkdown ? parseReportMarkdown(activeMarkdown) : null),
    [activeMarkdown]
  );

  const copyTimerRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    if (!activeMarkdown) return;
    const ok = await copyTextToClipboard(activeMarkdown);
    if (!ok) {
      pushToast({
        tone: "error",
        title: "复制失败",
        detail: "浏览器未授予剪贴板权限，请切换至“原文”手动复制",
      });
      return;
    }
    setCopied(true);
    pushToast({
      tone: "success",
      title: "群日报 Markdown 已复制",
    });
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
    }, 2000);
  };

  return (
    <HudFrame
      tag="DAILY REPORT"
      title="群日报阅读器"
      subtitle="查看、复制并回溯每次 Dream 提炼生成的群聊日报"
      status={activeEntry ? "online" : "neutral"}
      rightSlot={
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded border border-cyan-400/25 bg-[#07090f] p-0.5 font-mono text-[11px]">
            <button
              type="button"
              onClick={() => setViewMode("formatted")}
              className={cn(
                "flex items-center gap-1 rounded px-2 py-1 transition-colors cursor-pointer",
                viewMode === "formatted"
                  ? "bg-cyan-500/20 text-cyan-200"
                  : "text-slate-400 hover:text-slate-200"
              )}
            >
              <Eye className="h-3 w-3" />
              排版
            </button>
            <button
              type="button"
              onClick={() => setViewMode("raw")}
              className={cn(
                "flex items-center gap-1 rounded px-2 py-1 transition-colors cursor-pointer",
                viewMode === "raw"
                  ? "bg-cyan-500/20 text-cyan-200"
                  : "text-slate-400 hover:text-slate-200"
              )}
            >
              <Code2 className="h-3 w-3" />
              原文
            </button>
          </div>
          <TactileButton
            type="button"
            size="sm"
            variant={copied ? "emerald" : "outline"}
            disabled={!activeMarkdown}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "已复制" : "一键复制"}
          </TactileButton>
        </div>
      }
    >
      {loading && entries.length === 0 ? (
        <div className="py-8 text-center font-mono text-xs text-slate-400">
          正在加载群日报记录...
        </div>
      ) : entries.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded border border-dashed border-cyan-400/20 bg-[#07090f]/70 px-4 py-8 text-center">
          <FileText className="h-5 w-5 text-slate-500" />
          <p className="font-mono text-xs text-slate-400">
            暂无群日报记录 — 运行一次 Dream Cycle（勾选 includeReport）即可生成并保存群日报
          </p>
        </div>
      ) : (
        <div className="grid min-w-0 gap-4 lg:grid-cols-12">
          {/* History Selector */}
          <div className="min-w-0 lg:col-span-4">
            <div className="mb-2 flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-wider text-slate-400">
              <span className="flex items-center gap-1.5">
                <History className="h-3 w-3 text-cyan-400" />
                历史日报回看
              </span>
              <span className="text-slate-500">{entries.length} 份</span>
            </div>
            <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1 lg:max-h-[420px]">
              {entries.map((entry) => {
                const isSelected = activeEntry?.key === entry.key;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    onClick={() => setSelectedKey(entry.key)}
                    className={cn(
                      "w-full min-w-0 rounded border px-3 py-2 text-left transition-colors cursor-pointer",
                      isSelected
                        ? "border-cyan-400/50 bg-cyan-500/12 shadow-[0_0_16px_rgba(34,211,238,0.08)]"
                        : "border-cyan-400/12 bg-[#07090f]/80 hover:border-cyan-400/30 hover:bg-[#0b101b]"
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5 font-mono text-xs font-semibold text-slate-100">
                        {entry.isLive ? (
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                        ) : null}
                        <span className="truncate">{entry.date}</span>
                        <span className="text-[11px] font-normal tabular-nums text-slate-400">
                          {formatHHMM(entry.timestamp)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {entry.isLive ? (
                          <Badge variant={entry.dryRun ? "amber" : "violet"}>
                            {entry.dryRun ? "DRY-RUN" : "LIVE"}
                          </Badge>
                        ) : null}
                        <Badge variant={getModeVariant(entry.mode)}>{entry.mode}</Badge>
                      </div>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
                      <span>
                        消息{" "}
                        <strong className="tabular-nums text-slate-200">
                          {entry.messagesProcessed ?? "—"}
                        </strong>
                      </span>
                      <span className="text-slate-600">·</span>
                      <span>
                        盲区{" "}
                        <strong className="tabular-nums text-slate-200">
                          {entry.gapsProcessed ?? "—"}
                        </strong>
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Report Reader */}
          <div className="min-w-0 lg:col-span-8">
            {viewMode === "raw" ? (
              <pre className="max-h-[460px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-cyan-400/20 bg-[#07090f] p-3.5 font-mono text-xs leading-relaxed text-slate-200">
                {activeMarkdown}
              </pre>
            ) : (
              <div className="min-w-0 space-y-3">
                {parsedDoc?.title ? (
                  <div className="min-w-0 rounded-md border border-cyan-400/25 bg-gradient-to-r from-cyan-500/10 via-[#0b101b] to-violet-500/10 px-4 py-3">
                    <h3 className="break-words font-mono text-sm font-semibold tracking-wide text-cyan-100">
                      {renderInlineCode(parsedDoc.title)}
                    </h3>
                  </div>
                ) : null}

                <div className="min-w-0 space-y-3">
                  {parsedDoc?.sections.map((section, sIdx) => (
                    <div
                      key={sIdx}
                      className="min-w-0 rounded-md border border-cyan-400/15 bg-[#07090f]/90 p-3.5"
                    >
                      {section.heading ? (
                        <h4 className="mb-2.5 flex items-center gap-2 border-b border-cyan-400/12 pb-1.5 font-mono text-xs font-semibold uppercase tracking-wider text-cyan-300 break-words">
                          <span className="h-2 w-1 shrink-0 rounded-full bg-cyan-400" />
                          <span className="min-w-0 break-words">
                            {renderInlineCode(section.heading)}
                          </span>
                        </h4>
                      ) : null}

                      <div className="min-w-0 space-y-2 text-xs leading-relaxed text-slate-200">
                        {section.blocks.map((block, bIdx) => {
                          if (block.type === "h3") {
                            return (
                              <h5
                                key={bIdx}
                                className="pt-1 font-mono text-[11px] font-semibold text-violet-300 break-words"
                              >
                                {renderInlineCode(block.text)}
                              </h5>
                            );
                          }
                          if (block.type === "ul") {
                            return (
                              <ul key={bIdx} className="min-w-0 space-y-1.5 pl-1">
                                {block.items.map((item, iIdx) => (
                                  <li
                                    key={iIdx}
                                    className="flex min-w-0 items-start gap-2 break-words text-slate-200"
                                  >
                                    <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-violet-400/80" />
                                    <span className="min-w-0 flex-1 break-words">
                                      {renderInlineCode(item)}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            );
                          }
                          return (
                            <p key={bIdx} className="min-w-0 break-words text-slate-300">
                              {renderInlineCode(block.text)}
                            </p>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </HudFrame>
  );
}
