import * as React from "react";
import {
  Activity,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  ExternalLink,
  FileJson,
  FolderCog,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  Radio,
  RotateCcw,
  Save,
  Shield,
  ShieldCheck,
  Trash2,
  Wifi,
  XCircle,
} from "lucide-react";
import type {
  ManagedSettingsView,
  MetaData,
  ModelProbeResult,
  ModelProfileInput,
  ModelProfileView,
  ModelToolMode,
  ModelVendor,
  OneBotProbeResult,
  ManagedSearchProviderItem,
  SearchProviderId,
  TestSearchResult,
  ReasoningEffort,
} from "@/types/api";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  applyVendorPresetFields,
  type CustomModelSnapshot,
  extractEndpointHostLabel,
  extractEndpointOrigin,
  formatGroupAliasesText,
  getVendorPreset,
  inferVendorFromBaseUrl,
  parseCsvIds,
  parseGroupAliasesText,
  REASONING_EFFORT_OPTIONS,
  TOOL_MODE_OPTIONS,
  VENDOR_PRESETS,
} from "@/lib/settings-presets";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { GroupPreferencesPanel } from "@/components/sasuga/group-preferences-panel";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";

interface SettingsViewProps {
  meta: MetaData | null;
  refreshTick: number;
  onReloadBootstrap: () => Promise<void> | void;
}

interface EditableModelProfile {
  id: string;
  name: string;
  vendor: ModelVendor | string;
  baseUrl: string;
  persistedBaseUrl: string;
  model: string;
  customSnapshot?: CustomModelSnapshot;
  apiKeyConfigured: boolean;
  apiKeyMasked: string | null;
  apiKeyDraft: string;
  clearApiKey: boolean;
  toolMode: ModelToolMode;
  reasoningEffort: ReasoningEffort;
  maxOutputTokens: string;
  vision: boolean;
  timeoutMs: string;
}

interface SearchProviderMeta {
  name: string;
  capability: string;
  keyLabel: string;
  placeholder: string;
}

const SEARCH_PROVIDER_META: Record<SearchProviderId, SearchProviderMeta> = {
  tavily: {
    name: "Tavily Search",
    capability: "Tavily: Search + /extract 抓取兜底",
    keyLabel: "Tavily API Key（每行一个，支持多 Key 轮换）",
    placeholder: "tvly-...",
  },
  tinyfish: {
    name: "TinyFish Search",
    capability: "TinyFish: TinySearch + TinyFetch 抓取兜底",
    keyLabel: "TinyFish API Key（每行一个，支持多 Key 轮换）",
    placeholder: "sk-tinyfish-...",
  },
};

const DEFAULT_SEARCH_PROVIDERS: ManagedSearchProviderItem[] = [
  { id: "tavily", enabled: true },
  { id: "tinyfish", enabled: true },
];

function normalizeSearchProviders(
  raw: ManagedSearchProviderItem[] | undefined
): ManagedSearchProviderItem[] {
  const result: ManagedSearchProviderItem[] = [];
  for (const item of raw ?? []) {
    if ((item.id === "tavily" || item.id === "tinyfish") && !result.some((r) => r.id === item.id)) {
      result.push({ id: item.id, enabled: item.enabled !== false });
    }
  }
  for (const def of DEFAULT_SEARCH_PROVIDERS) {
    if (!result.some((r) => r.id === def.id)) result.push({ ...def });
  }
  return result;
}

function getLoopbackOrigin(raw: string): string | null {
  try {
    const trimmed = raw.trim();
    const u = new URL(trimmed);
    if (u.protocol !== "http:") return null;
    if (u.hostname !== "127.0.0.1" && u.hostname !== "::1" && u.hostname !== "[::1]") return null;
    if (!u.port || u.pathname !== "/v1/traces" || u.username || u.password || u.search || u.hash || u.href !== trimmed) {
      return null;
    }
    return u.origin;
  } catch {
    return null;
  }
}

function toEditableProfile(p: ModelProfileView): EditableModelProfile {
  return {
    id: p.id,
    name: p.label,
    vendor: inferVendorFromBaseUrl(p.baseUrl),
    baseUrl: p.baseUrl,
    persistedBaseUrl: p.baseUrl,
    model: p.model,
    apiKeyConfigured: p.hasApiKey,
    apiKeyMasked: p.apiKeyHint || null,
    apiKeyDraft: "",
    clearApiKey: false,
    toolMode: p.toolMode ?? "native",
    reasoningEffort: p.reasoningEffort ?? "low",
    maxOutputTokens: p.maxOutputTokens ? String(p.maxOutputTokens) : "",
    vision: p.supportsVision ?? true,
    timeoutMs: p.timeoutMs ? String(p.timeoutMs) : "",
  };
}

function toProfileInput(p: EditableModelProfile): ModelProfileInput {
  const maxOut = Number.parseInt(p.maxOutputTokens, 10);
  const timeout = Number.parseInt(p.timeoutMs, 10);
  return {
    id: p.id.trim(),
    label: p.name.trim() || p.id.trim(),
    provider: "openai",
    baseUrl: p.baseUrl.trim(),
    model: p.model.trim(),
    ...(p.apiKeyDraft.trim() ? { apiKey: p.apiKeyDraft.trim() } : {}),
    ...(p.clearApiKey ? { clearApiKey: true } : {}),
    toolMode: p.toolMode,
    reasoningEffort: p.reasoningEffort,
    ...(Number.isFinite(maxOut) && maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
    supportsVision: p.vision,
    ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
  };
}

export function SettingsView({ meta, refreshTick, onReloadBootstrap }: SettingsViewProps) {
  const { pushToast } = useToast();
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [settings, setSettings] = React.useState<ManagedSettingsView | null>(null);
  const [activeTab, setActiveTab] = React.useState("models");
  const [saving, setSaving] = React.useState(false);

  // Tab 1: Models
  const [profiles, setProfiles] = React.useState<EditableModelProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = React.useState<string>("");
  const [activeProfileId, setActiveProfileId] = React.useState<string>("");
  const [fallbackProfileId, setFallbackProfileId] = React.useState<string>("");
  const [dreamProfileId, setDreamProfileId] = React.useState<string>("");
  const [showAdvancedModel, setShowAdvancedModel] = React.useState(false);
  const [testingModel, setTestingModel] = React.useState(false);
  const [modelProbe, setModelProbe] = React.useState<ModelProbeResult | null>(null);

  // Tab 2: OneBot
  const [onebotEnabled, setOnebotEnabled] = React.useState(false);
  const [botQq, setBotQq] = React.useState("");
  const [groupsCsv, setGroupsCsv] = React.useState("");
  const [aliasesText, setAliasesText] = React.useState("");
  const [wsUrl, setWsUrl] = React.useState("");
  const [tokenConfigured, setTokenConfigured] = React.useState(false);
  const [tokenMasked, setTokenMasked] = React.useState<string | null>(null);
  const [tokenDraft, setTokenDraft] = React.useState("");
  const [clearToken, setClearToken] = React.useState(false);
  const [webuiUrl, setWebuiUrl] = React.useState("");
  const [testingOnebot, setTestingOnebot] = React.useState(false);
  const [onebotProbe, setOnebotProbe] = React.useState<OneBotProbeResult | null>(null);

  // Tab 3: Access & Web Search
  const [webSearchEnabled, setWebSearchEnabled] = React.useState(false);
  const [tavilyConfigured, setTavilyConfigured] = React.useState(false);
  const [tavilyMasked, setTavilyMasked] = React.useState<string | null>(null);
  const [tavilyDraft, setTavilyDraft] = React.useState("");
  const [clearTavily, setClearTavily] = React.useState(false);
  const [searchProviders, setSearchProviders] = React.useState<ManagedSearchProviderItem[]>(
    DEFAULT_SEARCH_PROVIDERS
  );
  const [tavilyKeyCount, setTavilyKeyCount] = React.useState(0);
  const [tinyfishConfigured, setTinyfishConfigured] = React.useState(false);
  const [tinyfishMasked, setTinyfishMasked] = React.useState<string | null>(null);
  const [tinyfishKeyCount, setTinyfishKeyCount] = React.useState(0);
  const [tinyfishDraft, setTinyfishDraft] = React.useState("");
  const [clearTinyfish, setClearTinyfish] = React.useState(false);
  const [testingSearchProvider, setTestingSearchProvider] =
    React.useState<SearchProviderId | null>(null);
  const [searchProbeResults, setSearchProbeResults] = React.useState<
    Partial<Record<SearchProviderId, TestSearchResult>>
  >({});
  const [adminQqCsv, setAdminQqCsv] = React.useState("");
  const [defaultVisibility, setDefaultVisibility] = React.useState<"private" | "public">("private");

  // Tab 4: Directories, Tracing & Import
  const [backupDir, setBackupDir] = React.useState("");
  const [captureDir, setCaptureDir] = React.useState("");
  const [inventoryPath, setInventoryPath] = React.useState("");
  const [importManifestPath, setImportManifestPath] = React.useState("");
  const [importingManifest, setImportingManifest] = React.useState(false);
  const [tracingEnabled, setTracingEnabled] = React.useState(false);
  const [traceEndpoint, setTraceEndpoint] = React.useState("http://127.0.0.1:16006/v1/traces");

  const hydrateFromSettings = React.useCallback((data: ManagedSettingsView) => {
    setSettings(data);

    const editable = data.models.profiles.map(toEditableProfile);
    setProfiles(editable);
    const validActiveId = editable.some((p) => p.id === data.models.activeProfileId)
      ? data.models.activeProfileId
      : editable[0]?.id || "";
    const validFallbackId =
      data.models.fallbackProfileId &&
      data.models.fallbackProfileId !== validActiveId &&
      editable.some((p) => p.id === data.models.fallbackProfileId)
        ? data.models.fallbackProfileId
        : "";
    const validDreamId =
      data.models.dreamProfileId && editable.some((p) => p.id === data.models.dreamProfileId)
        ? data.models.dreamProfileId
        : "";
    setActiveProfileId(validActiveId);
    setFallbackProfileId(validFallbackId);
    setDreamProfileId(validDreamId);
    setSelectedProfileId((prev) =>
      editable.some((p) => p.id === prev) ? prev : validActiveId
    );

    setOnebotEnabled(data.onebot.enabled);
    setBotQq(data.onebot.selfId === "0" ? "" : (data.onebot.selfId ?? ""));
    setGroupsCsv((data.onebot.groups ?? []).join(", "));
    setAliasesText(formatGroupAliasesText(data.onebot.groupAliases));
    setWsUrl(data.onebot.wsUrl ?? "");
    setTokenConfigured(data.onebot.hasToken);
    setTokenMasked(data.onebot.tokenHint || null);
    setTokenDraft("");
    setClearToken(false);
    setWebuiUrl(data.onebot.webuiUrl ?? "");

    setWebSearchEnabled(data.webAndAccess.publicWebEnabled);
    setTavilyConfigured(data.webAndAccess.hasTavilyKey);
    setTavilyMasked(data.webAndAccess.tavilyKeyHint || null);
    setTavilyDraft("");
    setClearTavily(false);
    setSearchProviders(normalizeSearchProviders(data.webAndAccess.searchProviders));
    setTavilyKeyCount(
      data.webAndAccess.tavilyKeyCount ?? (data.webAndAccess.hasTavilyKey ? 1 : 0)
    );
    setTinyfishConfigured(data.webAndAccess.hasTinyfishKey ?? false);
    setTinyfishMasked(data.webAndAccess.tinyfishKeyHint || null);
    setTinyfishKeyCount(
      data.webAndAccess.tinyfishKeyCount ?? (data.webAndAccess.hasTinyfishKey ? 1 : 0)
    );
    setTinyfishDraft("");
    setClearTinyfish(false);((data.webAndAccess.adminIds ?? []).join(", "));
    setDefaultVisibility(data.webAndAccess.channelClearance ?? "private");

    setBackupDir(data.directories.backupDir ?? "");
    setCaptureDir(data.directories.captureDir ?? "");
    setInventoryPath(data.directories.inventoryPath ?? "");
    setTracingEnabled(Boolean(data.tracing?.enabled));
    setTraceEndpoint(data.tracing?.endpoint || "http://127.0.0.1:16006/v1/traces");
  }, []);

  const loadSettings = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await api.settings.get();
      hydrateFromSettings(data);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "加载设置失败");
    } finally {
      setLoading(false);
    }
  }, [hydrateFromSettings]);

  React.useEffect(() => {
    void loadSettings();
  }, [loadSettings, refreshTick]);

  const readonly = Boolean(meta?.readonly);
  const canLifecycle = Boolean(meta?.capabilities?.lifecycle) && !readonly;
  const selectedProfile = profiles.find((p) => p.id === selectedProfileId) ?? profiles[0] ?? null;
  const activePreset = selectedProfile
    ? (getVendorPreset(selectedProfile.vendor) ?? VENDOR_PRESETS[2])
    : null;
  const selectedEndpointChanged = Boolean(
    selectedProfile?.apiKeyConfigured &&
      selectedProfile.persistedBaseUrl &&
      extractEndpointOrigin(selectedProfile.baseUrl) !==
        extractEndpointOrigin(selectedProfile.persistedBaseUrl)
  );
  const persistedHostLabel = selectedProfile?.persistedBaseUrl
    ? extractEndpointHostLabel(selectedProfile.persistedBaseUrl)
    : "";

  const updateSelectedProfile = (patch: Partial<EditableModelProfile>) => {
    if (!selectedProfile) return;
    setProfiles((prev) =>
      prev.map((p) => (p.id === selectedProfile.id ? { ...p, ...patch } : p))
    );
    setModelProbe(null);
  };

  const handleAddProfile = () => {
    const existingIds = new Set(profiles.map((p) => p.id));
    const baseStamp = Date.now().toString(36).slice(-4);
    let newId = `profile-${baseStamp}`;
    let suffix = 2;
    while (existingIds.has(newId)) {
      newId = `profile-${baseStamp}-${suffix++}`;
    }
    const next: EditableModelProfile = {
      id: newId,
      name: `模型方案 ${profiles.length + 1}`,
      vendor: "openai",
      baseUrl: "https://api.openai.com/v1",
      persistedBaseUrl: "",
      model: "gpt-6-luna",
      apiKeyConfigured: false,
      apiKeyMasked: null,
      apiKeyDraft: "",
      clearApiKey: false,
      toolMode: "native",
      reasoningEffort: "low",
      maxOutputTokens: "1800",
      vision: true,
      timeoutMs: "",
    };
    setProfiles((prev) => [...prev, next]);
    setSelectedProfileId(newId);
    if (!activeProfileId || !profiles.some((p) => p.id === activeProfileId)) {
      setActiveProfileId(newId);
    }
    setModelProbe(null);
  };

  const handleDeleteProfile = (id: string) => {
    if (profiles.length <= 1) {
      pushToast({ tone: "error", title: "至少保留一个模型方案" });
      return;
    }
    const remaining = profiles.filter((p) => p.id !== id);
    setProfiles(remaining);
    if (selectedProfileId === id) {
      setSelectedProfileId(remaining[0]?.id ?? "");
    }
    if (activeProfileId === id) {
      const nextActive = remaining[0]?.id ?? "";
      setActiveProfileId(nextActive);
      if (fallbackProfileId === nextActive) {
        setFallbackProfileId("");
      }
    }
    if (fallbackProfileId === id) {
      setFallbackProfileId("");
    }
    if (dreamProfileId === id) {
      setDreamProfileId("");
    }
  };

  const applyVendorPreset = (presetId: ModelVendor) => {
    if (!selectedProfile) return;
    const next = applyVendorPresetFields(selectedProfile, presetId);
    if (!next) return;
    updateSelectedProfile(next);
  };

  const handleTestModel = async () => {
    if (!selectedProfile) return;
    if (!selectedProfile.baseUrl.trim() || !selectedProfile.model.trim()) {
      pushToast({ tone: "error", title: "请填写 Base URL 和模型名称" });
      return;
    }
    if (!selectedProfile.apiKeyDraft.trim() && selectedEndpointChanged && !selectedProfile.clearApiKey) {
      pushToast({
        tone: "error",
        title: "接口地址已变更，请先输入新接口的 API Key 再测试",
        detail: "如需保留原接口密钥，请先点左侧「新增方案」独立建档",
      });
      return;
    }
    if (!selectedProfile.apiKeyDraft.trim() && selectedProfile.clearApiKey) {
      pushToast({ tone: "error", title: "已标记清除原密钥，请先输入 API Key 再测试" });
      return;
    }
    setTestingModel(true);
    setModelProbe(null);
    try {
      const maxOut = Number.parseInt(selectedProfile.maxOutputTokens, 10);
      const timeout = Number.parseInt(selectedProfile.timeoutMs, 10);
      const res = await api.settings.testModel({
        profileId: selectedProfile.id,
        baseUrl: selectedProfile.baseUrl.trim(),
        model: selectedProfile.model.trim(),
        ...(selectedProfile.apiKeyDraft.trim()
          ? { apiKey: selectedProfile.apiKeyDraft.trim() }
          : {}),
        toolMode: selectedProfile.toolMode,
        reasoningEffort: selectedProfile.reasoningEffort,
        ...(Number.isFinite(maxOut) && maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
        ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
      });
      setModelProbe(res);
    } catch (err) {
      setModelProbe({
        reachable: false,
        message: err instanceof Error ? err.message : "模型连通性测试失败",
      });
    } finally {
      setTestingModel(false);
    }
  };

  const triggerRestartOrStart = async () => {
    try {
      const health = await api.ops.health();
      const running = health.runtime?.process === "alive";
      await api.ops.lifecycle(running ? "restart" : "start");
    } catch {
      await api.ops.lifecycle("restart");
    }
  };

  const handleSaveModels = async (andRestart: boolean) => {
    if (profiles.some((p) => !p.baseUrl.trim() || !p.model.trim())) {
      pushToast({ tone: "error", title: "每个模型方案都必须填写 Base URL 与模型名称" });
      return;
    }
    setSaving(true);
    try {
      const resolvedActiveId = profiles.some((p) => p.id === activeProfileId)
        ? activeProfileId
        : profiles[0]?.id || "";
      const resolvedFallbackId =
        fallbackProfileId &&
        fallbackProfileId !== resolvedActiveId &&
        profiles.some((p) => p.id === fallbackProfileId)
          ? fallbackProfileId
          : "";
      const resolvedDreamId =
        dreamProfileId && profiles.some((p) => p.id === dreamProfileId) ? dreamProfileId : "";
      const updated = await api.settings.updateModels({
        activeProfileId: resolvedActiveId,
        ...(resolvedFallbackId ? { fallbackProfileId: resolvedFallbackId } : {}),
        ...(resolvedDreamId ? { dreamProfileId: resolvedDreamId } : {}),
        profiles: profiles.map(toProfileInput),
      });
      hydrateFromSettings(updated);
      await onReloadBootstrap();
      if (andRestart && canLifecycle) {
        await triggerRestartOrStart();
        pushToast({ tone: "success", title: "模型配置已保存并触发 Bot 启动/重启" });
      } else {
        pushToast({ tone: "success", title: "模型方案已保存（DPAPI 加密）" });
      }
    } catch (err) {
      pushToast({
        tone: "error",
        title: "保存模型配置失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTestSearch = async (provider: SearchProviderId) => {
    const draft = (provider === "tavily" ? tavilyDraft : tinyfishDraft).trim();
    setTestingSearchProvider(provider);
    setSearchProbeResults((prev) => {
      const next = { ...prev };
      delete next[provider];
      return next;
    });
    try {
      const res = await api.settings.testSearch({
        provider,
        ...(draft ? { apiKey: draft } : {}),
      });
      setSearchProbeResults((prev) => ({ ...prev, [provider]: res }));
    } catch (err) {
      setSearchProbeResults((prev) => ({
        ...prev,
        [provider]: {
          ok: false,
          provider,
          keyCount: 0,
          latencyMs: 0,
          message: err instanceof Error ? err.message : "搜索源连通性测试失败",
        },
      }));
    } finally {
      setTestingSearchProvider(null);
    }
  };

  const moveSearchProvider = (index: number, delta: -1 | 1) => {
    setSearchProviders((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const toggleSearchProvider = (id: SearchProviderId, enabled: boolean) => {
    setSearchProviders((prev) => prev.map((p) => (p.id === id ? { ...p, enabled } : p)));
  };

  const handleTestOnebot = async () => {
    if (!wsUrl.trim()) {
      pushToast({ tone: "error", title: "请填写 OneBot WebSocket 地址" });
      return;
    }
    setTestingOnebot(true);
    setOnebotProbe(null);
    try {
      const res = await api.settings.testOneBot({
        wsUrl: wsUrl.trim(),
        ...(tokenDraft.trim() ? { token: tokenDraft.trim() } : {}),
      });
      setOnebotProbe(res);
    } catch (err) {
      setOnebotProbe({
        state: "error",
        online: null,
        good: null,
        reason: err instanceof Error ? err.message : "OneBot 连通性测试失败",
      });
    } finally {
      setTestingOnebot(false);
    }
  };

  const handleSaveOnebot = async (andRestart: boolean) => {
    if (onebotEnabled && !wsUrl.trim()) {
      pushToast({ tone: "error", title: "启用 OneBot 时必须填写 WebSocket 地址" });
      return;
    }
    setSaving(true);
    try {
      const parsedGroups = parseCsvIds(groupsCsv);
      const groups = parsedGroups.length > 0 ? parsedGroups : ["local-default"];
      const updated = await api.settings.updateOneBot({
        enabled: onebotEnabled,
        selfId: onebotEnabled ? (botQq.trim() || "0") : "0",
        groups,
        primaryGroup: groups[0],
        groupAliases: parseGroupAliasesText(aliasesText),
        wsUrl: wsUrl.trim() || undefined,
        ...(tokenDraft.trim() ? { token: tokenDraft.trim() } : {}),
        ...(clearToken ? { clearToken: true } : {}),
        webuiUrl: webuiUrl.trim(),
      });
      hydrateFromSettings(updated);
      await onReloadBootstrap();
      if (andRestart && (updated.onebot.enabled || canLifecycle)) {
        await triggerRestartOrStart();
        pushToast({ tone: "success", title: "OneBot 配置已保存并触发 Bot 启动/重启" });
      } else {
        pushToast({ tone: "success", title: "OneBot 与群聊配置已保存" });
      }
    } catch (err) {
      pushToast({
        tone: "error",
        title: "保存 OneBot 配置失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAccess = async () => {
    setSaving(true);
    try {
      const updated = await api.settings.updateAccess({
        publicWebEnabled: webSearchEnabled,
        ...(tavilyDraft.trim() ? { tavilyKey: tavilyDraft.trim() } : {}),
        ...(clearTavily ? { clearTavilyKey: true } : {}),
        ...(tinyfishDraft.trim() ? { tinyfishKey: tinyfishDraft.trim() } : {}),
        ...(clearTinyfish ? { clearTinyfishKey: true } : {}),
        searchProviders,
        adminIds: parseCsvIds(adminQqCsv),
        channelClearance: defaultVisibility,
      });
      hydrateFromSettings(updated);
      pushToast({ tone: "success", title: "联网与权限设置已保存" });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "保存权限设置失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveDirectories = async () => {
    if (!settings?.directories.database || !settings.directories.logDirectory || !settings.directories.stateDirectory) {
      pushToast({ tone: "error", title: "缺少核心工作区目录信息" });
      return;
    }
    setSaving(true);
    try {
      const updated = await api.settings.updateDirectories({
        database: settings.directories.database,
        logDirectory: settings.directories.logDirectory,
        stateDirectory: settings.directories.stateDirectory,
        backupDir: backupDir.trim() || settings.directories.backupDir || "",
        captureDir: captureDir.trim() || settings.directories.captureDir || "",
        ...(inventoryPath.trim() ? { inventoryPath: inventoryPath.trim() } : {}),
      });
      hydrateFromSettings(updated);
      await onReloadBootstrap();
      pushToast({ tone: "success", title: "目录配置已保存" });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "保存目录配置失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveTracing = async (andRestart: boolean) => {
    const endpoint = traceEndpoint.trim() || "http://127.0.0.1:16006/v1/traces";
    if (tracingEnabled && !getLoopbackOrigin(endpoint)) {
      pushToast({
        tone: "error",
        title: "Phoenix OTLP 端点无效",
        detail: "仅支持本机回环 http://127.0.0.1:<port>/v1/traces 或 http://[::1]:<port>/v1/traces",
      });
      return;
    }
    setSaving(true);
    try {
      const updated = await api.settings.updateTracing({
        enabled: tracingEnabled,
        endpoint,
        ...(captureDir.trim() ? { captureDir: captureDir.trim() } : {}),
      });
      hydrateFromSettings(updated);
      await onReloadBootstrap();
      if (andRestart && canLifecycle) {
        await triggerRestartOrStart();
        pushToast({ tone: "success", title: "轨迹采集设置已保存并触发 Bot 启动/重启" });
      } else {
        pushToast({ tone: "success", title: "Phoenix 轨迹采集设置已保存" });
      }
    } catch (err) {
      pushToast({
        tone: "error",
        title: "保存轨迹采集设置失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setSaving(false);
    }
  };

  const phoenixOrigin = getLoopbackOrigin(traceEndpoint);

  const handleImportManifest = async () => {
    if (!importManifestPath.trim()) {
      pushToast({ tone: "error", title: "请输入 deployment.json 路径" });
      return;
    }
    setImportingManifest(true);
    try {
      const updated = await api.setup.importManifest({
        manifestPath: importManifestPath.trim(),
      });
      hydrateFromSettings(updated);
      await onReloadBootstrap();
      pushToast({ tone: "success", title: "已切换并导入 deployment.json" });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "导入 deployment.json 失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setImportingManifest(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Status Bar */}
      <HudFrame
        tag="SETTINGS"
        title="系统设置与加密凭证中心"
        subtitle={`工作区：${settings?.workspaceDir || meta?.workspaceDir || "—"}`}
        status={readonly ? "warn" : settings?.managedConfigActive ? "online" : "neutral"}
        rightSlot={
          <div className="flex flex-wrap items-center gap-2">
            {settings ? (
              <Badge variant={settings.managedConfigActive ? "emerald" : "neutral"}>
                <ShieldCheck className="h-3 w-3" />
                {settings.managedConfigActive ? "受管加密配置已启用" : "保留原外部配置（未修改）"}
              </Badge>
            ) : null}
            {readonly ? (
              <Badge variant="amber">
                <Lock className="h-3 w-3" />
                只读模式
              </Badge>
            ) : null}
          </div>
        }
      >
        {readonly ? (
          <div className="rounded-md border border-amber-400/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            当前管理台处于只读模式（--readonly），仅可查看配置与测试连通性，无法写入或修改密钥。
          </div>
        ) : (
          <div className="text-xs text-slate-400">
            所有 API Key 与 OneBot Token 均使用当前 Windows 账户 DPAPI 加密存储，表单留空将保持已保存密钥不变。
          </div>
        )}
      </HudFrame>

      {loadError ? (
        <div className="rounded-md border border-rose-500/45 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          {loadError}
        </div>
      ) : null}

      {loading && !settings ? (
        <div className="flex items-center gap-2 rounded-md border border-cyan-400/20 bg-[#0d111a] p-6 font-mono text-xs text-cyan-300">
          <Loader2 className="h-4 w-4 animate-spin" />
          正在加载受管配置...
        </div>
      ) : (
        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList className="flex w-full flex-wrap gap-1 sm:inline-flex sm:w-auto">
            <TabsTrigger value="models">
              <Cpu className="h-3.5 w-3.5" />
              模型方案
            </TabsTrigger>
            <TabsTrigger value="onebot">
              <Radio className="h-3.5 w-3.5" />
              OneBot 与群聊
            </TabsTrigger>
            <TabsTrigger value="access">
              <Globe className="h-3.5 w-3.5" />
              联网与权限
            </TabsTrigger>
            <TabsTrigger value="directories">
              <FolderCog className="h-3.5 w-3.5" />
              工作区与目录
            </TabsTrigger>
            <TabsTrigger value="group-prefs">
              <Bot className="h-3.5 w-3.5" />
              群 Bot 偏好
            </TabsTrigger>
          </TabsList>

          {/* Sub-Tab 1: Model Profiles */}
          <TabsContent value="models" className="space-y-4">
            <HudFrame
              tag="MODELS"
              title="多模型方案与路由"
              subtitle="可配置多个模型方案，并分别指定群聊主力模型与离线 Dream 模型"
            >
              <div className="space-y-4">
                {/* Active, Fallback & Dream Role Selectors */}
                <div className="grid gap-3 rounded-md border border-cyan-400/15 bg-[#07090f] p-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-cyan-200">
                      群聊主力模型 (activeProfileId)
                    </label>
                    <Select
                      value={activeProfileId}
                      onValueChange={(v) => {
                        setActiveProfileId(v);
                        if (fallbackProfileId === v) setFallbackProfileId("");
                      }}
                      disabled={readonly}
                    >
                      <SelectTrigger className="h-9 text-xs">
                        <SelectValue placeholder="选择主力模型" />
                      </SelectTrigger>
                      <SelectContent>
                        {profiles.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name || p.id} ({p.model || "未填模型"})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-amber-200">
                      备用容灾模型 (fallbackProfileId)
                    </label>
                    <Select
                      value={fallbackProfileId || "__none__"}
                      onValueChange={(v) =>
                        setFallbackProfileId(v === "__none__" ? "" : v)
                      }
                      disabled={readonly}
                    >
                      <SelectTrigger className="h-9 text-xs">
                        <SelectValue placeholder="不启用自动回退" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">不启用自动回退</SelectItem>
                        {profiles
                          .filter((p) => p.id !== activeProfileId)
                          .map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.name || p.id} ({p.model || "未填模型"})
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                    <p className="text-[11px] text-slate-400">
                      主力模型超时、5xx 或 401/429 时自动切换，连续失败触发短暂冷却。
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-violet-200">
                      离线 Dream 模型 (dreamProfileId)
                    </label>
                    <Select
                      value={dreamProfileId || "__follow_active__"}
                      onValueChange={(v) =>
                        setDreamProfileId(v === "__follow_active__" ? "" : v)
                      }
                      disabled={readonly}
                    >
                      <SelectTrigger className="h-9 text-xs">
                        <SelectValue placeholder="跟随主力模型" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__follow_active__">跟随群聊主力模型</SelectItem>
                        {profiles.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name || p.id} ({p.model || "未填模型"})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* Profile List + Editor */}
                <div className="grid gap-4 lg:grid-cols-3">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[11px] uppercase text-slate-400">
                        模型方案列表 ({profiles.length})
                      </span>
                      <TactileButton
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={readonly}
                        onClick={handleAddProfile}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        新增方案
                      </TactileButton>
                    </div>
                    <div className="space-y-1.5">
                      {profiles.map((p) => {
                        const selected = p.id === selectedProfile?.id;
                        return (
                          <div
                            key={p.id}
                            className={cn(
                              "flex items-center justify-between gap-2 rounded-md border px-3 py-2 transition-colors",
                              selected
                                ? "border-cyan-400/50 bg-cyan-500/15"
                                : "border-cyan-400/15 bg-[#07090f] hover:border-cyan-400/30"
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedProfileId(p.id);
                                setModelProbe(null);
                              }}
                              className="min-w-0 flex-1 text-left cursor-pointer"
                            >
                              <div className="truncate text-xs font-semibold text-slate-100">
                                {p.name || p.id}
                              </div>
                              <div className="truncate font-mono text-[10px] text-slate-400">
                                {p.model || "—"}
                              </div>
                              <div className="mt-1 flex flex-wrap gap-1">
                                {p.id === activeProfileId ? (
                                  <Badge variant="cyan">主力</Badge>
                                ) : null}
                                {p.id === fallbackProfileId ? (
                                  <Badge variant="amber">备用</Badge>
                                ) : null}
                                {p.id === dreamProfileId ? (
                                  <Badge variant="violet">Dream</Badge>
                                ) : null}
                              </div>
                            </button>
                            {profiles.length > 1 && !readonly ? (
                              <button
                                type="button"
                                aria-label={`删除 ${p.name}`}
                                onClick={() => handleDeleteProfile(p.id)}
                                className="rounded p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300 cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {selectedProfile ? (
                    <div className="space-y-3 rounded-md border border-cyan-400/15 bg-[#07090f] p-3.5 lg:col-span-2">
                      {/* Vendor Quick-Fill */}
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="mr-1 text-[11px] text-slate-400">
                            模板填充（仅修改当前方案）：
                          </span>
                          {VENDOR_PRESETS.map((preset) => (
                            <TactileButton
                              key={preset.id}
                              type="button"
                              size="sm"
                              variant={selectedProfile.vendor === preset.id ? "default" : "outline"}
                              disabled={readonly}
                              onClick={() => applyVendorPreset(preset.id)}
                            >
                              {preset.label}
                            </TactileButton>
                          ))}
                        </div>
                        <p className="text-[11px] text-slate-400">
                          预设只修改当前选中的「{selectedProfile.name || selectedProfile.id}」（同一方案只存 1 把 API Key）；如需同时保留多套接口与密钥，请点左侧「新增方案」。
                        </p>
                      </div>

                      {activePreset?.hint ? (
                        <div className="rounded border border-cyan-400/20 bg-cyan-500/8 px-3 py-2 text-[11px] leading-relaxed text-slate-300">
                          {activePreset.hint}
                        </div>
                      ) : null}

                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <label className="block text-xs text-slate-300">方案名称</label>
                          <Input
                            value={selectedProfile.name}
                            disabled={readonly}
                            onChange={(e) => updateSelectedProfile({ name: e.target.value })}
                            className="text-xs"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <label className="block text-xs text-slate-300">模型名称</label>
                          <Input
                            value={selectedProfile.model}
                            disabled={readonly}
                            onChange={(e) => updateSelectedProfile({ model: e.target.value })}
                            placeholder={activePreset?.modelPlaceholder || "按服务商填写模型 ID"}
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1.5 sm:col-span-2">
                          <label className="block text-xs text-slate-300">Base URL</label>
                          <Input
                            value={selectedProfile.baseUrl}
                            disabled={readonly}
                            onChange={(e) =>
                              updateSelectedProfile({
                                baseUrl: e.target.value,
                                vendor: inferVendorFromBaseUrl(e.target.value),
                              })
                            }
                            placeholder={activePreset?.baseUrlPlaceholder || "https://your-gateway.example.com/v1"}
                            className="font-mono text-xs"
                          />
                        </div>

                        <div className="space-y-1.5 sm:col-span-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="flex items-center gap-1.5 text-xs text-slate-300">
                              <KeyRound className="h-3.5 w-3.5 text-cyan-400" />
                              API Key
                            </label>
                            {selectedProfile.apiKeyConfigured && !selectedProfile.clearApiKey ? (
                              <div className="flex items-center gap-2">
                                {selectedProfile.apiKeyDraft.trim() ? (
                                  <Badge variant="cyan">
                                    将在保存时写入新密钥（覆盖 {selectedProfile.apiKeyMasked || "****"}）
                                  </Badge>
                                ) : (
                                  <Badge variant={selectedEndpointChanged ? "amber" : "emerald"}>
                                    {selectedEndpointChanged
                                      ? `原密钥属 ${persistedHostLabel || "原接口"} · ${selectedProfile.apiKeyMasked || "****"}（换接口请重填，保存将覆盖）`
                                      : `已配置 · ${selectedProfile.apiKeyMasked || "****"}`}
                                  </Badge>
                                )}
                                {!readonly ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateSelectedProfile({
                                        clearApiKey: true,
                                        apiKeyDraft: "",
                                      })
                                    }
                                    className="text-[11px] text-rose-300 hover:underline cursor-pointer"
                                  >
                                    清除密钥
                                  </button>
                                ) : null}
                              </div>
                            ) : selectedProfile.clearApiKey ? (
                              <Badge variant="amber">将在保存时清除原密钥</Badge>
                            ) : (
                              <Badge variant="neutral">未配置</Badge>
                            )}
                          </div>
                          <Input
                            type="password"
                            value={selectedProfile.apiKeyDraft}
                            disabled={readonly}
                            onChange={(e) =>
                              updateSelectedProfile({
                                apiKeyDraft: e.target.value,
                                clearApiKey: false,
                              })
                            }
                            placeholder={
                              selectedEndpointChanged && !selectedProfile.clearApiKey
                                ? "接口已切换：请输入新接口 API Key（留空保存将沿用原密钥，填入新 Key 将覆盖）"
                                : selectedProfile.apiKeyConfigured
                                  ? "留空保持已保存的 DPAPI 密钥，输入新 Key 将覆盖"
                                  : "sk-..."
                            }
                            autoComplete="off"
                            className="font-mono text-xs"
                          />
                        </div>
                      </div>

                      {/* Collapsible Advanced Parameters */}
                      <div className="rounded border border-cyan-400/15 bg-[#0d111a]">
                        <button
                          type="button"
                          onClick={() => setShowAdvancedModel((v) => !v)}
                          className="flex w-full items-center justify-between px-3 py-2 text-xs text-slate-300 hover:text-cyan-200 cursor-pointer"
                        >
                          <span>进阶参数 (toolMode, reasoningEffort, maxOutputTokens, vision, timeoutMs)</span>
                          {showAdvancedModel ? (
                            <ChevronUp className="h-4 w-4 text-cyan-400" />
                          ) : (
                            <ChevronDown className="h-4 w-4 text-cyan-400" />
                          )}
                        </button>
                        {showAdvancedModel ? (
                          <div className="grid gap-3 border-t border-cyan-400/15 p-3 sm:grid-cols-2">
                            <div className="space-y-1">
                              <label className="block text-[11px] text-slate-400">toolMode</label>
                              <Select
                                value={selectedProfile.toolMode}
                                disabled={readonly}
                                onValueChange={(v) =>
                                  updateSelectedProfile({ toolMode: v as ModelToolMode })
                                }
                              >
                                <SelectTrigger className="h-8 text-xs">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {TOOL_MODE_OPTIONS.map((opt) => (
                                    <SelectItem key={opt.value} value={opt.value}>
                                      {opt.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            <div className="space-y-1">
                              <label className="block text-[11px] text-slate-400">
                                reasoningEffort
                              </label>
                              <Select
                                value={selectedProfile.reasoningEffort}
                                disabled={readonly}
                                onValueChange={(v) =>
                                  updateSelectedProfile({ reasoningEffort: v as ReasoningEffort })
                                }
                              >
                                <SelectTrigger className="h-8 text-xs">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {REASONING_EFFORT_OPTIONS.map((opt) => (
                                    <SelectItem key={opt.value} value={opt.value}>
                                      {opt.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            <div className="space-y-1">
                              <label className="block text-[11px] text-slate-400">
                                maxOutputTokens
                              </label>
                              <Input
                                type="number"
                                min={128}
                                disabled={readonly}
                                value={selectedProfile.maxOutputTokens}
                                onChange={(e) =>
                                  updateSelectedProfile({ maxOutputTokens: e.target.value })
                                }
                                placeholder="1800"
                                className="h-8 font-mono text-xs"
                              />
                            </div>
                            <div className="space-y-1">
                              <label className="block text-[11px] text-slate-400">
                                timeoutMs (首包等待毫秒，流式额外宽限)
                              </label>
                              <Input
                                type="number"
                                min={1000}
                                max={180000}
                                disabled={readonly}
                                value={selectedProfile.timeoutMs}
                                onChange={(e) =>
                                  updateSelectedProfile({ timeoutMs: e.target.value })
                                }
                                placeholder="60000"
                                className="h-8 font-mono text-xs"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                                <input
                                  type="checkbox"
                                  disabled={readonly}
                                  checked={selectedProfile.vision}
                                  onChange={(e) =>
                                    updateSelectedProfile({ vision: e.target.checked })
                                  }
                                  className="h-4 w-4 accent-cyan-400"
                                />
                                启用视觉/图片理解 (vision)
                              </label>
                            </div>
                          </div>
                        ) : null}
                      </div>

                      {/* Connectivity Probe */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <TactileButton
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={testingModel}
                          onClick={() => void handleTestModel()}
                        >
                          {testingModel ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Wifi className="h-3.5 w-3.5" />
                          )}
                          {testingModel ? "测试中..." : "测试连通性"}
                        </TactileButton>

                        <div className="flex flex-wrap items-center gap-2">
                          <TactileButton
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={readonly || saving}
                            onClick={() => void handleSaveModels(false)}
                          >
                            <Save className="h-3.5 w-3.5" />
                            仅保存
                          </TactileButton>
                          <TactileButton
                            type="button"
                            size="sm"
                            variant="emerald"
                            disabled={!canLifecycle || saving}
                            onClick={() => void handleSaveModels(true)}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            保存并重启/启动 Bot
                          </TactileButton>
                        </div>
                      </div>

                      {modelProbe ? (
                        <div
                          className={cn(
                            "flex items-start gap-2 rounded border px-3 py-2 text-xs",
                            modelProbe.reachable
                              ? "border-emerald-400/45 bg-emerald-500/10 text-emerald-200"
                              : "border-rose-500/45 bg-rose-500/10 text-rose-200"
                          )}
                        >
                          {modelProbe.reachable ? (
                            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                          ) : (
                            <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                          )}
                          <div className="min-w-0">
                            <div className="font-semibold">
                              {modelProbe.reachable
                                ? `模型连通正常${modelProbe.latencyMs !== undefined ? ` (${modelProbe.latencyMs} ms)` : ""}`
                                : "模型连通失败"}
                            </div>
                            <div className="text-[11px] opacity-90">
                              {modelProbe.message}
                              {modelProbe.suggestion ? `（${modelProbe.suggestion}）` : ""}
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </HudFrame>
          </TabsContent>

          {/* Sub-Tab 2: OneBot & Groups */}
          <TabsContent value="onebot" className="space-y-4">
            <HudFrame
              tag="ONEBOT V11"
              title="OneBot v11 协议端与群聊配置"
              subtitle="协议中立连接标准 OneBot v11 正向 WebSocket 协议端"
            >
              <div className="space-y-4">
                <label className="flex items-center justify-between rounded-md border border-cyan-400/20 bg-[#07090f] px-3.5 py-2.5 cursor-pointer">
                  <div>
                    <div className="text-xs font-semibold text-slate-100">启用 OneBot v11 协议端</div>
                    <div className="text-[11px] text-slate-400">
                      关闭时仅运行本地知识库与控制台，不连接 QQ 协议端
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={readonly}
                    checked={onebotEnabled}
                    onChange={(e) => setOnebotEnabled(e.target.checked)}
                    className="h-4 w-4 accent-cyan-400"
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label className="block text-xs text-slate-300">Bot QQ 号</label>
                    <Input
                      value={botQq}
                      disabled={readonly}
                      onChange={(e) => setBotQq(e.target.value)}
                      placeholder="123456789"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs text-slate-300">OneBot WebSocket 地址</label>
                    <Input
                      value={wsUrl}
                      disabled={readonly}
                      onChange={(e) => {
                        setWsUrl(e.target.value);
                        setOnebotProbe(null);
                      }}
                      placeholder="ws://127.0.0.1:3001"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="block text-xs text-slate-300">OneBot Token</label>
                      {tokenConfigured && !clearToken ? (
                        <div className="flex items-center gap-2">
                          <Badge variant="emerald">已配置 · {tokenMasked || "****"}</Badge>
                          {!readonly ? (
                            <button
                              type="button"
                              onClick={() => {
                                setClearToken(true);
                                setTokenDraft("");
                              }}
                              className="text-[11px] text-rose-300 hover:underline cursor-pointer"
                            >
                              清除
                            </button>
                          ) : null}
                        </div>
                      ) : clearToken ? (
                        <Badge variant="amber">保存后将清除</Badge>
                      ) : null}
                    </div>
                    <Input
                      type="password"
                      value={tokenDraft}
                      disabled={readonly}
                      onChange={(e) => {
                        setTokenDraft(e.target.value);
                        setClearToken(false);
                        setOnebotProbe(null);
                      }}
                      placeholder={tokenConfigured ? "留空保持原 Token" : "可选鉴权 Token"}
                      autoComplete="off"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs text-slate-300">协议端 WebUI URL（可选）</label>
                    <Input
                      value={webuiUrl}
                      disabled={readonly}
                      onChange={(e) => setWebuiUrl(e.target.value)}
                      placeholder="http://127.0.0.1:6099/webui"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <label className="block text-xs text-slate-300">监听群号列表（逗号分隔）</label>
                    <Input
                      value={groupsCsv}
                      disabled={readonly}
                      onChange={(e) => setGroupsCsv(e.target.value)}
                      placeholder="100001, 100002"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <label className="block text-xs text-slate-300">
                      群别名编辑器（每行一条：别名=群号）
                    </label>
                    <Textarea
                      value={aliasesText}
                      disabled={readonly}
                      onChange={(e) => setAliasesText(e.target.value)}
                      placeholder={"新生答疑群=100001\n教务通知群=100002"}
                      className="min-h-[84px] font-mono text-xs"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-cyan-400/12 pt-3">
                  <TactileButton
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={testingOnebot}
                    onClick={() => void handleTestOnebot()}
                  >
                    {testingOnebot ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Radio className="h-3.5 w-3.5" />
                    )}
                    {testingOnebot ? "测试中..." : "测试 OneBot 连通性"}
                  </TactileButton>

                  <div className="flex flex-wrap items-center gap-2">
                    <TactileButton
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={readonly || saving}
                      onClick={() => void handleSaveOnebot(false)}
                    >
                      <Save className="h-3.5 w-3.5" />
                      仅保存
                    </TactileButton>
                    <TactileButton
                      type="button"
                      size="sm"
                      variant="emerald"
                      disabled={readonly || !onebotEnabled || saving}
                      onClick={() => void handleSaveOnebot(true)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      保存并重启/启动 Bot
                    </TactileButton>
                  </div>
                </div>

                {onebotProbe ? (
                  <div
                    className={cn(
                      "flex items-start gap-2 rounded border px-3 py-2 text-xs",
                      onebotProbe.state === "online"
                        ? "border-emerald-400/45 bg-emerald-500/10 text-emerald-200"
                        : "border-rose-500/45 bg-rose-500/10 text-rose-200"
                    )}
                  >
                    {onebotProbe.state === "online" ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                    )}
                    <div className="min-w-0">
                      <div className="font-semibold">
                        {onebotProbe.state === "online"
                          ? "OneBot 协议端在线且健康"
                          : `OneBot 协议端状态：${onebotProbe.state}`}
                      </div>
                      <div className="text-[11px] opacity-90">
                        {onebotProbe.reason ||
                          (onebotProbe.state === "online"
                            ? "协议端握手与 get_status 均正常"
                            : "请检查 WebSocket 地址与 Token")}
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            </HudFrame>
          </TabsContent>

          {/* Sub-Tab 3: Access & Web Search */}
          <TabsContent value="access" className="space-y-4">
            <HudFrame
              tag="ACCESS"
              title="联网补充搜索与权限策略"
              subtitle="配置公网搜索源优先级与回退、API Key、管理员 QQ 白名单与默认资料密级"
            >
              <div className="space-y-4">
                <label className="flex items-center justify-between rounded-md border border-cyan-400/20 bg-[#07090f] px-3.5 py-2.5 cursor-pointer">
                  <div>
                    <div className="text-xs font-semibold text-slate-100">启用联网补充搜索</div>
                    <div className="text-[11px] text-slate-400">
                      允许按配置的搜索源顺序检索公开信息并自动回退
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={readonly}
                    checked={webSearchEnabled}
                    onChange={(e) => setWebSearchEnabled(e.target.checked)}
                    className="h-4 w-4 accent-cyan-400"
                  />
                </label>

                <div className="rounded-md border border-cyan-400/15 bg-[#07090f] px-3 py-2 text-[11px] leading-relaxed text-slate-400">
                  按顺序依次尝试已启用源；遇到 429/额度耗尽/鉴权失败/5xx/超时/0 结果自动回退下一顺位，单 Key 429/鉴权错自动轮换同源下一个 Key，故障源临时冷却防止拖慢回复。
                </div>

                <div className="space-y-3">
                  {searchProviders.map((sp, idx) => {
                    const meta = SEARCH_PROVIDER_META[sp.id];
                    const isTavily = sp.id === "tavily";
                    const configured = isTavily ? tavilyConfigured : tinyfishConfigured;
                    const masked = isTavily ? tavilyMasked : tinyfishMasked;
                    const keyCount = isTavily ? tavilyKeyCount : tinyfishKeyCount;
                    const draft = isTavily ? tavilyDraft : tinyfishDraft;
                    const clearing = isTavily ? clearTavily : clearTinyfish;
                    const setDraft = isTavily ? setTavilyDraft : setTinyfishDraft;
                    const setClearing = isTavily ? setClearTavily : setClearTinyfish;
                    const probe = searchProbeResults[sp.id];
                    const hint = masked || "****";
                    return (
                      <div
                        key={sp.id}
                        className="space-y-2.5 rounded-md border border-cyan-400/20 bg-[#07090f] p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Badge variant={idx === 0 ? "cyan" : "neutral"}>
                              {idx === 0 ? "#1 主引擎" : `#${idx + 1} 备用回退`}
                            </Badge>
                            <div>
                              <div className="text-xs font-semibold text-slate-100">{meta.name}</div>
                              <div className="text-[11px] text-slate-400">{meta.capability}</div>
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
                              <input
                                type="checkbox"
                                disabled={readonly}
                                checked={sp.enabled}
                                onChange={(e) => toggleSearchProvider(sp.id, e.target.checked)}
                                className="h-4 w-4 accent-cyan-400"
                              />
                              启用
                            </label>
                            <TactileButton
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={readonly || idx === 0}
                              onClick={() => moveSearchProvider(idx, -1)}
                              aria-label="上移"
                            >
                              <ChevronUp className="h-3.5 w-3.5" />
                            </TactileButton>
                            <TactileButton
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={readonly || idx === searchProviders.length - 1}
                              onClick={() => moveSearchProvider(idx, 1)}
                              aria-label="下移"
                            >
                              <ChevronDown className="h-3.5 w-3.5" />
                            </TactileButton>
                            <TactileButton
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={testingSearchProvider !== null}
                              onClick={() => void handleTestSearch(sp.id)}
                            >
                              {testingSearchProvider === sp.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Radio className="h-3.5 w-3.5" />
                              )}
                              {testingSearchProvider === sp.id ? "测试中..." : "测试连通性"}
                            </TactileButton>
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <label className="block text-xs text-slate-300">{meta.keyLabel}</label>
                            {configured && !clearing ? (
                              <div className="flex items-center gap-2">
                                <Badge variant="emerald">
                                  {keyCount > 1
                                    ? `已配置 · ${keyCount} 个 Key · ${hint}`
                                    : `已配置 · ${hint}`}
                                </Badge>
                                {!readonly ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setClearing(true);
                                      setDraft("");
                                    }}
                                    className="cursor-pointer text-[11px] text-rose-300 hover:underline"
                                  >
                                    清除
                                  </button>
                                ) : null}
                              </div>
                            ) : clearing ? (
                              <Badge variant="amber">保存后将清除</Badge>
                            ) : null}
                          </div>
                          <Textarea
                            rows={2}
                            value={draft}
                            disabled={readonly}
                            onChange={(e) => {
                              setDraft(e.target.value);
                              setClearing(false);
                            }}
                            placeholder={configured ? "已配置则留空保持原 Key；可每行输入 1 个 Key" : meta.placeholder}
                            autoComplete="off"
                            spellCheck={false}
                            className="font-mono text-xs"
                          />
                        </div>

                        {probe ? (
                          <div
                            className={cn(
                              "rounded border px-2.5 py-1.5 text-[11px]",
                              probe.ok
                                ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-200"
                                : "border-rose-400/30 bg-rose-500/10 text-rose-200"
                            )}
                          >
                            {probe.ok
                              ? `可用 · 返回 ${probe.resultCount ?? 0} 条 · ${probe.latencyMs} ms`
                              : `${probe.message || probe.code || "测试失败"}${
                                  probe.httpStatus ? ` (HTTP ${probe.httpStatus})` : ""
                                }`}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-slate-300">
                      <Shield className="h-3.5 w-3.5 text-cyan-400" />
                      管理员 QQ 白名单（逗号分隔）
                    </label>
                    <Input
                      value={adminQqCsv}
                      disabled={readonly}
                      onChange={(e) => setAdminQqCsv(e.target.value)}
                      placeholder="例如：10001, 10002"
                      className="font-mono text-xs"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-xs text-slate-300">默认资料密级</label>
                    <Select
                      value={defaultVisibility}
                      disabled={readonly}
                      onValueChange={(v) => setDefaultVisibility(v as "private" | "public")}
                    >
                      <SelectTrigger className="h-9 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="private">private (仅内部/管理员可见)</SelectItem>
                        <SelectItem value="public">public (群聊公开可引用)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="flex justify-end border-t border-cyan-400/12 pt-3">
                  <TactileButton
                    type="button"
                    size="sm"
                    disabled={readonly || saving}
                    onClick={() => void handleSaveAccess()}
                  >
                    <Save className="h-3.5 w-3.5" />
                    保存权限与联网设置
                  </TactileButton>
                </div>
              </div>
            </HudFrame>
          </TabsContent>

          {/* Sub-Tab 4: Workspace & Directories */}
          <TabsContent value="directories" className="space-y-4">
            <HudFrame
              tag="DIRECTORIES"
              title="工作区与目录路径"
              subtitle="核心工作区路径由受管清单锁定；备份、抓包与服务清单路径可按需调整"
            >
              <div className="space-y-4">
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {[
                    { label: "workspaceDir (只读)", value: settings?.directories.workspaceDir },
                    { label: "database (只读)", value: settings?.directories.database },
                    { label: "logDirectory (只读)", value: settings?.directories.logDirectory },
                    { label: "stateDirectory (只读)", value: settings?.directories.stateDirectory },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5"
                    >
                      <div className="font-mono text-[10px] uppercase text-slate-400">
                        {item.label}
                      </div>
                      <div className="mt-1 break-all font-mono text-xs text-slate-200">
                        {item.value || "—"}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label className="block text-xs text-slate-300">备份目录 (backupDir)</label>
                    <Input
                      value={backupDir}
                      disabled={readonly}
                      onChange={(e) => setBackupDir(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs text-slate-300">抓包/追踪目录 (captureDir)</label>
                    <Input
                      value={captureDir}
                      disabled={readonly}
                      onChange={(e) => setCaptureDir(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <label className="block text-xs text-slate-300">
                      服务清单路径 (inventoryPath)
                    </label>
                    <Input
                      value={inventoryPath}
                      disabled={readonly}
                      onChange={(e) => setInventoryPath(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                </div>

                <div className="flex justify-end border-t border-cyan-400/12 pt-3">
                  <TactileButton
                    type="button"
                    size="sm"
                    disabled={readonly || saving}
                    onClick={() => void handleSaveDirectories()}
                  >
                    <Save className="h-3.5 w-3.5" />
                    保存目录设置
                  </TactileButton>
                </div>

                <div className="space-y-2 rounded-md border border-cyan-400/15 bg-[#07090f] p-3">
                  <div className="text-xs font-semibold text-slate-200">
                    导入其他 deployment.json
                  </div>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      value={importManifestPath}
                      disabled={readonly}
                      onChange={(e) => setImportManifestPath(e.target.value)}
                      placeholder="输入另一个 deployment.json 的完整路径"
                      className="flex-1 font-mono text-xs"
                    />
                    <TactileButton
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={readonly || importingManifest}
                      onClick={() => void handleImportManifest()}
                    >
                      {importingManifest ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FileJson className="h-3.5 w-3.5" />
                      )}
                      导入其他 deployment.json
                    </TactileButton>
                  </div>
                </div>
              </div>
            </HudFrame>

            <HudFrame
              tag="PHOENIX / TRACE"
              title="Phoenix 轨迹采集与观测"
              subtitle="启用后将自动写入 managed-settings.ps1 的 QQBOT_TRACE_* 环境变量"
              status={tracingEnabled ? "online" : "neutral"}
              rightSlot={<Activity className="h-4 w-4 text-cyan-400" />}
            >
              <div className="space-y-4">
                <label className="flex items-center justify-between rounded-md border border-cyan-400/20 bg-[#07090f] px-3.5 py-2.5 cursor-pointer">
                  <div>
                    <div className="text-xs font-semibold text-slate-100">
                      启用 Phoenix / OpenTelemetry 轨迹采集
                    </div>
                    <div className="text-[11px] text-slate-400">
                      开启后将向本机 Phoenix OTLP 端点上报链路 Span（脱敏后）
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={readonly}
                    checked={tracingEnabled}
                    onChange={(e) => setTracingEnabled(e.target.checked)}
                    className="h-4 w-4 accent-cyan-400"
                  />
                </label>

                <div className="space-y-1.5">
                  <label className="block text-xs text-slate-300">Phoenix OTLP 采集端点</label>
                  <Input
                    value={traceEndpoint}
                    disabled={readonly}
                    onChange={(e) => setTraceEndpoint(e.target.value)}
                    placeholder="http://127.0.0.1:16006/v1/traces"
                    className="font-mono text-xs"
                  />
                  <div className="text-[11px] text-slate-400">
                    仅支持本机回环 http://127.0.0.1:&lt;port&gt;/v1/traces 或 http://[::1]:&lt;port&gt;/v1/traces
                  </div>
                </div>

                <div className="rounded border border-cyan-400/15 bg-[#07090f] p-2.5">
                  <div className="font-mono text-[10px] uppercase text-slate-400">
                    当前抓包/追踪目录绑定 (captureDir)
                  </div>
                  <div className="mt-1 break-all font-mono text-xs text-slate-200">
                    {captureDir || settings?.directories.captureDir || "—"}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-cyan-400/12 pt-3">
                  <div>
                    {tracingEnabled && phoenixOrigin ? (
                      <TactileButton
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => window.open(phoenixOrigin, "_blank", "noopener,noreferrer")}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        打开 Phoenix UI
                      </TactileButton>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <TactileButton
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={readonly || saving}
                      onClick={() => void handleSaveTracing(false)}
                    >
                      <Save className="h-3.5 w-3.5" />
                      仅保存轨迹设置
                    </TactileButton>
                    {canLifecycle ? (
                      <TactileButton
                        type="button"
                        size="sm"
                        variant="emerald"
                        disabled={saving}
                        onClick={() => void handleSaveTracing(true)}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        保存并重启/启动 Bot
                      </TactileButton>
                    ) : null}
                  </div>
                </div>
              </div>
            </HudFrame>
          </TabsContent>

          {/* Sub-Tab 5: Group Bot Preferences */}
          <TabsContent value="group-prefs" className="space-y-4">
            <GroupPreferencesPanel
              meta={meta}
              readonly={readonly}
              refreshTick={refreshTick}
            />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
