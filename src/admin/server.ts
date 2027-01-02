import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { configuredMcpGroups, resolveMcpGroup } from '../mcp/config.ts';
import type { QqbotMcpDeps } from '../mcp/shared.ts';
import { McpReadonlyStorePool } from '../mcp/store-pool.ts';
import { createAdminAuthGuard } from './auth.ts';
import type { QqbotAdminConfig } from './config.ts';
import { createDreamScheduler } from './dream-runtime.ts';
import type { ImportTagGenerator } from '../knowledge/import-tagging.ts';
import { HttpError, parseQueryUrl, sendError, sendOk } from './http-utils.ts';
import type { ModelProber } from './model-probe.ts';
import type { OpsLifecycleRunner } from './ops-runner.ts';
import type { QqStatusProber } from './qq-status.ts';
import type { SearchProber } from './search-probe.ts';
import { createDreamRouter } from './routes-dream.ts';
import { createGroupPreferencesRouter } from './routes-group-preferences.ts';
import { createKbRouter } from './routes-kb.ts';
import { createOpsRouter } from './routes-ops.ts';
import { createSettingsRouter, type MutableAdminState } from './routes-settings.ts';
import { createWindowsDpapiCipher, type SecretCipher } from './secret-store.ts';
import { defaultWorkspaceDir } from './workspace-store.ts';

export interface QqbotAdminDeps extends QqbotMcpDeps {
  readonly runOpsLifecycle?: OpsLifecycleRunner;
  readonly probeQqStatus?: QqStatusProber;
  readonly cipher?: SecretCipher;
  readonly probeModel?: ModelProber;
  readonly probeSearch?: SearchProber;
  readonly dreamPollIntervalMs?: number;
  readonly tagGenerator?: ImportTagGenerator;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function isInsideRoot(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
    return false;
  }
  return true;
}

function resolveUiFile(uiRoot: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  let start = 0;
  while (start < decoded.length && decoded.charAt(start) === '/') {
    start++;
  }
  const stripped = decoded.slice(start);
  const relTarget = stripped || 'index.html';
  const candidate = resolve(uiRoot, relTarget);
  if (!isInsideRoot(uiRoot, candidate)) return undefined;
  if (existsSync(candidate) && statSync(candidate).isFile()) {
    const realRoot = realpathSync(uiRoot);
    const realFile = realpathSync(candidate);
    return isInsideRoot(realRoot, realFile) ? realFile : undefined;
  }
  return undefined;
}

function serveStaticUi(uiDir: string, pathname: string, method: string, res: ServerResponse): void {
  if (method !== 'GET' && method !== 'HEAD') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
  }
  const uiRoot = resolve(uiDir);
  if (!existsSync(uiRoot)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Admin UI build not found. Run: npm run admin:build');
    return;
  }
  const directFile = resolveUiFile(uiRoot, pathname);
  const indexFile = resolveUiFile(uiRoot, '/index.html');
  const target = directFile ?? indexFile;
  if (!target) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Admin UI build not found. Run: npm run admin:build');
    return;
  }
  const ext = extname(target).toLowerCase();
  const contentType = Object.hasOwn(MIME_TYPES, ext)
    ? MIME_TYPES[ext]!
    : 'application/octet-stream';
  const body = readFileSync(target);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(body.byteLength),
    'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
  });
  res.end(method === 'HEAD' ? undefined : body);
}

function buildMetaPayload(
  cur: QqbotAdminConfig,
  url: URL,
  authRequired: boolean,
  deps: QqbotAdminDeps,
) {
  const onebotEnabled = cur.onebotEnabled ?? true;
  const requestedGroup = url.searchParams.get('group')?.trim() || undefined;
  let resolvedGroup = cur.group;
  if (cur.group && requestedGroup) {
    try {
      resolvedGroup = resolveMcpGroup(
        { group: cur.group, groups: cur.groups, groupAliases: cur.groupAliases },
        requestedGroup,
      );
    } catch {
      resolvedGroup = cur.group;
    }
  }
  return {
    setupRequired: Boolean(cur.setupRequired),
    defaultWorkspaceDir: cur.defaultWorkspaceDir ?? defaultWorkspaceDir(),
    ...(cur.workspaceDir ? { workspaceDir: cur.workspaceDir } : {}),
    ...(cur.manifestPath ? { manifestPath: cur.manifestPath } : {}),
    group: resolvedGroup,
    groups: cur.group ? configuredMcpGroups({ group: cur.group, groups: cur.groups }) : [],
    ...(cur.groupAliases ? { groupAliases: cur.groupAliases } : {}),
    readonly: cur.readonly,
    authRequired,
    onebotEnabled,
    capabilities: {
      settings: !cur.readonly,
      lifecycle: Boolean(cur.manifestPath && !cur.readonly && onebotEnabled),
      backup: Boolean(cur.backupDir && !cur.readonly),
      inventory: Boolean(cur.inventoryPath),
      traces: Boolean(cur.captureDir),
      qqStatus: Boolean(deps.probeQqStatus || cur.onebotWsUrl),
    },
    links: {
      ...(cur.onebotWebuiUrl ? { onebotWebuiUrl: cur.onebotWebuiUrl } : {}),
      ...(cur.phoenixUiUrl ? { phoenixUiUrl: cur.phoenixUiUrl } : {}),
    },
  };
}

export function createAdminServer(config: QqbotAdminConfig, deps: QqbotAdminDeps = {}): Server {
  const state: MutableAdminState = { config };
  const auth = createAdminAuthGuard(config.token, config.host, deps.now);
  const cipher = deps.cipher ?? createWindowsDpapiCipher();
  const readonlyPool = deps.readonlyPool ?? new McpReadonlyStorePool();
  const scopedDeps: QqbotAdminDeps = { ...deps, readonlyPool };
  const dreamScheduler = createDreamScheduler({
    state,
    deps: scopedDeps,
    cipher,
    pollIntervalMs: scopedDeps.dreamPollIntervalMs,
  });
  const routeSettings = createSettingsRouter(state, {
    ...scopedDeps,
    cipher,
    onConfigChanged: () => {
      readonlyPool.invalidate();
      dreamScheduler.refresh();
    },
  });
  const routeGroupPreferences = createGroupPreferencesRouter(state, scopedDeps);
  const routeOps = createOpsRouter({
    state,
    deps: scopedDeps,
    runOpsLifecycle: scopedDeps.runOpsLifecycle,
    probeQqStatus: scopedDeps.probeQqStatus,
  });
  const routeKb = createKbRouter(state, scopedDeps, { cipher, tagGenerator: scopedDeps.tagGenerator });
  const routeDream = createDreamRouter(state, scopedDeps, {
    cipher,
    scheduler: dreamScheduler,
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    auth.assertHostAllowed(req);
    const method = (req.method ?? 'GET').toUpperCase();
    const url = parseQueryUrl(req);
    const pathname = url.pathname;
    const isApi = pathname === '/api' || pathname.slice(0, 5) === '/api/';

    if (!isApi) {
      serveStaticUi(state.config.uiDir, pathname, method, res);
      return;
    }

    auth.assertOriginSafe(req);

    if (method === 'GET' && pathname === '/api/auth/session') {
      auth.handleSessionGet(req, res);
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/login') {
      await auth.handleLoginPost(req, res);
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      auth.handleLogoutPost(req, res);
      return;
    }

    auth.requireAuthenticated(req);

    if (method === 'GET' && pathname === '/api/meta') {
      sendOk(res, buildMetaPayload(state.config, url, auth.authRequired, deps));
      return;
    }

    if (await routeSettings(method, pathname, url, req, res)) return;
    if (await routeGroupPreferences(method, pathname, url, req, res)) return;
    if (await routeOps(method, pathname, url, req, res)) return;
    if (await routeKb(method, pathname, url, req, res)) return;
    if (await routeDream(method, pathname, url, req, res)) return;

    throw new HttpError(404, 'NOT_FOUND', 'API route not found');
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(error => {
      if (!res.headersSent) {
        sendError(res, error);
      } else {
        res.destroy();
      }
    });
  });
  server.on('close', () => {
    try {
      dreamScheduler.stop();
    } finally {
      readonlyPool.close();
    }
  });
  return server;
}
