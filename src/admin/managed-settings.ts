import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_GROUP_MESSAGE_RETENTION_DAYS } from '../boundary/access.ts';
import { secretFilePath } from './secret-store.ts';

interface ManagedSettingsConfig {
  readonly workspaceDir: string;
  readonly directories: { readonly captureDir: string };
  readonly models: {
    readonly activeProfileId: string;
    readonly fallbackProfileId?: string;
    readonly dreamProfileId?: string;
    readonly profiles: readonly {
      readonly id: string;
      readonly baseUrl: string;
      readonly model: string;
      readonly toolMode: string;
      readonly reasoningEffort: string;
      readonly maxOutputTokens: number;
      readonly supportsVision: boolean;
      readonly timeoutMs: number;
    }[];
  };
  readonly onebot: { readonly enabled: boolean; readonly wsUrl: string; readonly longReplyForwardEnabled?: boolean; readonly longReplyForwardThreshold?: number };
  readonly webAndAccess: {
    readonly publicWebEnabled: boolean;
    readonly adminIds: readonly string[];
    readonly channelClearance: string;
    readonly groupChatSearch?: 'allowed' | 'forbidden';
    readonly groupMessageRetentionDays?: number;
    readonly searchProviders?: readonly { readonly id: 'tavily' | 'tinyfish'; readonly enabled: boolean }[];
    readonly groupPolicies?: Readonly<Record<string, {
      readonly publicWeb?: 'allowed' | 'forbidden';
      readonly channelClearance?: 'public' | 'private';
      readonly recentGroupMaxMinutes?: number;
      readonly recentGroupTaintMode?: 'balanced' | 'strict';
      readonly groupChatSearch?: 'allowed' | 'forbidden';
    }>>;
  };
  readonly tracing?: { readonly enabled: boolean; readonly endpoint: string };
}

function escPs(value: string): string {
  return value.split("'").join("''");
}

export function writeManagedSettingsPs1(config: ManagedSettingsConfig): void {
  const settingsPath = join(config.workspaceDir, 'managed-settings.ps1');
  const active = config.models.profiles.find(p => p.id === config.models.activeProfileId) ?? config.models.profiles[0];
  const fallback = config.models.fallbackProfileId && config.models.fallbackProfileId !== active?.id
    ? config.models.profiles.find(p => p.id === config.models.fallbackProfileId)
    : undefined;
  const dream = config.models.dreamProfileId && config.models.dreamProfileId !== active?.id
    ? config.models.profiles.find(p => p.id === config.models.dreamProfileId)
    : undefined;
  const enabledCsv = config.webAndAccess.searchProviders
    ? config.webAndAccess.searchProviders.filter(p => p.enabled).map(p => p.id).join(',')
    : 'tavily,tinyfish';
  const lines: string[] = [
    '# Managed by QQBot Admin Console (Windows DPAPI)',
    'Add-Type -AssemblyName System.Security',
    'function Read-QqbotDpapiSecret([string]$Path) {',
    '    if (-not [IO.File]::Exists($Path)) { return $null }',
    '    $raw = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8).Trim()',
    '    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }',
    '    return [Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($raw), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser))',
    '}',
  ];
  if (active) {
    lines.push(
      `$env:OPENAI_BASE_URL = '${escPs(active.baseUrl)}'`,
      `$env:OPENAI_MODEL = '${escPs(active.model)}'`,
      `$env:QQBOT_MODEL_TOOL_MODE = '${escPs(active.toolMode)}'`,
      `$env:QQBOT_MODEL_REASONING_EFFORT = '${escPs(active.reasoningEffort)}'`,
      `$env:QQBOT_MODEL_MAX_OUTPUT_TOKENS = '${active.maxOutputTokens}'`,
      `$env:QQBOT_MODEL_VISION = '${active.supportsVision ? 'on' : 'off'}'`,
      `$env:QQBOT_MODEL_TIMEOUT_MS = '${active.timeoutMs}'`,
      `$qqModelKey = Read-QqbotDpapiSecret '${escPs(secretFilePath(config.workspaceDir, `model-${active.id}`))}'`,
      'if (-not [string]::IsNullOrWhiteSpace($qqModelKey)) { $env:OPENAI_API_KEY = $qqModelKey }',
    );
  }
  if (fallback) {
    lines.push(
      `$env:QQBOT_FALLBACK_OPENAI_BASE_URL = '${escPs(fallback.baseUrl)}'`,
      `$env:QQBOT_FALLBACK_OPENAI_MODEL = '${escPs(fallback.model)}'`,
      `$env:QQBOT_FALLBACK_MODEL_TOOL_MODE = '${escPs(fallback.toolMode)}'`,
      `$env:QQBOT_FALLBACK_MODEL_REASONING_EFFORT = '${escPs(fallback.reasoningEffort)}'`,
      `$env:QQBOT_FALLBACK_MODEL_MAX_OUTPUT_TOKENS = '${fallback.maxOutputTokens}'`,
      `$env:QQBOT_FALLBACK_MODEL_VISION = '${fallback.supportsVision ? 'on' : 'off'}'`,
      `$env:QQBOT_FALLBACK_MODEL_TIMEOUT_MS = '${fallback.timeoutMs}'`,
      `$qqFallbackKey = Read-QqbotDpapiSecret '${escPs(secretFilePath(config.workspaceDir, `model-${fallback.id}`))}'`,
      'if (-not [string]::IsNullOrWhiteSpace($qqFallbackKey)) { $env:QQBOT_FALLBACK_OPENAI_API_KEY = $qqFallbackKey } else { Remove-Item Env:\\QQBOT_FALLBACK_OPENAI_API_KEY -ErrorAction SilentlyContinue }',
    );
  } else {
    lines.push('Remove-Item Env:\\QQBOT_FALLBACK_OPENAI_API_KEY,Env:\\QQBOT_FALLBACK_OPENAI_BASE_URL,Env:\\QQBOT_FALLBACK_OPENAI_MODEL,Env:\\QQBOT_FALLBACK_MODEL_TOOL_MODE,Env:\\QQBOT_FALLBACK_MODEL_REASONING_EFFORT,Env:\\QQBOT_FALLBACK_MODEL_MAX_OUTPUT_TOKENS,Env:\\QQBOT_FALLBACK_MODEL_VISION,Env:\\QQBOT_FALLBACK_MODEL_TIMEOUT_MS -ErrorAction SilentlyContinue');
  }
  if (dream) {
    lines.push(
      `$env:QQBOT_DREAM_BASE_URL = '${escPs(dream.baseUrl)}'`,
      `$env:QQBOT_DREAM_MODEL = '${escPs(dream.model)}'`,
      `$qqDreamKey = Read-QqbotDpapiSecret '${escPs(secretFilePath(config.workspaceDir, `model-${dream.id}`))}'`,
      'if (-not [string]::IsNullOrWhiteSpace($qqDreamKey)) { $env:QQBOT_DREAM_API_KEY = $qqDreamKey }',
    );
  } else {
    lines.push('Remove-Item Env:\\QQBOT_DREAM_API_KEY,Env:\\QQBOT_DREAM_BASE_URL,Env:\\QQBOT_DREAM_MODEL -ErrorAction SilentlyContinue');
  }
  if (config.onebot.enabled && config.onebot.wsUrl) {
    lines.push(
      `$env:ONEBOT_WS_URL = '${escPs(config.onebot.wsUrl)}'`,
      `$qqObToken = Read-QqbotDpapiSecret '${escPs(secretFilePath(config.workspaceDir, 'onebot-token'))}'`,
      'if (-not [string]::IsNullOrWhiteSpace($qqObToken)) { $env:ONEBOT_TOKEN = $qqObToken }',
    );
  } else {
    lines.push('Remove-Item Env:\\ONEBOT_WS_URL,Env:\\ONEBOT_TOKEN -ErrorAction SilentlyContinue');
  }
  lines.push(
    `$env:QQBOT_LONG_REPLY_FORWARD = '${config.onebot.longReplyForwardEnabled ? 'on' : 'off'}'`,
    `$env:QQBOT_LONG_REPLY_FORWARD_THRESHOLD = '${config.onebot.longReplyForwardThreshold ?? 1500}'`,
  );
  lines.push(
    `$env:QQBOT_PUBLIC_WEB = '${config.webAndAccess.publicWebEnabled ? 'allowed' : 'forbidden'}'`,
    `$qqTavilyKey = Read-QqbotDpapiSecret '${escPs(secretFilePath(config.workspaceDir, 'tavily-api-key'))}'`,
    'if (-not [string]::IsNullOrWhiteSpace($qqTavilyKey)) { $env:TAVILY_API_KEY = $qqTavilyKey } else { Remove-Item Env:\\TAVILY_API_KEY -ErrorAction SilentlyContinue }',
    `$qqTinyfishKey = Read-QqbotDpapiSecret '${escPs(secretFilePath(config.workspaceDir, 'tinyfish-api-key'))}'`,
    'if (-not [string]::IsNullOrWhiteSpace($qqTinyfishKey)) { $env:TINYFISH_API_KEY = $qqTinyfishKey } else { Remove-Item Env:\\TINYFISH_API_KEY -ErrorAction SilentlyContinue }',
    `$env:QQBOT_WEB_SEARCH_PROVIDERS = '${escPs(enabledCsv)}'`,
    `$env:QQBOT_ADMIN_IDS = '${escPs(config.webAndAccess.adminIds.join(','))}'`,
    `$env:QQBOT_CHANNEL_CLEARANCE = '${escPs(config.webAndAccess.channelClearance)}'`,
    `$env:QQBOT_GROUP_CHAT_SEARCH = '${escPs(config.webAndAccess.groupChatSearch ?? 'allowed')}'`,
    `$env:QQBOT_GROUP_MESSAGE_RETENTION_DAYS = '${config.webAndAccess.groupMessageRetentionDays ?? DEFAULT_GROUP_MESSAGE_RETENTION_DAYS}'`,
    config.webAndAccess.groupPolicies && Object.keys(config.webAndAccess.groupPolicies).length > 0
      ? `$env:QQBOT_GROUP_POLICIES = '${escPs(JSON.stringify(config.webAndAccess.groupPolicies))}'`
      : 'Remove-Item Env:\\QQBOT_GROUP_POLICIES -ErrorAction SilentlyContinue',
  );
  if (config.tracing?.enabled && config.tracing.endpoint && config.directories.captureDir) {
    lines.push(
      `$env:QQBOT_TRACE_CAPTURE_DIR = '${escPs(config.directories.captureDir)}'`,
      `$env:QQBOT_TRACE_ENDPOINT = '${escPs(config.tracing.endpoint)}'`,
    );
  } else {
    lines.push('Remove-Item Env:\\QQBOT_TRACE_CAPTURE_DIR,Env:\\QQBOT_TRACE_ENDPOINT -ErrorAction SilentlyContinue');
  }
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, `${lines.join('\n')}\n`, 'utf8');
}
