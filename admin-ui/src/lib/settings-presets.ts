import type { ModelToolMode, ModelVendor, ReasoningEffort } from "@/types/api";

export interface VendorPreset {
  id: ModelVendor;
  label: string;
  subtitle: string;
  baseUrl: string;
  model: string;
  modelPlaceholder: string;
  baseUrlPlaceholder: string;
  hint?: string;
  toolMode: ModelToolMode;
  reasoningEffort: ReasoningEffort;
  vision: boolean;
}

export const VENDOR_PRESETS: VendorPreset[] = [
  {
    id: "openai",
    label: "OpenAI 官方",
    subtitle: "官方 Responses API · 推荐主力模型",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    modelPlaceholder: "gpt-6-luna",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    toolMode: "native",
    reasoningEffort: "low",
    vision: true,
  },
  {
    id: "deepseek",
    label: "DeepSeek 官方",
    subtitle: "高性价比中文推理 · 支持离线 Dream",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    modelPlaceholder: "deepseek-flash",
    baseUrlPlaceholder: "https://api.deepseek.com",
    toolMode: "native",
    reasoningEffort: "none",
    vision: false,
  },
  {
    id: "custom",
    label: "自定义接口 / 第三方中转",
    subtitle: "任意兼容接口（OneAPI / NewAPI / 中转站 / 第三方平台），不限 OpenAI 模型",
    baseUrl: "",
    model: "",
    modelPlaceholder: "按服务商填任意模型 ID，如 claude-sonnet-4-5 / gemini-2.5-pro / qwen-max",
    baseUrlPlaceholder: "https://your-gateway.example.com/v1",
    hint: "不限 OpenAI 自家模型：只要中转站或第三方平台提供 OpenAI 协议兼容的 HTTPS Responses 接口，模型名称按平台实际 ID 填写即可（如 Claude / Gemini / Qwen / DeepSeek 等）；若接口不支持原生工具调用，可在下方进阶参数切换 toolMode 为 json。",
    toolMode: "native",
    reasoningEffort: "low",
    vision: false,
  },
];

export function getVendorPreset(id: string): VendorPreset | undefined {
  return VENDOR_PRESETS.find((preset) => preset.id === id);
}

export function isBuiltInPresetDefault(field: "baseUrl" | "model", value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return VENDOR_PRESETS.some(
    (preset) => preset.id !== "custom" && preset[field].trim() === trimmed
  );
}

export interface CustomModelSnapshot {
  baseUrl: string;
  model: string;
}

export function inferVendorFromBaseUrl(baseUrl: string): ModelVendor {
  if (baseUrl.includes("api.deepseek.com")) return "deepseek";
  if (baseUrl.includes("api.openai.com")) return "openai";
  return "custom";
}

export function extractEndpointOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function extractEndpointHostLabel(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed;
  }
}

/**
 * Apply a vendor preset while preserving non-preset custom baseUrl/model in customSnapshot
 * so switching presets accidentally does not erase custom endpoint settings.
 */
export function applyVendorPresetFields(
  current: { baseUrl: string; model: string; customSnapshot?: CustomModelSnapshot },
  presetId: ModelVendor
): {
  vendor: ModelVendor;
  baseUrl: string;
  model: string;
  toolMode: ModelToolMode;
  reasoningEffort: ReasoningEffort;
  vision: boolean;
  customSnapshot?: CustomModelSnapshot;
} | null {
  const preset = VENDOR_PRESETS.find((item) => item.id === presetId);
  if (!preset) return null;

  const hasCustomValues =
    (current.baseUrl.trim().length > 0 && !isBuiltInPresetDefault("baseUrl", current.baseUrl)) ||
    (current.model.trim().length > 0 && !isBuiltInPresetDefault("model", current.model));
  const nextSnapshot: CustomModelSnapshot | undefined =
    preset.id !== "custom" && hasCustomValues
      ? { baseUrl: current.baseUrl, model: current.model }
      : current.customSnapshot;

  if (preset.id !== "custom") {
    return {
      vendor: preset.id,
      baseUrl: preset.baseUrl,
      model: preset.model,
      toolMode: preset.toolMode,
      reasoningEffort: preset.reasoningEffort,
      vision: preset.vision,
      customSnapshot: nextSnapshot,
    };
  }

  const nextBaseUrl = isBuiltInPresetDefault("baseUrl", current.baseUrl)
    ? (current.customSnapshot?.baseUrl ?? "")
    : current.baseUrl;
  const nextModel = isBuiltInPresetDefault("model", current.model)
    ? (current.customSnapshot?.model ?? "")
    : current.model;

  return {
    vendor: preset.id,
    baseUrl: nextBaseUrl,
    model: nextModel,
    toolMode: preset.toolMode,
    reasoningEffort: preset.reasoningEffort,
    vision: preset.vision,
    customSnapshot: nextSnapshot,
  };
}

export const TOOL_MODE_OPTIONS: Array<{ value: ModelToolMode; label: string }> = [
  { value: "native", label: "Native Tool Calling (推荐)" },
  { value: "json", label: "JSON Prompt Mode" },
];

export const REASONING_EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "none", label: "none (关闭)" },
  { value: "minimal", label: "minimal (极低)" },
  { value: "low", label: "low (低 · 推荐)" },
  { value: "medium", label: "medium (中)" },
  { value: "high", label: "high (高)" },
  { value: "xhigh", label: "xhigh (极高)" },
];

export function parseCsvIds(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n\s]+/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function parseGroupAliasesText(raw: string): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    const colonIdx = trimmed.indexOf(":");
    const sepIdx = eqIdx > 0 ? eqIdx : colonIdx;
    if (sepIdx <= 0) continue;
    const gid = trimmed.slice(0, sepIdx).trim();
    const alias = trimmed.slice(sepIdx + 1).trim();
    if (gid && alias) {
      aliases[gid] = alias;
    }
  }
  return aliases;
}

export function formatGroupAliasesText(aliases: Record<string, string> | undefined): string {
  if (!aliases) return "";
  return Object.entries(aliases)
    .map(([gid, alias]) => `${gid}=${alias}`)
    .join("\n");
}
