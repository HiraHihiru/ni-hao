import * as React from "react";
import {
  BookOpen,
  FileUp,
  Globe,
  MessageSquarePlus,
  Plus,
  Search,
  Trash2,
  UploadCloud,
} from "lucide-react";
import type {
  KbSearchResultItem,
  KbSourceDetailResponse,
  KbSourceItem,
  MetaData,
} from "@/types/api";
import { api } from "@/lib/api";
import { arrayBufferToBase64, cn } from "@/lib/utils";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useToast } from "@/components/ui/toast";

interface KnowledgeBaseViewProps {
  group: string;
  meta: MetaData | null;
  refreshTick: number;
}

const ACCEPTED_EXTENSIONS = ".pdf,.docx,.md,.txt,.markdown,.json,.csv,.log";

export function KnowledgeBaseView({ group, meta, refreshTick }: KnowledgeBaseViewProps) {
  const { pushToast } = useToast();
  const readonly = Boolean(meta?.readonly);

  // Sources browser state
  const [statusFilter, setStatusFilter] = React.useState("all");
  const [visibilityFilter, setVisibilityFilter] = React.useState("all");
  const [sourceTypeFilter, setSourceTypeFilter] = React.useState("all");
  const [offset, setOffset] = React.useState(0);
  const limit = 20;
  const [sources, setSources] = React.useState<KbSourceItem[]>([]);
  const [totalSources, setTotalSources] = React.useState(0);
  const [hasMoreSources, setHasMoreSources] = React.useState(false);
  const [loadingSources, setLoadingSources] = React.useState(false);

  // Source detail drawer
  const [selectedSource, setSelectedSource] = React.useState<KbSourceDetailResponse | null>(null);
  const [detailText, setDetailText] = React.useState("");
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [patchStatus, setPatchStatus] = React.useState("verified");
  const [patchVisibility, setPatchVisibility] = React.useState("private");
  const [patching, setPatching] = React.useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);
  const [deletingSourceId, setDeletingSourceId] = React.useState<string | null>(null);

  // Search state
  const [searchQuery, setSearchQuery] = React.useState("");
  const [searchClearance, setSearchClearance] = React.useState("private");
  const [searchResults, setSearchResults] = React.useState<KbSearchResultItem[]>([]);
  const [searching, setSearching] = React.useState(false);

  // Import state
  const [importBusy, setImportBusy] = React.useState(false);
  const [dragOver, setDragOver] = React.useState(false);
  const [selectedFile, setSelectedFile] = React.useState<File | null>(null);
  const [fileTitle, setFileTitle] = React.useState("");
  const [fileVisibility, setFileVisibility] = React.useState("private");
  const [fileAiTagging, setFileAiTagging] = React.useState(false);

  const [mdKey, setMdKey] = React.useState("");
  const [mdTitle, setMdTitle] = React.useState("");
  const [mdBody, setMdBody] = React.useState("");
  const [mdVisibility, setMdVisibility] = React.useState("private");
  const [mdAiTagging, setMdAiTagging] = React.useState(false);

  const [urlsInput, setUrlsInput] = React.useState("");

  const [qaKey, setQaKey] = React.useState("");
  const [qaTitle, setQaTitle] = React.useState("");
  const [qaVisibility, setQaVisibility] = React.useState("private");
  const [qaRecords, setQaRecords] = React.useState<Array<{ question: string; answer: string }>>([
    { question: "", answer: "" },
  ]);

  const loadSources = React.useCallback(async () => {
    setLoadingSources(true);
    try {
      const res = await api.kb.sources({
        group,
        status: statusFilter === "all" ? undefined : statusFilter,
        visibility: visibilityFilter === "all" ? undefined : visibilityFilter,
        sourceType: sourceTypeFilter === "all" ? undefined : sourceTypeFilter,
        offset,
        limit,
      });
      setSources(res.items);
      setTotalSources(res.total);
      setHasMoreSources(res.hasMore);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Failed to load KB sources",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setLoadingSources(false);
    }
  }, [group, statusFilter, visibilityFilter, sourceTypeFilter, offset, pushToast]);

  React.useEffect(() => {
    void loadSources();
  }, [loadSources, refreshTick]);

  const openSourceDetail = async (sourceId: string) => {
    setConfirmDeleteId(null);
    setDetailLoading(true);
    try {
      const detail = await api.kb.sourceDetail(sourceId, { group, offset: 0, maxChars: 8000 });
      setSelectedSource(detail);
      setDetailText(detail.text);
      setPatchStatus(detail.status || "verified");
      setPatchVisibility(detail.visibility || "private");
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Failed to open source",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setDetailLoading(false);
    }
  };

  const loadMoreDetailText = async () => {
    if (!selectedSource || !selectedSource.hasMore || selectedSource.nextOffset === null) return;
    setDetailLoading(true);
    try {
      const next = await api.kb.sourceDetail(selectedSource.sourceId, {
        group,
        offset: selectedSource.nextOffset,
        maxChars: 8000,
      });
      setSelectedSource(next);
      setDetailText((prev) => prev + next.text);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Failed to load more text",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setDetailLoading(false);
    }
  };

  const handlePatchSource = async () => {
    if (!selectedSource) return;
    setPatching(true);
    try {
      await api.kb.patchStatus(selectedSource.sourceId, {
        group,
        status: patchStatus,
        visibility: patchVisibility,
      });
      pushToast({
        tone: "success",
        title: "Source Updated",
        detail: `${selectedSource.sourceId} -> ${patchStatus} (${patchVisibility})`,
      });
      setSelectedSource({ ...selectedSource, status: patchStatus, visibility: patchVisibility });
      if (patchStatus === "verified" && confirmDeleteId === selectedSource.sourceId) {
        setConfirmDeleteId(null);
      }
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Update failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setPatching(false);
    }
  };

  const handleQuickOffline = async (src: Pick<KbSourceItem, "sourceId" | "visibility" | "title">) => {
    setPatching(true);
    try {
      await api.kb.patchStatus(src.sourceId, {
        group,
        status: "rejected",
        visibility: src.visibility || "private",
      });
      pushToast({
        tone: "success",
        title: "已下线为 rejected",
        detail: `${src.title || src.sourceId}（现在可执行永久删除）`,
      });
      if (selectedSource?.sourceId === src.sourceId) {
        setSelectedSource({ ...selectedSource, status: "rejected" });
        setPatchStatus("rejected");
      }
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "下线失败",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setPatching(false);
    }
  };

  const handleDeleteSource = async (sourceId: string, title?: string) => {
    setDeletingSourceId(sourceId);
    try {
      const res = await api.kb.deleteSource(sourceId, { group });
      setConfirmDeleteId(null);
      if (selectedSource?.sourceId === sourceId) {
        setSelectedSource(null);
      }
      pushToast({
        tone: "success",
        title: "已永久删除资料",
        detail: `${res.title || title || sourceId}（已清理 ${res.deletedChunks} 个切片与索引）`,
      });
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "删除资料失败",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setDeletingSourceId(null);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    try {
      const res = await api.kb.search({
        group,
        query: searchQuery.trim(),
        limit: 8,
        clearance: searchClearance,
      });
      setSearchResults(res.results);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "KB search failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setSearching(false);
    }
  };

  const handleImportFile = async () => {
    if (!selectedFile) return;
    setImportBusy(true);
    try {
      const buf = await selectedFile.arrayBuffer();
      const contentBase64 = arrayBufferToBase64(buf);
      const res = await api.kb.importFile({
        group,
        fileName: selectedFile.name,
        contentBase64,
        title: fileTitle.trim() || undefined,
        visibility: fileVisibility,
        aiTagging: fileAiTagging,
      });
      const tagging = res.tagging as { status?: string; taggedChunks?: number; reason?: string } | undefined;
      const tagDetail = tagging
        ? ` · AI 标签: ${tagging.status ?? "unknown"} (${tagging.taggedChunks ?? 0} chunks${tagging.reason ? `, ${tagging.reason}` : ""})`
        : "";
      pushToast({
        tone: "success",
        title: "File Imported",
        detail: `${selectedFile.name}${tagDetail}`,
      });
      setSelectedFile(null);
      setFileTitle("");
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "File import failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setImportBusy(false);
    }
  };

  const handleImportMarkdown = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mdKey.trim() || !mdTitle.trim() || !mdBody.trim()) return;
    setImportBusy(true);
    try {
      const res = await api.kb.importMarkdown({
        group,
        key: mdKey.trim(),
        title: mdTitle.trim(),
        markdown: mdBody,
        visibility: mdVisibility,
        aiTagging: mdAiTagging,
      });
      const tagging = res.tagging as { status?: string; taggedChunks?: number; reason?: string } | undefined;
      const tagDetail = tagging
        ? ` · AI 标签: ${tagging.status ?? "unknown"} (${tagging.taggedChunks ?? 0} chunks${tagging.reason ? `, ${tagging.reason}` : ""})`
        : "";
      pushToast({ tone: "success", title: "Markdown Imported", detail: `${mdTitle.trim()}${tagDetail}` });
      setMdKey("");
      setMdTitle("");
      setMdBody("");
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Markdown import failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setImportBusy(false);
    }
  };

  const handleImportUrls = async (e: React.FormEvent) => {
    e.preventDefault();
    const urls = urlsInput
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter(Boolean);
    if (!urls.length) return;
    setImportBusy(true);
    try {
      await api.kb.importUrls({ group, urls });
      pushToast({ tone: "success", title: "URLs Queued", detail: `${urls.length} URL(s) imported` });
      setUrlsInput("");
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "URL import failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setImportBusy(false);
    }
  };

  const handleImportQa = async (e: React.FormEvent) => {
    e.preventDefault();
    const valid = qaRecords.filter((r) => r.question.trim() && r.answer.trim());
    if (!qaKey.trim() || !qaTitle.trim() || !valid.length) return;
    setImportBusy(true);
    try {
      await api.kb.importQa({
        group,
        key: qaKey.trim(),
        title: qaTitle.trim(),
        records: valid,
        visibility: qaVisibility,
      });
      pushToast({ tone: "success", title: "Q&A Imported", detail: `${valid.length} record(s)` });
      setQaKey("");
      setQaTitle("");
      setQaRecords([{ question: "", answer: "" }]);
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Q&A import failed",
        detail: err instanceof Error ? err.message : "Unknown error",
      });
    } finally {
      setImportBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Tabs defaultValue="sources">
        <TabsList className="w-full justify-start overflow-x-auto">
          <TabsTrigger value="sources">
            <BookOpen className="h-3.5 w-3.5" />
            Sources ({totalSources})
          </TabsTrigger>
          <TabsTrigger value="search">
            <Search className="h-3.5 w-3.5" />
            Evidence Search
          </TabsTrigger>
          <TabsTrigger value="import">
            <FileUp className="h-3.5 w-3.5" />
            Ingest / Import
          </TabsTrigger>
        </TabsList>

        {/* SOURCES TAB */}
        <TabsContent value="sources">
          <HudFrame
            tag="KB INDEX"
            title="Knowledge Sources"
            subtitle="Inspect chunks, visibility, and active status"
            rightSlot={
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-28">
                  <Select
                    value={statusFilter}
                    onValueChange={(v) => {
                      setStatusFilter(v);
                      setOffset(0);
                    }}
                  >
                    <SelectTrigger className="h-8 text-[11px] font-mono">
                      <SelectValue placeholder="Status" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">all status</SelectItem>
                      <SelectItem value="verified">verified</SelectItem>
                      <SelectItem value="draft">draft</SelectItem>
                      <SelectItem value="rejected">rejected</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="w-28">
                  <Select
                    value={visibilityFilter}
                    onValueChange={(v) => {
                      setVisibilityFilter(v);
                      setOffset(0);
                    }}
                  >
                    <SelectTrigger className="h-8 text-[11px] font-mono">
                      <SelectValue placeholder="Visibility" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">all vis</SelectItem>
                      <SelectItem value="private">private</SelectItem>
                      <SelectItem value="public">public</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="w-32">
                  <Select
                    value={sourceTypeFilter}
                    onValueChange={(v) => {
                      setSourceTypeFilter(v);
                      setOffset(0);
                    }}
                  >
                    <SelectTrigger className="h-8 text-[11px] font-mono">
                      <SelectValue placeholder="Type" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">all types</SelectItem>
                      <SelectItem value="document">document</SelectItem>
                      <SelectItem value="pdf">pdf</SelectItem>
                      <SelectItem value="qa">qa</SelectItem>
                      <SelectItem value="web">web</SelectItem>
                      <SelectItem value="notion">notion</SelectItem>
                      <SelectItem value="group-distilled">group-distilled</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            }
          >
            {loadingSources && !sources.length ? (
              <div className="py-8 text-center font-mono text-xs text-slate-400">
                Loading knowledge index...
              </div>
            ) : !sources.length ? (
              <div className="py-8 text-center font-mono text-xs text-slate-500">
                No sources match the active filters.
              </div>
            ) : (
              <>
                {/* Desktop table */}
                <div className="hidden overflow-x-auto md:block">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-cyan-400/15 font-mono text-[10px] uppercase tracking-wider text-slate-400">
                        <th className="py-2 pr-3">Title / ID</th>
                        <th className="py-2 px-3">Type</th>
                        <th className="py-2 px-3">Status</th>
                        <th className="py-2 px-3">Visibility</th>
                        <th className="py-2 px-3 text-right">Chunks</th>
                        {!readonly ? <th className="py-2 pl-3 text-right">Actions</th> : null}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-cyan-400/10">
                      {sources.map((src) => {
                        const busy = patching || deletingSourceId === src.sourceId;
                        const canDelete = src.status === "rejected" || src.status === "draft";
                        const confirming = confirmDeleteId === src.sourceId;
                        return (
                          <tr
                            key={src.sourceId}
                            onClick={() => void openSourceDetail(src.sourceId)}
                            className="cursor-pointer transition-colors hover:bg-cyan-500/8"
                          >
                            <td className="py-2.5 pr-3">
                              <div className="font-medium text-slate-100">{src.title || src.sourceId}</div>
                              <div className="font-mono text-[10px] text-slate-400">{src.sourceId}</div>
                            </td>
                            <td className="py-2.5 px-3 font-mono text-[11px] text-slate-300">
                              {src.sourceType || src.kind}
                            </td>
                            <td className="py-2.5 px-3">
                              <Badge variant={src.status === "verified" ? "emerald" : src.status === "rejected" ? "crimson" : "amber"}>
                                {src.status}
                              </Badge>
                            </td>
                            <td className="py-2.5 px-3">
                              <Badge variant="cyan">{src.visibility}</Badge>
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums text-cyan-300">
                              {src.chunkCount}
                            </td>
                            {!readonly ? (
                              <td className="py-2.5 pl-3 text-right" onClick={(e) => e.stopPropagation()}>
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  {src.status === "verified" ? (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void handleQuickOffline(src)}
                                      className="rounded border border-slate-600/60 bg-slate-800/60 px-2 py-1 font-mono text-[10px] text-slate-300 hover:border-amber-400/50 hover:text-amber-200 disabled:opacity-50 cursor-pointer"
                                    >
                                      下线
                                    </button>
                                  ) : canDelete && confirming ? (
                                    <>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void handleDeleteSource(src.sourceId, src.title)}
                                        className="rounded border border-rose-500/60 bg-rose-500/20 px-2 py-1 font-mono text-[10px] font-semibold text-rose-200 hover:bg-rose-500/30 disabled:opacity-50 cursor-pointer"
                                      >
                                        {deletingSourceId === src.sourceId ? "删除中..." : "确认删除"}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => setConfirmDeleteId(null)}
                                        className="rounded border border-slate-600/60 px-2 py-1 font-mono text-[10px] text-slate-400 hover:text-slate-200 cursor-pointer"
                                      >
                                        取消
                                      </button>
                                    </>
                                  ) : canDelete ? (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => setConfirmDeleteId(src.sourceId)}
                                      className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 font-mono text-[10px] text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                                    >
                                      <Trash2 className="h-3 w-3" />
                                      删除
                                    </button>
                                  ) : null}
                                </div>
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Mobile stacked cards */}
                <div className="space-y-2.5 md:hidden">
                  {sources.map((src) => {
                    const busy = patching || deletingSourceId === src.sourceId;
                    const canDelete = src.status === "rejected" || src.status === "draft";
                    const confirming = confirmDeleteId === src.sourceId;
                    return (
                      <div
                        key={src.sourceId}
                        onClick={() => void openSourceDetail(src.sourceId)}
                        className="w-full cursor-pointer rounded border border-cyan-400/18 bg-[#07090f] p-3 text-left active:bg-cyan-500/10"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-slate-100">
                              {src.title || src.sourceId}
                            </div>
                            <div className="truncate font-mono text-[10px] text-slate-400">
                              {src.sourceId}
                            </div>
                          </div>
                          <span className="font-mono text-xs font-semibold tabular-nums text-cyan-300">
                            {src.chunkCount}c
                          </span>
                        </div>
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap gap-1.5">
                            <Badge variant={src.status === "verified" ? "emerald" : src.status === "rejected" ? "crimson" : "amber"}>{src.status}</Badge>
                            <Badge variant="cyan">{src.visibility}</Badge>
                            <Badge variant="neutral">{src.sourceType || src.kind}</Badge>
                          </div>
                          {!readonly ? (
                            <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                              {src.status === "verified" ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleQuickOffline(src)}
                                  className="rounded border border-slate-600/60 bg-slate-800/60 px-2 py-1 font-mono text-[10px] text-slate-300"
                                >
                                  下线
                                </button>
                              ) : canDelete && confirming ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleDeleteSource(src.sourceId, src.title)}
                                    className="rounded border border-rose-500/60 bg-rose-500/20 px-2 py-1 font-mono text-[10px] font-semibold text-rose-200"
                                  >
                                    {deletingSourceId === src.sourceId ? "删除中..." : "确认删除"}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="rounded border border-slate-600/60 px-2 py-1 font-mono text-[10px] text-slate-400"
                                  >
                                    取消
                                  </button>
                                </>
                              ) : canDelete ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setConfirmDeleteId(src.sourceId)}
                                  className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 font-mono text-[10px] text-rose-300"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  删除
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Pagination */}
                <div className="mt-4 flex items-center justify-between border-t border-cyan-400/12 pt-3 font-mono text-[11px] text-slate-400">
                  <span className="tabular-nums">
                    Showing {offset + 1}–{offset + sources.length} of {totalSources}
                  </span>
                  <div className="flex gap-2">
                    <TactileButton
                      size="sm"
                      variant="outline"
                      disabled={offset === 0 || loadingSources}
                      onClick={() => setOffset((o) => Math.max(0, o - limit))}
                    >
                      Prev
                    </TactileButton>
                    <TactileButton
                      size="sm"
                      variant="outline"
                      disabled={!hasMoreSources || loadingSources}
                      onClick={() => setOffset((o) => o + limit)}
                    >
                      Next
                    </TactileButton>
                  </div>
                </div>
              </>
            )}
          </HudFrame>
        </TabsContent>

        {/* SEARCH TAB */}
        <TabsContent value="search">
          <HudFrame tag="RETRIEVAL" title="Hybrid KB Evidence Search">
            <form onSubmit={handleSearch} className="flex flex-col gap-2.5 sm:flex-row">
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Query knowledge base chunks..."
                className="flex-1"
              />
              <div className="w-full sm:w-36">
                <Select value={searchClearance} onValueChange={setSearchClearance}>
                  <SelectTrigger className="font-mono text-xs">
                    <SelectValue placeholder="Clearance" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="private">private</SelectItem>
                    <SelectItem value="public">public</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <TactileButton type="submit" disabled={searching || !searchQuery.trim()}>
                <Search className="h-3.5 w-3.5" />
                {searching ? "Scanning..." : "Search"}
              </TactileButton>
            </form>

            <div className="mt-4 space-y-3">
              {searchResults.map((res) => (
                <div
                  key={res.evidenceId}
                  className="rounded border border-cyan-400/20 bg-[#07090f] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-cyan-200">
                        {res.title || res.sourceId}
                      </span>
                      <Badge variant="neutral">{res.locator}</Badge>
                      <Badge variant="cyan">{res.visibility}</Badge>
                    </div>
                    <span className="font-mono text-[10px] tabular-nums text-slate-500">
                      {res.evidenceId}
                    </span>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-slate-300">
                    {res.text}
                  </p>
                </div>
              ))}
              {!searching && searchResults.length === 0 ? (
                <p className="py-6 text-center font-mono text-xs text-slate-500">
                  Enter a query to inspect retrieved evidence chunks.
                </p>
              ) : null}
            </div>
          </HudFrame>
        </TabsContent>

        {/* IMPORT TAB */}
        <TabsContent value="import">
          <HudFrame tag="INGESTION" title="Import Knowledge Payload">
            {readonly ? (
              <div className="rounded border border-amber-400/35 bg-amber-500/10 p-3 font-mono text-xs text-amber-200">
                Read-only mode is active. Ingestion controls are disabled.
              </div>
            ) : (
              <Tabs defaultValue="file">
                <TabsList className="w-full justify-start overflow-x-auto">
                  <TabsTrigger value="file">
                    <UploadCloud className="h-3.5 w-3.5" />
                    File
                  </TabsTrigger>
                  <TabsTrigger value="markdown">
                    <BookOpen className="h-3.5 w-3.5" />
                    Markdown
                  </TabsTrigger>
                  <TabsTrigger value="urls">
                    <Globe className="h-3.5 w-3.5" />
                    URLs
                  </TabsTrigger>
                  <TabsTrigger value="qa">
                    <MessageSquarePlus className="h-3.5 w-3.5" />
                    Q&A
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="file" className="space-y-3">
                  <label
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOver(false);
                      const f = e.dataTransfer.files?.[0];
                      if (f) setSelectedFile(f);
                    }}
                    className={cn(
                      "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed p-6 text-center transition-colors",
                      dragOver
                        ? "border-cyan-400 bg-cyan-500/10"
                        : "border-cyan-400/25 bg-[#07090f] hover:border-cyan-400/50"
                    )}
                  >
                    <UploadCloud className="h-7 w-7 text-cyan-400" />
                    <div className="font-mono text-xs text-slate-200">
                      {selectedFile
                        ? `${selectedFile.name} (${Math.round(selectedFile.size / 1024)} KB)`
                        : "Drop document here or click to browse"}
                    </div>
                    <div className="font-mono text-[10px] text-slate-500">
                      Supports {ACCEPTED_EXTENSIONS}
                    </div>
                    <input
                      type="file"
                      accept={ACCEPTED_EXTENSIONS}
                      className="hidden"
                      onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                    />
                  </label>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <Input
                      placeholder="Optional custom title"
                      value={fileTitle}
                      onChange={(e) => setFileTitle(e.target.value)}
                    />
                    <Select value={fileVisibility} onValueChange={setFileVisibility}>
                      <SelectTrigger className="font-mono text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="private">private</SelectItem>
                        <SelectItem value="public">public</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 font-mono text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={fileAiTagging}
                      onChange={(e) => setFileAiTagging(e.target.checked)}
                      className="accent-cyan-400"
                    />
                    AI 生成检索别名（可选：调用 Dream 模型生成同义词与常见问法；未配置或超时自动降级为原文入库）
                  </label>

                  <TactileButton
                    disabled={!selectedFile || importBusy}
                    onClick={() => void handleImportFile()}
                  >
                    <FileUp className="h-3.5 w-3.5" />
                    {importBusy ? "Uploading..." : "Ingest File"}
                  </TactileButton>
                </TabsContent>

                <TabsContent value="markdown">
                  <form onSubmit={handleImportMarkdown} className="space-y-3">
                    <div className="grid gap-3 sm:grid-cols-3">
                      <Input
                        placeholder="Unique key (e.g. deploy-guide)"
                        value={mdKey}
                        onChange={(e) => setMdKey(e.target.value)}
                        required
                      />
                      <Input
                        placeholder="Document title"
                        value={mdTitle}
                        onChange={(e) => setMdTitle(e.target.value)}
                        required
                      />
                      <Select value={mdVisibility} onValueChange={setMdVisibility}>
                        <SelectTrigger className="font-mono text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="private">private</SelectItem>
                          <SelectItem value="public">public</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <Textarea
                      placeholder="# Markdown content..."
                      className="min-h-[160px] font-mono"
                      value={mdBody}
                      onChange={(e) => setMdBody(e.target.value)}
                      required
                    />
                    <label className="flex cursor-pointer items-center gap-2 font-mono text-xs text-slate-300">
                      <input
                        type="checkbox"
                        checked={mdAiTagging}
                        onChange={(e) => setMdAiTagging(e.target.checked)}
                        className="accent-cyan-400"
                      />
                      AI 生成检索别名（可选：调用 Dream 模型生成同义词与常见问法；未配置或超时自动降级为原文入库）
                    </label>
                    <TactileButton type="submit" disabled={importBusy}>
                      {importBusy ? "Importing..." : "Ingest Markdown"}
                    </TactileButton>
                  </form>
                </TabsContent>

                <TabsContent value="urls">
                  <form onSubmit={handleImportUrls} className="space-y-3">
                    <Textarea
                      placeholder="https://example.com/docs&#10;https://example.com/faq"
                      className="min-h-[140px] font-mono"
                      value={urlsInput}
                      onChange={(e) => setUrlsInput(e.target.value)}
                      required
                    />
                    <TactileButton type="submit" disabled={importBusy}>
                      {importBusy ? "Fetching..." : "Ingest URLs"}
                    </TactileButton>
                  </form>
                </TabsContent>

                <TabsContent value="qa">
                  <form onSubmit={handleImportQa} className="space-y-3">
                    <div className="grid gap-3 sm:grid-cols-3">
                      <Input
                        placeholder="Q&A bundle key"
                        value={qaKey}
                        onChange={(e) => setQaKey(e.target.value)}
                        required
                      />
                      <Input
                        placeholder="Bundle title"
                        value={qaTitle}
                        onChange={(e) => setQaTitle(e.target.value)}
                        required
                      />
                      <Select value={qaVisibility} onValueChange={setQaVisibility}>
                        <SelectTrigger className="font-mono text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="private">private</SelectItem>
                          <SelectItem value="public">public</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-2.5">
                      {qaRecords.map((rec, idx) => (
                        <div
                          key={idx}
                          className="space-y-2 rounded border border-cyan-400/15 bg-[#07090f] p-3"
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-mono text-[10px] uppercase text-slate-400">
                              Pair #{idx + 1}
                            </span>
                            {qaRecords.length > 1 ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setQaRecords((prev) => prev.filter((_, i) => i !== idx))
                                }
                                className="text-rose-400 hover:text-rose-300 cursor-pointer"
                                aria-label="Remove Q&A pair"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            ) : null}
                          </div>
                          <Input
                            placeholder="Question"
                            value={rec.question}
                            onChange={(e) =>
                              setQaRecords((prev) =>
                                prev.map((r, i) =>
                                  i === idx ? { ...r, question: e.target.value } : r
                                )
                              )
                            }
                          />
                          <Textarea
                            placeholder="Answer"
                            className="min-h-[70px]"
                            value={rec.answer}
                            onChange={(e) =>
                              setQaRecords((prev) =>
                                prev.map((r, i) =>
                                  i === idx ? { ...r, answer: e.target.value } : r
                                )
                              )
                            }
                          />
                        </div>
                      ))}
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <TactileButton
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setQaRecords((prev) => [...prev, { question: "", answer: "" }])
                        }
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Add Pair
                      </TactileButton>
                      <TactileButton type="submit" size="sm" disabled={importBusy}>
                        {importBusy ? "Importing..." : "Ingest Q&A"}
                      </TactileButton>
                    </div>
                  </form>
                </TabsContent>
              </Tabs>
            )}
          </HudFrame>
        </TabsContent>
      </Tabs>

      {/* Source Detail Sheet */}
      <Sheet
        open={selectedSource !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedSource(null);
            setConfirmDeleteId(null);
          }
        }}
      >
        <SheetContent>
          {selectedSource ? (
            <>
              <SheetHeader>
                <SheetTitle>{selectedSource.title || selectedSource.sourceId}</SheetTitle>
                <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
                  <span>{selectedSource.sourceId}</span>
                  <span>·</span>
                  <span className="tabular-nums">{selectedSource.chunkCount} chunks</span>
                  <span>·</span>
                  <span className="tabular-nums">{selectedSource.totalChars} chars</span>
                </div>
              </SheetHeader>

              <div className="mb-3 flex flex-wrap items-center gap-2 rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                <div className="w-32">
                  <Select value={patchStatus} onValueChange={setPatchStatus} disabled={readonly}>
                    <SelectTrigger className="h-8 text-[11px] font-mono">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="verified">verified</SelectItem>
                      <SelectItem value="draft">draft</SelectItem>
                      <SelectItem value="rejected">rejected</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="w-32">
                  <Select
                    value={patchVisibility}
                    onValueChange={setPatchVisibility}
                    disabled={readonly}
                  >
                    <SelectTrigger className="h-8 text-[11px] font-mono">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="private">private</SelectItem>
                      <SelectItem value="public">public</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <TactileButton
                  size="sm"
                  disabled={readonly || patching || deletingSourceId === selectedSource.sourceId}
                  onClick={() => void handlePatchSource()}
                >
                  {patching ? "Saving..." : "Apply Status"}
                </TactileButton>
                {!readonly ? (
                  selectedSource.status === "verified" ? (
                    <div className="ml-auto flex items-center gap-2">
                      <span className="font-mono text-[10px] text-slate-400">
                        如需永久删除，请先下线为 rejected
                      </span>
                      <TactileButton
                        size="sm"
                        variant="outline"
                        disabled={patching}
                        onClick={() => void handleQuickOffline(selectedSource)}
                      >
                        下线
                      </TactileButton>
                    </div>
                  ) : (
                    <TactileButton
                      size="sm"
                      variant="outline"
                      disabled={patching || deletingSourceId === selectedSource.sourceId}
                      onClick={() => setConfirmDeleteId(selectedSource.sourceId)}
                      className="ml-auto border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      永久删除
                    </TactileButton>
                  )
                ) : null}
              </div>

              {!readonly &&
              selectedSource.status !== "verified" &&
              confirmDeleteId === selectedSource.sourceId ? (
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-xs text-rose-200">
                  <span>
                    永久删除《{selectedSource.title || selectedSource.sourceId}》将同步清理{" "}
                    {selectedSource.chunkCount} 个切片与检索索引，不可恢复。
                  </span>
                  <div className="flex items-center gap-2">
                    <TactileButton
                      size="sm"
                      variant="outline"
                      disabled={deletingSourceId === selectedSource.sourceId}
                      onClick={() =>
                        void handleDeleteSource(selectedSource.sourceId, selectedSource.title)
                      }
                      className="border-rose-500/60 bg-rose-500/25 text-rose-100 hover:bg-rose-500/35"
                    >
                      {deletingSourceId === selectedSource.sourceId ? "删除中..." : "确认永久删除"}
                    </TactileButton>
                    <TactileButton
                      size="sm"
                      variant="outline"
                      disabled={deletingSourceId === selectedSource.sourceId}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      取消
                    </TactileButton>
                  </div>
                </div>
              ) : null}

              <div className="min-h-0 flex-1 overflow-y-auto rounded border border-cyan-400/15 bg-[#07090f] p-3">
                <pre className="whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-slate-200">
                  {detailText}
                </pre>
              </div>

              {selectedSource.hasMore ? (
                <div className="mt-3 flex justify-end">
                  <TactileButton
                    size="sm"
                    variant="outline"
                    disabled={detailLoading}
                    onClick={() => void loadMoreDetailText()}
                  >
                    {detailLoading ? "Loading..." : "Load More Text"}
                  </TactileButton>
                </div>
              ) : null}
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
