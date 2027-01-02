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
import { formatScopedLabel } from "@/lib/a11y";
import { type FieldErrors, useFormValidation } from "@/lib/form-validation";
import { arrayBufferToBase64 } from "@/lib/utils";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { FileDropzone } from "@/components/ui/file-dropzone";
import { FormErrorSummary } from "@/components/ui/form-error-summary";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { LiveStatus } from "@/components/ui/live-status";
import { ScrollableRegion } from "@/components/ui/scrollable-region";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useToast } from "@/components/ui/toast";

interface KnowledgeBaseViewProps {
  group: string;
  meta: MetaData | null;
  refreshTick: number;
}

const ACCEPTED_EXTENSIONS = ".pdf,.docx,.md,.txt,.markdown,.json,.csv,.log";
const ACCEPTED_EXTENSIONS_DISPLAY = ACCEPTED_EXTENSIONS.split(",").join(", ");

const STATUS_LABELS: Record<string, string> = {
  verified: "已启用",
  draft: "草稿",
  rejected: "已下线",
};

const VISIBILITY_LABELS: Record<string, string> = {
  private: "群内私有",
  public: "公开",
};

const SOURCE_TYPE_LABELS: Record<string, string> = {
  document: "文档",
  pdf: "PDF",
  qa: "问答",
  web: "网页",
  notion: "Notion",
  "group-distilled": "群聊提炼",
};

function getStatusVariant(status: string): "emerald" | "crimson" | "amber" {
  if (status === "verified") return "emerald";
  if (status === "rejected") return "crimson";
  return "amber";
}

function formatStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

function formatVisibilityLabel(visibility: string): string {
  return VISIBILITY_LABELS[visibility] ?? visibility;
}

function formatSourceTypeLabel(sourceType: string): string {
  return SOURCE_TYPE_LABELS[sourceType] ?? sourceType;
}

interface SourceRowActionsProps {
  src: KbSourceItem;
  busy: boolean;
  confirming: boolean;
  deleting: boolean;
  onOffline: (src: KbSourceItem) => void;
  onRequestDelete: (sourceId: string) => void;
  onConfirmDelete: (sourceId: string, title?: string) => void;
  onCancelDelete: () => void;
}

function SourceRowActions({
  src,
  busy,
  confirming,
  deleting,
  onOffline,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: SourceRowActionsProps) {
  const canDelete = src.status === "rejected" || src.status === "draft";
  const sourceLabel = src.title || src.sourceId;

  if (src.status === "verified") {
    return (
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={busy}
        aria-label={formatScopedLabel("下线", sourceLabel, { itemId: src.sourceId })}
        onClick={() => onOffline(src)}
        className="px-2.5 py-1 text-secondary hover:border-warn-control-border hover:bg-warn-bg hover:text-warn-text"
      >
        下线
      </Button>
    );
  }

  if (!canDelete) return null;

  if (confirming) {
    const confirmDeleteLabel = deleting ? "删除中..." : "确认删除";
    return (
      <>
        <Button
          type="button"
          variant="destructive"
          size="xs"
          disabled={busy}
          aria-label={formatScopedLabel(confirmDeleteLabel, sourceLabel, { itemId: src.sourceId })}
          onClick={() => onConfirmDelete(src.sourceId, src.title)}
          className="px-2.5 py-1 font-semibold"
        >
          {confirmDeleteLabel}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy}
          aria-label={formatScopedLabel("取消", sourceLabel, { itemId: src.sourceId })}
          onClick={onCancelDelete}
          className="px-2.5 py-1 text-muted hover:bg-hover hover:text-primary"
        >
          取消
        </Button>
      </>
    );
  }

  return (
    <Button
      type="button"
      variant="destructive"
      size="xs"
      disabled={busy}
      aria-label={formatScopedLabel("删除", sourceLabel, { itemId: src.sourceId })}
      onClick={() => onRequestDelete(src.sourceId)}
      className="gap-1 px-2.5 py-1"
    >
      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
      删除
    </Button>
  );
}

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
  const [lastSearchQuery, setLastSearchQuery] = React.useState<string | null>(null);
  const [searchCompleted, setSearchCompleted] = React.useState(false);
  const sourcesSeqRef = React.useRef(0);
  const detailSeqRef = React.useRef(0);
  const searchSeqRef = React.useRef(0);
  const sheetReturnFocusRef = React.useRef<HTMLElement | null>(null);
  const sourcesToolbarRef = React.useRef<HTMLDivElement | null>(null);

  // Import state
  const [importBusy, setImportBusy] = React.useState(false);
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

  const mdValidation = useFormValidation<"key" | "title" | "body">({
    key: "kb-md-key",
    title: "kb-md-title",
    body: "kb-md-body",
  });
  const urlsValidation = useFormValidation<"urls">({
    urls: "kb-urls-input",
  });
  const qaValidation = useFormValidation<string>({
    key: "kb-qa-key",
    title: "kb-qa-title",
  });

  React.useEffect(() => {
    sourcesSeqRef.current++;
    detailSeqRef.current++;
    searchSeqRef.current++;
    setOffset(0);
    setSelectedSource(null);
    setDetailText("");
    setDetailLoading(false);
    setConfirmDeleteId(null);
    setSearchResults([]);
    setSearching(false);
    setLastSearchQuery(null);
    setSearchCompleted(false);
    setSources([]);
    setTotalSources(0);
    setHasMoreSources(false);
  }, [group]);

  const loadSources = React.useCallback(async () => {
    const reqId = ++sourcesSeqRef.current;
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
      if (sourcesSeqRef.current !== reqId) return;
      setSources(res.items);
      setTotalSources(res.total);
      setHasMoreSources(res.hasMore);
    } catch (err) {
      if (sourcesSeqRef.current !== reqId) return;
      setSources([]);
      setTotalSources(0);
      setHasMoreSources(false);
      pushToast({
        tone: "error",
        title: "加载知识源失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      if (sourcesSeqRef.current === reqId) {
        setLoadingSources(false);
      }
    }
  }, [group, statusFilter, visibilityFilter, sourceTypeFilter, offset, pushToast]);

  React.useEffect(() => {
    void loadSources();
  }, [loadSources, refreshTick]);

  const openSourceDetail = async (sourceId: string) => {
    const reqId = ++detailSeqRef.current;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    sheetReturnFocusRef.current =
      active instanceof HTMLElement && active !== document.body && active !== document.documentElement
        ? active
        : null;
    setConfirmDeleteId(null);
    setDetailLoading(true);
    try {
      const detail = await api.kb.sourceDetail(sourceId, { group, offset: 0, maxChars: 8000 });
      if (detailSeqRef.current !== reqId) return;
      setSelectedSource(detail);
      setDetailText(detail.text);
      setPatchStatus(detail.status || "verified");
      setPatchVisibility(detail.visibility || "private");
    } catch (err) {
      if (detailSeqRef.current !== reqId) return;
      pushToast({
        tone: "error",
        title: "打开资料详情失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      if (detailSeqRef.current === reqId) {
        setDetailLoading(false);
      }
    }
  };

  const loadMoreDetailText = async () => {
    if (!selectedSource || !selectedSource.hasMore || selectedSource.nextOffset === null) return;
    const reqId = ++detailSeqRef.current;
    setDetailLoading(true);
    try {
      const next = await api.kb.sourceDetail(selectedSource.sourceId, {
        group,
        offset: selectedSource.nextOffset,
        maxChars: 8000,
      });
      if (detailSeqRef.current !== reqId) return;
      setSelectedSource(next);
      setDetailText((prev) => prev + next.text);
    } catch (err) {
      if (detailSeqRef.current !== reqId) return;
      pushToast({
        tone: "error",
        title: "加载更多正文失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      if (detailSeqRef.current === reqId) {
        setDetailLoading(false);
      }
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
        title: "资料状态已更新",
        detail: `${selectedSource.sourceId} -> ${formatStatusLabel(patchStatus)} (${formatVisibilityLabel(patchVisibility)})`,
      });
      setSelectedSource({ ...selectedSource, status: patchStatus, visibility: patchVisibility });
      if (patchStatus === "verified" && confirmDeleteId === selectedSource.sourceId) {
        setConfirmDeleteId(null);
      }
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "更新状态失败",
        detail: err instanceof Error ? err.message : "未知错误",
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
        detail: err instanceof Error ? err.message : "未知错误",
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
        sheetReturnFocusRef.current =
          sourcesToolbarRef.current?.querySelector<HTMLElement>("button") ?? null;
        setSources((prev) => prev.filter((item) => item.sourceId !== sourceId));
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
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setDeletingSourceId(null);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedQuery = searchQuery.trim();
    if (!trimmedQuery) return;
    const reqId = ++searchSeqRef.current;
    setLastSearchQuery(trimmedQuery);
    setSearchCompleted(false);
    setSearching(true);
    try {
      const res = await api.kb.search({
        group,
        query: trimmedQuery,
        limit: 8,
        clearance: searchClearance,
      });
      if (searchSeqRef.current !== reqId) return;
      setSearchResults(res.results);
      setSearchCompleted(true);
    } catch (err) {
      if (searchSeqRef.current !== reqId) return;
      setSearchCompleted(false);
      pushToast({
        tone: "error",
        title: "知识检索失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      if (searchSeqRef.current === reqId) {
        setSearching(false);
      }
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
        title: "文件导入成功",
        detail: `${selectedFile.name}${tagDetail}`,
      });
      setSelectedFile(null);
      setFileTitle("");
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "文件导入失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setImportBusy(false);
    }
  };

  const handleImportMarkdown = async (e: React.FormEvent) => {
    e.preventDefault();
    const errors: FieldErrors<"key" | "title" | "body"> = {};
    if (!mdKey.trim()) errors.key = "请输入唯一标识 Key";
    if (!mdTitle.trim()) errors.title = "请输入文档标题";
    if (!mdBody.trim()) errors.body = "请输入 Markdown 正文内容";
    if (Object.keys(errors).length > 0) {
      mdValidation.setValidationErrors(errors);
      return;
    }
    mdValidation.clearAllErrors();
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
      pushToast({ tone: "success", title: "Markdown 导入成功", detail: `${mdTitle.trim()}${tagDetail}` });
      setMdKey("");
      setMdTitle("");
      setMdBody("");
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Markdown 导入失败",
        detail: err instanceof Error ? err.message : "未知错误",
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
    if (!urls.length) {
      urlsValidation.setValidationErrors({
        urls: "请至少输入一条有效的网页链接",
      });
      return;
    }
    urlsValidation.clearAllErrors();
    setImportBusy(true);
    try {
      await api.kb.importUrls({ group, urls });
      pushToast({ tone: "success", title: "网页链接已入库", detail: `已导入 ${urls.length} 个链接` });
      setUrlsInput("");
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "网页导入失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setImportBusy(false);
    }
  };

  const handleImportQa = async (e: React.FormEvent) => {
    e.preventDefault();
    const errors: FieldErrors<string> = {};
    if (!qaKey.trim()) errors.key = "请输入问答包标识 Key";
    if (!qaTitle.trim()) errors.title = "请输入问答包标题";

    const valid = qaRecords.filter((r) => r.question.trim() && r.answer.trim());
    qaRecords.forEach((rec, idx) => {
      const hasQuestion = rec.question.trim().length > 0;
      const hasAnswer = rec.answer.trim().length > 0;
      if (hasQuestion && !hasAnswer) {
        errors[`kb-qa-answer-${idx}`] = `请填写问答组 #${idx + 1} 的回答`;
      } else if (!hasQuestion && hasAnswer) {
        errors[`kb-qa-question-${idx}`] = `请填写问答组 #${idx + 1} 的问题`;
      }
    });

    if (valid.length === 0 && qaRecords.length > 0) {
      if (!qaRecords[0].question.trim() && !errors["kb-qa-question-0"]) {
        errors["kb-qa-question-0"] = "请至少填写一组完整问答的问题";
      }
      if (!qaRecords[0].answer.trim() && !errors["kb-qa-answer-0"]) {
        errors["kb-qa-answer-0"] = "请至少填写一组完整问答的回答";
      }
    }

    if (Object.keys(errors).length > 0) {
      const firstErrorKey =
        (errors.key && "key") ||
        (errors.title && "title") ||
        Object.keys(errors)[0];
      qaValidation.setValidationErrors(errors, { focusKey: firstErrorKey });
      return;
    }

    qaValidation.clearAllErrors();
    setImportBusy(true);
    try {
      await api.kb.importQa({
        group,
        key: qaKey.trim(),
        title: qaTitle.trim(),
        records: valid,
        visibility: qaVisibility,
      });
      pushToast({ tone: "success", title: "问答对导入成功", detail: `共 ${valid.length} 组问答` });
      setQaKey("");
      setQaTitle("");
      setQaRecords([{ question: "", answer: "" }]);
      await loadSources();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "问答对导入失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setImportBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Tabs defaultValue="sources">
        <TabsList className="w-full justify-start">
          <TabsTrigger value="sources">
            <BookOpen className="h-3.5 w-3.5" />
            资料列表 ({totalSources})
          </TabsTrigger>
          <TabsTrigger value="search">
            <Search className="h-3.5 w-3.5" />
            检索测试
          </TabsTrigger>
          <TabsTrigger value="import">
            <FileUp className="h-3.5 w-3.5" />
            导入资料
          </TabsTrigger>
        </TabsList>

        {/* SOURCES TAB */}
        <TabsContent value="sources">
          <HudFrame
            title="知识源索引"
            subtitle="查看知识条目、可见范围、状态并执行下线或清理"
          >
            {/* Filter toolbar */}
            <div ref={sourcesToolbarRef} className="mb-4 flex flex-wrap items-center gap-2.5">
              <div className="w-32">
                <Select
                  value={statusFilter}
                  onValueChange={(v) => {
                    setStatusFilter(v);
                    setOffset(0);
                  }}
                >
                  <SelectTrigger className="h-9 text-xs" aria-label="筛选知识状态">
                    <SelectValue placeholder="状态" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部状态</SelectItem>
                    <SelectItem value="verified">已启用</SelectItem>
                    <SelectItem value="draft">草稿</SelectItem>
                    <SelectItem value="rejected">已下线</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="w-32">
                <Select
                  value={visibilityFilter}
                  onValueChange={(v) => {
                    setVisibilityFilter(v);
                    setOffset(0);
                  }}
                >
                  <SelectTrigger className="h-9 text-xs" aria-label="筛选可见范围">
                    <SelectValue placeholder="可见范围" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部范围</SelectItem>
                    <SelectItem value="private">群内私有</SelectItem>
                    <SelectItem value="public">公开</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="w-36">
                <Select
                  value={sourceTypeFilter}
                  onValueChange={(v) => {
                    setSourceTypeFilter(v);
                    setOffset(0);
                  }}
                >
                  <SelectTrigger className="h-9 text-xs" aria-label="筛选知识类型">
                    <SelectValue placeholder="类型" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部类型</SelectItem>
                    <SelectItem value="document">文档</SelectItem>
                    <SelectItem value="pdf">PDF</SelectItem>
                    <SelectItem value="qa">问答</SelectItem>
                    <SelectItem value="web">网页</SelectItem>
                    <SelectItem value="notion">Notion</SelectItem>
                    <SelectItem value="group-distilled">群聊提炼</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <LiveStatus
              variant="centered"
              loading={loadingSources && !sources.length}
              message={loadingSources && !sources.length ? "正在加载知识库索引..." : null}
              className="text-sm"
            />
            {loadingSources && !sources.length ? null : !sources.length ? (
              <div className="rounded-lg border border-dashed border-default bg-subtle/40 py-10 text-center text-sm text-muted">
                当前筛选条件下暂无知识条目。
              </div>
            ) : (
              <>
                {/* Desktop table */}
                <ScrollableRegion
                  aria-label="知识库资料列表"
                  className="hidden overflow-x-auto md:block"
                >
                  <DataTable className="text-sm">
                    <DataTableCaption srOnly>知识库资料列表</DataTableCaption>
                    <DataTableHeader>
                      <DataTableRow className="border-b border-default text-xs font-medium text-muted">
                        <DataTableHead className="py-2.5 pr-3">标题 / ID</DataTableHead>
                        <DataTableHead className="py-2.5 px-3">类型</DataTableHead>
                        <DataTableHead className="py-2.5 px-3">状态</DataTableHead>
                        <DataTableHead className="py-2.5 px-3">可见范围</DataTableHead>
                        <DataTableHead className="py-2.5 px-3 text-right">切片数</DataTableHead>
                        {!readonly ? <DataTableHead className="py-2.5 pl-3 text-right">操作</DataTableHead> : null}
                      </DataTableRow>
                    </DataTableHeader>
                    <DataTableBody className="divide-y divide-default">
                      {sources.map((src) => {
                        const busy = patching || deletingSourceId === src.sourceId;
                        const confirming = confirmDeleteId === src.sourceId;
                        return (
                          <DataTableRow
                            key={src.sourceId}
                            onRowClick={() => void openSourceDetail(src.sourceId)}
                            className="transition-colors hover:bg-subtle/70"
                          >
                            <DataTableCell className="py-3 pr-3">
                              <DataTableRowTrigger onClick={() => void openSourceDetail(src.sourceId)}>
                                <span className="block font-medium text-primary">
                                  {src.title || src.sourceId}
                                </span>
                                <span className="mt-0.5 block font-mono text-[11px] text-muted">
                                  {src.sourceId}
                                </span>
                              </DataTableRowTrigger>
                            </DataTableCell>
                            <DataTableCell className="py-3 px-3 text-xs text-secondary">
                              {formatSourceTypeLabel(src.sourceType || src.kind)}
                            </DataTableCell>
                            <DataTableCell className="py-3 px-3">
                              <Badge variant={getStatusVariant(src.status)}>
                                {formatStatusLabel(src.status)}
                              </Badge>
                            </DataTableCell>
                            <DataTableCell className="py-3 px-3">
                              <Badge variant="cyan">{formatVisibilityLabel(src.visibility)}</Badge>
                            </DataTableCell>
                            <DataTableCell className="py-3 px-3 text-right font-mono text-xs tabular-nums text-primary">
                              {src.chunkCount}
                            </DataTableCell>
                            {!readonly ? (
                              <DataTableCell className="py-3 pl-3 text-right">
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  <SourceRowActions
                                    src={src}
                                    busy={busy}
                                    confirming={confirming}
                                    deleting={deletingSourceId === src.sourceId}
                                    onOffline={(item) => void handleQuickOffline(item)}
                                    onRequestDelete={(id) => setConfirmDeleteId(id)}
                                    onConfirmDelete={(id, title) => void handleDeleteSource(id, title)}
                                    onCancelDelete={() => setConfirmDeleteId(null)}
                                  />
                                </div>
                              </DataTableCell>
                            ) : null}
                          </DataTableRow>
                        );
                      })}
                    </DataTableBody>
                  </DataTable>
                </ScrollableRegion>

                {/* Mobile stacked cards */}
                <div className="space-y-2.5 md:hidden">
                  {sources.map((src) => {
                    const busy = patching || deletingSourceId === src.sourceId;
                    const confirming = confirmDeleteId === src.sourceId;
                    return (
                      <article
                        key={src.sourceId}
                        className="w-full rounded-xl border border-default bg-subtle p-3.5 text-left transition-colors"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <DataTableRowTrigger
                            onClick={() => void openSourceDetail(src.sourceId)}
                            className="min-w-0 flex-1"
                          >
                            <span className="block truncate text-sm font-semibold text-primary">
                              {src.title || src.sourceId}
                            </span>
                            <span className="mt-0.5 block truncate font-mono text-[11px] text-muted">
                              {src.sourceId}
                            </span>
                          </DataTableRowTrigger>
                          <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-accent-fg">
                            {src.chunkCount} 切片
                          </span>
                        </div>
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap gap-1.5">
                            <Badge variant={getStatusVariant(src.status)}>
                              {formatStatusLabel(src.status)}
                            </Badge>
                            <Badge variant="cyan">{formatVisibilityLabel(src.visibility)}</Badge>
                            <Badge variant="neutral">
                              {formatSourceTypeLabel(src.sourceType || src.kind)}
                            </Badge>
                          </div>
                          {!readonly ? (
                            <div className="flex items-center gap-1.5">
                              <SourceRowActions
                                src={src}
                                busy={busy}
                                confirming={confirming}
                                deleting={deletingSourceId === src.sourceId}
                                onOffline={(item) => void handleQuickOffline(item)}
                                onRequestDelete={(id) => setConfirmDeleteId(id)}
                                onConfirmDelete={(id, title) => void handleDeleteSource(id, title)}
                                onCancelDelete={() => setConfirmDeleteId(null)}
                              />
                            </div>
                          ) : null}
                        </div>
                      </article>
                    );
                  })}
                </div>

                {/* Pagination */}
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-default pt-3 text-xs text-muted">
                  <span>
                    当前显示第{" "}
                    <span className="font-mono tabular-nums text-secondary">
                      {offset + 1}–{offset + sources.length}
                    </span>{" "}
                    条，共{" "}
                    <span className="font-mono tabular-nums text-secondary">{totalSources}</span> 条
                  </span>
                  <div className="flex gap-2">
                    <TactileButton
                      size="sm"
                      variant="outline"
                      disabled={offset === 0 || loadingSources}
                      onClick={() => setOffset((o) => Math.max(0, o - limit))}
                    >
                      上一页
                    </TactileButton>
                    <TactileButton
                      size="sm"
                      variant="outline"
                      disabled={!hasMoreSources || loadingSources}
                      onClick={() => setOffset((o) => o + limit)}
                    >
                      下一页
                    </TactileButton>
                  </div>
                </div>
              </>
            )}
          </HudFrame>
        </TabsContent>

        {/* SEARCH TAB */}
        <TabsContent value="search">
          <HudFrame title="混合检索测试" subtitle="输入关键词验证知识库召回片段与可见范围">
            <form onSubmit={handleSearch} className="flex flex-col gap-3 sm:flex-row">
              <FormField label="检索关键词或问题" hideLabel className="flex-1">
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="输入检索关键词或问题..."
                  className="h-10"
                />
              </FormField>
              <div className="w-full sm:w-36">
                <Select value={searchClearance} onValueChange={setSearchClearance}>
                  <SelectTrigger className="h-10 text-xs" aria-label="检索可见范围">
                    <SelectValue placeholder="可见范围" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="private">群内私有</SelectItem>
                    <SelectItem value="public">公开</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <TactileButton
                type="submit"
                className="h-10 px-5"
                disabled={searching || !searchQuery.trim()}
              >
                <Search className="h-4 w-4" />
                {searching ? "检索中..." : "检索"}
              </TactileButton>
            </form>

            <LiveStatus
              variant="compact"
              loading={searching}
              message={
                searching
                  ? `正在检索“${lastSearchQuery ?? searchQuery.trim()}”...`
                  : searchCompleted
                    ? searchResults.length > 0
                      ? `检索完成：共命中 ${searchResults.length} 条知识片段`
                      : `检索完成：未找到与“${lastSearchQuery ?? ""}”匹配的知识片段`
                    : null
              }
              className="mt-4"
            />

            <div className="mt-5 space-y-3">
              {searchResults.map((res) => (
                <div
                  key={res.evidenceId}
                  className="rounded-xl border border-default bg-subtle/60 p-4 transition-colors hover:bg-subtle"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-primary">
                        {res.title || res.sourceId}
                      </span>
                      <Badge variant="neutral">{res.locator}</Badge>
                      <Badge variant="cyan">{formatVisibilityLabel(res.visibility)}</Badge>
                    </div>
                    <span className="font-mono text-[11px] tabular-nums text-muted">
                      {res.evidenceId}
                    </span>
                  </div>
                  <p className="mt-2.5 whitespace-pre-wrap text-sm leading-relaxed text-secondary">
                    {res.text}
                  </p>
                </div>
              ))}
              {!searching && searchResults.length === 0 ? (
                <div className="rounded-lg border border-dashed border-default bg-subtle/40 py-10 text-center text-sm text-muted">
                  输入关键词以检索命中的知识片段。
                </div>
              ) : null}
            </div>
          </HudFrame>
        </TabsContent>

        {/* IMPORT TAB */}
        <TabsContent value="import">
          <HudFrame title="导入知识资料" subtitle="支持文件上传、Markdown 文档、网页抓取与问答对录入">
            {readonly ? (
              <div className="rounded-lg border border-warn-border bg-warn-bg p-3.5 text-xs text-warn-text">
                当前处于只读模式，知识库导入功能已禁用。
              </div>
            ) : (
              <Tabs defaultValue="file">
                <TabsList className="w-full justify-start">
                  <TabsTrigger value="file">
                    <UploadCloud className="h-3.5 w-3.5" />
                    上传文件
                  </TabsTrigger>
                  <TabsTrigger value="markdown">
                    <BookOpen className="h-3.5 w-3.5" />
                    Markdown
                  </TabsTrigger>
                  <TabsTrigger value="urls">
                    <Globe className="h-3.5 w-3.5" />
                    网页链接
                  </TabsTrigger>
                  <TabsTrigger value="qa">
                    <MessageSquarePlus className="h-3.5 w-3.5" />
                    问答对
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="file" className="space-y-4 pt-2">
                  <FileDropzone
                    accept={ACCEPTED_EXTENSIONS}
                    onFileSelect={(file) => setSelectedFile(file)}
                  >
                    <UploadCloud className="h-8 w-8 text-accent-fg" aria-hidden="true" />
                    <div className="text-sm font-medium text-primary">
                      {selectedFile ? (
                        <>
                          {selectedFile.name}{" "}
                          <span className="font-mono text-xs tabular-nums text-muted">
                            ({Math.round(selectedFile.size / 1024)} KB)
                          </span>
                        </>
                      ) : (
                        "拖拽文档到此处，或点击选择文件"
                      )}
                    </div>
                    <div className="max-w-full break-words text-xs text-muted">
                      支持格式：<span className="font-mono break-words">{ACCEPTED_EXTENSIONS_DISPLAY}</span>
                    </div>
                  </FileDropzone>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <FormField label="自定义标题（可选）">
                      <Input
                        placeholder="可选自定义标题"
                        value={fileTitle}
                        onChange={(e) => setFileTitle(e.target.value)}
                      />
                    </FormField>
                    <FormField label="可见范围">
                      <Select value={fileVisibility} onValueChange={setFileVisibility}>
                        <SelectTrigger className="text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="private">群内私有</SelectItem>
                          <SelectItem value="public">公开</SelectItem>
                        </SelectContent>
                      </Select>
                    </FormField>
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 text-xs text-secondary">
                    <input
                      type="checkbox"
                      checked={fileAiTagging}
                      onChange={(e) => setFileAiTagging(e.target.checked)}
                      className="h-4 w-4 rounded border-default accent-accent"
                    />
                    AI 生成检索别名（可选：调用 Dream 模型生成同义词与常见问法；未配置或超时自动降级为原文入库）
                  </label>

                  <TactileButton
                    disabled={!selectedFile || importBusy}
                    onClick={() => void handleImportFile()}
                  >
                    <FileUp className="h-4 w-4" />
                    {importBusy ? "上传中..." : "导入文件"}
                  </TactileButton>
                </TabsContent>

                <TabsContent value="markdown" className="pt-2">
                  <form onSubmit={handleImportMarkdown} noValidate className="space-y-4">
                    <div className="grid gap-3 sm:grid-cols-3">
                      <FormField
                        id={mdValidation.getFieldId("key")}
                        label="唯一标识 Key"
                        required
                        error={mdValidation.errors.key}
                        announceError={mdValidation.announceFieldError}
                      >
                        <Input
                          placeholder="唯一标识 Key（如 deploy-guide）"
                          value={mdKey}
                          onChange={(e) => {
                            setMdKey(e.target.value);
                            mdValidation.clearFieldError("key");
                          }}
                        />
                      </FormField>
                      <FormField
                        id={mdValidation.getFieldId("title")}
                        label="文档标题"
                        required
                        error={mdValidation.errors.title}
                        announceError={mdValidation.announceFieldError}
                      >
                        <Input
                          placeholder="文档标题"
                          value={mdTitle}
                          onChange={(e) => {
                            setMdTitle(e.target.value);
                            mdValidation.clearFieldError("title");
                          }}
                        />
                      </FormField>
                      <FormField label="可见范围">
                        <Select value={mdVisibility} onValueChange={setMdVisibility}>
                          <SelectTrigger className="text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="private">群内私有</SelectItem>
                            <SelectItem value="public">公开</SelectItem>
                          </SelectContent>
                        </Select>
                      </FormField>
                    </div>
                    <FormField
                      id={mdValidation.getFieldId("body")}
                      label="Markdown 正文"
                      required
                      error={mdValidation.errors.body}
                      announceError={mdValidation.announceFieldError}
                    >
                      <Textarea
                        placeholder="# 输入 Markdown 正文..."
                        className="min-h-[180px] font-mono text-xs"
                        value={mdBody}
                        onChange={(e) => {
                          setMdBody(e.target.value);
                          mdValidation.clearFieldError("body");
                        }}
                      />
                    </FormField>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-secondary">
                      <input
                        type="checkbox"
                        checked={mdAiTagging}
                        onChange={(e) => setMdAiTagging(e.target.checked)}
                        className="h-4 w-4 rounded border-default accent-accent"
                      />
                      AI 生成检索别名（可选：调用 Dream 模型生成同义词与常见问法；未配置或超时自动降级为原文入库）
                    </label>
                    <FormErrorSummary
                      errorCount={mdValidation.errorCount}
                      message={mdValidation.summary}
                    />
                    <TactileButton type="submit" disabled={importBusy}>
                      {importBusy ? "导入中..." : "导入 Markdown"}
                    </TactileButton>
                  </form>
                </TabsContent>

                <TabsContent value="urls" className="pt-2">
                  <form onSubmit={handleImportUrls} noValidate className="space-y-4">
                    <FormField
                      id={urlsValidation.getFieldId("urls")}
                      label="网页链接列表（每行一条）"
                      required
                      error={urlsValidation.errors.urls}
                      announceError={urlsValidation.announceFieldError}
                    >
                      <Textarea
                        placeholder="每行输入一个网页链接，例如：&#10;https://example.com/docs&#10;https://example.com/faq"
                        className="min-h-[150px] font-mono text-xs"
                        value={urlsInput}
                        onChange={(e) => {
                          setUrlsInput(e.target.value);
                          urlsValidation.clearFieldError("urls");
                        }}
                      />
                    </FormField>
                    <FormErrorSummary
                      errorCount={urlsValidation.errorCount}
                      message={urlsValidation.summary}
                    />
                    <TactileButton type="submit" disabled={importBusy}>
                      {importBusy ? "抓取中..." : "导入网页"}
                    </TactileButton>
                  </form>
                </TabsContent>

                <TabsContent value="qa" className="pt-2">
                  <form onSubmit={handleImportQa} noValidate className="space-y-4">
                    <div className="grid gap-3 sm:grid-cols-3">
                      <FormField
                        id={qaValidation.getFieldId("key")}
                        label="问答包标识 Key"
                        required
                        error={qaValidation.errors.key}
                        announceError={qaValidation.announceFieldError}
                      >
                        <Input
                          placeholder="问答包标识 Key"
                          value={qaKey}
                          onChange={(e) => {
                            setQaKey(e.target.value);
                            qaValidation.clearFieldError("key");
                          }}
                        />
                      </FormField>
                      <FormField
                        id={qaValidation.getFieldId("title")}
                        label="问答包标题"
                        required
                        error={qaValidation.errors.title}
                        announceError={qaValidation.announceFieldError}
                      >
                        <Input
                          placeholder="问答包标题"
                          value={qaTitle}
                          onChange={(e) => {
                            setQaTitle(e.target.value);
                            qaValidation.clearFieldError("title");
                          }}
                        />
                      </FormField>
                      <FormField label="可见范围">
                        <Select value={qaVisibility} onValueChange={setQaVisibility}>
                          <SelectTrigger className="text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="private">群内私有</SelectItem>
                            <SelectItem value="public">公开</SelectItem>
                          </SelectContent>
                        </Select>
                      </FormField>
                    </div>

                    <div className="space-y-3">
                      {qaRecords.map((rec, idx) => (
                        <div
                          key={idx}
                          className="space-y-2.5 rounded-xl border border-default bg-subtle/60 p-3.5"
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-medium text-muted">
                              问答组 #{idx + 1}
                            </span>
                            {qaRecords.length > 1 ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                onClick={() => {
                                  setQaRecords((prev) => prev.filter((_, i) => i !== idx));
                                  qaValidation.clearAllErrors();
                                }}
                                className="shrink-0 text-danger-text hover:bg-danger-bg hover:text-danger-text"
                                aria-label={`删除问答组 #${idx + 1}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              </Button>
                            ) : null}
                          </div>
                          <FormField
                            id={`kb-qa-question-${idx}`}
                            label={`问答组 #${idx + 1} 问题`}
                            required={idx === 0}
                            error={qaValidation.errors[`kb-qa-question-${idx}`]}
                            announceError={qaValidation.announceFieldError}
                            className="space-y-1"
                          >
                            <Input
                              placeholder="问题"
                              value={rec.question}
                              onChange={(e) => {
                                setQaRecords((prev) =>
                                  prev.map((r, i) =>
                                    i === idx ? { ...r, question: e.target.value } : r
                                  )
                                );
                                qaValidation.clearFieldError(`kb-qa-question-${idx}`);
                              }}
                            />
                          </FormField>
                          <FormField
                            id={`kb-qa-answer-${idx}`}
                            label={`问答组 #${idx + 1} 回答`}
                            required={idx === 0}
                            error={qaValidation.errors[`kb-qa-answer-${idx}`]}
                            announceError={qaValidation.announceFieldError}
                            className="space-y-1"
                          >
                            <Textarea
                              placeholder="回答"
                              className="min-h-[76px]"
                              value={rec.answer}
                              onChange={(e) => {
                                setQaRecords((prev) =>
                                  prev.map((r, i) =>
                                    i === idx ? { ...r, answer: e.target.value } : r
                                  )
                                );
                                qaValidation.clearFieldError(`kb-qa-answer-${idx}`);
                              }}
                            />
                          </FormField>
                        </div>
                      ))}
                    </div>

                    <FormErrorSummary
                      errorCount={qaValidation.errorCount}
                      message={qaValidation.summary}
                    />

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
                        新增问答组
                      </TactileButton>
                      <TactileButton type="submit" size="sm" disabled={importBusy}>
                        {importBusy ? "导入中..." : "导入问答对"}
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
        returnFocusTo={sheetReturnFocusRef}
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
                <SheetDescription className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  <span className="font-mono">{selectedSource.sourceId}</span>
                  <span>·</span>
                  <span>
                    <span className="font-mono tabular-nums">{selectedSource.chunkCount}</span> 切片
                  </span>
                  <span>·</span>
                  <span>
                    <span className="font-mono tabular-nums">{selectedSource.totalChars}</span> 字符
                  </span>
                </SheetDescription>
              </SheetHeader>

              <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-default bg-subtle p-3">
                <div className="w-32">
                  <Select value={patchStatus} onValueChange={setPatchStatus} disabled={readonly}>
                    <SelectTrigger className="h-8 text-xs" aria-label="修改知识状态">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="verified">已启用</SelectItem>
                      <SelectItem value="draft">草稿</SelectItem>
                      <SelectItem value="rejected">已下线</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="w-32">
                  <Select
                    value={patchVisibility}
                    onValueChange={setPatchVisibility}
                    disabled={readonly}
                  >
                    <SelectTrigger className="h-8 text-xs" aria-label="修改可见范围">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="private">群内私有</SelectItem>
                      <SelectItem value="public">公开</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <TactileButton
                  size="sm"
                  disabled={readonly || patching || deletingSourceId === selectedSource.sourceId}
                  onClick={() => void handlePatchSource()}
                >
                  {patching ? "保存中..." : "保存变更"}
                </TactileButton>
                {!readonly ? (
                  selectedSource.status === "verified" ? (
                    <div className="ml-auto flex items-center gap-2">
                      <span className="text-xs text-muted">
                        如需永久删除，请先下线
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
                      variant="destructive"
                      disabled={patching || deletingSourceId === selectedSource.sourceId}
                      onClick={() => setConfirmDeleteId(selectedSource.sourceId)}
                      className="ml-auto"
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
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger-border bg-danger-bg px-3.5 py-2.5 text-xs text-danger-text">
                  <span>
                    永久删除《{selectedSource.title || selectedSource.sourceId}》将同步清理{" "}
                    <span className="font-mono tabular-nums">{selectedSource.chunkCount}</span>{" "}
                    个切片与检索索引，不可恢复。
                  </span>
                  <div className="flex items-center gap-2">
                    <TactileButton
                      size="sm"
                      variant="destructive"
                      disabled={deletingSourceId === selectedSource.sourceId}
                      onClick={() =>
                        void handleDeleteSource(selectedSource.sourceId, selectedSource.title)
                      }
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

              <ScrollableRegion
                aria-label="资料正文内容"
                className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-default bg-subtle/60 p-4"
              >
                <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-primary">
                  {detailText}
                </pre>
              </ScrollableRegion>

              {selectedSource.hasMore ? (
                <div className="mt-3 flex justify-end">
                  <TactileButton
                    size="sm"
                    variant="outline"
                    disabled={detailLoading}
                    onClick={() => void loadMoreDetailText()}
                  >
                    {detailLoading ? "加载中..." : "加载更多"}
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
