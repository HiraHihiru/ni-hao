import { existsSync } from 'node:fs';
import { resolve, dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseMcpConfig, type QqbotMcpConfig } from '../mcp/config.ts';
import { derivePhoenixUiUrl } from './admin-feature-types.ts';
import {
  defaultAdminStatePath,
  defaultWorkspaceDir,
  readAdminConfig,
  readAdminState,
} from './workspace-store.ts';

export const adminAppRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export interface QqbotAdminConfig extends Omit<QqbotMcpConfig, 'database' | 'group'> {
  readonly database?: string;
  readonly group?: QqbotMcpConfig['group'];
  readonly setupRequired?: boolean;
  readonly stateFilePath?: string;
  readonly defaultWorkspaceDir?: string;
  readonly workspaceDir?: string;
  readonly manifestPath?: string;
  readonly host: string;
  readonly port: number;
  readonly uiDir: string;
  readonly backupDir?: string;
  readonly token?: string;
  readonly onebotWsUrl?: string;
  readonly onebotToken?: string;
  readonly onebotWebuiUrl?: string;
  readonly onebotEnabled?: boolean;
  readonly phoenixUiUrl?: string;
}

export type ParsedAdminArgs =
  | { readonly help: true }
  | { readonly help: false; readonly config: QqbotAdminConfig };

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertLocalPath(raw: string, label: string): string {
  const value = raw.trim();
  if (!value || value.length > 1024 || hasControlChars(value) || value.includes('://')) {
    throw new Error(`Invalid ${label}`);
  }
  if (value.slice(0, 2) === '\\\\' || value.slice(0, 2) === '//' || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute local non-UNC path`);
  }
  return resolve(value);
}

function parsePort(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 5) throw new Error('Invalid --port value');
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x30 || code > 0x39) throw new Error('Invalid --port value');
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be between 0 and 65535');
  return port;
}

function parseHost(raw: string): string {
  const host = raw.trim();
  if (!host || host.length > 255 || hasControlChars(host) || host.includes(' ')) {
    throw new Error('Invalid --host value');
  }
  return host;
}

function parseBoolEnv(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function buildMcpForwardArgs(values: Record<string, string | boolean | undefined>): string[] {
  const args: string[] = [];
  for (const key of ['manifest', 'db', 'group', 'groups', 'group-aliases', 'inventory', 'capture-dir', 'eval-drafts-dir'] as const) {
    const val = values[key];
    if (typeof val === 'string') args.push(`--${key}`, val);
  }
  if (values.readonly === true) args.push('--readonly');
  return args;
}

function buildMcpForwardEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of ['MANIFEST', 'DB', 'GROUP', 'GROUPS', 'GROUP_ALIASES', 'READONLY', 'INVENTORY', 'CAPTURE_DIR', 'EVAL_DRAFTS_DIR'] as const) {
    const adminVal = env[`QQBOT_ADMIN_${key}`];
    if (adminVal !== undefined) next[`QQBOT_MCP_${key}`] = adminVal;
  }
  return next;
}

function isAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower === '[::1]' || lower === '::1') return true;
  const parts = lower.split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every(part => {
    if (part.length < 1 || part.length > 3 || !isAsciiDigits(part)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    const num = Number(part);
    return num >= 0 && num <= 255;
  });
}

function parseOneBotWsUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || hasControlChars(trimmed)) throw new Error('Invalid --onebot-ws-url value');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Invalid --onebot-ws-url value');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('OneBot URL must not include credentials, query, or fragment');
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error('OneBot URL must use ws: or wss:');
  if (url.protocol === 'ws:' && !isLoopbackHostname(url.hostname)) {
    throw new Error('Insecure ws: OneBot URL is allowed only on loopback');
  }
  return url.toString();
}

function parseWebUiUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || hasControlChars(trimmed)) throw new Error('Invalid --onebot-webui-url value');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Invalid --onebot-webui-url value');
  }
  if (url.username || url.password) throw new Error('OneBot WebUI URL must not include embedded credentials');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('OneBot WebUI URL must use http: or https:');
  return url.toString();
}

function hasExplicitTarget(values: Record<string, string | boolean | undefined>, env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    values.manifest || values.db || values.group || values.groups || values['group-aliases']
    || env.QQBOT_ADMIN_MANIFEST || env.QQBOT_MCP_MANIFEST || env.QQBOT_ADMIN_DB || env.QQBOT_MCP_DB,
  );
}

export function parseAdminArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParsedAdminArgs {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean' }, manifest: { type: 'string' }, db: { type: 'string' },
      group: { type: 'string' }, groups: { type: 'string' }, 'group-aliases': { type: 'string' },
      readonly: { type: 'boolean' }, inventory: { type: 'string' }, 'capture-dir': { type: 'string' },
      'eval-drafts-dir': { type: 'string' }, 'backup-dir': { type: 'string' }, 'state-file': { type: 'string' },
      host: { type: 'string' }, port: { type: 'string' }, 'ui-dir': { type: 'string' }, token: { type: 'string' },
      'onebot-ws-url': { type: 'string' }, 'onebot-token': { type: 'string' }, 'onebot-webui-url': { type: 'string' },
    },
  });
  if (positionals.length > 0) throw new Error('qqbot-admin does not accept positional arguments');
  if (values.help) return { help: true };

  const host = parseHost(values.host ?? env.QQBOT_ADMIN_HOST ?? '127.0.0.1');
  const port = parsePort(values.port ?? env.QQBOT_ADMIN_PORT ?? '4310');
  const uiDir = assertLocalPath(values['ui-dir'] ?? env.QQBOT_ADMIN_UI_DIR ?? join(adminAppRoot, 'admin-ui', 'dist'), 'ui-dir');
  const tokenRaw = values.token ?? env.QQBOT_ADMIN_TOKEN;
  const token = tokenRaw && tokenRaw.trim().length > 0 ? tokenRaw.trim() : undefined;
  if (!LOOPBACK_HOSTS.has(host.toLowerCase()) && (!token || token.length < 16)) {
    throw new Error('Non-loopback --host requires --token or QQBOT_ADMIN_TOKEN (>= 16 chars)');
  }

  const stateFileRaw = values['state-file'] ?? env.QQBOT_ADMIN_STATE_FILE;
  const stateFilePath = stateFileRaw ? assertLocalPath(stateFileRaw, 'state-file') : defaultAdminStatePath(env);
  const defaultWsDir = defaultWorkspaceDir(env);
  const backupRaw = values['backup-dir'] ?? env.QQBOT_ADMIN_BACKUP_DIR;
  let backupDir = backupRaw ? assertLocalPath(backupRaw, 'backup-dir') : undefined;
  const onebotWsRaw = values['onebot-ws-url'] ?? env.QQBOT_ADMIN_ONEBOT_WS_URL ?? env.ONEBOT_WS_URL;
  let onebotWsUrl = onebotWsRaw?.trim() ? parseOneBotWsUrl(onebotWsRaw) : undefined;
  const onebotTokenRaw = values['onebot-token'] ?? env.QQBOT_ADMIN_ONEBOT_TOKEN ?? env.ONEBOT_TOKEN;
  const onebotToken = onebotTokenRaw?.trim() ? onebotTokenRaw.trim() : undefined;
  const webuiRaw = values['onebot-webui-url'] ?? env.QQBOT_ADMIN_ONEBOT_WEBUI_URL;
  let onebotWebuiUrl = webuiRaw?.trim() ? parseWebUiUrl(webuiRaw) : undefined;

  if (hasExplicitTarget(values, env)) {
    const mcpConfig = parseMcpConfig(buildMcpForwardArgs(values), buildMcpForwardEnv(env));
    const hasDbFlag = values.db !== undefined || values.group !== undefined || values.groups !== undefined || values['group-aliases'] !== undefined;
    const manifestRaw = values.manifest ?? (!hasDbFlag ? (env.QQBOT_ADMIN_MANIFEST ?? env.QQBOT_MCP_MANIFEST) : undefined);
    const manifestPath = manifestRaw ? assertLocalPath(manifestRaw, 'manifest') : undefined;
    const workspaceDir = manifestPath ? dirname(manifestPath) : undefined;
    const saved = workspaceDir ? readAdminConfig(workspaceDir) : undefined;
    backupDir = backupDir ?? saved?.directories.backupDir;
    onebotWsUrl = onebotWsUrl ?? (saved?.onebot.enabled && saved.onebot.wsUrl ? saved.onebot.wsUrl : undefined);
    onebotWebuiUrl = onebotWebuiUrl ?? saved?.onebot.webuiUrl;
    const phoenixUiUrl = derivePhoenixUiUrl(saved?.tracing);
    return {
      help: false,
      config: {
        ...mcpConfig, setupRequired: false, stateFilePath, defaultWorkspaceDir: defaultWsDir,
        ...(workspaceDir ? { workspaceDir } : {}), ...(manifestPath ? { manifestPath } : {}),
        ...(saved?.directories.captureDir && !mcpConfig.captureDir ? { captureDir: saved.directories.captureDir } : {}),
        ...(saved?.directories.inventoryPath && !mcpConfig.inventoryPath ? { inventoryPath: saved.directories.inventoryPath } : {}),
        host, port, uiDir, ...(backupDir ? { backupDir } : {}), ...(token ? { token } : {}),
        ...(onebotWsUrl ? { onebotWsUrl } : {}), ...(onebotToken ? { onebotToken } : {}),
        ...(onebotWebuiUrl ? { onebotWebuiUrl } : {}),
        onebotEnabled: saved ? saved.onebot.enabled : Boolean(onebotWsUrl || manifestPath),
        ...(phoenixUiUrl ? { phoenixUiUrl } : {}),
      },
    };
  }

  const state = readAdminState(stateFilePath);
  if (state.activeManifestPath && existsSync(state.activeManifestPath)) {
    const mcpConfig = parseMcpConfig(['--manifest', state.activeManifestPath, ...(values.readonly ? ['--readonly'] : [])], buildMcpForwardEnv(env));
    const wsDir = state.activeWorkspaceDir ?? dirname(state.activeManifestPath);
    const saved = readAdminConfig(wsDir);
    backupDir = backupDir ?? saved?.directories.backupDir;
    onebotWsUrl = onebotWsUrl ?? (saved?.onebot.enabled && saved.onebot.wsUrl ? saved.onebot.wsUrl : undefined);
    onebotWebuiUrl = onebotWebuiUrl ?? saved?.onebot.webuiUrl;
    const phoenixUiUrl = derivePhoenixUiUrl(saved?.tracing);
    return {
      help: false,
      config: {
        ...mcpConfig, setupRequired: false, stateFilePath, defaultWorkspaceDir: defaultWsDir,
        workspaceDir: wsDir, manifestPath: state.activeManifestPath,
        ...(saved?.directories.captureDir && !mcpConfig.captureDir ? { captureDir: saved.directories.captureDir } : {}),
        ...(saved?.directories.inventoryPath && !mcpConfig.inventoryPath ? { inventoryPath: saved.directories.inventoryPath } : {}),
        host, port, uiDir, ...(backupDir ? { backupDir } : {}), ...(token ? { token } : {}),
        ...(onebotWsUrl ? { onebotWsUrl } : {}), ...(onebotToken ? { onebotToken } : {}),
        ...(onebotWebuiUrl ? { onebotWebuiUrl } : {}), onebotEnabled: saved ? saved.onebot.enabled : true,
        ...(phoenixUiUrl ? { phoenixUiUrl } : {}),
      },
    };
  }

  return {
    help: false,
    config: {
      setupRequired: true, stateFilePath, defaultWorkspaceDir: defaultWsDir,
      readonly: Boolean(values.readonly ?? parseBoolEnv(env.QQBOT_ADMIN_READONLY)),
      host, port, uiDir, ...(backupDir ? { backupDir } : {}), ...(token ? { token } : {}),
      ...(onebotWsUrl ? { onebotWsUrl } : {}), ...(onebotToken ? { onebotToken } : {}),
      ...(onebotWebuiUrl ? { onebotWebuiUrl } : {}), onebotEnabled: false,
    },
  };
}
