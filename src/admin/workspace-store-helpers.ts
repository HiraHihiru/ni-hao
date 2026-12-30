import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { groupScope, type GroupScope } from '../agent/domain.ts';
import { DEFAULT_GROUP_MESSAGE_RETENTION_DAYS, type GroupChatSearchPolicy } from '../boundary/access.ts';
import { PUBLIC_SEARCH_PROVIDER_IDS, type PublicSearchProviderId } from '../knowledge/public-web.ts';
import { derivePhoenixUiUrl, type ManagedDreamScheduleConfig, type ManagedTracingConfig } from './admin-feature-types.ts';
import { maskSecretHint, readEncryptedSecret, type SecretCipher } from './secret-store.ts';

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export interface ModelProfileConfig {
  readonly id: string; readonly label: string; readonly provider: 'openai';
  readonly baseUrl: string; readonly model: string; readonly hasApiKey: boolean; readonly apiKeyHint: string;
  readonly toolMode: 'native' | 'json'; readonly reasoningEffort: ReasoningEffort;
  readonly maxOutputTokens: number; readonly supportsVision: boolean; readonly timeoutMs: number;
}
export interface ManagedDirectories {
  readonly workspaceDir: string; readonly database: string; readonly backupDir: string;
  readonly logDirectory: string; readonly stateDirectory: string; readonly captureDir: string;
  readonly inventoryPath?: string;
}
export interface ManagedOneBotConfig {
  readonly enabled: boolean; readonly selfId: string; readonly groups: readonly GroupScope[];
  readonly primaryGroup: GroupScope; readonly groupAliases?: Readonly<Record<string, GroupScope>>;
  readonly wsUrl: string; readonly hasToken: boolean; readonly tokenHint: string; readonly webuiUrl?: string;
  readonly longReplyForwardEnabled?: boolean; readonly longReplyForwardThreshold?: number;
}
export type ManagedSearchProviderConfig = Readonly<{ id: PublicSearchProviderId; enabled: boolean }>;
export interface ManagedGroupAccessOverride {
  readonly publicWeb?: 'allowed' | 'forbidden';
  readonly channelClearance?: 'public' | 'private';
  readonly recentGroupMaxMinutes?: number;
  readonly recentGroupTaintMode?: 'balanced' | 'strict';
  readonly groupChatSearch?: GroupChatSearchPolicy;
}
export interface ManagedWebAndAccessConfig {
  readonly publicWebEnabled: boolean; readonly hasTavilyKey: boolean; readonly tavilyKeyHint: string;
  readonly hasTinyfishKey?: boolean; readonly tinyfishKeyHint?: string;
  readonly tavilyKeyCount?: number; readonly tinyfishKeyCount?: number;
  readonly searchProviders?: readonly ManagedSearchProviderConfig[];
  readonly adminIds: readonly string[]; readonly channelClearance: 'public' | 'private';
  readonly groupChatSearch?: GroupChatSearchPolicy;
  readonly groupMessageRetentionDays?: number;
  readonly groupPolicies?: Readonly<Record<string, ManagedGroupAccessOverride>>;
}
export interface ManagedAdminConfigFile {
  readonly schemaVersion: 1; readonly workspaceDir: string; readonly manifestPath: string;
  readonly deploymentId: string; readonly managedConfigActive: boolean; readonly previousConfigPath?: string;
  readonly directories: ManagedDirectories;
  readonly models: { readonly activeProfileId: string; readonly fallbackProfileId?: string; readonly dreamProfileId?: string; readonly profiles: readonly ModelProfileConfig[] };
  readonly onebot: ManagedOneBotConfig;
  readonly webAndAccess: ManagedWebAndAccessConfig;
  readonly tracing?: ManagedTracingConfig;
  readonly dreamSchedule?: ManagedDreamScheduleConfig;
}
export interface AdminStateFile {
  readonly schemaVersion: 1; readonly activeWorkspaceDir?: string; readonly activeManifestPath?: string;
}
export interface RuntimeConfigPatch {
  readonly workspaceDir: string; readonly manifestPath: string; readonly database: string;
  readonly group: GroupScope; readonly groups: readonly GroupScope[]; readonly groupAliases?: Readonly<Record<string, GroupScope>>;
  readonly backupDir: string; readonly captureDir: string; readonly inventoryPath?: string;
  readonly onebotWsUrl?: string; readonly onebotToken?: string; readonly onebotWebuiUrl?: string;
  readonly onebotEnabled: boolean; readonly phoenixUiUrl?: string; readonly setupRequired: false;
}

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function hasUnicodeSingleQuotes(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x2018 && code <= 0x201b) return true;
  }
  return false;
}

export function isValidToken(value: string, digitsOnly: boolean, maxLen: number): boolean {
  if (value.length < 1 || value.length > maxLen) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    const isDigit = c >= 0x30 && c <= 0x39;
    if (digitsOnly) {
      if (!isDigit) return false;
    } else if (!isDigit && !(c >= 0x61 && c <= 0x7a) && !(c >= 0x41 && c <= 0x5a) && c !== 0x5f && c !== 0x2d) {
      return false;
    }
  }
  return true;
}

export function assertManagedLocalPath(raw: string, label: string, appRoot: string): string {
  const value = raw.trim();
  if (!value || value.length > 1024 || hasControlChars(value) || value.includes('://')) throw new Error(`Invalid ${label}`);
  if (value.slice(0, 2) === '\\\\' || value.slice(0, 2) === '//' || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute local non-UNC path`);
  }
  const resolved = resolve(value);
  const rel = relative(resolve(appRoot), resolved);
  if (rel === '' || (rel !== '..' && rel.slice(0, 3) !== '..\\' && rel.slice(0, 3) !== '../' && !isAbsolute(rel))) {
    throw new Error(`${label} must be outside applicationRoot`);
  }
  return resolved;
}

export function assertUrl(raw: string, label: string, allowedProtocols: readonly string[], allowPathTrim = false): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || hasControlChars(trimmed)) throw new Error(`Invalid ${label}`);
  const url = new URL(trimmed);
  if (url.username || url.password || !allowedProtocols.includes(url.protocol)) {
    throw new Error(`Invalid ${label} protocol or credentials`);
  }
  if (url.protocol === 'ws:') {
    const h = url.hostname.toLowerCase();
    if (h !== 'localhost' && h !== '127.0.0.1' && h !== '::1' && h !== '[::1]') {
      throw new Error('Insecure ws: URL is allowed only on loopback');
    }
  }
  const text = url.toString();
  return allowPathTrim && text.slice(-1) === '/' ? text.slice(0, -1) : text;
}

export function writeJsonFile(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function writeAdminState(stateFilePath: string, state: AdminStateFile): void {
  writeJsonFile(stateFilePath, state);
}

export function normalizeSearchProviders(raw?: readonly ManagedSearchProviderConfig[]): readonly ManagedSearchProviderConfig[] {
  const out: ManagedSearchProviderConfig[] = [];
  for (const item of raw ?? []) {
    if (PUBLIC_SEARCH_PROVIDER_IDS.includes(item.id) && !out.some(p => p.id === item.id)) out.push({ id: item.id, enabled: item.enabled });
  }
  for (const id of PUBLIC_SEARCH_PROVIDER_IDS) {
    if (!out.some(p => p.id === id)) out.push({ id, enabled: true });
  }
  return out;
}

export function maskSecretListHint(keys: readonly string[]): string {
  if (keys.length === 0) return '';
  const first = maskSecretHint(keys[0]!);
  return keys.length === 1 ? first : `${first} (+${keys.length - 1})`;
}

export function normalizeGroupPolicies(
  raw?: Readonly<Record<string, ManagedGroupAccessOverride>>,
  allowedGroups?: readonly GroupScope[],
): Readonly<Record<string, ManagedGroupAccessOverride>> | undefined {
  if (!raw) return undefined;
  const allowed = allowedGroups ? new Set(allowedGroups) : undefined;
  const out: Record<string, ManagedGroupAccessOverride> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!v) continue;
    const scope = groupScope(k);
    if (allowed && !allowed.has(scope)) {
      throw new Error(`Unknown group scope in groupPolicies: ${scope}`);
    }
    const entry: {
      publicWeb?: 'allowed' | 'forbidden';
      channelClearance?: 'public' | 'private';
      recentGroupMaxMinutes?: number;
      recentGroupTaintMode?: 'balanced' | 'strict';
      groupChatSearch?: GroupChatSearchPolicy;
    } = {};
    if (v.publicWeb !== undefined) entry.publicWeb = v.publicWeb;
    if (v.channelClearance !== undefined) entry.channelClearance = v.channelClearance;
    if (v.recentGroupMaxMinutes !== undefined) entry.recentGroupMaxMinutes = v.recentGroupMaxMinutes;
    if (v.recentGroupTaintMode !== undefined) entry.recentGroupTaintMode = v.recentGroupTaintMode;
    if (v.groupChatSearch !== undefined) entry.groupChatSearch = v.groupChatSearch;
    if (Object.keys(entry).length > 0) out[scope] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function hydrateWebAndAccess(raw: ManagedWebAndAccessConfig): ManagedWebAndAccessConfig {
  const { groupPolicies: rawGroupPolicies, ...rest } = raw;
  const groupPolicies = normalizeGroupPolicies(rawGroupPolicies);
  const groupMessageRetentionDays = typeof raw.groupMessageRetentionDays === 'number'
    && Number.isInteger(raw.groupMessageRetentionDays)
    && raw.groupMessageRetentionDays >= 1
    && raw.groupMessageRetentionDays <= 365
    ? raw.groupMessageRetentionDays
    : DEFAULT_GROUP_MESSAGE_RETENTION_DAYS;
  return {
    ...rest,
    hasTinyfishKey: raw.hasTinyfishKey ?? false,
    tinyfishKeyHint: raw.tinyfishKeyHint ?? '',
    tavilyKeyCount: raw.tavilyKeyCount ?? (raw.hasTavilyKey ? 1 : 0),
    tinyfishKeyCount: raw.tinyfishKeyCount ?? 0,
    searchProviders: normalizeSearchProviders(raw.searchProviders),
    groupChatSearch: raw.groupChatSearch === 'forbidden' ? 'forbidden' : 'allowed',
    groupMessageRetentionDays,
    ...(groupPolicies ? { groupPolicies } : {}),
  };
}

export function writeDeploymentManifest(config: ManagedAdminConfigFile, appRoot: string, configPathOverride?: string): void {
  writeJsonFile(config.manifestPath, {
    schemaVersion: 1 as const,
    deploymentId: config.deploymentId,
    applicationRoot: resolve(appRoot),
    configPath: configPathOverride ?? join(config.workspaceDir, 'managed-settings.ps1'),
    database: config.directories.database,
    group: config.onebot.primaryGroup,
    groups: [...config.onebot.groups],
    ...(config.onebot.groupAliases && Object.keys(config.onebot.groupAliases).length > 0 ? { groupAliases: config.onebot.groupAliases } : {}),
    selfId: config.onebot.enabled ? config.onebot.selfId : '0',
    logDirectory: config.directories.logDirectory,
    stateDirectory: config.directories.stateDirectory,
  });
}

export async function buildRuntimeConfigPatch(config: ManagedAdminConfigFile, cipher: SecretCipher): Promise<RuntimeConfigPatch> {
  const onebotToken = config.onebot.enabled && config.onebot.hasToken
    ? await readEncryptedSecret(config.workspaceDir, 'onebot-token', cipher)
    : undefined;
  return {
    workspaceDir: config.workspaceDir, manifestPath: config.manifestPath, database: config.directories.database,
    group: config.onebot.primaryGroup, groups: config.onebot.groups,
    ...(config.onebot.groupAliases ? { groupAliases: config.onebot.groupAliases } : {}),
    backupDir: config.directories.backupDir, captureDir: config.directories.captureDir,
    ...(config.directories.inventoryPath ? { inventoryPath: config.directories.inventoryPath } : {}),
    ...(config.onebot.enabled && config.onebot.wsUrl ? { onebotWsUrl: config.onebot.wsUrl } : {}),
    ...(onebotToken ? { onebotToken } : {}),
    ...(config.onebot.webuiUrl ? { onebotWebuiUrl: config.onebot.webuiUrl } : {}),
    onebotEnabled: config.onebot.enabled,
    phoenixUiUrl: derivePhoenixUiUrl(config.tracing),
    setupRequired: false,
  };
}
