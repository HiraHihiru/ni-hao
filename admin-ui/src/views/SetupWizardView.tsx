import * as React from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Database,
  FileJson,
  FolderOpen,
  KeyRound,
  Loader2,
  Radio,
  Rocket,
  Shield,
  ShieldCheck,
  Sparkles,
  Wifi,
  XCircle,
} from "lucide-react";
import type {
  MetaData,
  ModelProbeResult,
  ModelToolMode,
  ModelVendor,
  OneBotProbeResult,
  ReasoningEffort,
} from "@/types/api";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  applyVendorPresetFields,
  type CustomModelSnapshot,
  getVendorPreset,
  inferVendorFromBaseUrl,
  parseCsvIds,
  parseGroupAliasesText,
  REASONING_EFFORT_OPTIONS,
  TOOL_MODE_OPTIONS,
  VENDOR_PRESETS,
} from "@/lib/settings-presets";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { StatusBeacon } from "@/components/sasuga/status-beacon";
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
import { useToast } from "@/components/ui/toast";

interface SetupWizardViewProps {
  meta: MetaData | null;
  onComplete: () => Promise<void> | void;
}

type SetupMode = "wizard" | "import";
type WizardStep = 1 | 2 | 3 | 4;

const STEP_LABELS: Array<{ step: WizardStep; title: string; short: string }> = [
  { step: 1, title: "工作区目录", short: "工作区" },
  { step: 2, title: "模型配置", short: "模型" },
  { step: 3, title: "OneBot v11 与群聊", short: "OneBot" },
  { step: 4, title: "确认并完成", short: "完成" },
];

const AUTO_SUBDIRS = [
  { dir: "data/", desc: "SQLite 知识库与消息存储" },
  { dir: "backups/", desc: "数据库自动快照备份" },
  { dir: "logs/", desc: "运行日志与诊断输出" },
  { dir: "state/", desc: "心跳、队列与状态文件" },
  { dir: "secrets/", desc: "Windows DPAPI 加密凭证" },
];

export function SetupWizardView({ meta, onComplete }: SetupWizardViewProps) {
  const { pushToast } = useToast();
  const [mode, setMode] = React.useState<SetupMode>("wizard");
  const [step, setStep] = React.useState<WizardStep>(1);

  // Step 1: Workspace
  const [workspaceDir, setWorkspaceDir] = React.useState<string>(
    meta?.defaultWorkspaceDir || meta?.workspaceDir || ""
  );

  // Import manifest mode
  const [manifestPath, setManifestPath] = React.useState<string>(meta?.manifestPath || "");
  const [importing, setImporting] = React.useState(false);

  // Step 2: Model
  const [vendor, setVendor] = React.useState<ModelVendor>("openai");
  const [profileName, setProfileName] = React.useState("主力模型方案");
  const [baseUrl, setBaseUrl] = React.useState("https://api.openai.com/v1");
  const [model, setModel] = React.useState("gpt-6-luna");
  const [customSnapshot, setCustomSnapshot] = React.useState<CustomModelSnapshot | undefined>(undefined);
  const [apiKey, setApiKey] = React.useState("");
  const [showAdvancedModel, setShowAdvancedModel] = React.useState(false);
  const [toolMode, setToolMode] = React.useState<ModelToolMode>("native");
  const [reasoningEffort, setReasoningEffort] = React.useState<ReasoningEffort>("low");
  const [maxOutputTokens, setMaxOutputTokens] = React.useState("1800");
  const [vision, setVision] = React.useState(true);
  const [testingModel, setTestingModel] = React.useState(false);
  const [modelProbe, setModelProbe] = React.useState<ModelProbeResult | null>(null);

  // Step 3: OneBot v11
  const [onebotEnabled, setOnebotEnabled] = React.useState(false);
  const [botQq, setBotQq] = React.useState("");
  const [groupsCsv, setGroupsCsv] = React.useState("");
  const [aliasesText, setAliasesText] = React.useState("");
  const [wsUrl, setWsUrl] = React.useState("ws://127.0.0.1:3001");
  const [onebotToken, setOnebotToken] = React.useState("");
  const [webuiUrl, setWebuiUrl] = React.useState("http://127.0.0.1:6099/webui");
  const [testingOnebot, setTestingOnebot] = React.useState(false);
  const [onebotProbe, setOnebotProbe] = React.useState<OneBotProbeResult | null>(null);

  // Step 4: Submit
  const [submitting, setSubmitting] = React.useState(false);
  const [submitError, setSubmitError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!workspaceDir && (meta?.defaultWorkspaceDir || meta?.workspaceDir)) {
      setWorkspaceDir(meta?.defaultWorkspaceDir || meta?.workspaceDir || "");
    }
  }, [meta?.defaultWorkspaceDir, meta?.workspaceDir, workspaceDir]);

  const activeVendorPreset = getVendorPreset(vendor);

  const selectVendor = (presetId: ModelVendor) => {
    const next = applyVendorPresetFields({ baseUrl, model, customSnapshot }, presetId);
    if (!next) return;
    setVendor(next.vendor);
    setBaseUrl(next.baseUrl);
    setModel(next.model);
    setCustomSnapshot(next.customSnapshot);
    setToolMode(next.toolMode);
    setReasoningEffort(next.reasoningEffort);
    setVision(next.vision);
    setModelProbe(null);
  };

  const handleTestModel = async () => {
    if (!baseUrl.trim() || !model.trim() || !apiKey.trim()) {
      pushToast({
        tone: "error",
        title: "请先填写 Base URL、模型名称和 API Key",
      });
      return;
    }
    setTestingModel(true);
    setModelProbe(null);
    try {
      const parsedMaxTokens = Number.parseInt(maxOutputTokens, 10);
      const res = await api.settings.testModel({
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey: apiKey.trim(),
        toolMode,
        reasoningEffort,
        ...(Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0
          ? { maxOutputTokens: parsedMaxTokens }
          : {}),
      });
      setModelProbe(res);
    } catch (err) {
      setModelProbe({
        reachable: false,
        message: err instanceof Error ? err.message : "模型连通性探测失败",
      });
    } finally {
      setTestingModel(false);
    }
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
        token: onebotToken.trim() || undefined,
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

  const handleImportManifest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manifestPath.trim()) {
      pushToast({ tone: "error", title: "请输入 deployment.json 文件路径" });
      return;
    }
    setImporting(true);
    try {
      await api.setup.importManifest({ manifestPath: manifestPath.trim() });
      pushToast({
        tone: "success",
        title: "已导入部署清单",
        detail: "正在载入控制台...",
      });
      await onComplete();
    } catch (err) {
      pushToast({
        tone: "error",
        title: "导入 deployment.json 失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setImporting(false);
    }
  };

  const canProceedFromStep = (current: WizardStep): boolean => {
    if (current === 1) return workspaceDir.trim().length > 0;
    if (current === 2) {
      return baseUrl.trim().length > 0 && model.trim().length > 0 && apiKey.trim().length > 0;
    }
    if (current === 3) {
      if (!onebotEnabled) return true;
      return wsUrl.trim().length > 0;
    }
    return true;
  };

  const handleNext = () => {
    if (!canProceedFromStep(step)) {
      pushToast({
        tone: "error",
        title:
          step === 1
            ? "请填写工作区目录"
            : step === 2
              ? "请填写 Base URL、模型名称与 API Key"
              : "请填写 OneBot WebSocket 地址",
      });
      return;
    }
    if (step < 4) setStep((s) => (s + 1) as WizardStep);
  };

  const handleInitialize = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const parsedMaxTokens = Number.parseInt(maxOutputTokens, 10);
      const groups = onebotEnabled ? parseCsvIds(groupsCsv) : [];
      const groupAliases = onebotEnabled ? parseGroupAliasesText(aliasesText) : {};

      await api.setup.initialize({
        workspaceDir: workspaceDir.trim(),
        model: {
          id: "primary",
          label: profileName.trim() || "主力模型方案",
          provider: "openai",
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          apiKey: apiKey.trim(),
          toolMode,
          reasoningEffort,
          ...(Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0
            ? { maxOutputTokens: parsedMaxTokens }
            : {}),
          supportsVision: vision,
        },
        onebot: onebotEnabled
          ? {
              enabled: true,
              selfId: botQq.trim() || "0",
              ...(groups.length > 0 ? { groups } : {}),
              ...(Object.keys(groupAliases).length > 0 ? { groupAliases } : {}),
              wsUrl: wsUrl.trim(),
              ...(onebotToken.trim() ? { token: onebotToken.trim() } : {}),
              ...(webuiUrl.trim() ? { webuiUrl: webuiUrl.trim() } : {}),
            }
          : { enabled: false },
      });

      pushToast({
        tone: "success",
        title: "初始化完成",
        detail: "受管加密配置已保存，正在进入控制台...",
      });
      await onComplete();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "初始化失败";
      setSubmitError(msg);
      pushToast({ tone: "error", title: "初始化失败", detail: msg });
    } finally {
      setSubmitting(false);
    }
  };

  const parsedGroups = parseCsvIds(groupsCsv);

  return (
    <div className="hud-grid-bg min-h-screen bg-[#07090f] px-4 py-6 text-slate-100 sm:py-10">
      <div className="mx-auto max-w-4xl space-y-5">
        {/* Top Header */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-md border border-cyan-400/45 bg-cyan-500/15 text-cyan-300 shadow-[0_0_20px_rgba(34,211,238,0.15)]">
              <Shield className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="font-mono text-base font-bold tracking-wider text-cyan-200">
                  QQBOT // ZERO-CLI 初始化向导
                </h1>
                <Badge variant="cyan">FIRST RUN</Badge>
              </div>
              <p className="text-xs text-slate-400">
                无需命令行或手动改配置文件，4 步完成工作区、模型与 OneBot v11 协议端部署
              </p>
            </div>
          </div>
          <StatusBeacon label="SETUP REQUIRED" tone="warn" icon={Sparkles} />
        </div>

        {/* Mode Toggle: New Wizard vs Import deployment.json */}
        <div className="grid grid-cols-2 gap-2 rounded-md border border-cyan-400/20 bg-[#0d111a]/90 p-1.5">
          <button
            type="button"
            onClick={() => setMode("wizard")}
            className={cn(
              "flex items-center justify-center gap-2 rounded px-3 py-2 text-xs font-medium transition-colors cursor-pointer",
              mode === "wizard"
                ? "border border-cyan-400/40 bg-cyan-500/15 text-cyan-200"
                : "text-slate-400 hover:text-slate-200"
            )}
          >
            <Rocket className="h-3.5 w-3.5" />
            <span>全新引导初始化</span>
          </button>
          <button
            type="button"
            onClick={() => setMode("import")}
            className={cn(
              "flex items-center justify-center gap-2 rounded px-3 py-2 text-xs font-medium transition-colors cursor-pointer",
              mode === "import"
                ? "border border-cyan-400/40 bg-cyan-500/15 text-cyan-200"
                : "text-slate-400 hover:text-slate-200"
            )}
          >
            <FileJson className="h-3.5 w-3.5" />
            <span>导入已有 deployment.json</span>
          </button>
        </div>

        {mode === "import" ? (
          <HudFrame
            tag="IMPORT"
            title="导入已有部署清单 (deployment.json)"
            subtitle="直接复用现有工作区与数据库配置，原外部配置保持只读不覆盖"
            status="neutral"
          >
            <form onSubmit={handleImportManifest} className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-300">
                  deployment.json 本地路径
                </label>
                <Input
                  value={manifestPath}
                  onChange={(e) => setManifestPath(e.target.value)}
                  placeholder="例如：C:\Users\you\qqbot-workspace\deployment.json"
                  className="font-mono text-xs"
                />
                <p className="text-[11px] text-slate-400">
                  导入后将自动关联该清单中的数据库、日志目录与工作区配置。
                </p>
              </div>
              <div className="flex justify-end">
                <TactileButton type="submit" disabled={importing}>
                  {importing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FileJson className="h-3.5 w-3.5" />
                  )}
                  {importing ? "正在导入..." : "导入并进入控制台"}
                </TactileButton>
              </div>
            </form>
          </HudFrame>
        ) : (
          <>
            {/* 4-Step Progress Indicator */}
            <div className="grid grid-cols-4 gap-2">
              {STEP_LABELS.map((item) => {
                const active = step === item.step;
                const done = step > item.step;
                return (
                  <button
                    key={item.step}
                    type="button"
                    onClick={() => {
                      if (item.step < step) setStep(item.step);
                    }}
                    disabled={item.step > step}
                    className={cn(
                      "flex items-center gap-2 rounded-md border px-3 py-2.5 text-left transition-colors",
                      active
                        ? "border-cyan-400/50 bg-cyan-500/15 text-cyan-100"
                        : done
                          ? "border-emerald-400/35 bg-emerald-500/10 text-emerald-200 cursor-pointer hover:bg-emerald-500/15"
                          : "border-cyan-400/15 bg-[#0d111a]/70 text-slate-500 cursor-not-allowed"
                    )}
                  >
                    <span
                      className={cn(
                        "flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-bold",
                        active
                          ? "bg-cyan-400 text-slate-950"
                          : done
                            ? "bg-emerald-400 text-slate-950"
                            : "bg-slate-800 text-slate-400"
                      )}
                    >
                      {done ? "✓" : item.step}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold sm:hidden">{item.short}</div>
                      <div className="hidden truncate text-xs font-semibold sm:block">
                        {item.title}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Step 1: Workspace */}
            {step === 1 && (
              <HudFrame
                tag="STEP 1 / 4"
                title="工作区目录"
                subtitle="自动创建全部运行所需目录，无需手动建文件夹"
                status="neutral"
                rightSlot={<FolderOpen className="h-4 w-4 text-cyan-400" />}
              >
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-slate-200">
                      工作区根目录路径
                    </label>
                    <Input
                      value={workspaceDir}
                      onChange={(e) => setWorkspaceDir(e.target.value)}
                      placeholder="例如：C:\Users\yourname\.qqbot-workspace"
                      className="font-mono text-xs"
                    />
                    <p className="text-[11px] text-slate-400">
                      默认已为您预选本地工作区路径，可直接下一步或修改为自定义盘符目录。
                    </p>
                  </div>

                  <div className="rounded-md border border-cyan-400/15 bg-[#07090f] p-3">
                    <div className="mb-2 font-mono text-[11px] uppercase tracking-wider text-cyan-300">
                      初始化时将自动创建以下子目录
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                      {AUTO_SUBDIRS.map((item) => (
                        <div
                          key={item.dir}
                          className="flex items-start gap-2 rounded border border-cyan-400/10 bg-[#0d111a] px-2.5 py-2"
                        >
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          <div className="min-w-0">
                            <div className="font-mono text-xs font-semibold text-slate-100">
                              {item.dir}
                            </div>
                            <div className="text-[11px] text-slate-400">{item.desc}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </HudFrame>
            )}

            {/* Step 2: Model Config */}
            {step === 2 && (
              <HudFrame
                tag="STEP 2 / 4"
                title="模型配置"
                subtitle="选择官方预设或接入第三方/中转兼容接口（不限 OpenAI 模型），密钥将通过系统加密存储"
                status="neutral"
                rightSlot={<Cpu className="h-4 w-4 text-cyan-400" />}
              >
                <div className="space-y-4">
                  <div className="grid gap-2.5 sm:grid-cols-3">
                    {VENDOR_PRESETS.map((preset) => {
                      const selected = vendor === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => selectVendor(preset.id)}
                          className={cn(
                            "rounded-md border p-3 text-left transition-colors cursor-pointer",
                            selected
                              ? "border-cyan-400/60 bg-cyan-500/15 shadow-[0_0_16px_rgba(34,211,238,0.12)]"
                              : "border-cyan-400/15 bg-[#07090f] hover:border-cyan-400/35"
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-slate-100">
                              {preset.label}
                            </span>
                            {selected ? <Badge variant="cyan">已选</Badge> : null}
                          </div>
                          <p className="mt-1 text-[11px] text-slate-400">{preset.subtitle}</p>
                        </button>
                      );
                    })}
                  </div>

                  {activeVendorPreset?.hint ? (
                    <div className="rounded border border-cyan-400/20 bg-cyan-500/8 px-3 py-2 text-[11px] leading-relaxed text-slate-300">
                      {activeVendorPreset.hint}
                    </div>
                  ) : null}

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="block text-xs font-medium text-slate-300">方案名称</label>
                      <Input
                        value={profileName}
                        onChange={(e) => setProfileName(e.target.value)}
                        placeholder="主力模型方案"
                        className="text-xs"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="block text-xs font-medium text-slate-300">模型名称</label>
                      <Input
                        value={model}
                        onChange={(e) => {
                          setModel(e.target.value);
                          setModelProbe(null);
                        }}
                        placeholder={activeVendorPreset?.modelPlaceholder}
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1.5 sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-300">
                        API Base URL
                      </label>
                      <Input
                        value={baseUrl}
                        onChange={(e) => {
                          setBaseUrl(e.target.value);
                          setVendor(inferVendorFromBaseUrl(e.target.value));
                          setModelProbe(null);
                        }}
                        placeholder={activeVendorPreset?.baseUrlPlaceholder}
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1.5 sm:col-span-2">
                      <label className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                        <KeyRound className="h-3.5 w-3.5 text-cyan-400" />
                        API Key
                      </label>
                      <Input
                        type="password"
                        value={apiKey}
                        onChange={(e) => {
                          setApiKey(e.target.value);
                          setModelProbe(null);
                        }}
                        placeholder="sk-..."
                        autoComplete="off"
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>

                  {/* Expandable Advanced Parameters */}
                  <div className="rounded-md border border-cyan-400/15 bg-[#07090f]">
                    <button
                      type="button"
                      onClick={() => setShowAdvancedModel((v) => !v)}
                      className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-slate-300 hover:text-cyan-200 cursor-pointer"
                    >
                      <span>进阶模型参数（工具模式、推理强度、输出上限、视觉支持）</span>
                      {showAdvancedModel ? (
                        <ChevronUp className="h-4 w-4 text-cyan-400" />
                      ) : (
                        <ChevronDown className="h-4 w-4 text-cyan-400" />
                      )}
                    </button>
                    {showAdvancedModel ? (
                      <div className="grid gap-3 border-t border-cyan-400/15 p-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <label className="block text-[11px] text-slate-400">
                            工具调用模式 (toolMode)
                          </label>
                          <Select
                            value={toolMode}
                            onValueChange={(v) => setToolMode(v as ModelToolMode)}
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

                        <div className="space-y-1.5">
                          <label className="block text-[11px] text-slate-400">
                            推理强度 (reasoningEffort)
                          </label>
                          <Select
                            value={reasoningEffort}
                            onValueChange={(v) => setReasoningEffort(v as ReasoningEffort)}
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

                        <div className="space-y-1.5">
                          <label className="block text-[11px] text-slate-400">
                            最大输出 Token (maxOutputTokens)
                          </label>
                          <Input
                            type="number"
                            min={128}
                            max={65536}
                            value={maxOutputTokens}
                            onChange={(e) => setMaxOutputTokens(e.target.value)}
                            className="h-8 font-mono text-xs"
                          />
                        </div>

                        <div className="flex items-end pb-1">
                          <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={vision}
                              onChange={(e) => setVision(e.target.checked)}
                              className="h-4 w-4 rounded border-cyan-400/40 bg-[#07090f] accent-cyan-400"
                            />
                            启用图片/多模态识别 (vision)
                          </label>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* Inline Connectivity Test */}
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-cyan-400/15 bg-[#131926]/60 px-3 py-2.5">
                    <div className="text-xs text-slate-300">
                      建议在保存前测试一次模型连通性，确认 Key 与 Base URL 有效。
                    </div>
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
                      {testingModel ? "正在测试..." : "测试连通性"}
                    </TactileButton>
                  </div>

                  {modelProbe ? (
                    <div
                      className={cn(
                        "flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-xs",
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
                      <div className="min-w-0 space-y-0.5">
                        <div className="font-semibold">
                          {modelProbe.reachable
                            ? `模型连接成功${modelProbe.latencyMs !== undefined ? ` · 延迟 ${modelProbe.latencyMs} ms` : ""}`
                            : "模型连接失败"}
                        </div>
                        <div className="text-[11px] opacity-90">
                          {modelProbe.message}
                          {modelProbe.suggestion ? `（${modelProbe.suggestion}）` : ""}
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              </HudFrame>
            )}

            {/* Step 3: OneBot v11 & Groups */}
            {step === 3 && (
              <HudFrame
                tag="STEP 3 / 4"
                title="OneBot v11 与群聊"
                subtitle="选择先体验本地知识库，或直接连接标准 OneBot v11 协议端"
                status="neutral"
                rightSlot={<Radio className="h-4 w-4 text-cyan-400" />}
              >
                <div className="space-y-4">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <button
                      type="button"
                      onClick={() => setOnebotEnabled(false)}
                      className={cn(
                        "rounded-md border p-3.5 text-left transition-colors cursor-pointer",
                        !onebotEnabled
                          ? "border-cyan-400/60 bg-cyan-500/15 shadow-[0_0_16px_rgba(34,211,238,0.12)]"
                          : "border-cyan-400/15 bg-[#07090f] hover:border-cyan-400/35"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                          <Database className="h-4 w-4 text-cyan-300" />
                          暂不接入 QQ，先用本地知识库
                        </span>
                        {!onebotEnabled ? <Badge variant="cyan">已选</Badge> : null}
                      </div>
                      <p className="mt-1.5 text-[11px] text-slate-400">
                        零额外配置，立即进入控制台使用知识库检索、导入文档与 Dream 审核。
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => setOnebotEnabled(true)}
                      className={cn(
                        "rounded-md border p-3.5 text-left transition-colors cursor-pointer",
                        onebotEnabled
                          ? "border-cyan-400/60 bg-cyan-500/15 shadow-[0_0_16px_rgba(34,211,238,0.12)]"
                          : "border-cyan-400/15 bg-[#07090f] hover:border-cyan-400/35"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                          <Bot className="h-4 w-4 text-emerald-300" />
                          连接标准 OneBot v11 协议端
                        </span>
                        {onebotEnabled ? <Badge variant="emerald">已选</Badge> : null}
                      </div>
                      <p className="mt-1.5 text-[11px] text-slate-400">
                        填写 OneBot v11 WebSocket 地址、Token 与监听群号，支持在线测试连通性。
                      </p>
                    </button>
                  </div>

                  {onebotEnabled ? (
                    <div className="space-y-3 rounded-md border border-cyan-400/15 bg-[#07090f] p-3.5">
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <label className="block text-xs font-medium text-slate-300">
                            Bot QQ 号
                          </label>
                          <Input
                            value={botQq}
                            onChange={(e) => setBotQq(e.target.value)}
                            placeholder="例如：123456789"
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <label className="block text-xs font-medium text-slate-300">
                            OneBot WebSocket 地址
                          </label>
                          <Input
                            value={wsUrl}
                            onChange={(e) => {
                              setWsUrl(e.target.value);
                              setOnebotProbe(null);
                            }}
                            placeholder="ws://127.0.0.1:3001"
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <label className="block text-xs font-medium text-slate-300">
                            OneBot Token（可选）
                          </label>
                          <Input
                            type="password"
                            value={onebotToken}
                            onChange={(e) => {
                              setOnebotToken(e.target.value);
                              setOnebotProbe(null);
                            }}
                            placeholder="留空表示无鉴权 Token"
                            autoComplete="off"
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <label className="block text-xs font-medium text-slate-300">
                            协议端 WebUI 地址（可选）
                          </label>
                          <Input
                            value={webuiUrl}
                            onChange={(e) => setWebuiUrl(e.target.value)}
                            placeholder="http://127.0.0.1:6099/webui"
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1.5 sm:col-span-2">
                          <label className="block text-xs font-medium text-slate-300">
                            监听群号（逗号分隔）
                          </label>
                          <Input
                            value={groupsCsv}
                            onChange={(e) => setGroupsCsv(e.target.value)}
                            placeholder="例如：100001, 100002"
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1.5 sm:col-span-2">
                          <label className="block text-xs font-medium text-slate-300">
                            群别名（可选，每行一条：别名=群号）
                          </label>
                          <Textarea
                            value={aliasesText}
                            onChange={(e) => setAliasesText(e.target.value)}
                            placeholder={"新生答疑群=100001\n教务通知群=100002"}
                            className="min-h-[68px] font-mono text-xs"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-cyan-400/12 pt-3">
                        <span className="text-[11px] text-slate-400">
                          可立即探测 OneBot WebSocket 握手与登录态。
                        </span>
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
                          {testingOnebot ? "测试中..." : "测试 OneBot"}
                        </TactileButton>
                      </div>

                      {onebotProbe ? (
                        <div
                          className={cn(
                            "flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-xs",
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
                          <div className="min-w-0 space-y-0.5">
                            <div className="font-semibold">
                              {onebotProbe.state === "online"
                                ? "OneBot 协议端在线且健康"
                                : `OneBot 探测状态：${onebotProbe.state}`}
                            </div>
                            <div className="text-[11px] opacity-90">
                              {onebotProbe.reason ||
                                (onebotProbe.state === "online"
                                  ? "协议端握手及 get_status 均正常"
                                  : "请检查 WebSocket 地址与 Token")}
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </HudFrame>
            )}

            {/* Step 4: Summary & Finish */}
            {step === 4 && (
              <HudFrame
                tag="STEP 4 / 4"
                title="确认并完成初始化"
                subtitle="核对以下配置摘要，保存后将自动写入受管配置并进入控制台"
                status="online"
                rightSlot={<ShieldCheck className="h-4 w-4 text-emerald-400" />}
              >
                <div className="space-y-4">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-md border border-cyan-400/15 bg-[#07090f] p-3">
                      <div className="font-mono text-[10px] uppercase text-cyan-300">工作区目录</div>
                      <div className="mt-1 break-all font-mono text-xs text-slate-100">
                        {workspaceDir.trim()}
                      </div>
                      <div className="mt-1 text-[11px] text-slate-400">
                        自动初始化 data / backups / logs / state / secrets
                      </div>
                    </div>

                    <div className="rounded-md border border-cyan-400/15 bg-[#07090f] p-3">
                      <div className="font-mono text-[10px] uppercase text-cyan-300">模型方案</div>
                      <div className="mt-1 text-xs font-semibold text-slate-100">
                        {profileName.trim() || "主力模型方案"} ·{" "}
                        <span className="font-mono text-cyan-200">{model.trim()}</span>
                      </div>
                      <div className="mt-1 truncate font-mono text-[11px] text-slate-400">
                        {baseUrl.trim()}
                      </div>
                    </div>

                    <div className="rounded-md border border-cyan-400/15 bg-[#07090f] p-3 sm:col-span-2">
                      <div className="font-mono text-[10px] uppercase text-cyan-300">
                        OneBot v11 协议端
                      </div>
                      {onebotEnabled ? (
                        <div className="mt-1 space-y-1 text-xs text-slate-200">
                          <div>
                            已启用 · WS: <span className="font-mono text-cyan-200">{wsUrl}</span>
                            {botQq ? ` · Bot QQ: ${botQq}` : ""}
                          </div>
                          <div className="text-[11px] text-slate-400">
                            监听群号：
                            {parsedGroups.length > 0 ? parsedGroups.join(", ") : "暂未指定（可稍后在设置中添加）"}
                          </div>
                        </div>
                      ) : (
                        <div className="mt-1 text-xs text-slate-200">
                          暂不接入 QQ（本地知识库模式，可随时在设置中开启 OneBot v11）
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5 rounded-md border border-emerald-400/30 bg-emerald-500/8 p-3 text-xs text-emerald-200">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                    <div>
                      <div className="font-semibold">Windows DPAPI 加密保护</div>
                      <div className="mt-0.5 text-[11px] text-emerald-200/80">
                        您的 API Key 与 OneBot Token 将使用当前系统用户凭据（DPAPI）加密保存于 secrets/ 目录，不会以明文形式写入配置或返回给前端。
                      </div>
                    </div>
                  </div>

                  {submitError ? (
                    <div className="rounded-md border border-rose-500/45 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                      {submitError}
                    </div>
                  ) : null}
                </div>
              </HudFrame>
            )}

            {/* Wizard Navigation Footer */}
            <div className="flex items-center justify-between">
              <TactileButton
                type="button"
                variant="outline"
                size="sm"
                disabled={step === 1 || submitting}
                onClick={() => setStep((s) => Math.max(1, s - 1) as WizardStep)}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                上一步
              </TactileButton>

              {step < 4 ? (
                <TactileButton type="button" size="sm" onClick={handleNext}>
                  下一步
                  <ArrowRight className="h-3.5 w-3.5" />
                </TactileButton>
              ) : (
                <TactileButton
                  type="button"
                  variant="emerald"
                  size="sm"
                  disabled={submitting}
                  onClick={() => void handleInitialize()}
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Rocket className="h-3.5 w-3.5" />
                  )}
                  {submitting ? "正在初始化..." : "保存并进入控制台"}
                </TactileButton>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
