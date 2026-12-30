import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { groupScope, parseGroupScopes, type GroupScope } from '../agent/domain.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { parseApiKeyList } from '../knowledge/public-web.ts';
import { DEFAULT_MODEL_TIMEOUT_MS } from '../model/model-settings.ts';
import { deleteEncryptedSecret, isValidSecretId, maskSecretHint, writeEncryptedSecret, type SecretCipher } from './secret-store.ts';
import {
  defaultDreamSchedule,
  defaultTracingConfig,
} from './admin-feature-types.ts';
import { writeManagedSettingsPs1 } from './managed-settings.ts';
import {
  assertManagedLocalPath,
  assertUrl,
  buildRuntimeConfigPatch,
  hasControlChars,
  hasUnicodeSingleQuotes,
  hydrateWebAndAccess,
  isValidToken,
  maskSecretListHint,
  normalizeSearchProviders,
  writeAdminState,
  writeDeploymentManifest,
  writeJsonFile,
  type AdminStateFile,
  type ManagedAdminConfigFile,
  type ManagedDirectories,
  type ManagedOneBotConfig,
  type ManagedSearchProviderConfig,
  type ManagedWebAndAccessConfig,
  type ModelProfileConfig,
  type ReasoningEffort,
  type RuntimeConfigPatch,
} from './workspace-store-helpers.ts';

export {
  assertManagedLocalPath,
  assertUrl,
  isValidToken,
  maskSecretListHint,
  normalizeSearchProviders,
};
export type {
  AdminStateFile,
  ManagedAdminConfigFile,
  ManagedDirectories,
  ManagedOneBotConfig,
  ManagedSearchProviderConfig,
  ManagedWebAndAccessConfig,
  ModelProfileConfig,
  ReasoningEffort,
  RuntimeConfigPatch,
};
export interface ModelProfileInput {
  readonly id: string; readonly label: string; readonly provider?: 'openai';
  readonly baseUrl: string; readonly model: string; readonly apiKey?: string; readonly clearApiKey?: boolean;
  readonly toolMode?: 'native' | 'json'; readonly reasoningEffort?: ReasoningEffort;
  readonly maxOutputTokens?: number; readonly supportsVision?: boolean; readonly timeoutMs?: number;
}
export interface WorkspaceDeps {
  readonly stateFilePath: string; readonly appRoot: string; readonly cipher: SecretCipher;
}

const DEFAULT_GROUP = groupScope('local-default');

export function defaultWorkspaceDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.LOCALAPPDATA || homedir(), 'QQBot');
}

export function defaultAdminStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultWorkspaceDir(env), 'admin-state.json');
}

export function readAdminState(stateFilePath: string): AdminStateFile {
  if (!existsSync(stateFilePath)) return { schemaVersion: 1 };
  const raw = JSON.parse(readFileSync(stateFilePath, 'utf8')) as Partial<AdminStateFile>;
  return {
    schemaVersion: 1,
    ...(typeof raw.activeWorkspaceDir === 'string' ? { activeWorkspaceDir: raw.activeWorkspaceDir } : {}),
    ...(typeof raw.activeManifestPath === 'string' ? { activeManifestPath: raw.activeManifestPath } : {}),
  };
}

export function readAdminConfig(workspaceDir: string): ManagedAdminConfigFile | undefined {
  const target = join(workspaceDir, 'admin-config.json');
  if (!existsSync(target)) return undefined;
  const raw = JSON.parse(readFileSync(target, 'utf8')) as ManagedAdminConfigFile;
  return {
    ...raw,
    onebot: {
      ...raw.onebot,
      longReplyForwardEnabled: raw.onebot.longReplyForwardEnabled ?? false,
      longReplyForwardThreshold: raw.onebot.longReplyForwardThreshold ?? 1500,
    },
    tracing: raw.tracing ?? defaultTracingConfig(),
    dreamSchedule: raw.dreamSchedule ?? defaultDreamSchedule(),
    webAndAccess: hydrateWebAndAccess(raw.webAndAccess),
  };
}

export function normalizeGroupConfig(rawGroups?: readonly string[], rawPrimary?: string, rawAliases?: Readonly<Record<string, string>>) {
  const groups = rawGroups && rawGroups.length > 0 ? parseGroupScopes(rawGroups) : [DEFAULT_GROUP];
  const primaryGroup = rawPrimary ? groupScope(rawPrimary) : groups[0]!;
  if (!groups.includes(primaryGroup)) throw new Error('primaryGroup must be included in groups');
  if (!rawAliases || Object.keys(rawAliases).length === 0) return { groups, primaryGroup };
  const aliases: Record<string, GroupScope> = {};
  for (const [k, v] of Object.entries(rawAliases)) {
    const key = k.trim();
    if (!key || key.length > 64 || hasControlChars(key)) throw new Error('Invalid group alias');
    const target = groupScope(v);
    if (!groups.includes(target)) throw new Error('Group alias target must be in groups');
    aliases[key] = target;
  }
  return { groups, primaryGroup, groupAliases: aliases };
}

export async function normalizeModelProfile(
  input: ModelProfileInput,
  existing: ModelProfileConfig | undefined,
  workspaceDir: string,
  cipher: SecretCipher,
): Promise<ModelProfileConfig> {
  const id = input.id.trim().toLowerCase();
  if (!isValidSecretId(id)) throw new Error('Model profile id must match [a-z0-9_-]{1,64}');
  const baseUrl = assertUrl(input.baseUrl, 'model.baseUrl', ['https:'], true);
  const model = input.model.trim();
  if (!model || hasControlChars(model) || hasUnicodeSingleQuotes(model)) {
    throw new Error('Model ID must not contain control characters or Unicode single quotes');
  }
  let hasApiKey = existing?.hasApiKey ?? false;
  let apiKeyHint = existing?.apiKeyHint ?? '';
  if (input.clearApiKey) {
    deleteEncryptedSecret(workspaceDir, `model-${id}`);
    hasApiKey = false;
    apiKeyHint = '';
  } else if (input.apiKey?.trim()) {
    const secret = input.apiKey.trim();
    await writeEncryptedSecret(workspaceDir, `model-${id}`, secret, cipher);
    hasApiKey = true;
    apiKeyHint = maskSecretHint(secret);
  }
  return {
    id, label: input.label.trim() || id, provider: 'openai', baseUrl, model, hasApiKey, apiKeyHint,
    toolMode: input.toolMode ?? existing?.toolMode ?? 'native',
    reasoningEffort: input.reasoningEffort ?? existing?.reasoningEffort ?? 'low',
    maxOutputTokens: input.maxOutputTokens ?? existing?.maxOutputTokens ?? 1800,
    supportsVision: input.supportsVision ?? existing?.supportsVision ?? true,
    timeoutMs: input.timeoutMs ?? existing?.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS,
  };
}

export async function persistManagedConfig(
  next: ManagedAdminConfigFile,
  appRoot: string,
  cipher: SecretCipher,
  activateManaged: boolean,
): Promise<{ readonly settings: ManagedAdminConfigFile; readonly runtimeConfigPatch: RuntimeConfigPatch }> {
  const updated: ManagedAdminConfigFile = activateManaged ? { ...next, managedConfigActive: true } : next;
  if (updated.managedConfigActive) {
    writeManagedSettingsPs1(updated);
    writeDeploymentManifest(updated, appRoot);
  } else {
    writeDeploymentManifest(updated, appRoot, updated.previousConfigPath);
  }
  writeJsonFile(join(updated.workspaceDir, 'admin-config.json'), updated);
  return { settings: updated, runtimeConfigPatch: await buildRuntimeConfigPatch(updated, cipher) };
}

export interface InitializeWorkspaceInput {
  readonly workspaceDir?: string; readonly deploymentId?: string; readonly model: ModelProfileInput;
  readonly onebot?: { readonly enabled: boolean; readonly selfId?: string; readonly groups?: readonly string[]; readonly primaryGroup?: string; readonly groupAliases?: Readonly<Record<string, string>>; readonly wsUrl?: string; readonly token?: string; readonly webuiUrl?: string };
  readonly webAndAccess?: { readonly publicWebEnabled?: boolean; readonly tavilyKey?: string; readonly tinyfishKey?: string; readonly searchProviders?: readonly ManagedSearchProviderConfig[]; readonly adminIds?: readonly string[]; readonly channelClearance?: 'public' | 'private' };
}

export async function initializeWorkspace(input: InitializeWorkspaceInput, deps: WorkspaceDeps) {
  const workspaceDir = assertManagedLocalPath(input.workspaceDir || defaultWorkspaceDir(), 'workspaceDir', deps.appRoot);
  const deploymentId = (input.deploymentId ?? 'local-main').trim();
  if (!isValidToken(deploymentId, false, 64)) throw new Error('Invalid deploymentId');
  const dirs: ManagedDirectories = {
    workspaceDir, database: join(workspaceDir, 'data', 'knowledge.sqlite'), backupDir: join(workspaceDir, 'backups'),
    logDirectory: join(workspaceDir, 'logs'), stateDirectory: join(workspaceDir, 'state'), captureDir: join(workspaceDir, 'captures'),
  };
  for (const dir of [workspaceDir, dirname(dirs.database), dirs.backupDir, dirs.logDirectory, dirs.stateDirectory, dirs.captureDir, join(workspaceDir, 'secrets')]) {
    mkdirSync(dir, { recursive: true });
  }
  if (!existsSync(dirs.database)) new KnowledgeStore(dirs.database).close();
  const profile = await normalizeModelProfile(input.model, undefined, workspaceDir, deps.cipher);
  const obEnabled = input.onebot?.enabled ?? false;
  const selfId = obEnabled ? (input.onebot?.selfId?.trim() || '0') : '0';
  if (!isValidToken(selfId, true, 20)) throw new Error('selfId must be 1..20 digits');
  const obGroups = normalizeGroupConfig(input.onebot?.groups, input.onebot?.primaryGroup, input.onebot?.groupAliases);
  const wsUrl = obEnabled && input.onebot?.wsUrl ? assertUrl(input.onebot.wsUrl, 'wsUrl', ['ws:', 'wss:']) : '';
  const obTok = obEnabled ? input.onebot?.token?.trim() : undefined;
  if (obTok) await writeEncryptedSecret(workspaceDir, 'onebot-token', obTok, deps.cipher);
  const tavilyKeys = parseApiKeyList(input.webAndAccess?.tavilyKey);
  const tinyfishKeys = parseApiKeyList(input.webAndAccess?.tinyfishKey);
  if (tavilyKeys.length > 0) await writeEncryptedSecret(workspaceDir, 'tavily-api-key', tavilyKeys.join('\n'), deps.cipher);
  if (tinyfishKeys.length > 0) await writeEncryptedSecret(workspaceDir, 'tinyfish-api-key', tinyfishKeys.join('\n'), deps.cipher);
  const adminIds = (input.webAndAccess?.adminIds ?? []).map(s => s.trim()).filter(Boolean);
  for (const adminId of adminIds) {
    if (!isValidToken(adminId, true, 32)) throw new Error('adminIds entries must be 1..32 ASCII digits');
  }
  const config: ManagedAdminConfigFile = {
    schemaVersion: 1, workspaceDir, manifestPath: join(workspaceDir, 'deployment.json'), deploymentId, managedConfigActive: true, directories: dirs,
    models: { activeProfileId: profile.id, profiles: [profile] },
    onebot: {
      enabled: obEnabled, selfId, groups: obGroups.groups, primaryGroup: obGroups.primaryGroup,
      ...(obGroups.groupAliases ? { groupAliases: obGroups.groupAliases } : {}), wsUrl,
      hasToken: Boolean(obTok), tokenHint: obTok ? maskSecretHint(obTok) : '',
      ...(input.onebot?.webuiUrl?.trim() ? { webuiUrl: assertUrl(input.onebot.webuiUrl, 'webuiUrl', ['http:', 'https:']) } : {}),
    },
    webAndAccess: {
      publicWebEnabled: input.webAndAccess?.publicWebEnabled ?? false,
      hasTavilyKey: tavilyKeys.length > 0, tavilyKeyHint: maskSecretListHint(tavilyKeys), tavilyKeyCount: tavilyKeys.length,
      hasTinyfishKey: tinyfishKeys.length > 0, tinyfishKeyHint: maskSecretListHint(tinyfishKeys), tinyfishKeyCount: tinyfishKeys.length,
      searchProviders: normalizeSearchProviders(input.webAndAccess?.searchProviders),
      adminIds, channelClearance: input.webAndAccess?.channelClearance ?? 'private',
    },
    tracing: defaultTracingConfig(),
    dreamSchedule: defaultDreamSchedule(),
  };
  writeAdminState(deps.stateFilePath, { schemaVersion: 1, activeWorkspaceDir: workspaceDir, activeManifestPath: config.manifestPath });
  return persistManagedConfig(config, deps.appRoot, deps.cipher, true);
}

const manifestImportSchema = z.object({
  schemaVersion: z.literal(1), deploymentId: z.string().min(1).max(64), applicationRoot: z.string().min(1).max(1024),
  configPath: z.string().min(1).max(1024), database: z.string().min(1).max(1024),
  group: z.string().min(1).max(64).optional(), groups: z.array(z.string().min(1).max(64)).min(1).max(32).optional(),
  groupAliases: z.record(z.string().min(1).max(64), z.string().min(1).max(64)).optional(),
  selfId: z.string().min(1).max(20), logDirectory: z.string().min(1).max(1024), stateDirectory: z.string().min(1).max(1024),
  acceptanceCasePath: z.string().min(1).max(1024).optional(),
}).strict();

export async function importExistingManifest(rawManifestPath: string, deps: WorkspaceDeps) {
  const manifestPath = assertManagedLocalPath(rawManifestPath, 'manifestPath', deps.appRoot);
  const stat = statSync(manifestPath);
  if (!stat.isFile() || stat.size > 65_536) throw new Error('Invalid deployment manifest file');
  const parsed = manifestImportSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  if (!isValidToken(parsed.deploymentId, false, 64) || !isValidToken(parsed.selfId, true, 20)) throw new Error('Invalid deploymentId or selfId in manifest');
  const workspaceDir = assertManagedLocalPath(dirname(manifestPath), 'workspaceDir', deps.appRoot);
  const groupInfo = normalizeGroupConfig(parsed.groups, parsed.group, parsed.groupAliases);
  const existing = readAdminConfig(workspaceDir);
  const config: ManagedAdminConfigFile = {
    schemaVersion: 1, workspaceDir, manifestPath, deploymentId: parsed.deploymentId,
    managedConfigActive: existing?.managedConfigActive ?? false, previousConfigPath: existing?.previousConfigPath ?? parsed.configPath,
    directories: {
      workspaceDir, database: assertManagedLocalPath(parsed.database, 'database', deps.appRoot),
      backupDir: existing?.directories.backupDir ?? join(workspaceDir, 'backups'), logDirectory: assertManagedLocalPath(parsed.logDirectory, 'logDirectory', deps.appRoot),
      stateDirectory: assertManagedLocalPath(parsed.stateDirectory, 'stateDirectory', deps.appRoot), captureDir: existing?.directories.captureDir ?? join(workspaceDir, 'captures'),
      ...(existing?.directories.inventoryPath ? { inventoryPath: existing.directories.inventoryPath } : {}),
    },
    models: existing?.models ?? { activeProfileId: 'default', profiles: [] },
    onebot: {
      enabled: parsed.selfId !== '0', selfId: parsed.selfId, groups: groupInfo.groups, primaryGroup: groupInfo.primaryGroup,
      ...(groupInfo.groupAliases ? { groupAliases: groupInfo.groupAliases } : {}),
      wsUrl: existing?.onebot.wsUrl ?? '', hasToken: existing?.onebot.hasToken ?? false, tokenHint: existing?.onebot.tokenHint ?? '',
      ...(existing?.onebot.webuiUrl ? { webuiUrl: existing.onebot.webuiUrl } : {}),
    },
    webAndAccess: hydrateWebAndAccess(existing?.webAndAccess ?? { publicWebEnabled: false, hasTavilyKey: false, tavilyKeyHint: '', adminIds: [], channelClearance: 'private' }),
    tracing: existing?.tracing ?? defaultTracingConfig(),
    dreamSchedule: existing?.dreamSchedule ?? defaultDreamSchedule(),
  };
  writeJsonFile(join(workspaceDir, 'admin-config.json'), config);
  writeAdminState(deps.stateFilePath, { schemaVersion: 1, activeWorkspaceDir: workspaceDir, activeManifestPath: manifestPath });
  return { settings: config, runtimeConfigPatch: await buildRuntimeConfigPatch(config, deps.cipher) };
}
