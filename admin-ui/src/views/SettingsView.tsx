import * as React from "react";
import {
  Activity,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  ExternalLink,
  FileJson,
  FolderCog,
  Globe,
  History,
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
} from "lucide-react";
import type {
  GroupAccessOverrideView,
  ManagedSearchProviderItem,
  ManagedSettingsView,
  MetaData,
  ModelProbeResult,
  ModelProfileInput,
  ModelProfileView,
  ModelToolMode,
  ModelVendor,
  OneBotProbeResult,
  ReasoningEffort,
  SearchProviderId,
  TestSearchResult,
} from "@/types/api";
import { api } from "@/lib/api";
import { formatScopedLabel } from "@/lib/a11y";
import { type FieldErrors, useFormValidation } from "@/lib/form-validation";
import { cn, formatGroupDisplayName } from "@/lib/utils";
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
import { GroupPreferencesPanel } from "@/components/sasuga/group-preferences-panel";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FormErrorSummary } from "@/components/ui/form-error-summary";
import { FormField } from "@/components/ui/form-field";
import { ToggleButton } from "@/components/ui/toggle-button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { StatusBanner } from "@/components/ui/status-banner";
import { useToast } from "@/components/ui/toast";

interface SettingsViewProps {
  group: string;
  meta: MetaData | null;
  refreshTick: number;
  onGroupChange?: (nextGroup: string) => void;
  onReloadBootstrap: () => Promise<void> | void;
}

type SettingsSectionId = "models" | "onebot" | "access" | "group-prefs" | "directories";

const SETTINGS_SECTIONS: Array<{
  id: SettingsSectionId;
  label: string;
  desc: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "models", label: "模型路由", desc: "主力、备用与 Dream 模型", icon: Cpu },
  { id: "onebot", label: "OneBot 与群聊", desc: "协议端连接与群别名", icon: Radio },
  { id: "access", label: "联网与权限", desc: "搜索引擎与管理员白名单", icon: Globe },
  { id: "group-prefs", label: "群 Bot 偏好", desc: "群人设与硬性规范", icon: Bot },
  { id: "directories", label: "目录与观测", desc: "工作区路径与 Phoenix", icon: FolderCog },
];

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
    if (
      (item.id === "tavily" || item.id === "tinyfish") &&
      !result.some((r) => r.id === item.id)
    ) {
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
    if (
      !u.port ||
      u.pathname !== "/v1/traces" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.href !== trimmed
    ) {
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

export function SettingsView({ group, meta, refreshTick, onGroupChange, onReloadBootstrap }: SettingsViewProps) {
  const { pushToast } = useToast();
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [settings, setSettings] = React.useState<ManagedSettingsView | null>(null);
  const [activeTab, setActiveTab] = React.useState<SettingsSectionId>("models");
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
  const [longReplyForwardEnabled, setLongReplyForwardEnabled] = React.useState(false);
  const [longReplyForwardThreshold, setLongReplyForwardThreshold] = React.useState("1500");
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
  const [groupChatSearch, setGroupChatSearch] = React.useState<"allowed" | "forbidden">("allowed");
  const [groupMessageRetentionDays, setGroupMessageRetentionDays] = React.useState("30");
  const [groupPolicies, setGroupPolicies] = React.useState<Record<string, GroupAccessOverrideView>>(
    {}
  );
  const [policyGroup, setPolicyGroup] = React.useState<string>(
    () => group || meta?.group || meta?.groups?.[0] || ""
  );

  // Tab 4: Directories, Tracing & Import
  const [backupDir, setBackupDir] = React.useState("");
  const [captureDir, setCaptureDir] = React.useState("");
  const [inventoryPath, setInventoryPath] = React.useState("");
  const [importManifestPath, setImportManifestPath] = React.useState("");
  const [importingManifest, setImportingManifest] = React.useState(false);
  const [tracingEnabled, setTracingEnabled] = React.useState(false);
  const [traceEndpoint, setTraceEndpoint] = React.useState("http://127.0.0.1:16006/v1/traces");

  const modelsValidation = useFormValidation<"model" | "baseUrl" | "apiKey">({
    model: "settings-model-name",
    baseUrl: "settings-model-base-url",
    apiKey: "settings-model-api-key",
  });
  const onebotValidation = useFormValidation<"wsUrl" | "longReplyForwardThreshold">({
    wsUrl: "settings-onebot-ws-url",
    longReplyForwardThreshold: "settings-onebot-forward-threshold",
  });
  const accessValidation = useFormValidation<
    "groupMessageRetentionDays" | "recentGroupMaxMinutes"
  >({
    groupMessageRetentionDays: "settings-access-retention-days",
    recentGroupMaxMinutes: "settings-access-recent-minutes",
  });
  const directoriesValidation = useFormValidation<string>();
  const manifestValidation = useFormValidation<"importManifestPath">({
    importManifestPath: "settings-import-manifest-path",
  });
  const tracingValidation = useFormValidation<"traceEndpoint">({
    traceEndpoint: "settings-trace-endpoint",
  });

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
    setLongReplyForwardEnabled(Boolean(data.onebot.longReplyForwardEnabled));
    setLongReplyForwardThreshold(String(data.onebot.longReplyForwardThreshold ?? 1500));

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
    setClearTinyfish(false);
    setAdminQqCsv((data.webAndAccess.adminIds ?? []).join(", "));
    setDefaultVisibility(data.webAndAccess.channelClearance ?? "private");
    setGroupChatSearch(data.webAndAccess.groupChatSearch ?? "allowed");
    setGroupMessageRetentionDays(String(data.webAndAccess.groupMessageRetentionDays ?? 30));
    setGroupPolicies(data.webAndAccess.groupPolicies ?? {});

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

  React.useEffect(() => {
    if (group) {
      setPolicyGroup(group);
    } else if (meta?.group || meta?.groups?.[0]) {
      setPolicyGroup((prev) => prev || meta.group || meta.groups?.[0] || "");
    }
  }, [group, meta]);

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
    if ("model" in patch) modelsValidation.clearFieldError("model");
    if ("baseUrl" in patch) modelsValidation.clearFieldError("baseUrl");
    if ("apiKeyDraft" in patch || "clearApiKey" in patch) {
      modelsValidation.clearFieldError("apiKey");
    }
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
    modelsValidation.clearAllErrors();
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
    modelsValidation.clearAllErrors();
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
    const errors: FieldErrors<"model" | "baseUrl" | "apiKey"> = {};
    if (!selectedProfile.model.trim()) {
      errors.model = "请填写模型名称";
    }
    if (!selectedProfile.baseUrl.trim()) {
      errors.baseUrl = "请填写接口地址（Base URL）";
    }
    if (
      !selectedProfile.apiKeyDraft.trim() &&
      selectedEndpointChanged &&
      !selectedProfile.clearApiKey
    ) {
      errors.apiKey =
        "接口地址已变更，请先输入新接口的 API Key 再测试（如需保留原密钥，请先点左侧「新增方案」）";
    } else if (!selectedProfile.apiKeyDraft.trim() && selectedProfile.clearApiKey) {
      errors.apiKey = "已标记清除原密钥，请先输入 API Key 再测试";
    }
    if (Object.keys(errors).length > 0) {
      modelsValidation.setValidationErrors(errors);
      return;
    }
    modelsValidation.clearAllErrors();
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

  const handleQuickRestart = async () => {
    if (!canLifecycle || saving) return;
    setSaving(true);
    try {
      await triggerRestartOrStart();
      pushToast({ tone: "success", title: "已触发 Bot 启动/重启" });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "重启 Bot 失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveModels = async (andRestart: boolean) => {
    const selectedInvalid =
      selectedProfile && (!selectedProfile.baseUrl.trim() || !selectedProfile.model.trim())
        ? selectedProfile
        : null;
    const invalidProfile =
      selectedInvalid ?? profiles.find((p) => !p.baseUrl.trim() || !p.model.trim()) ?? null;
    if (invalidProfile) {
      const switchedProfile = invalidProfile.id !== selectedProfile?.id;
      if (switchedProfile) {
        setSelectedProfileId(invalidProfile.id);
        setModelProbe(null);
      }
      const errors: FieldErrors<"model" | "baseUrl" | "apiKey"> = {};
      if (!invalidProfile.model.trim()) {
        errors.model = "请填写模型名称";
      }
      if (!invalidProfile.baseUrl.trim()) {
        errors.baseUrl = "请填写接口地址（Base URL）";
      }
      modelsValidation.setValidationErrors(errors, {
        summary: switchedProfile
          ? `方案「${invalidProfile.name || invalidProfile.id}」缺少必填项，已自动切换至该方案`
          : undefined,
        deferFocus: switchedProfile,
      });
      return;
    }
    modelsValidation.clearAllErrors();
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
      onebotValidation.setValidationErrors({
        wsUrl: "请填写 OneBot WebSocket 地址",
      });
      return;
    }
    onebotValidation.clearFieldError("wsUrl");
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
    const errors: FieldErrors<"wsUrl" | "longReplyForwardThreshold"> = {};
    if (onebotEnabled && !wsUrl.trim()) {
      errors.wsUrl = "启用 OneBot 时必须填写 WebSocket 地址";
    }
    const parsedThreshold = Number.parseInt(longReplyForwardThreshold.trim() || "1500", 10);
    if (!Number.isFinite(parsedThreshold) || parsedThreshold < 400 || parsedThreshold > 4000) {
      errors.longReplyForwardThreshold = "超长回复合并转发阈值需在 400–4000 字之间";
    }
    if (Object.keys(errors).length > 0) {
      onebotValidation.setValidationErrors(errors);
      return;
    }
    onebotValidation.clearAllErrors();
    setSaving(true);
    try {
      const parsedGroups = parseCsvIds(groupsCsv);
      const groups = parsedGroups.length > 0 ? parsedGroups : ["local-default"];
      const updated = await api.settings.updateOneBot({
        enabled: onebotEnabled,
        selfId: onebotEnabled ? botQq.trim() || "0" : "0",
        groups,
        primaryGroup: groups[0],
        groupAliases: parseGroupAliasesText(aliasesText),
        wsUrl: wsUrl.trim() || undefined,
        ...(tokenDraft.trim() ? { token: tokenDraft.trim() } : {}),
        ...(clearToken ? { clearToken: true } : {}),
        webuiUrl: webuiUrl.trim(),
        longReplyForwardEnabled,
        longReplyForwardThreshold: parsedThreshold,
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
    const errors: FieldErrors<"groupMessageRetentionDays" | "recentGroupMaxMinutes"> = {};
    const retentionRaw = groupMessageRetentionDays.trim();
    const retentionDays = retentionRaw === "" ? 30 : Number(retentionRaw);
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
      errors.groupMessageRetentionDays = "群聊历史保留天数需为 1–365 之间的整数";
    }

    const cleanedGroupPolicies: Record<string, GroupAccessOverrideView> = {};
    let invalidPolicyGroupId: string | null = null;
    for (const [gid, policy] of Object.entries(groupPolicies)) {
      if (!gid.trim() || !policy) continue;
      const entry: GroupAccessOverrideView = {};
      if (policy.publicWeb === "allowed" || policy.publicWeb === "forbidden") {
        entry.publicWeb = policy.publicWeb;
      }
      if (policy.channelClearance === "public" || policy.channelClearance === "private") {
        entry.channelClearance = policy.channelClearance;
      }
      if (policy.groupChatSearch === "allowed" || policy.groupChatSearch === "forbidden") {
        entry.groupChatSearch = policy.groupChatSearch;
      }
      if (policy.recentGroupMaxMinutes !== undefined) {
        if (
          !Number.isInteger(policy.recentGroupMaxMinutes) ||
          policy.recentGroupMaxMinutes < 1 ||
          policy.recentGroupMaxMinutes > 1440
        ) {
          if (!invalidPolicyGroupId) {
            invalidPolicyGroupId = gid;
            errors.recentGroupMaxMinutes = `群 ${formatGroupDisplayName(gid, meta?.groupAliases)} 的近期群聊窗口需为 1–1440 之间的整数分钟`;
          }
          continue;
        }
        entry.recentGroupMaxMinutes = policy.recentGroupMaxMinutes;
      }
      if (policy.recentGroupTaintMode === "balanced" || policy.recentGroupTaintMode === "strict") {
        entry.recentGroupTaintMode = policy.recentGroupTaintMode;
      }
      if (Object.keys(entry).length > 0) {
        cleanedGroupPolicies[gid] = entry;
      }
    }

    if (Object.keys(errors).length > 0) {
      const switchedGroup = Boolean(invalidPolicyGroupId && invalidPolicyGroupId !== policyGroup);
      if (invalidPolicyGroupId && switchedGroup) {
        setPolicyGroup(invalidPolicyGroupId);
      }
      accessValidation.setValidationErrors(errors, {
        summary: switchedGroup
          ? `群 ${formatGroupDisplayName(invalidPolicyGroupId!, meta?.groupAliases)} 的策略配置无效，已自动切换至该群`
          : undefined,
        deferFocus: switchedGroup && !errors.groupMessageRetentionDays,
      });
      return;
    }

    accessValidation.clearAllErrors();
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
        groupChatSearch,
        groupMessageRetentionDays: retentionDays,
        groupPolicies: cleanedGroupPolicies,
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

  const updateGroupPolicyField = <K extends keyof GroupAccessOverrideView>(
    gid: string,
    field: K,
    value: GroupAccessOverrideView[K] | "inherit" | undefined
  ) => {
    if (!gid) return;
    setGroupPolicies((prev) => {
      const current = { ...(prev[gid] ?? {}) };
      if (value === undefined || value === "inherit") {
        delete current[field];
      } else {
        current[field] = value;
      }
      const next = { ...prev };
      if (Object.keys(current).length === 0) {
        delete next[gid];
      } else {
        next[gid] = current;
      }
      return next;
    });
  };

  const clearGroupPolicy = (gid: string) => {
    if (!gid) return;
    accessValidation.clearFieldError("recentGroupMaxMinutes");
    setGroupPolicies((prev) => {
      if (!(gid in prev)) return prev;
      const next = { ...prev };
      delete next[gid];
      return next;
    });
  };

  const policyGroupOptions = React.useMemo(() => {
    const list = [...(meta?.groups ?? [])];
    if (policyGroup && !list.includes(policyGroup)) {
      list.unshift(policyGroup);
    }
    return list;
  }, [meta?.groups, policyGroup]);

  const activeGroupPolicy = policyGroup ? (groupPolicies[policyGroup] ?? {}) : {};
  const hasActiveGroupOverrides = Object.keys(activeGroupPolicy).length > 0;
  const overrideGroupIds = Object.keys(groupPolicies).filter(
    (gid) => Object.keys(groupPolicies[gid] ?? {}).length > 0
  );

  const handleSaveDirectories = async () => {
    if (
      !settings?.directories.database ||
      !settings.directories.logDirectory ||
      !settings.directories.stateDirectory
    ) {
      directoriesValidation.setValidationErrors(
        {},
        { summary: "缺少核心工作区目录信息，请先完成工作区初始化或导入 deployment.json" }
      );
      return;
    }
    directoriesValidation.clearAllErrors();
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
      tracingValidation.setValidationErrors({
        traceEndpoint:
          "Phoenix OTLP 端点无效：仅支持本机回环 http://127.0.0.1:<port>/v1/traces 或 http://[::1]:<port>/v1/traces",
      });
      return;
    }
    tracingValidation.clearAllErrors();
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
      manifestValidation.setValidationErrors({
        importManifestPath: "请输入 deployment.json 路径",
      });
      return;
    }
    manifestValidation.clearAllErrors();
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
      {/* 顶部紧凑摘要条 */}
      <div className="rounded-xl border border-default bg-surface px-4 py-3.5 shadow-[var(--shadow-card)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-primary">系统设置与凭证中心</h2>
              {settings ? (
                <Badge variant={settings.managedConfigActive ? "emerald" : "neutral"}>
                  <ShieldCheck className="h-3 w-3" />
                  {settings.managedConfigActive ? "受管加密配置已激活" : "只读外部配置"}
                </Badge>
              ) : null}
              {readonly ? (
                <Badge variant="amber">
                  <Lock className="h-3 w-3" />
                  只读模式
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              <span>工作区：</span>
              <span className="break-all font-mono text-secondary">
                {settings?.workspaceDir || meta?.workspaceDir || "—"}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canLifecycle ? (
              <TactileButton
                type="button"
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() => void handleQuickRestart()}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重启 / 启动 Bot
              </TactileButton>
            ) : null}
          </div>
        </div>

        {readonly ? (
          <div className="mt-3 rounded-lg border border-warn-border bg-warn-bg px-3 py-2 text-xs text-warn-text">
            当前管理台处于只读模式（--readonly），仅可查看配置与测试连通性，无法写入或修改密钥。
          </div>
        ) : (
          <p className="mt-2 text-xs text-muted">
            所有 API Key 与 OneBot Token 均使用当前 Windows 账户 DPAPI 加密存储，密码框留空保存将保持原密钥不变。
          </p>
        )}
      </div>

      {loadError ? (
        <StatusBanner tone="error" className="rounded-xl px-4 py-3">
          {loadError}
        </StatusBanner>
      ) : null}

      {loading && !settings ? (
        <StatusBanner
          tone="loading"
          className="items-center rounded-xl p-6 shadow-[var(--shadow-card)]"
        >
          正在加载受管配置...
        </StatusBanner>
      ) : (
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
          {/* 左侧分组导航（移动端横向折叠标签） */}
          <nav
            aria-label="设置分组"
            className="flex flex-wrap gap-1.5 rounded-xl border border-default bg-surface p-2 shadow-[var(--shadow-card)] lg:w-52 lg:shrink-0 lg:flex-col"
          >
            {SETTINGS_SECTIONS.map((sec) => {
              const Icon = sec.icon;
              const active = activeTab === sec.id;
              return (
                <button
                  key={sec.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setActiveTab(sec.id)}
                  className={cn(
                    "flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors focus-ring",
                    active
                      ? "border-accent-border border-l-[3px] border-l-accent bg-accent-soft text-accent-fg forced-colors:border-[Highlight]"
                      : "border-transparent text-secondary hover:bg-hover hover:text-primary"
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold">{sec.label}</div>
                    <div className="hidden truncate text-[11px] lg:block">
                      {sec.desc}
                    </div>
                  </div>
                </button>
              );
            })}
          </nav>

          {/* 右侧主工作区 */}
          <div className="min-w-0 flex-1 space-y-4">
            {/* 1. 模型路由 */}
            {activeTab === "models" ? (
              <div className="space-y-4">
                <section className="rounded-xl border border-default bg-surface shadow-[var(--shadow-card)]">
                  <header className="flex flex-wrap items-center justify-between gap-2 border-b border-default px-5 py-4">
                    <div>
                      <h3 className="text-[15px] font-semibold text-primary">多模型方案与路由</h3>
                      <p className="text-xs text-muted">
                        配置多个模型方案，并指定群聊主力模型、备用容灾模型与离线 Dream 模型
                      </p>
                    </div>
                    <Badge variant="neutral">全局生效</Badge>
                  </header>

                  <div className="space-y-5 p-5">
                    {/* 角色路由选择器 */}
                    <div className="grid gap-3 rounded-xl border border-default bg-subtle p-4 sm:grid-cols-3">
                      <FormField label="群聊主力模型" labelClassName="text-primary">
                        <Select
                          value={activeProfileId}
                          onValueChange={(v) => {
                            setActiveProfileId(v);
                            if (fallbackProfileId === v) setFallbackProfileId("");
                          }}
                          disabled={readonly}
                        >
                          <SelectTrigger className="h-9 bg-surface text-xs">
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
                      </FormField>

                      <FormField
                        label="备用容灾模型"
                        labelClassName="text-primary"
                        description="主力超时、5xx 或 401/429 时自动切换。"
                      >
                        <Select
                          value={fallbackProfileId || "__none__"}
                          onValueChange={(v) =>
                            setFallbackProfileId(v === "__none__" ? "" : v)
                          }
                          disabled={readonly}
                        >
                          <SelectTrigger className="h-9 bg-surface text-xs">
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
                      </FormField>

                      <FormField label="离线 Dream 模型" labelClassName="text-primary">
                        <Select
                          value={dreamProfileId || "__follow_active__"}
                          onValueChange={(v) =>
                            setDreamProfileId(v === "__follow_active__" ? "" : v)
                          }
                          disabled={readonly}
                        >
                          <SelectTrigger className="h-9 bg-surface text-xs">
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
                      </FormField>
                    </div>

                    {/* 左侧方案列表 + 右侧表单详情卡 */}
                    <div className="grid gap-4 lg:grid-cols-12">
                      <div className="space-y-2.5 lg:col-span-4">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-secondary">
                            模型方案列表（{profiles.length}）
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

                        <div className="space-y-2">
                          {profiles.map((p) => {
                            const selected = p.id === selectedProfile?.id;
                            return (
                              <div
                                key={p.id}
                                className={cn(
                                  "flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 transition-colors",
                                  selected
                                    ? "border-accent-border border-l-[3px] border-l-accent bg-accent-soft forced-colors:border-[Highlight]"
                                    : "border-control-border bg-subtle/50 hover:border-strong hover:bg-hover"
                                )}
                              >
                                <button
                                  type="button"
                                  aria-current={selected ? "true" : undefined}
                                  onClick={() => {
                                    setSelectedProfileId(p.id);
                                    setModelProbe(null);
                                    modelsValidation.clearAllErrors();
                                  }}
                                  className="min-w-0 flex-1 cursor-pointer rounded-md text-left focus-ring"
                                >
                                  <div className="flex items-center gap-1.5 truncate text-xs font-semibold text-primary">
                                    {selected ? (
                                      <Check
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-accent-fg"
                                      />
                                    ) : null}
                                    <span className="truncate">{p.name || p.id}</span>
                                  </div>
                                  <div className="truncate font-mono text-[11px] text-muted">
                                    {p.model || "—"}
                                  </div>
                                  <div className="mt-1.5 flex flex-wrap gap-1">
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
                                    className="cursor-pointer rounded-md p-1.5 text-muted transition-colors hover:bg-danger-bg hover:text-danger-text"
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
                        <div className="space-y-4 rounded-xl border border-default bg-subtle/40 p-4 lg:col-span-8">
                          {/* 厂商预设按钮组 */}
                          <div className="space-y-1.5">
                            <div
                              className="flex flex-wrap items-center gap-1.5"
                              role="group"
                              aria-label="厂商预设填充"
                            >
                              <span className="mr-1 text-xs text-muted">厂商预设填充：</span>
                              {VENDOR_PRESETS.map((preset) => (
                                <ToggleButton
                                  key={preset.id}
                                  pressed={selectedProfile.vendor === preset.id}
                                  variant="button"
                                  size="default"
                                  disabled={readonly}
                                  onClick={() => applyVendorPreset(preset.id)}
                                >
                                  {preset.label}
                                </ToggleButton>
                              ))}
                            </div>
                            <p className="text-[11px] text-muted">
                              预设仅修改当前选中的「{selectedProfile.name || selectedProfile.id}」；如需保留多套接口与密钥，请点左侧「新增方案」。
                            </p>
                          </div>

                          {activePreset?.hint ? (
                            <div className="rounded-lg border border-info-border bg-info-bg px-3 py-2 text-xs leading-relaxed text-info-text">
                              {activePreset.hint}
                            </div>
                          ) : null}

                          {/* 基础字段 */}
                          <div className="grid gap-3 sm:grid-cols-2">
                            <FormField label="方案名称">
                              <Input
                                value={selectedProfile.name}
                                disabled={readonly}
                                onChange={(e) => updateSelectedProfile({ name: e.target.value })}
                                className="bg-surface text-xs"
                              />
                            </FormField>
                            <FormField
                              id={modelsValidation.getFieldId("model")}
                              label="模型名称"
                              required
                              error={modelsValidation.errors.model}
                              announceError={modelsValidation.announceFieldError}
                            >
                              <Input
                                value={selectedProfile.model}
                                disabled={readonly}
                                onChange={(e) => updateSelectedProfile({ model: e.target.value })}
                                placeholder={
                                  activePreset?.modelPlaceholder || "按服务商填写模型 ID"
                                }
                                className="bg-surface font-mono text-xs"
                              />
                            </FormField>
                            <FormField
                              id={modelsValidation.getFieldId("baseUrl")}
                              label="接口地址（Base URL）"
                              required
                              error={modelsValidation.errors.baseUrl}
                              announceError={modelsValidation.announceFieldError}
                              className="sm:col-span-2"
                            >
                              <Input
                                value={selectedProfile.baseUrl}
                                disabled={readonly}
                                onChange={(e) =>
                                  updateSelectedProfile({
                                    baseUrl: e.target.value,
                                    vendor: inferVendorFromBaseUrl(e.target.value),
                                  })
                                }
                                placeholder={
                                  activePreset?.baseUrlPlaceholder ||
                                  "https://your-gateway.example.com/v1"
                                }
                                className="bg-surface font-mono text-xs"
                              />
                            </FormField>

                            <FormField
                              id={modelsValidation.getFieldId("apiKey")}
                              label={
                                <>
                                  <KeyRound className="h-3.5 w-3.5 text-accent-fg" />
                                  API Key
                                </>
                              }
                              error={modelsValidation.errors.apiKey}
                              announceError={modelsValidation.announceFieldError}
                              labelClassName="flex items-center gap-1.5"
                              labelSuffix={
                                selectedProfile.apiKeyConfigured && !selectedProfile.clearApiKey ? (
                                  <div className="flex items-center gap-2">
                                    {selectedProfile.apiKeyDraft.trim() ? (
                                      <Badge variant="cyan">
                                        保存时覆盖（原{" "}
                                        <span className="font-mono">
                                          {selectedProfile.apiKeyMasked || "****"}
                                        </span>
                                        ）
                                      </Badge>
                                    ) : (
                                      <Badge
                                        variant={selectedEndpointChanged ? "amber" : "emerald"}
                                      >
                                        {selectedEndpointChanged
                                          ? `原密钥属 ${persistedHostLabel || "原接口"} · ${selectedProfile.apiKeyMasked || "****"}（换接口请重填）`
                                          : `已配置 · ${selectedProfile.apiKeyMasked || "****"}`}
                                      </Badge>
                                    )}
                                    {!readonly ? (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="xs"
                                        onClick={() =>
                                          updateSelectedProfile({
                                            clearApiKey: true,
                                            apiKeyDraft: "",
                                          })
                                        }
                                        className="text-danger-text hover:bg-danger-bg hover:text-danger-text"
                                      >
                                        清除密钥
                                      </Button>
                                    ) : null}
                                  </div>
                                ) : selectedProfile.clearApiKey ? (
                                  <Badge variant="amber">将在保存时清除原密钥</Badge>
                                ) : (
                                  <Badge variant="neutral">未配置</Badge>
                                )
                              }
                              className="sm:col-span-2"
                            >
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
                                    ? "接口已切换：请输入新接口 API Key（留空保存将沿用原密钥）"
                                    : selectedProfile.apiKeyConfigured
                                      ? "留空保持已保存的 DPAPI 密钥，输入新 Key 将覆盖"
                                      : "sk-..."
                                }
                                autoComplete="off"
                                className="bg-surface font-mono text-xs"
                              />
                            </FormField>
                          </div>

                          {/* 高级设置折叠区 */}
                          <div className="rounded-lg border border-default bg-surface">
                            <button
                              type="button"
                              aria-expanded={showAdvancedModel}
                              aria-controls="settings-advanced-model-panel"
                              onClick={() => setShowAdvancedModel((v) => !v)}
                              className="flex w-full cursor-pointer items-center justify-between rounded-lg px-3.5 py-2.5 text-xs font-medium text-secondary hover:text-primary focus-ring"
                            >
                              <span>
                                高级参数（工具模式、推理强度、最大输出、超时与视觉能力）
                              </span>
                              {showAdvancedModel ? (
                                <ChevronUp aria-hidden="true" className="h-4 w-4 text-muted" />
                              ) : (
                                <ChevronDown aria-hidden="true" className="h-4 w-4 text-muted" />
                              )}
                            </button>
                            {showAdvancedModel ? (
                              <div
                                id="settings-advanced-model-panel"
                                className="grid gap-3 border-t border-default p-3.5 sm:grid-cols-2"
                              >
                                <FormField
                                  label="工具调用模式"
                                  className="space-y-1"
                                  labelClassName="font-normal text-muted"
                                >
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
                                </FormField>
                                <FormField
                                  label="推理强度"
                                  className="space-y-1"
                                  labelClassName="font-normal text-muted"
                                >
                                  <Select
                                    value={selectedProfile.reasoningEffort}
                                    disabled={readonly}
                                    onValueChange={(v) =>
                                      updateSelectedProfile({
                                        reasoningEffort: v as ReasoningEffort,
                                      })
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
                                </FormField>
                                <FormField
                                  label="最大输出 Token 数"
                                  className="space-y-1"
                                  labelClassName="font-normal text-muted"
                                >
                                  <Input
                                    type="number"
                                    min={128}
                                    disabled={readonly}
                                    value={selectedProfile.maxOutputTokens}
                                    onChange={(e) =>
                                      updateSelectedProfile({ maxOutputTokens: e.target.value })
                                    }
                                    placeholder="1800"
                                    className="h-8 font-mono text-xs tabular-nums"
                                  />
                                </FormField>
                                <FormField
                                  label="首包超时（毫秒，流式额外宽限）"
                                  className="space-y-1"
                                  labelClassName="font-normal text-muted"
                                >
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
                                    className="h-8 font-mono text-xs tabular-nums"
                                  />
                                </FormField>
                                <div className="sm:col-span-2">
                                  <label className="flex cursor-pointer items-center gap-2 text-xs text-primary">
                                    <input
                                      type="checkbox"
                                      disabled={readonly}
                                      checked={selectedProfile.vision}
                                      onChange={(e) =>
                                        updateSelectedProfile({ vision: e.target.checked })
                                      }
                                      className="h-4 w-4 accent-accent"
                                    />
                                    启用视觉 / 图片理解能力
                                  </label>
                                </div>
                              </div>
                            ) : null}
                          </div>

                          <FormErrorSummary
                            errorCount={modelsValidation.errorCount}
                            message={modelsValidation.summary}
                          />

                          {/* 测试与保存按钮 */}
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

                          {/* 测试连通性反馈卡 */}
                          {modelProbe ? (
                            <StatusBanner
                              tone={modelProbe.reachable ? "success" : "error"}
                              title={
                                modelProbe.reachable
                                  ? `模型连通正常${modelProbe.latencyMs !== undefined ? `（${modelProbe.latencyMs} ms）` : ""}`
                                  : "模型连通失败"
                              }
                              detail={
                                <>
                                  {modelProbe.message}
                                  {modelProbe.suggestion ? `（${modelProbe.suggestion}）` : ""}
                                </>
                              }
                            />
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </section>
              </div>
            ) : null}

            {/* 2. OneBot 与群聊 */}
            {activeTab === "onebot" ? (
              <section className="rounded-xl border border-default bg-surface shadow-[var(--shadow-card)]">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-default px-5 py-4">
                  <div>
                    <h3 className="text-[15px] font-semibold text-primary">
                      OneBot v11 协议端与群聊配置
                    </h3>
                    <p className="text-xs text-muted">
                      协议中立连接标准 OneBot v11 正向 WebSocket 协议端
                    </p>
                  </div>
                  <Badge variant="neutral">全局生效</Badge>
                </header>

                <div className="space-y-4 p-5">
                  <label className="flex cursor-pointer items-center justify-between rounded-xl border border-control-border bg-subtle px-4 py-3">
                    <div>
                      <div className="text-xs font-semibold text-primary">
                        启用 OneBot v11 协议端
                      </div>
                      <div className="mt-0.5 text-xs text-muted">
                        关闭时仅运行本地知识库与控制台，不连接 QQ 协议端
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      disabled={readonly}
                      checked={onebotEnabled}
                      onChange={(e) => {
                        setOnebotEnabled(e.target.checked);
                        if (!e.target.checked) onebotValidation.clearFieldError("wsUrl");
                      }}
                      className="h-4 w-4 accent-accent"
                    />
                  </label>

                  <div className="grid gap-3.5 sm:grid-cols-2">
                    <FormField label="Bot QQ 号">
                      <Input
                        value={botQq}
                        disabled={readonly}
                        onChange={(e) => setBotQq(e.target.value)}
                        placeholder="123456789"
                        className="font-mono text-xs tabular-nums"
                      />
                    </FormField>
                    <FormField
                      id={onebotValidation.getFieldId("wsUrl")}
                      label="OneBot WebSocket 地址"
                      required={onebotEnabled}
                      error={onebotValidation.errors.wsUrl}
                      announceError={onebotValidation.announceFieldError}
                    >
                      <Input
                        value={wsUrl}
                        disabled={readonly}
                        onChange={(e) => {
                          setWsUrl(e.target.value);
                          setOnebotProbe(null);
                          onebotValidation.clearFieldError("wsUrl");
                        }}
                        placeholder="ws://127.0.0.1:3001"
                        className="font-mono text-xs"
                      />
                    </FormField>
                    <FormField
                      label="OneBot Token"
                      labelSuffix={
                        tokenConfigured && !clearToken ? (
                          <div className="flex items-center gap-2">
                            <Badge variant="emerald">
                              已配置 ·{" "}
                              <span className="font-mono">{tokenMasked || "****"}</span>
                            </Badge>
                            {!readonly ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                  setClearToken(true);
                                  setTokenDraft("");
                                }}
                                className="text-danger-text hover:bg-danger-bg hover:text-danger-text"
                              >
                                清除
                              </Button>
                            ) : null}
                          </div>
                        ) : clearToken ? (
                          <Badge variant="amber">保存后将清除</Badge>
                        ) : null
                      }
                    >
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
                    </FormField>
                    <FormField label="协议端 WebUI 地址（可选）">
                      <Input
                        value={webuiUrl}
                        disabled={readonly}
                        onChange={(e) => setWebuiUrl(e.target.value)}
                        placeholder="http://127.0.0.1:6099/webui"
                        className="font-mono text-xs"
                      />
                    </FormField>
                    <FormField label="监听群号列表（逗号分隔）" className="sm:col-span-2">
                      <Input
                        value={groupsCsv}
                        disabled={readonly}
                        onChange={(e) => setGroupsCsv(e.target.value)}
                        placeholder="100001, 100002"
                        className="font-mono text-xs tabular-nums"
                      />
                    </FormField>
                    <FormField
                      label="群别名编辑器（每行一条：别名=群号）"
                      className="sm:col-span-2"
                    >
                      <Textarea
                        value={aliasesText}
                        disabled={readonly}
                        onChange={(e) => setAliasesText(e.target.value)}
                        placeholder={"新生答疑群=100001\n教务通知群=100002"}
                        className="min-h-[88px] font-mono text-xs"
                      />
                    </FormField>
                    <div className="rounded-md border border-default bg-inset/50 p-3 sm:col-span-2">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-primary">
                          <input
                            type="checkbox"
                            checked={longReplyForwardEnabled}
                            disabled={readonly}
                            onChange={(e) => setLongReplyForwardEnabled(e.target.checked)}
                            className="h-4 w-4 rounded border-default accent-emerald-500"
                          />
                          <span>超长回复自动合并转发（send_group_forward_msg）</span>
                        </label>
                        <FormField
                          id={onebotValidation.getFieldId("longReplyForwardThreshold")}
                          label="触发字数阈值"
                          error={onebotValidation.errors.longReplyForwardThreshold}
                          announceError={onebotValidation.announceFieldError}
                          orientation="horizontal"
                          className="flex-row items-center gap-2 sm:gap-2"
                          labelClassName="shrink-0 font-normal text-secondary"
                        >
                          <Input
                            type="number"
                            min={400}
                            max={4000}
                            step={50}
                            value={longReplyForwardThreshold}
                            disabled={readonly || !longReplyForwardEnabled}
                            onChange={(e) => {
                              setLongReplyForwardThreshold(e.target.value);
                              onebotValidation.clearFieldError("longReplyForwardThreshold");
                            }}
                            className="w-24 font-mono text-xs tabular-nums"
                          />
                          <span className="text-[11px] text-muted">字（400–4000）</span>
                        </FormField>
                      </div>
                      <p className="mt-1.5 text-[11px] text-muted">
                        开启后，当助手单轮回复达到阈值字数（默认 1500 字）时，自动折成 QQ 合并转发卡片防刷屏（单节点上限 3500 字，超长时按整段切分）；若被协议端拒绝，自动降级为普通分片发送。
                      </p>
                    </div>
                  </div>

                  <FormErrorSummary
                    errorCount={onebotValidation.errorCount}
                    message={onebotValidation.summary}
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-default pt-4">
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
                    <StatusBanner
                      tone={onebotProbe.state === "online" ? "success" : "error"}
                      title={
                        onebotProbe.state === "online"
                          ? "OneBot 协议端在线且健康"
                          : `OneBot 协议端状态：${onebotProbe.state}`
                      }
                      detail={
                        onebotProbe.reason ||
                        (onebotProbe.state === "online"
                          ? "协议端握手与状态检查均正常"
                          : "请检查 WebSocket 地址与 Token")
                      }
                    />
                  ) : null}
                </div>
              </section>
            ) : null}

            {/* 3. 联网与权限 */}
            {activeTab === "access" ? (
              <section className="rounded-xl border border-default bg-surface shadow-[var(--shadow-card)]">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-default px-5 py-4">
                  <div>
                    <h3 className="text-[15px] font-semibold text-primary">
                      联网补充搜索与权限策略
                    </h3>
                    <p className="text-xs text-muted">
                      配置公网搜索源优先级与回退、API Key、群聊历史检索与保留策略、管理员白名单与默认密级
                    </p>
                  </div>
                  <Badge variant="neutral">全局生效</Badge>
                </header>

                <div className="space-y-5 p-5">
                  <label className="flex cursor-pointer items-center justify-between rounded-xl border border-control-border bg-subtle px-4 py-3">
                    <div>
                      <div className="text-xs font-semibold text-primary">启用联网补充搜索</div>
                      <div className="mt-0.5 text-xs text-muted">
                        允许按配置的搜索源顺序检索公开信息并自动回退
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      disabled={readonly}
                      checked={webSearchEnabled}
                      onChange={(e) => setWebSearchEnabled(e.target.checked)}
                      className="h-4 w-4 accent-accent"
                    />
                  </label>

                  <div className="rounded-lg border border-info-border bg-info-bg px-3.5 py-2.5 text-xs leading-relaxed text-info-text">
                    按顺序依次尝试已启用源；遇到 429、额度耗尽、鉴权失败、5xx、超时或 0 结果时自动回退下一顺位，单 Key 异常自动轮换同源下一个 Key。
                  </div>

                  {/* 搜索引擎优先级排序卡 */}
                  <div className="space-y-3">
                    {searchProviders.map((sp, idx) => {
                      const spMeta = SEARCH_PROVIDER_META[sp.id];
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
                      const testSearchLabel =
                        testingSearchProvider === sp.id ? "测试中..." : "测试搜索";
                      return (
                        <div
                          key={sp.id}
                          className="space-y-3 rounded-xl border border-default bg-subtle/40 p-4"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2.5">
                              <Badge variant={idx === 0 ? "cyan" : "neutral"}>
                                {idx === 0 ? "#1 主引擎" : `#${idx + 1} 备用回退`}
                              </Badge>
                              <div>
                                <div className="text-xs font-semibold text-primary">
                                  {spMeta.name}
                                </div>
                                <div className="text-[11px] text-muted">{spMeta.capability}</div>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-control-border bg-surface px-2.5 py-1 text-xs text-secondary">
                                <input
                                  type="checkbox"
                                  disabled={readonly}
                                  checked={sp.enabled}
                                  aria-label={formatScopedLabel("启用", spMeta.name)}
                                  onChange={(e) =>
                                    toggleSearchProvider(sp.id, e.target.checked)
                                  }
                                  className="h-3.5 w-3.5 accent-accent"
                                />
                                启用
                              </label>
                              <TactileButton
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={readonly || idx === 0}
                                onClick={() => moveSearchProvider(idx, -1)}
                                aria-label={`上移 ${spMeta.name}`}
                              >
                                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                              </TactileButton>
                              <TactileButton
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={readonly || idx === searchProviders.length - 1}
                                onClick={() => moveSearchProvider(idx, 1)}
                                aria-label={`下移 ${spMeta.name}`}
                              >
                                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                              </TactileButton>
                              <TactileButton
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={testingSearchProvider !== null}
                                aria-label={formatScopedLabel(testSearchLabel, spMeta.name)}
                                onClick={() => void handleTestSearch(sp.id)}
                              >
                                {testingSearchProvider === sp.id ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                                ) : (
                                  <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                                )}
                                {testSearchLabel}
                              </TactileButton>
                            </div>
                          </div>

                          <FormField
                            label={spMeta.keyLabel}
                            labelSuffix={
                              configured && !clearing ? (
                                <div className="flex items-center gap-2">
                                  <Badge variant="emerald">
                                    {keyCount > 1
                                      ? `已配置 · ${keyCount} 个 Key · `
                                      : "已配置 · "}
                                    <span className="font-mono">{hint}</span>
                                  </Badge>
                                  {!readonly ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="xs"
                                      aria-label={formatScopedLabel("清除", spMeta.name)}
                                      onClick={() => {
                                        setClearing(true);
                                        setDraft("");
                                      }}
                                      className="text-danger-text hover:bg-danger-bg hover:text-danger-text"
                                    >
                                      清除
                                    </Button>
                                  ) : null}
                                </div>
                              ) : clearing ? (
                                <Badge variant="amber">保存后将清除</Badge>
                              ) : null
                            }
                          >
                            <Textarea
                              rows={2}
                              value={draft}
                              disabled={readonly}
                              onChange={(e) => {
                                setDraft(e.target.value);
                                setClearing(false);
                              }}
                              placeholder={
                                configured
                                  ? "已配置则留空保持原 Key；可每行输入 1 个 Key"
                                  : spMeta.placeholder
                              }
                              autoComplete="off"
                              spellCheck={false}
                              className="bg-surface font-mono text-xs"
                            />
                          </FormField>

                          {probe ? (
                            <StatusBanner
                              tone={probe.ok ? "success" : "error"}
                              className="px-3 py-2"
                            >
                              {probe.ok
                                ? `可用 · 返回 ${probe.resultCount ?? 0} 条 · ${probe.latencyMs} ms`
                                : `${probe.message || probe.code || "测试失败"}${
                                    probe.httpStatus ? ` (HTTP ${probe.httpStatus})` : ""
                                  }`}
                            </StatusBanner>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>

                  {/* 权限字段 */}
                  <div className="grid gap-3.5 sm:grid-cols-2">
                    <FormField
                      label={
                        <>
                          <Shield className="h-3.5 w-3.5 text-accent-fg" />
                          管理员 QQ 白名单（逗号分隔）
                        </>
                      }
                      labelClassName="flex items-center gap-1.5"
                    >
                      <Input
                        value={adminQqCsv}
                        disabled={readonly}
                        onChange={(e) => setAdminQqCsv(e.target.value)}
                        placeholder="例如：10001, 10002"
                        className="font-mono text-xs tabular-nums"
                      />
                    </FormField>

                    <FormField label="默认资料密级">
                      <Select
                        value={defaultVisibility}
                        disabled={readonly}
                        onValueChange={(v) => setDefaultVisibility(v as "private" | "public")}
                      >
                        <SelectTrigger className="h-9 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="private">仅内部/管理员可见（private）</SelectItem>
                          <SelectItem value="public">群聊公开可引用（public）</SelectItem>
                        </SelectContent>
                      </Select>
                    </FormField>
                  </div>

                  {/* 长期群聊检索 */}
                  <div className="space-y-3.5 rounded-xl border border-default bg-subtle/40 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <History className="h-3.5 w-3.5 text-accent-fg" />
                        <h4 className="text-xs font-semibold text-primary">
                          长期群聊检索（group_chat_search）
                        </h4>
                        <Badge variant={groupChatSearch === "allowed" ? "emerald" : "amber"}>
                          {groupChatSearch === "allowed" ? "默认允许" : "全局禁止"}
                        </Badge>
                      </div>
                      <Badge variant="cyan" className="tabular-nums">
                        保留 {groupMessageRetentionDays.trim() || "30"} 天
                      </Badge>
                    </div>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <FormField
                        label="全局群聊检索开关"
                        description="控制模型是否可按关键词、发言人或时间回查群聊记录，可在下方按群单独覆盖。"
                        descriptionClassName="leading-relaxed"
                      >
                        <Select
                          value={groupChatSearch}
                          disabled={readonly}
                          onValueChange={(v) =>
                            setGroupChatSearch(v as "allowed" | "forbidden")
                          }
                        >
                          <SelectTrigger className="h-9 bg-surface text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="allowed">允许检索（allowed）</SelectItem>
                            <SelectItem value="forbidden">禁止检索（forbidden）</SelectItem>
                          </SelectContent>
                        </Select>
                      </FormField>

                      <FormField
                        id={accessValidation.getFieldId("groupMessageRetentionDays")}
                        label="群聊历史保留天数（天）"
                        error={accessValidation.errors.groupMessageRetentionDays}
                        announceError={accessValidation.announceFieldError}
                        description="1–365 天，默认 30 天；仅作用于群聊历史，个人历史固定 30 天。"
                        descriptionClassName="leading-relaxed"
                      >
                        <Input
                          type="number"
                          min={1}
                          max={365}
                          value={groupMessageRetentionDays}
                          disabled={readonly}
                          onChange={(e) => {
                            setGroupMessageRetentionDays(e.target.value);
                            accessValidation.clearFieldError("groupMessageRetentionDays");
                          }}
                          placeholder="默认 30"
                          className="h-9 bg-surface font-mono text-xs tabular-nums"
                        />
                        <div
                          className="flex flex-wrap items-center gap-1.5 pt-0.5"
                          role="group"
                          aria-label="群聊历史保留天数预设"
                        >
                          {[7, 30, 90, 180, 365].map((days) => {
                            const active = groupMessageRetentionDays.trim() === String(days);
                            return (
                              <ToggleButton
                                key={days}
                                pressed={active}
                                variant="pill"
                                size="xs"
                                disabled={readonly}
                                onClick={() => {
                                  setGroupMessageRetentionDays(String(days));
                                  accessValidation.clearFieldError("groupMessageRetentionDays");
                                }}
                                className="tabular-nums"
                              >
                                {days}天
                              </ToggleButton>
                            );
                          })}
                        </div>
                      </FormField>
                    </div>
                  </div>

                  {/* 按群策略覆盖 */}
                  <div className="space-y-4 rounded-xl border border-default bg-subtle/40 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="text-xs font-semibold text-primary">
                          按群策略覆盖（QQBOT_GROUP_POLICIES）
                        </h4>
                        <Badge variant="cyan">按群生效</Badge>
                      </div>
                      <TactileButton
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={readonly || !policyGroup || !hasActiveGroupOverrides}
                        onClick={() => clearGroupPolicy(policyGroup)}
                      >
                        恢复继承全局
                      </TactileButton>
                    </div>

                    <div className="space-y-3.5">
                      <FormField label="目标群聊">
                        <Select
                          value={policyGroup}
                          disabled={policyGroupOptions.length === 0}
                          onValueChange={(v) => {
                            setPolicyGroup(v);
                            accessValidation.clearFieldError("recentGroupMaxMinutes");
                          }}
                        >
                          <SelectTrigger className="h-9 bg-surface text-xs">
                            <SelectValue placeholder="暂无可选群聊" />
                          </SelectTrigger>
                          <SelectContent>
                            {policyGroupOptions.map((gid) => (
                              <SelectItem key={gid} value={gid}>
                                {formatGroupDisplayName(gid, meta?.groupAliases)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </FormField>

                      <div className="grid gap-3.5 sm:grid-cols-3">
                        <FormField label="联网搜索">
                          <Select
                            value={activeGroupPolicy.publicWeb ?? "inherit"}
                            disabled={readonly || !policyGroup}
                            onValueChange={(v) =>
                              updateGroupPolicyField(
                                policyGroup,
                                "publicWeb",
                                v as "inherit" | "allowed" | "forbidden"
                              )
                            }
                          >
                            <SelectTrigger className="h-9 bg-surface text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="inherit">继承全局</SelectItem>
                              <SelectItem value="allowed">允许（allowed）</SelectItem>
                              <SelectItem value="forbidden">禁止（forbidden）</SelectItem>
                            </SelectContent>
                          </Select>
                        </FormField>

                        <FormField label="群资料密级">
                          <Select
                            value={activeGroupPolicy.channelClearance ?? "inherit"}
                            disabled={readonly || !policyGroup}
                            onValueChange={(v) =>
                              updateGroupPolicyField(
                                policyGroup,
                                "channelClearance",
                                v as "inherit" | "private" | "public"
                              )
                            }
                          >
                            <SelectTrigger className="h-9 bg-surface text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="inherit">继承全局</SelectItem>
                              <SelectItem value="private">群内私有（private）</SelectItem>
                              <SelectItem value="public">公开（public）</SelectItem>
                            </SelectContent>
                          </Select>
                        </FormField>

                        <FormField label="长期群聊检索">
                          <Select
                            value={activeGroupPolicy.groupChatSearch ?? "inherit"}
                            disabled={readonly || !policyGroup}
                            onValueChange={(v) =>
                              updateGroupPolicyField(
                                policyGroup,
                                "groupChatSearch",
                                v as "inherit" | "allowed" | "forbidden"
                              )
                            }
                          >
                            <SelectTrigger className="h-9 bg-surface text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="inherit">继承全局</SelectItem>
                              <SelectItem value="allowed">允许（allowed）</SelectItem>
                              <SelectItem value="forbidden">禁止（forbidden）</SelectItem>
                            </SelectContent>
                          </Select>
                        </FormField>
                      </div>

                      <div className="grid gap-3.5 sm:grid-cols-2">
                        <FormField
                          id={accessValidation.getFieldId("recentGroupMaxMinutes")}
                          label="近期群聊窗口（分钟）"
                          error={accessValidation.errors.recentGroupMaxMinutes}
                          announceError={accessValidation.announceFieldError}
                        >
                          <Input
                            type="number"
                            min={1}
                            max={1440}
                            value={
                              activeGroupPolicy.recentGroupMaxMinutes !== undefined
                                ? String(activeGroupPolicy.recentGroupMaxMinutes)
                                : ""
                            }
                            disabled={readonly || !policyGroup}
                            onChange={(e) => {
                              const raw = e.target.value.trim();
                              updateGroupPolicyField(
                                policyGroup,
                                "recentGroupMaxMinutes",
                                raw === "" ? undefined : Number(raw)
                              );
                              accessValidation.clearFieldError("recentGroupMaxMinutes");
                            }}
                            placeholder="留空继承全局（120）"
                            className="bg-surface font-mono text-xs tabular-nums"
                          />
                        </FormField>

                        <FormField label="近期群聊污染控制">
                          <Select
                            value={activeGroupPolicy.recentGroupTaintMode ?? "inherit"}
                            disabled={readonly || !policyGroup}
                            onValueChange={(v) =>
                              updateGroupPolicyField(
                                policyGroup,
                                "recentGroupTaintMode",
                                v as "inherit" | "balanced" | "strict"
                              )
                            }
                          >
                            <SelectTrigger className="h-9 bg-surface text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="inherit">继承全局</SelectItem>
                              <SelectItem value="balanced">均衡（balanced）</SelectItem>
                              <SelectItem value="strict">严格（strict）</SelectItem>
                            </SelectContent>
                          </Select>
                        </FormField>
                      </div>
                    </div>

                    {overrideGroupIds.length > 0 ? (
                      <div
                        className="flex flex-wrap items-center gap-1.5 border-t border-default pt-3"
                        role="group"
                        aria-label="已配置独立策略的群"
                      >
                        <span className="text-[11px] text-muted">已配置独立策略的群：</span>
                        {overrideGroupIds.map((gid) => {
                          const isCurrent = gid === policyGroup;
                          return (
                            <ToggleButton
                              key={gid}
                              pressed={isCurrent}
                              variant="pill"
                              size="xs"
                              onClick={() => {
                                setPolicyGroup(gid);
                                accessValidation.clearFieldError("recentGroupMaxMinutes");
                              }}
                              className="px-2.5"
                            >
                              {formatGroupDisplayName(gid, meta?.groupAliases)}
                            </ToggleButton>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>

                  <FormErrorSummary
                    errorCount={accessValidation.errorCount}
                    message={accessValidation.summary}
                  />

                  <div className="flex justify-end border-t border-default pt-4">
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
              </section>
            ) : null}

            {/* 4. 群 Bot 偏好 */}
            {activeTab === "group-prefs" ? (
              <GroupPreferencesPanel
                group={group}
                onGroupChange={onGroupChange}
                meta={meta}
                readonly={readonly}
                refreshTick={refreshTick}
              />
            ) : null}

            {/* 5. 目录与观测 */}
            {activeTab === "directories" ? (
              <div className="space-y-4">
                <section className="rounded-xl border border-default bg-surface shadow-[var(--shadow-card)]">
                  <header className="flex flex-wrap items-center justify-between gap-2 border-b border-default px-5 py-4">
                    <div>
                      <h3 className="text-[15px] font-semibold text-primary">工作区与目录路径</h3>
                      <p className="text-xs text-muted">
                        核心工作区路径由受管清单锁定；备份、抓包与服务清单路径可按需调整
                      </p>
                    </div>
                    <Badge variant="neutral">全局生效</Badge>
                  </header>

                  <div className="space-y-4 p-5">
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      {[
                        { label: "工作区目录（只读）", value: settings?.directories.workspaceDir },
                        { label: "数据库文件（只读）", value: settings?.directories.database },
                        { label: "日志目录（只读）", value: settings?.directories.logDirectory },
                        { label: "状态目录（只读）", value: settings?.directories.stateDirectory },
                      ].map((item) => (
                        <div
                          key={item.label}
                          className="rounded-lg border border-default bg-subtle p-3"
                        >
                          <div className="text-[11px] font-medium text-muted">{item.label}</div>
                          <div className="mt-1 break-all font-mono text-xs text-primary">
                            {item.value || "—"}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="grid gap-3.5 sm:grid-cols-2">
                      <FormField label="备份目录（backupDir）">
                        <Input
                          value={backupDir}
                          disabled={readonly}
                          onChange={(e) => setBackupDir(e.target.value)}
                          className="font-mono text-xs"
                        />
                      </FormField>
                      <FormField label="抓包/追踪目录（captureDir）">
                        <Input
                          value={captureDir}
                          disabled={readonly}
                          onChange={(e) => setCaptureDir(e.target.value)}
                          className="font-mono text-xs"
                        />
                      </FormField>
                      <FormField label="服务清单路径（inventoryPath）" className="sm:col-span-2">
                        <Input
                          value={inventoryPath}
                          disabled={readonly}
                          onChange={(e) => setInventoryPath(e.target.value)}
                          className="font-mono text-xs"
                        />
                      </FormField>
                    </div>

                    <FormErrorSummary
                      errorCount={directoriesValidation.errorCount}
                      message={directoriesValidation.summary}
                    />

                    <div className="flex justify-end border-t border-default pt-4">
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

                    <FormField
                      id={manifestValidation.getFieldId("importManifestPath")}
                      label="导入其他 deployment.json"
                      required
                      error={manifestValidation.errors.importManifestPath}
                      announceError={manifestValidation.announceFieldError}
                      labelClassName="font-semibold text-primary"
                      className="space-y-2 rounded-xl border border-default bg-subtle/50 p-3.5"
                    >
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <Input
                          value={importManifestPath}
                          disabled={readonly}
                          onChange={(e) => {
                            setImportManifestPath(e.target.value);
                            manifestValidation.clearFieldError("importManifestPath");
                          }}
                          placeholder="输入另一个 deployment.json 的完整路径"
                          className="flex-1 bg-surface font-mono text-xs"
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
                          导入配置清单
                        </TactileButton>
                      </div>
                    </FormField>
                  </div>
                </section>

                <section className="rounded-xl border border-default bg-surface shadow-[var(--shadow-card)]">
                  <header className="flex flex-wrap items-center justify-between gap-2 border-b border-default px-5 py-4">
                    <div className="flex items-center gap-2.5">
                      <Activity className="h-4 w-4 text-accent-fg" />
                      <div>
                        <h3 className="text-[15px] font-semibold text-primary">
                          Phoenix 轨迹采集与观测
                        </h3>
                        <p className="text-xs text-muted">
                          启用后将自动写入受管配置文件的轨迹采集环境变量
                        </p>
                      </div>
                    </div>
                    <Badge variant={tracingEnabled ? "emerald" : "neutral"}>
                      {tracingEnabled ? "已启用" : "未启用"}
                    </Badge>
                  </header>

                  <div className="space-y-4 p-5">
                    <label className="flex cursor-pointer items-center justify-between rounded-xl border border-control-border bg-subtle px-4 py-3">
                      <div>
                        <div className="text-xs font-semibold text-primary">
                          启用 Phoenix / OpenTelemetry 轨迹采集
                        </div>
                        <div className="mt-0.5 text-xs text-muted">
                          开启后将向本机 Phoenix OTLP 端点上报链路 Span（脱敏后）
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={readonly}
                        checked={tracingEnabled}
                        onChange={(e) => {
                          setTracingEnabled(e.target.checked);
                          if (!e.target.checked) tracingValidation.clearFieldError("traceEndpoint");
                        }}
                        className="h-4 w-4 accent-accent"
                      />
                    </label>

                    <FormField
                      id={tracingValidation.getFieldId("traceEndpoint")}
                      label="Phoenix OTLP 采集端点"
                      required={tracingEnabled}
                      error={tracingValidation.errors.traceEndpoint}
                      announceError={tracingValidation.announceFieldError}
                      description={
                        <>
                          仅支持本机回环{" "}
                          <span className="font-mono">http://127.0.0.1:&lt;port&gt;/v1/traces</span>{" "}
                          或{" "}
                          <span className="font-mono">http://[::1]:&lt;port&gt;/v1/traces</span>
                        </>
                      }
                    >
                      <Input
                        value={traceEndpoint}
                        disabled={readonly}
                        onChange={(e) => {
                          setTraceEndpoint(e.target.value);
                          tracingValidation.clearFieldError("traceEndpoint");
                        }}
                        placeholder="http://127.0.0.1:16006/v1/traces"
                        className="font-mono text-xs"
                      />
                    </FormField>

                    <div className="rounded-lg border border-default bg-subtle p-3">
                      <div className="text-[11px] font-medium text-muted">
                        当前抓包/追踪目录绑定（captureDir）
                      </div>
                      <div className="mt-1 break-all font-mono text-xs text-primary">
                        {captureDir || settings?.directories.captureDir || "—"}
                      </div>
                    </div>

                    <FormErrorSummary
                      errorCount={tracingValidation.errorCount}
                      message={tracingValidation.summary}
                    />

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-default pt-4">
                      <div>
                        {tracingEnabled && phoenixOrigin ? (
                          <TactileButton
                            href={phoenixOrigin}
                            size="sm"
                            variant="outline"
                          >
                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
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
                </section>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
