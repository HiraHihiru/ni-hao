import * as React from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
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
  ShieldCheck,
  Sparkles,
  Wifi,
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
import { type FieldErrors, useFormValidation } from "@/lib/form-validation";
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
import { FormErrorSummary } from "@/components/ui/form-error-summary";
import { FormField } from "@/components/ui/form-field";
import { StatusBeacon } from "@/components/sasuga/status-beacon";
import { Badge } from "@/components/ui/badge";
import { BrandMark } from "@/components/ui/brand-mark";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { StatusBanner } from "@/components/ui/status-banner";
import { SegmentedControl } from "@/components/ui/toggle-button";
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

  const importValidation = useFormValidation<"manifestPath">({
    manifestPath: "wizard-manifest-path",
  });
  const wizardValidation = useFormValidation<
    "workspaceDir" | "model" | "baseUrl" | "apiKey" | "wsUrl"
  >({
    workspaceDir: "wizard-workspace-dir",
    model: "wizard-model-name",
    baseUrl: "wizard-base-url",
    apiKey: "wizard-api-key",
    wsUrl: "wizard-onebot-ws-url",
  });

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
    if (next.baseUrl.trim()) wizardValidation.clearFieldError("baseUrl");
    if (next.model.trim()) wizardValidation.clearFieldError("model");
  };

  const validateStep2Fields = (): boolean => {
    const errors: FieldErrors<"workspaceDir" | "model" | "baseUrl" | "apiKey" | "wsUrl"> = {};
    if (!model.trim()) errors.model = "请填写模型名称";
    if (!baseUrl.trim()) errors.baseUrl = "请填写 API Base URL";
    if (!apiKey.trim()) errors.apiKey = "请填写 API Key";
    if (Object.keys(errors).length > 0) {
      wizardValidation.setValidationErrors(errors);
      return false;
    }
    wizardValidation.clearAllErrors();
    return true;
  };

  const handleTestModel = async () => {
    if (!validateStep2Fields()) {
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
      wizardValidation.setValidationErrors({
        wsUrl: "请填写 OneBot WebSocket 地址",
      });
      return;
    }
    wizardValidation.clearFieldError("wsUrl");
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
      importValidation.setValidationErrors({
        manifestPath: "请输入 deployment.json 文件路径",
      });
      return;
    }
    importValidation.clearAllErrors();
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

  const handleNext = () => {
    if (step === 1) {
      if (!workspaceDir.trim()) {
        wizardValidation.setValidationErrors({
          workspaceDir: "请填写工作区根目录路径",
        });
        return;
      }
      wizardValidation.clearAllErrors();
    } else if (step === 2) {
      if (!validateStep2Fields()) {
        return;
      }
    } else if (step === 3) {
      if (onebotEnabled && !wsUrl.trim()) {
        wizardValidation.setValidationErrors({
          wsUrl: "请填写 OneBot WebSocket 地址",
        });
        return;
      }
      wizardValidation.clearAllErrors();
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
    <main className="min-h-screen bg-canvas px-4 py-8 text-primary sm:py-12">
      <div className="mx-auto max-w-4xl space-y-6">
        {/* Top Header */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3.5">
            <BrandMark size="lg" />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-semibold text-primary">QQBot 初始化向导</h1>
                <Badge variant="cyan">首次配置</Badge>
              </div>
              <p className="mt-0.5 text-xs text-secondary">
                无需命令行或手动改配置文件，4 步完成工作区、模型与 OneBot v11 协议端部署
              </p>
            </div>
          </div>
          <StatusBeacon label="待初始化" tone="warn" icon={Sparkles} />
        </div>

        {/* Mode Toggle: New Wizard vs Import deployment.json */}
        <SegmentedControl
          aria-label="初始化方式"
          surface="card"
          className="w-full grid-cols-2 sm:w-auto"
          value={mode}
          onValueChange={(nextMode) => {
            setMode(nextMode);
            importValidation.clearAllErrors();
            wizardValidation.clearAllErrors();
          }}
          options={[
            {
              value: "wizard",
              label: "全新引导配置",
              icon: <Rocket aria-hidden="true" className="h-3.5 w-3.5" />,
            },
            {
              value: "import",
              label: "导入已有 deployment.json",
              icon: <FileJson aria-hidden="true" className="h-3.5 w-3.5" />,
            },
          ]}
        />

        {mode === "import" ? (
          <HudFrame
            title="导入已有部署清单 (deployment.json)"
            subtitle="直接复用现有工作区与数据库配置，原外部配置保持只读不覆盖"
            status="neutral"
          >
            <form onSubmit={handleImportManifest} noValidate className="space-y-4">
              <FormField
                id={importValidation.getFieldId("manifestPath")}
                label="deployment.json 本地路径"
                required
                error={importValidation.errors.manifestPath}
                announceError={importValidation.announceFieldError}
                description="导入后将自动关联该清单中的数据库、日志目录与工作区配置。"
                descriptionClassName="text-xs text-muted"
              >
                <Input
                  value={manifestPath}
                  onChange={(e) => {
                    setManifestPath(e.target.value);
                    importValidation.clearFieldError("manifestPath");
                  }}
                  placeholder="例如：C:\Users\you\qqbot-workspace\deployment.json"
                  className="font-mono text-xs"
                />
              </FormField>
              <FormErrorSummary
                errorCount={importValidation.errorCount}
                message={importValidation.summary}
              />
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
            {/* 4-Step Horizontal Progress Bar */}
            <nav
              aria-label="初始化步骤"
              className="rounded-xl border border-default bg-surface px-4 py-3.5 shadow-[var(--shadow-card)]"
            >
              <ol className="flex items-center justify-between gap-2">
                {STEP_LABELS.map((item, idx) => {
                  const active = step === item.step;
                  const done = step > item.step;
                  const isLast = idx === STEP_LABELS.length - 1;
                  return (
                    <li
                      key={item.step}
                      className={cn("flex min-w-0 items-center gap-2", !isLast && "flex-1")}
                    >
                      <button
                        type="button"
                        aria-current={active ? "step" : undefined}
                        onClick={() => {
                          if (item.step < step) {
                            wizardValidation.clearAllErrors();
                            setStep(item.step);
                          }
                        }}
                        disabled={item.step > step}
                        className={cn(
                          "flex min-w-0 items-center gap-2.5 rounded-lg border px-2 py-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
                          active
                            ? "border-accent-border bg-accent-soft/60 forced-colors:border-[Highlight]"
                            : "border-transparent",
                          done && "cursor-pointer hover:bg-hover",
                          item.step > step && "cursor-not-allowed opacity-60"
                        )}
                      >
                        <span
                          className={cn(
                            "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold transition-colors",
                            active
                              ? "bg-accent text-white"
                              : done
                                ? "bg-success-bg text-success-text border border-success-border"
                                : "bg-subtle text-muted border border-default"
                          )}
                        >
                          {done ? <Check aria-hidden="true" className="h-3.5 w-3.5" /> : item.step}
                        </span>
                        <span
                          className={cn(
                            "truncate text-xs font-medium sm:hidden",
                            active ? "text-primary font-semibold" : done ? "text-success-text" : "text-muted"
                          )}
                        >
                          {item.short}
                        </span>
                        <span
                          className={cn(
                            "hidden truncate text-xs font-medium sm:inline",
                            active ? "text-primary font-semibold" : done ? "text-success-text" : "text-muted"
                          )}
                        >
                          {item.step}. {item.title}
                        </span>
                      </button>
                      {!isLast ? (
                        <div
                          aria-hidden="true"
                          className={cn(
                            "h-px flex-1 transition-colors",
                            step > item.step ? "bg-success-dot" : "bg-default"
                          )}
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </nav>

            {/* Step 1: Workspace */}
            {step === 1 && (
              <HudFrame
                tag="步骤 1 / 4"
                title="工作区目录"
                subtitle="自动创建全部运行所需目录，无需手动建文件夹"
                status="neutral"
                rightSlot={<FolderOpen className="h-4 w-4 text-accent-fg" />}
              >
                <div className="space-y-4">
                  <FormField
                    id={wizardValidation.getFieldId("workspaceDir")}
                    label="工作区根目录路径"
                    required
                    error={wizardValidation.errors.workspaceDir}
                    announceError={wizardValidation.announceFieldError}
                    description="默认已为您预选本地工作区路径，可直接下一步或修改为自定义盘符目录。"
                    descriptionClassName="text-xs text-muted"
                  >
                    <Input
                      value={workspaceDir}
                      onChange={(e) => {
                        setWorkspaceDir(e.target.value);
                        wizardValidation.clearFieldError("workspaceDir");
                      }}
                      placeholder="例如：C:\Users\yourname\.qqbot-workspace"
                      className="font-mono text-xs"
                    />
                  </FormField>

                  <div className="rounded-lg border border-default bg-subtle p-3.5">
                    <div className="mb-2.5 text-xs font-medium text-secondary">
                      初始化时将自动创建以下子目录
                    </div>
                    <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                      {AUTO_SUBDIRS.map((item) => (
                        <div
                          key={item.dir}
                          className="flex items-start gap-2 rounded-lg border border-default bg-surface px-3 py-2"
                        >
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success-dot" />
                          <div className="min-w-0">
                            <div className="font-mono text-xs font-semibold text-primary">
                              {item.dir}
                            </div>
                            <div className="text-[11px] text-muted">{item.desc}</div>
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
                tag="步骤 2 / 4"
                title="模型配置"
                subtitle="选择官方预设或接入第三方/中转兼容接口（不限 OpenAI 模型），密钥将通过系统加密存储"
                status="neutral"
                rightSlot={<Cpu className="h-4 w-4 text-accent-fg" />}
              >
                <div className="space-y-4">
                  <div className="grid gap-3 sm:grid-cols-3" role="group" aria-label="模型厂商预设">
                    {VENDOR_PRESETS.map((preset) => {
                      const selected = vendor === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => selectVendor(preset.id)}
                          className={cn(
                            "rounded-xl border p-3.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
                            selected
                              ? "border-accent border-l-[3px] border-l-accent bg-accent-soft forced-colors:border-[Highlight]"
                              : "border-default bg-subtle hover:border-strong hover:bg-hover"
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-primary">
                              {preset.label}
                            </span>
                            {selected ? (
                              <Badge variant="cyan" className="gap-1">
                                <Check aria-hidden="true" className="h-3 w-3" />
                                已选
                              </Badge>
                            ) : null}
                          </div>
                          <p className="mt-1 text-[11px] text-muted">{preset.subtitle}</p>
                        </button>
                      );
                    })}
                  </div>

                  {activeVendorPreset?.hint ? (
                    <div className="rounded-lg border border-info-border bg-info-bg px-3.5 py-2.5 text-xs leading-relaxed text-info-text">
                      {activeVendorPreset.hint}
                    </div>
                  ) : null}

                  <div className="grid gap-3.5 sm:grid-cols-2">
                    <FormField label="方案名称">
                      <Input
                        value={profileName}
                        onChange={(e) => setProfileName(e.target.value)}
                        placeholder="主力模型方案"
                        className="text-xs"
                      />
                    </FormField>
                    <FormField
                      id={wizardValidation.getFieldId("model")}
                      label="模型名称"
                      required
                      error={wizardValidation.errors.model}
                      announceError={wizardValidation.announceFieldError}
                    >
                      <Input
                        value={model}
                        onChange={(e) => {
                          setModel(e.target.value);
                          setModelProbe(null);
                          wizardValidation.clearFieldError("model");
                        }}
                        placeholder={activeVendorPreset?.modelPlaceholder}
                        className="font-mono text-xs"
                      />
                    </FormField>
                    <FormField
                      id={wizardValidation.getFieldId("baseUrl")}
                      label="API Base URL"
                      required
                      error={wizardValidation.errors.baseUrl}
                      announceError={wizardValidation.announceFieldError}
                      className="sm:col-span-2"
                    >
                      <Input
                        value={baseUrl}
                        onChange={(e) => {
                          setBaseUrl(e.target.value);
                          setVendor(inferVendorFromBaseUrl(e.target.value));
                          setModelProbe(null);
                          wizardValidation.clearFieldError("baseUrl");
                        }}
                        placeholder={activeVendorPreset?.baseUrlPlaceholder}
                        className="font-mono text-xs"
                      />
                    </FormField>
                    <FormField
                      id={wizardValidation.getFieldId("apiKey")}
                      label={
                        <>
                          <KeyRound className="h-3.5 w-3.5 text-accent-fg" />
                          API Key
                        </>
                      }
                      required
                      error={wizardValidation.errors.apiKey}
                      announceError={wizardValidation.announceFieldError}
                      labelClassName="flex items-center gap-1.5"
                      className="sm:col-span-2"
                    >
                      <Input
                        type="password"
                        value={apiKey}
                        onChange={(e) => {
                          setApiKey(e.target.value);
                          setModelProbe(null);
                          wizardValidation.clearFieldError("apiKey");
                        }}
                        placeholder="sk-..."
                        autoComplete="off"
                        className="font-mono text-xs"
                      />
                    </FormField>
                  </div>

                  {/* Expandable Advanced Parameters */}
                  <div className="rounded-lg border border-default bg-subtle">
                    <button
                      type="button"
                      aria-expanded={showAdvancedModel}
                      aria-controls="wizard-advanced-model-panel"
                      onClick={() => setShowAdvancedModel((v) => !v)}
                      className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-secondary hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                    >
                      <span>进阶模型参数（工具模式、推理强度、输出上限、视觉支持）</span>
                      {showAdvancedModel ? (
                        <ChevronUp aria-hidden="true" className="h-4 w-4 text-muted" />
                      ) : (
                        <ChevronDown aria-hidden="true" className="h-4 w-4 text-muted" />
                      )}
                    </button>
                    {showAdvancedModel ? (
                      <div
                        id="wizard-advanced-model-panel"
                        className="grid gap-3.5 border-t border-default bg-surface p-3.5 rounded-b-lg sm:grid-cols-2"
                      >
                        <FormField
                          label="工具调用模式 (toolMode)"
                          labelClassName="font-normal text-muted"
                        >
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
                        </FormField>

                        <FormField
                          label="推理强度 (reasoningEffort)"
                          labelClassName="font-normal text-muted"
                        >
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
                        </FormField>

                        <FormField
                          label="最大输出 Token (maxOutputTokens)"
                          labelClassName="font-normal text-muted"
                        >
                          <Input
                            type="number"
                            min={128}
                            max={65536}
                            value={maxOutputTokens}
                            onChange={(e) => setMaxOutputTokens(e.target.value)}
                            className="h-8 font-mono text-xs"
                          />
                        </FormField>

                        <div className="flex items-end pb-1">
                          <label className="flex items-center gap-2 text-xs text-primary cursor-pointer">
                            <input
                              type="checkbox"
                              checked={vision}
                              onChange={(e) => setVision(e.target.checked)}
                              className="h-4 w-4 rounded border-strong bg-surface accent-[var(--accent)]"
                            />
                            启用图片/多模态识别 (vision)
                          </label>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* Inline Connectivity Test */}
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-default bg-subtle px-3.5 py-2.5">
                    <div className="text-xs text-secondary">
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
                    <StatusBanner
                      tone={modelProbe.reachable ? "success" : "error"}
                      title={
                        modelProbe.reachable
                          ? `模型连接成功${modelProbe.latencyMs !== undefined ? ` · 延迟 ${modelProbe.latencyMs} ms` : ""}`
                          : "模型连接失败"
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
              </HudFrame>
            )}

            {/* Step 3: OneBot v11 & Groups */}
            {step === 3 && (
              <HudFrame
                tag="步骤 3 / 4"
                title="OneBot v11 与群聊"
                subtitle="选择先体验本地知识库，或直接连接标准 OneBot v11 协议端"
                status="neutral"
                rightSlot={<Radio className="h-4 w-4 text-accent-fg" />}
              >
                <div className="space-y-4">
                  <div className="grid gap-3 sm:grid-cols-2" role="group" aria-label="OneBot 接入方式">
                    <button
                      type="button"
                      aria-pressed={!onebotEnabled}
                      onClick={() => {
                        setOnebotEnabled(false);
                        wizardValidation.clearFieldError("wsUrl");
                      }}
                      className={cn(
                        "rounded-xl border p-4 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
                        !onebotEnabled
                          ? "border-accent border-l-[3px] border-l-accent bg-accent-soft forced-colors:border-[Highlight]"
                          : "border-default bg-subtle hover:border-strong hover:bg-hover"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 text-xs font-semibold text-primary">
                          <Database className="h-4 w-4 text-accent-fg" />
                          暂不接入 QQ，先用本地知识库
                        </span>
                        {!onebotEnabled ? (
                          <Badge variant="cyan" className="gap-1">
                            <Check aria-hidden="true" className="h-3 w-3" />
                            已选
                          </Badge>
                        ) : null}
                      </div>
                      <p className="mt-1.5 text-[11px] text-muted">
                        零额外配置，立即进入控制台使用知识库检索、导入文档与 Dream 审核。
                      </p>
                    </button>

                    <button
                      type="button"
                      aria-pressed={onebotEnabled}
                      onClick={() => setOnebotEnabled(true)}
                      className={cn(
                        "rounded-xl border p-4 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
                        onebotEnabled
                          ? "border-accent border-l-[3px] border-l-accent bg-accent-soft forced-colors:border-[Highlight]"
                          : "border-default bg-subtle hover:border-strong hover:bg-hover"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 text-xs font-semibold text-primary">
                          <Bot className="h-4 w-4 text-success-text" />
                          连接标准 OneBot v11 协议端
                        </span>
                        {onebotEnabled ? (
                          <Badge variant="emerald" className="gap-1">
                            <Check aria-hidden="true" className="h-3 w-3" />
                            已选
                          </Badge>
                        ) : null}
                      </div>
                      <p className="mt-1.5 text-[11px] text-muted">
                        填写 OneBot v11 WebSocket 地址、Token 与监听群号，支持在线测试连通性。
                      </p>
                    </button>
                  </div>

                  {onebotEnabled ? (
                    <div className="space-y-3.5 rounded-xl border border-default bg-subtle p-4">
                      <div className="grid gap-3.5 sm:grid-cols-2">
                        <FormField label="Bot QQ 号">
                          <Input
                            value={botQq}
                            onChange={(e) => setBotQq(e.target.value)}
                            placeholder="例如：123456789"
                            className="font-mono text-xs"
                          />
                        </FormField>
                        <FormField
                          id={wizardValidation.getFieldId("wsUrl")}
                          label="OneBot WebSocket 地址"
                          required={onebotEnabled}
                          error={wizardValidation.errors.wsUrl}
                          announceError={wizardValidation.announceFieldError}
                        >
                          <Input
                            value={wsUrl}
                            onChange={(e) => {
                              setWsUrl(e.target.value);
                              setOnebotProbe(null);
                              wizardValidation.clearFieldError("wsUrl");
                            }}
                            placeholder="ws://127.0.0.1:3001"
                            className="font-mono text-xs"
                          />
                        </FormField>
                        <FormField label="OneBot Token（可选）">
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
                        </FormField>
                        <FormField label="协议端 WebUI 地址（可选）">
                          <Input
                            value={webuiUrl}
                            onChange={(e) => setWebuiUrl(e.target.value)}
                            placeholder="http://127.0.0.1:6099/webui"
                            className="font-mono text-xs"
                          />
                        </FormField>
                        <FormField label="监听群号（逗号分隔）" className="sm:col-span-2">
                          <Input
                            value={groupsCsv}
                            onChange={(e) => setGroupsCsv(e.target.value)}
                            placeholder="例如：100001, 100002"
                            className="font-mono text-xs"
                          />
                        </FormField>
                        <FormField
                          label="群别名（可选，每行一条：别名=群号）"
                          className="sm:col-span-2"
                        >
                          <Textarea
                            value={aliasesText}
                            onChange={(e) => setAliasesText(e.target.value)}
                            placeholder={"新生答疑群=100001\n教务通知群=100002"}
                            className="min-h-[68px] font-mono text-xs"
                          />
                        </FormField>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-default pt-3">
                        <span className="text-xs text-muted">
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
                        <StatusBanner
                          tone={onebotProbe.state === "online" ? "success" : "error"}
                          title={
                            onebotProbe.state === "online"
                              ? "OneBot 协议端在线且健康"
                              : `OneBot 探测状态：${onebotProbe.state}`
                          }
                          detail={
                            onebotProbe.reason ||
                            (onebotProbe.state === "online"
                              ? "协议端握手及 get_status 均正常"
                              : "请检查 WebSocket 地址与 Token")
                          }
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </HudFrame>
            )}

            {/* Step 4: Summary & Finish */}
            {step === 4 && (
              <HudFrame
                tag="步骤 4 / 4"
                title="确认并完成初始化"
                subtitle="核对以下配置摘要，保存后将自动写入受管配置并进入控制台"
                status="online"
                rightSlot={<ShieldCheck className="h-4 w-4 text-success-dot" />}
              >
                <div className="space-y-4">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-lg border border-default bg-subtle p-3.5">
                      <div className="text-xs font-medium text-muted">工作区目录</div>
                      <div className="mt-1 break-all font-mono text-xs font-medium text-primary">
                        {workspaceDir.trim()}
                      </div>
                      <div className="mt-1 text-[11px] text-muted">
                        自动初始化 data / backups / logs / state / secrets
                      </div>
                    </div>

                    <div className="rounded-lg border border-default bg-subtle p-3.5">
                      <div className="text-xs font-medium text-muted">模型方案</div>
                      <div className="mt-1 text-xs font-semibold text-primary">
                        {profileName.trim() || "主力模型方案"} ·{" "}
                        <span className="font-mono text-accent-fg">{model.trim()}</span>
                      </div>
                      <div className="mt-1 truncate font-mono text-[11px] text-muted">
                        {baseUrl.trim()}
                      </div>
                    </div>

                    <div className="rounded-lg border border-default bg-subtle p-3.5 sm:col-span-2">
                      <div className="text-xs font-medium text-muted">OneBot v11 协议端</div>
                      {onebotEnabled ? (
                        <div className="mt-1 space-y-1 text-xs text-primary">
                          <div>
                            已启用 · WS: <span className="font-mono text-accent-fg">{wsUrl}</span>
                            {botQq ? (
                              <>
                                {" "}
                                · Bot QQ: <span className="font-mono tabular-nums">{botQq}</span>
                              </>
                            ) : (
                              ""
                            )}
                          </div>
                          <div className="text-[11px] text-muted">
                            监听群号：
                            {parsedGroups.length > 0 ? parsedGroups.join(", ") : "暂未指定（可稍后在设置中添加）"}
                          </div>
                        </div>
                      ) : (
                        <div className="mt-1 text-xs text-primary">
                          暂不接入 QQ（本地知识库模式，可随时在设置中开启 OneBot v11）
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5 rounded-lg border border-success-border bg-success-bg p-3.5 text-xs text-success-text">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
                    <div>
                      <div className="font-semibold">Windows DPAPI 加密保护</div>
                      <div className="mt-0.5 text-[11px] opacity-90">
                        您的 API Key 与 OneBot Token 将使用当前系统用户凭据（DPAPI）加密保存于 secrets/ 目录，不会以明文形式写入配置或返回给前端。
                      </div>
                    </div>
                  </div>

                  {submitError ? (
                    <div
                      role="alert"
                      className="rounded-lg border border-danger-border bg-danger-bg px-3.5 py-2.5 text-xs text-danger-text"
                    >
                      {submitError}
                    </div>
                  ) : null}
                </div>
              </HudFrame>
            )}

            <FormErrorSummary
              errorCount={wizardValidation.errorCount}
              message={wizardValidation.summary}
            />

            {/* Wizard Navigation Footer */}
            <div className="flex items-center justify-between">
              <TactileButton
                type="button"
                variant="outline"
                size="sm"
                disabled={step === 1 || submitting}
                onClick={() => {
                  wizardValidation.clearAllErrors();
                  setStep((s) => Math.max(1, s - 1) as WizardStep);
                }}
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
    </main>
  );
}
