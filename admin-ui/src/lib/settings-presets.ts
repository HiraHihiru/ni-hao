import type { ModelToolMode, ModelVendor, ReasoningEffort } from "@/types/api";

export interface VendorPreset {
  id: ModelVendor;
  label: string;
  subtitle: string;
  baseUrl: string;
  model: string;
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
    toolMode: "native",
    reasoningEffort: "none",
    vision: false,
  },
  {
    id: "custom",
    label: "自定义 OpenAI 兼容",
    subtitle: "OneAPI / NewAPI / 中转站 / 本地网关",
    baseUrl: "",
    model: "",
    toolMode: "native",
    reasoningEffort: "low",
    vision: false,
  },
];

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
