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

interface ManagedSettingsSecretEntry {
  readonly env: string;
  readonly path: string;
  readonly clearIfMissing: boolean;
}

interface ManagedSettingsJsonPayload {
  readonly schemaVersion: 1;
  readonly env: Record<string, string>;
  readonly clearEnv: readonly string[];
  readonly secrets: readonly ManagedSettingsSecretEntry[];
}

function escPs(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error('Control characters are not allowed in PowerShell string literals');
    }
  }
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (code === 0x27 || (code >= 0x2018 && code <= 0x201b)) {
      out += ch + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function buildManagedSettingsPayload(config: ManagedSettingsConfig): ManagedSettingsJsonPayload {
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

  const env: Record<string, string> = {};
  const clearEnv: string[] = [];
  const secrets: ManagedSettingsSecretEntry[] = [];

  if (active) {
    env.OPENAI_BASE_URL = active.baseUrl;
    env.OPENAI_MODEL = active.model;
    env.QQBOT_MODEL_TOOL_MODE = active.toolMode;
    env.QQBOT_MODEL_REASONING_EFFORT = active.reasoningEffort;
    env.QQBOT_MODEL_MAX_OUTPUT_TOKENS = String(active.maxOutputTokens);
    env.QQBOT_MODEL_VISION = active.supportsVision ? 'on' : 'off';
    env.QQBOT_MODEL_TIMEOUT_MS = String(active.timeoutMs);
    secrets.push({
      env: 'OPENAI_API_KEY',
      path: secretFilePath(config.workspaceDir, `model-${active.id}`),
      clearIfMissing: false,
    });
  }
  if (fallback) {
    env.QQBOT_FALLBACK_OPENAI_BASE_URL = fallback.baseUrl;
    env.QQBOT_FALLBACK_OPENAI_MODEL = fallback.model;
    env.QQBOT_FALLBACK_MODEL_TOOL_MODE = fallback.toolMode;
    env.QQBOT_FALLBACK_MODEL_REASONING_EFFORT = fallback.reasoningEffort;
    env.QQBOT_FALLBACK_MODEL_MAX_OUTPUT_TOKENS = String(fallback.maxOutputTokens);
    env.QQBOT_FALLBACK_MODEL_VISION = fallback.supportsVision ? 'on' : 'off';
    env.QQBOT_FALLBACK_MODEL_TIMEOUT_MS = String(fallback.timeoutMs);
    secrets.push({
      env: 'QQBOT_FALLBACK_OPENAI_API_KEY',
      path: secretFilePath(config.workspaceDir, `model-${fallback.id}`),
      clearIfMissing: true,
    });
  } else {
    clearEnv.push(
      'QQBOT_FALLBACK_OPENAI_API_KEY',
      'QQBOT_FALLBACK_OPENAI_BASE_URL',
      'QQBOT_FALLBACK_OPENAI_MODEL',
      'QQBOT_FALLBACK_MODEL_TOOL_MODE',
      'QQBOT_FALLBACK_MODEL_REASONING_EFFORT',
      'QQBOT_FALLBACK_MODEL_MAX_OUTPUT_TOKENS',
      'QQBOT_FALLBACK_MODEL_VISION',
      'QQBOT_FALLBACK_MODEL_TIMEOUT_MS',
    );
  }
  if (dream) {
    env.QQBOT_DREAM_BASE_URL = dream.baseUrl;
    env.QQBOT_DREAM_MODEL = dream.model;
    secrets.push({
      env: 'QQBOT_DREAM_API_KEY',
      path: secretFilePath(config.workspaceDir, `model-${dream.id}`),
      clearIfMissing: false,
    });
  } else {
    clearEnv.push('QQBOT_DREAM_API_KEY', 'QQBOT_DREAM_BASE_URL', 'QQBOT_DREAM_MODEL');
  }
  if (config.onebot.enabled && config.onebot.wsUrl) {
    env.ONEBOT_WS_URL = config.onebot.wsUrl;
    secrets.push({
      env: 'ONEBOT_TOKEN',
      path: secretFilePath(config.workspaceDir, 'onebot-token'),
      clearIfMissing: false,
    });
  } else {
    clearEnv.push('ONEBOT_WS_URL', 'ONEBOT_TOKEN');
  }
  env.QQBOT_LONG_REPLY_FORWARD = config.onebot.longReplyForwardEnabled ? 'on' : 'off';
  env.QQBOT_LONG_REPLY_FORWARD_THRESHOLD = String(config.onebot.longReplyForwardThreshold ?? 1500);

  env.QQBOT_PUBLIC_WEB = config.webAndAccess.publicWebEnabled ? 'allowed' : 'forbidden';
  secrets.push(
    { env: 'TAVILY_API_KEY', path: secretFilePath(config.workspaceDir, 'tavily-api-key'), clearIfMissing: true },
    { env: 'TINYFISH_API_KEY', path: secretFilePath(config.workspaceDir, 'tinyfish-api-key'), clearIfMissing: true },
  );
  env.QQBOT_WEB_SEARCH_PROVIDERS = enabledCsv;
  env.QQBOT_ADMIN_IDS = config.webAndAccess.adminIds.join(',');
  env.QQBOT_CHANNEL_CLEARANCE = config.webAndAccess.channelClearance;
  env.QQBOT_GROUP_CHAT_SEARCH = config.webAndAccess.groupChatSearch ?? 'allowed';
  env.QQBOT_GROUP_MESSAGE_RETENTION_DAYS = String(config.webAndAccess.groupMessageRetentionDays ?? DEFAULT_GROUP_MESSAGE_RETENTION_DAYS);
  if (config.webAndAccess.groupPolicies && Object.keys(config.webAndAccess.groupPolicies).length > 0) {
    env.QQBOT_GROUP_POLICIES = JSON.stringify(config.webAndAccess.groupPolicies);
  } else {
    clearEnv.push('QQBOT_GROUP_POLICIES');
  }
  if (config.tracing?.enabled && config.tracing.endpoint && config.directories.captureDir) {
    env.QQBOT_TRACE_CAPTURE_DIR = config.directories.captureDir;
    env.QQBOT_TRACE_ENDPOINT = config.tracing.endpoint;
  } else {
    clearEnv.push('QQBOT_TRACE_CAPTURE_DIR', 'QQBOT_TRACE_ENDPOINT');
  }
  return { schemaVersion: 1, env, clearEnv, secrets };
}

export function writeManagedSettingsPs1(config: ManagedSettingsConfig): void {
  const settingsPath = join(config.workspaceDir, 'managed-settings.ps1');
  const jsonFileName = 'managed-settings.json';
  const jsonPath = join(config.workspaceDir, jsonFileName);
  const payload = buildManagedSettingsPayload(config);
  const lines: string[] = [
    '# Managed by QQBot Admin Console (Windows DPAPI)',
    'Add-Type -AssemblyName System.Security',
    'function Read-QqbotDpapiSecret([string]$Path) {',
    '    if (-not [IO.File]::Exists($Path)) { return $null }',
    '    $raw = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8).Trim()',
    '    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }',
    '    return [Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($raw), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser))',
    '}',
    `$qqSettingsPath = Join-Path $PSScriptRoot '${escPs(jsonFileName)}'`,
    'if (-not [IO.File]::Exists($qqSettingsPath)) { throw "Managed settings file not found: $qqSettingsPath" }',
    '$qqSettings = Get-Content -LiteralPath $qqSettingsPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    'if ($null -ne $qqSettings.env) {',
    '    foreach ($qqProp in $qqSettings.env.PSObject.Properties) {',
    '        if ($null -ne $qqProp.Value) {',
    "            Set-Item -Path ('Env:' + $qqProp.Name) -Value ([string]$qqProp.Value)",
    '        }',
    '    }',
    '}',
    'if ($null -ne $qqSettings.clearEnv) {',
    '    foreach ($qqEnvName in @($qqSettings.clearEnv)) {',
    '        if (-not [string]::IsNullOrWhiteSpace([string]$qqEnvName)) {',
    "            Remove-Item -Path ('Env:' + [string]$qqEnvName) -ErrorAction SilentlyContinue",
    '        }',
    '    }',
    '}',
    'if ($null -ne $qqSettings.secrets) {',
    '    foreach ($qqSecret in @($qqSettings.secrets)) {',
    '        $qqSecretValue = Read-QqbotDpapiSecret ([string]$qqSecret.path)',
    '        if (-not [string]::IsNullOrWhiteSpace($qqSecretValue)) {',
    "            Set-Item -Path ('Env:' + [string]$qqSecret.env) -Value $qqSecretValue",
    '        } elseif ($qqSecret.clearIfMissing) {',
    "            Remove-Item -Path ('Env:' + [string]$qqSecret.env) -ErrorAction SilentlyContinue",
    '        }',
    '    }',
    '}',
  ];
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  writeFileSync(settingsPath, `${lines.join('\n')}\n`, 'utf8');
}
