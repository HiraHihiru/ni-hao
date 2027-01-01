import * as React from "react";
import { Check, Code2, Copy, Eye, FileText, History, Sparkles } from "lucide-react";
import type { DreamReportItem } from "@/types/api";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { LiveStatus } from "@/components/ui/live-status";
import { ScrollableRegion } from "@/components/ui/scrollable-region";
import { StatusBanner } from "@/components/ui/status-banner";
import { SegmentedControl } from "@/components/ui/toggle-button";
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
  reportMarkdownByRunId?: Record<string, string>;
  onLoadReport?: (runId: string) => Promise<string>;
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
      runId: string;
      isLive: false;
      date: string;
      timestamp: number;
      mode: string;
      messagesProcessed: number;
      gapsProcessed: number;
      markdown?: string;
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
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return (
        <code
          key={idx}
          className="mx-0.5 inline-block max-w-full break-all rounded border border-info-border bg-info-bg px-1.5 py-0.5 font-mono text-[11px] text-info-text"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-primary">
          {part.slice(2, -2)}
        </strong>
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
  reportMarkdownByRunId,
  onLoadReport,
  livePreview,
  loading = false,
}: DailyReportCardProps) {
  const { pushToast } = useToast();
  const [viewMode, setViewMode] = React.useState<"formatted" | "raw">("formatted");
  const [copied, setCopied] = React.useState(false);
  const [loadingRunId, setLoadingRunId] = React.useState<string | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);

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
      const markdown = r.reportMarkdown ?? reportMarkdownByRunId?.[r.runId];
      if (!markdown?.trim() && r.hasReport !== true) continue;
      list.push({
        key: `run:${r.runId}`,
        runId: r.runId,
        isLive: false,
        date: r.date,
        timestamp: r.finishedAt || r.startedAt,
        mode: r.mode,
        messagesProcessed: r.messagesProcessed,
        gapsProcessed: r.gapsProcessed,
        markdown,
      });
    }
    return list;
  }, [livePreview, reportMarkdownByRunId, reports]);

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

  React.useEffect(() => {
    if (!activeEntry || activeEntry.isLive || activeEntry.markdown || !onLoadReport) {
      setLoadingRunId(null);
      setLoadError(null);
      return;
    }
    const targetRunId = activeEntry.runId;
    let cancelled = false;
    setLoadingRunId(targetRunId);
    setLoadError(null);
    void onLoadReport(targetRunId)
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : "加载日报失败");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingRunId((prev) => (prev === targetRunId ? null : prev));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeEntry, onLoadReport]);

  const activeMarkdown = activeEntry?.markdown ?? "";
  const isInitialLoading = loading && entries.length === 0;
  const isLoadingActiveBody = Boolean(
    activeEntry && !activeEntry.isLive && !activeMarkdown && loadingRunId === activeEntry.runId
  );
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
        detail: "浏览器未授予剪贴板权限，请切换至“原文 Markdown”手动复制",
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
      tag="日报"
      title="群日报阅读器"
      subtitle="查看、复制并回溯每次 Dream 提炼生成的群聊日报"
      status={activeEntry ? "online" : "neutral"}
      rightSlot={
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            aria-label="日报视图模式"
            value={viewMode}
            onValueChange={setViewMode}
            options={[
              {
                value: "formatted",
                label: "排版视图",
                icon: <Eye aria-hidden="true" className="h-3.5 w-3.5" />,
              },
              {
                value: "raw",
                label: "原文 Markdown",
                icon: <Code2 aria-hidden="true" className="h-3.5 w-3.5" />,
              },
            ]}
          />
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
      <LiveStatus
        variant="centered"
        loading={isInitialLoading}
        message={isInitialLoading ? "正在加载群日报记录..." : null}
      />
      {isInitialLoading ? null : entries.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-default bg-subtle/50 px-4 py-10 text-center">
          <FileText className="h-5 w-5 text-muted" />
          <p className="text-xs text-secondary">
            暂无群日报记录 — 运行一次 Dream 周期（勾选生成日报）即可生成并保存群日报
          </p>
        </div>
      ) : (
        <div className="grid min-w-0 gap-4 lg:grid-cols-12">
          {/* History Selector */}
          <div className="min-w-0 lg:col-span-4">
            <div className="mb-2 flex items-center justify-between gap-2 text-xs font-medium text-secondary">
              <span className="flex items-center gap-1.5">
                <History className="h-3.5 w-3.5 text-muted" />
                历史日报回看
              </span>
              <span className="font-mono text-[11px] tabular-nums text-muted">
                {entries.length} 份
              </span>
            </div>
            <div className="max-h-72 space-y-2 overflow-y-auto pr-1 lg:max-h-[480px]">
              {entries.map((entry) => {
                const isSelected = activeEntry?.key === entry.key;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => setSelectedKey(entry.key)}
                    className={cn(
                      "w-full min-w-0 cursor-pointer rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:-outline-offset-2",
                      isSelected
                        ? "border-accent-border border-l-[3px] border-l-accent bg-accent-soft forced-colors:border-[Highlight]"
                        : "border-default bg-subtle/50 hover:border-strong hover:bg-hover"
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5 font-mono text-xs font-semibold tabular-nums text-primary">
                        {isSelected ? (
                          <Check
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-accent-fg"
                          />
                        ) : null}
                        {entry.isLive ? (
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-text" />
                        ) : null}
                        <span className="truncate">{entry.date}</span>
                        <span className="text-[11px] font-normal text-muted">
                          {formatHHMM(entry.timestamp)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {entry.isLive ? (
                          <Badge variant={entry.dryRun ? "amber" : "violet"}>
                            {entry.dryRun ? "试运行" : "实时预览"}
                          </Badge>
                        ) : null}
                        <Badge variant={getModeVariant(entry.mode)}>{entry.mode}</Badge>
                      </div>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted">
                      <span>
                        消息{" "}
                        <strong className="font-mono font-medium tabular-nums text-primary">
                          {entry.messagesProcessed ?? "—"}
                        </strong>
                      </span>
                      <span>·</span>
                      <span>
                        盲区{" "}
                        <strong className="font-mono font-medium tabular-nums text-primary">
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
            <LiveStatus
              variant="centered"
              loading={isLoadingActiveBody}
              message={isLoadingActiveBody ? "正在加载日报正文..." : null}
              className="rounded-xl border border-default bg-subtle/40 py-12"
            />
            {isLoadingActiveBody ? null : loadError && !activeMarkdown ? (
              <StatusBanner
                tone="error"
                className="rounded-xl p-4"
                title="加载日报正文失败"
                detail={loadError}
              />
            ) : viewMode === "raw" ? (
              <ScrollableRegion
                as="pre"
                aria-label="日报原文 Markdown"
                className="max-h-[520px] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-default bg-subtle p-4 font-mono text-xs leading-relaxed text-secondary"
              >
                {activeMarkdown}
              </ScrollableRegion>
            ) : (
              <div className="min-w-0 space-y-3">
                {parsedDoc?.title ? (
                  <div className="min-w-0 rounded-xl border border-default bg-subtle/60 px-4 py-3">
                    <h3 className="break-words text-sm font-semibold text-primary">
                      {renderInlineCode(parsedDoc.title)}
                    </h3>
                  </div>
                ) : null}

                <div className="min-w-0 space-y-3">
                  {parsedDoc?.sections.map((section, sIdx) => {
                    const hasDocTitle = Boolean(parsedDoc?.title);
                    const hasSectionHeading = Boolean(section.heading);
                    const SectionHeadingTag = hasDocTitle ? "h4" : "h3";
                    const SubHeadingTag = hasDocTitle
                      ? hasSectionHeading
                        ? "h5"
                        : "h4"
                      : hasSectionHeading
                        ? "h4"
                        : "h3";
                    return (
                      <div
                        key={sIdx}
                        className="min-w-0 rounded-xl border border-default bg-subtle/40 p-4"
                      >
                        {section.heading ? (
                          <SectionHeadingTag className="mb-2.5 flex items-center gap-2 border-b border-default pb-2 text-xs font-semibold text-primary break-words">
                            <span className="h-2.5 w-1 shrink-0 rounded-full bg-accent" />
                            <span className="min-w-0 break-words">
                              {renderInlineCode(section.heading)}
                            </span>
                          </SectionHeadingTag>
                        ) : null}

                        <div className="min-w-0 space-y-2 text-[13px] leading-relaxed text-secondary">
                          {section.blocks.map((block, bIdx) => {
                            if (block.type === "h3") {
                              return (
                                <SubHeadingTag
                                  key={bIdx}
                                  className="pt-1 text-xs font-semibold text-primary break-words"
                                >
                                  {renderInlineCode(block.text)}
                                </SubHeadingTag>
                              );
                            }
                            if (block.type === "ul") {
                              return (
                                <ul key={bIdx} className="min-w-0 space-y-1.5 pl-1">
                                  {block.items.map((item, iIdx) => (
                                    <li
                                      key={iIdx}
                                      className="flex min-w-0 items-start gap-2 break-words text-secondary"
                                    >
                                      <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-accent/70" />
                                      <span className="min-w-0 flex-1 break-words">
                                        {renderInlineCode(item)}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              );
                            }
                            return (
                              <p key={bIdx} className="min-w-0 break-words text-secondary">
                                {renderInlineCode(block.text)}
                              </p>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </HudFrame>
  );
}
