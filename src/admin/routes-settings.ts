import { existsSync, mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { DEFAULT_GROUP_MESSAGE_RETENTION_DAYS } from '../boundary/access.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { parseApiKeyList } from '../knowledge/public-web.ts';
import type { QqbotMcpConfig } from '../mcp/config.ts';
import type { QqbotMcpDeps } from '../mcp/shared.ts';
import { assertLoopbackTraceEndpoint } from './admin-feature-types.ts';
import { adminAppRoot, type QqbotAdminConfig } from './config.ts';
import { HttpError, readJsonBody, sendOk } from './http-utils.ts';
import { probeModelConnectivity, type ModelProber } from './model-probe.ts';
import { probeOneBotQqStatus, type QqStatusProber } from './qq-status.ts';
import { probeSearchConnectivity, type SearchProber } from './search-probe.ts';
import {
  importManifestSchema,
  initializeSchema,
  saveAccessSchema,
  saveDirectoriesSchema,
  saveModelsSchema,
  saveOneBotSchema,
  saveTracingSchema,
  testModelSchema,
  testOneBotSchema,
  testSearchSchema,
} from './settings-schemas.ts';
import {
  createWindowsDpapiCipher,
  deleteEncryptedSecret,
  maskSecretHint,
  readEncryptedSecret,
  writeEncryptedSecret,
  type SecretCipher,
} from './secret-store.ts';
import {
  assertManagedLocalPath,
  assertUrl,
  defaultAdminStatePath,
  defaultWorkspaceDir,
  importExistingManifest,
  initializeWorkspace,
  isValidToken,
  maskSecretListHint,
  normalizeGroupConfig,
  normalizeModelProfile,
  normalizeSearchProviders,
  persistManagedConfig,
  readAdminConfig,
  type ManagedAdminConfigFile,
  type ManagedDirectories,
  type ModelProfileConfig,
  type RuntimeConfigPatch,
} from './workspace-store.ts';
import {
  assertModelProbeTarget,
  normalizeGroupPolicies,
  resolveOneBotProbeTarget,
  type ManagedGroupAccessOverride,
} from './workspace-store-helpers.ts';

export interface MutableAdminState {
  config: QqbotAdminConfig;
}

export interface SettingsRouterDeps extends QqbotMcpDeps {
  readonly cipher?: SecretCipher;
  readonly probeModel?: ModelProber;
  readonly probeQqStatus?: QqStatusProber;
  readonly probeSearch?: SearchProber;
  readonly onConfigChanged?: () => void;
}

export function requireReadyConfig(state: MutableAdminState): QqbotAdminConfig & QqbotMcpConfig {
  const { config } = state;
  if (config.setupRequired || !config.database || !config.group) {
    throw new HttpError(409, 'SETUP_REQUIRED', 'Workspace setup is required first');
  }
  return config as QqbotAdminConfig & QqbotMcpConfig;
}

function assertWritable(state: MutableAdminState): void {
  if (state.config.readonly) {
    throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
  }
}

async function loadOrBootstrapManagedConfig(state: MutableAdminState, cipher: SecretCipher): Promise<ManagedAdminConfigFile> {
  if (state.config.setupRequired || !state.config.workspaceDir) {
    throw new HttpError(409, 'SETUP_REQUIRED', 'Workspace setup is required first');
  }
  const current = readAdminConfig(state.config.workspaceDir);
  if (current) return current;
  if (state.config.manifestPath && existsSync(state.config.manifestPath)) {
    const imported = await importExistingManifest(state.config.manifestPath, workspaceDeps(state, cipher));
    applyPatch(state, imported.runtimeConfigPatch);
    return imported.settings;
  }
  throw new HttpError(409, 'SETUP_REQUIRED', 'Workspace admin-config.json is missing');
}

function applyPatch(state: MutableAdminState, patch: RuntimeConfigPatch): void {
  state.config = { ...state.config, ...patch };
}

function workspaceDeps(state: MutableAdminState, cipher: SecretCipher) {
  return {
    stateFilePath: state.config.stateFilePath ?? defaultAdminStatePath(),
    appRoot: adminAppRoot,
    cipher,
  };
}

async function handleInitialize(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const body = initializeSchema.parse(await readJsonBody(req, 65_536));
  const result = await initializeWorkspace(body, workspaceDeps(state, cipher));
  applyPatch(state, result.runtimeConfigPatch);
  deps.onConfigChanged?.();
  sendOk(res, { settings: result.settings, setupRequired: false });
}

async function handleImportManifest(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const body = importManifestSchema.parse(await readJsonBody(req, 16_384));
  const result = await importExistingManifest(body.manifestPath, workspaceDeps(state, cipher));
  applyPatch(state, result.runtimeConfigPatch);
  deps.onConfigChanged?.();
  sendOk(res, { settings: result.settings, setupRequired: false });
}

async function handleSaveModels(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const current = await loadOrBootstrapManagedConfig(state, cipher);
  const body = saveModelsSchema.parse(await readJsonBody(req, 65_536));
  const existingById = new Map(current.models.profiles.map(p => [p.id, p]));
  const profiles: ModelProfileConfig[] = [];
  for (const item of body.profiles) {
    profiles.push(await normalizeModelProfile(item, existingById.get(item.id.trim().toLowerCase()), current.workspaceDir, cipher));
  }
  if (!profiles.some(p => p.id === body.activeProfileId)) throw new HttpError(400, 'VALIDATION_ERROR', 'activeProfileId not found');
  if (body.fallbackProfileId) {
    if (body.fallbackProfileId === body.activeProfileId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'fallbackProfileId must differ from activeProfileId');
    }
    if (!profiles.some(p => p.id === body.fallbackProfileId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'fallbackProfileId not found');
    }
  }
  if (body.dreamProfileId && !profiles.some(p => p.id === body.dreamProfileId)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'dreamProfileId not found');
  }
  const result = await persistManagedConfig({
    ...current,
    models: {
      activeProfileId: body.activeProfileId,
      ...(body.fallbackProfileId ? { fallbackProfileId: body.fallbackProfileId } : {}),
      ...(body.dreamProfileId ? { dreamProfileId: body.dreamProfileId } : {}),
      profiles,
    },
  }, adminAppRoot, cipher, true);
  applyPatch(state, result.runtimeConfigPatch);
  deps.onConfigChanged?.();
  sendOk(res, { settings: result.settings });
}

async function handleSaveOneBot(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const current = await loadOrBootstrapManagedConfig(state, cipher);
  const body = saveOneBotSchema.parse(await readJsonBody(req, 32_768));
  const selfId = body.enabled ? (body.selfId?.trim() || '') : '0';
  if (!isValidToken(selfId, true, 20)) throw new HttpError(400, 'VALIDATION_ERROR', 'selfId must be 1..20 digits');
  const groupInfo = normalizeGroupConfig(body.groups, body.primaryGroup, body.groupAliases);
  const wsUrl = body.enabled && body.wsUrl?.trim() ? assertUrl(body.wsUrl, 'wsUrl', ['ws:', 'wss:']) : (body.enabled ? current.onebot.wsUrl : '');
  let hasToken = current.onebot.hasToken;
  let tokenHint = current.onebot.tokenHint;
  if (body.clearToken) {
    deleteEncryptedSecret(current.workspaceDir, 'onebot-token');
    hasToken = false;
    tokenHint = '';
  } else if (body.token?.trim()) {
    const tok = body.token.trim();
    await writeEncryptedSecret(current.workspaceDir, 'onebot-token', tok, cipher);
    hasToken = true;
    tokenHint = maskSecretHint(tok);
  }
  const webuiUrl = body.webuiUrl === '' ? undefined : body.webuiUrl ? assertUrl(body.webuiUrl, 'webuiUrl', ['http:', 'https:']) : current.onebot.webuiUrl;
  const longReplyForwardEnabled = body.longReplyForwardEnabled ?? current.onebot.longReplyForwardEnabled ?? false;
  const longReplyForwardThreshold = body.longReplyForwardThreshold ?? current.onebot.longReplyForwardThreshold ?? 1500;
  const result = await persistManagedConfig({
    ...current,
    onebot: {
      enabled: body.enabled, selfId, groups: groupInfo.groups, primaryGroup: groupInfo.primaryGroup,
      ...(groupInfo.groupAliases ? { groupAliases: groupInfo.groupAliases } : {}),
      wsUrl, hasToken, tokenHint, ...(webuiUrl ? { webuiUrl } : {}),
      longReplyForwardEnabled, longReplyForwardThreshold,
    },
  }, adminAppRoot, cipher, true);
  applyPatch(state, result.runtimeConfigPatch);
  deps.onConfigChanged?.();
  sendOk(res, { settings: result.settings });
}

async function handleSaveAccess(state: MutableAdminState, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const current = await loadOrBootstrapManagedConfig(state, cipher);
  const body = saveAccessSchema.parse(await readJsonBody(req, 32_768));
  let hasTavilyKey = current.webAndAccess.hasTavilyKey;
  let tavilyKeyHint = current.webAndAccess.tavilyKeyHint;
  let tavilyKeyCount = current.webAndAccess.tavilyKeyCount ?? (current.webAndAccess.hasTavilyKey ? 1 : 0);
  if (body.clearTavilyKey) {
    deleteEncryptedSecret(current.workspaceDir, 'tavily-api-key');
    hasTavilyKey = false;
    tavilyKeyHint = '';
    tavilyKeyCount = 0;
  } else {
    const tavilyKeys = parseApiKeyList(body.tavilyKey);
    if (tavilyKeys.length > 0) {
      await writeEncryptedSecret(current.workspaceDir, 'tavily-api-key', tavilyKeys.join('\n'), cipher);
      hasTavilyKey = true;
      tavilyKeyHint = maskSecretListHint(tavilyKeys);
      tavilyKeyCount = tavilyKeys.length;
    }
  }
  let hasTinyfishKey = current.webAndAccess.hasTinyfishKey ?? false;
  let tinyfishKeyHint = current.webAndAccess.tinyfishKeyHint ?? '';
  let tinyfishKeyCount = current.webAndAccess.tinyfishKeyCount ?? (hasTinyfishKey ? 1 : 0);
  if (body.clearTinyfishKey) {
    deleteEncryptedSecret(current.workspaceDir, 'tinyfish-api-key');
    hasTinyfishKey = false;
    tinyfishKeyHint = '';
    tinyfishKeyCount = 0;
  } else {
    const tinyfishKeys = parseApiKeyList(body.tinyfishKey);
    if (tinyfishKeys.length > 0) {
      await writeEncryptedSecret(current.workspaceDir, 'tinyfish-api-key', tinyfishKeys.join('\n'), cipher);
      hasTinyfishKey = true;
      tinyfishKeyHint = maskSecretListHint(tinyfishKeys);
      tinyfishKeyCount = tinyfishKeys.length;
    }
  }
  const searchProviders = normalizeSearchProviders(body.searchProviders ?? current.webAndAccess.searchProviders);
  let groupPolicies: Readonly<Record<string, ManagedGroupAccessOverride>> | undefined;
  if (body.groupPolicies !== undefined) {
    try {
      groupPolicies = normalizeGroupPolicies(body.groupPolicies, current.onebot.groups);
    } catch (error) {
      throw new HttpError(400, 'VALIDATION_ERROR', error instanceof Error ? error.message : 'Invalid groupPolicies');
    }
  } else {
    groupPolicies = current.webAndAccess.groupPolicies;
  }
  const result = await persistManagedConfig({
    ...current,
    webAndAccess: {
      publicWebEnabled: body.publicWebEnabled,
      hasTavilyKey, tavilyKeyHint, tavilyKeyCount,
      hasTinyfishKey, tinyfishKeyHint, tinyfishKeyCount,
      searchProviders,
      adminIds: body.adminIds, channelClearance: body.channelClearance,
      groupChatSearch: body.groupChatSearch ?? current.webAndAccess.groupChatSearch ?? 'allowed',
      groupMessageRetentionDays: body.groupMessageRetentionDays ?? current.webAndAccess.groupMessageRetentionDays ?? DEFAULT_GROUP_MESSAGE_RETENTION_DAYS,
      ...(groupPolicies ? { groupPolicies } : {}),
    },
  }, adminAppRoot, cipher, true);
  applyPatch(state, result.runtimeConfigPatch);
  sendOk(res, { settings: result.settings });
}

async function handleSaveDirectories(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const current = await loadOrBootstrapManagedConfig(state, cipher);
  const body = saveDirectoriesSchema.parse(await readJsonBody(req, 16_384));
  const directories: ManagedDirectories = {
    workspaceDir: current.workspaceDir,
    database: assertManagedLocalPath(body.database, 'database', adminAppRoot),
    backupDir: assertManagedLocalPath(body.backupDir, 'backupDir', adminAppRoot),
    logDirectory: assertManagedLocalPath(body.logDirectory, 'logDirectory', adminAppRoot),
    stateDirectory: assertManagedLocalPath(body.stateDirectory, 'stateDirectory', adminAppRoot),
    captureDir: assertManagedLocalPath(body.captureDir, 'captureDir', adminAppRoot),
    ...(body.inventoryPath?.trim() ? { inventoryPath: assertManagedLocalPath(body.inventoryPath, 'inventoryPath', adminAppRoot) } : {}),
  };
  for (const dir of [dirname(directories.database), directories.backupDir, directories.logDirectory, directories.stateDirectory, directories.captureDir]) {
    mkdirSync(dir, { recursive: true });
  }
  if (!existsSync(directories.database)) new KnowledgeStore(directories.database).close();
  const result = await persistManagedConfig({ ...current, directories }, adminAppRoot, cipher, current.managedConfigActive);
  applyPatch(state, result.runtimeConfigPatch);
  deps.onConfigChanged?.();
  sendOk(res, { settings: result.settings });
}

async function handleSaveTracing(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const current = await loadOrBootstrapManagedConfig(state, cipher);
  const body = saveTracingSchema.parse(await readJsonBody(req, 16_384));
  let endpoint: string;
  let captureDir: string;
  try {
    endpoint = assertLoopbackTraceEndpoint(body.endpoint);
    captureDir = body.captureDir
      ? assertManagedLocalPath(body.captureDir, 'captureDir', adminAppRoot)
      : current.directories.captureDir;
  } catch (error) {
    throw new HttpError(400, 'VALIDATION_ERROR', error instanceof Error ? error.message : 'Invalid tracing settings');
  }
  mkdirSync(captureDir, { recursive: true });
  const result = await persistManagedConfig({
    ...current,
    directories: { ...current.directories, captureDir },
    tracing: { enabled: body.enabled, endpoint },
  }, adminAppRoot, cipher, true);
  applyPatch(state, result.runtimeConfigPatch);
  deps.onConfigChanged?.();
  sendOk(res, { settings: result.settings });
}

async function handleTestModel(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const body = testModelSchema.parse(await readJsonBody(req, 16_384));
  let apiKey = body.apiKey?.trim() || '';
  const profileId = body.profileId?.trim().toLowerCase();
  const savedProfile = !apiKey && profileId && state.config.workspaceDir
    ? readAdminConfig(state.config.workspaceDir)?.models.profiles.find(p => p.id === profileId)
    : undefined;
  const baseUrl = assertModelProbeTarget(body.baseUrl, savedProfile?.baseUrl, !apiKey);
  if (!apiKey && savedProfile && state.config.workspaceDir) {
    apiKey = (await readEncryptedSecret(state.config.workspaceDir, `model-${savedProfile.id}`, cipher)) ?? '';
  }
  if (!apiKey) throw new HttpError(400, 'VALIDATION_ERROR', 'API key is required to test model connectivity');
  const prober = deps.probeModel ?? probeModelConnectivity;
  sendOk(res, await prober({
    baseUrl, model: body.model, apiKey, toolMode: body.toolMode,
    reasoningEffort: body.reasoningEffort, maxOutputTokens: body.maxOutputTokens, timeoutMs: body.timeoutMs,
  }));
}

async function handleTestOneBot(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const body = testOneBotSchema.parse(await readJsonBody(req, 16_384));
  if (deps.probeQqStatus) { sendOk(res, await deps.probeQqStatus()); return; }
  const savedWsUrl = state.config.onebotWsUrl?.trim()
    || (state.config.workspaceDir ? readAdminConfig(state.config.workspaceDir)?.onebot.wsUrl?.trim() : undefined)
    || '';
  const explicitToken = body.token?.trim() || '';
  const { wsUrl, allowLoopback } = resolveOneBotProbeTarget(body.wsUrl?.trim() || '', savedWsUrl, Boolean(explicitToken));
  let token = explicitToken || state.config.onebotToken || '';
  if (!token && state.config.workspaceDir) {
    token = (await readEncryptedSecret(state.config.workspaceDir, 'onebot-token', cipher)) ?? '';
  }
  sendOk(res, await probeOneBotQqStatus(wsUrl, token, { now: deps.now, allowLoopback }));
}

async function handleTestSearch(state: MutableAdminState, deps: SettingsRouterDeps, cipher: SecretCipher, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(state);
  const body = testSearchSchema.parse(await readJsonBody(req, 16_384));
  const secretId = body.provider === 'tinyfish' ? 'tinyfish-api-key' : 'tavily-api-key';
  let rawKeys = body.apiKey?.trim() || '';
  if (!rawKeys && state.config.workspaceDir) {
    rawKeys = (await readEncryptedSecret(state.config.workspaceDir, secretId, cipher)) ?? '';
  }
  const apiKeys = parseApiKeyList(rawKeys);
  if (apiKeys.length === 0) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'API key is required to test search connectivity');
  }
  const prober = deps.probeSearch ?? probeSearchConnectivity;
  sendOk(res, await prober({
    provider: body.provider,
    apiKeys,
    ...(body.query ? { query: body.query } : {}),
  }));
}

export function createSettingsRouter(state: MutableAdminState, deps: SettingsRouterDeps) {
  const cipher = deps.cipher ?? createWindowsDpapiCipher();
  return async function routeSettings(method: string, pathname: string, _url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (method === 'GET' && pathname === '/api/setup/status') {
      sendOk(res, {
        setupRequired: Boolean(state.config.setupRequired),
        defaultWorkspaceDir: state.config.defaultWorkspaceDir ?? defaultWorkspaceDir(),
        ...(state.config.workspaceDir ? { workspaceDir: state.config.workspaceDir } : {}),
        ...(state.config.manifestPath ? { manifestPath: state.config.manifestPath } : {}),
        readonly: state.config.readonly,
      });
      return true;
    }
    if (method === 'POST' && pathname === '/api/setup/initialize') { await handleInitialize(state, deps, cipher, req, res); return true; }
    if (method === 'POST' && pathname === '/api/setup/import-manifest') { await handleImportManifest(state, deps, cipher, req, res); return true; }
    if (method === 'GET' && pathname === '/api/settings') { sendOk(res, await loadOrBootstrapManagedConfig(state, cipher)); return true; }
    if (method === 'PUT' && pathname === '/api/settings/models') { await handleSaveModels(state, deps, cipher, req, res); return true; }
    if (method === 'PUT' && pathname === '/api/settings/onebot') { await handleSaveOneBot(state, deps, cipher, req, res); return true; }
    if (method === 'PUT' && pathname === '/api/settings/access') { await handleSaveAccess(state, cipher, req, res); return true; }
    if (method === 'PUT' && pathname === '/api/settings/directories') { await handleSaveDirectories(state, deps, cipher, req, res); return true; }
    if (method === 'PUT' && pathname === '/api/settings/tracing') { await handleSaveTracing(state, deps, cipher, req, res); return true; }
    if (method === 'POST' && pathname === '/api/settings/test-model') { await handleTestModel(state, deps, cipher, req, res); return true; }
    if (method === 'POST' && pathname === '/api/settings/test-onebot') { await handleTestOneBot(state, deps, cipher, req, res); return true; }
    if (method === 'POST' && pathname === '/api/settings/test-search') { await handleTestSearch(state, deps, cipher, req, res); return true; }
    return false;
  };
}
