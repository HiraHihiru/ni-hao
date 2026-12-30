import { readdirSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import type { GroupScope } from '../agent/domain.ts';
import type { QqbotMcpConfig } from '../mcp/config.ts';
import { resolveConfinedFilename, resolveMcpGroup } from '../mcp/config.ts';
import { buildOpsHealthReport, type QqbotMcpDeps } from '../mcp/shared.ts';
import { diagnose, listRecentMessages } from '../ops/diagnostics.ts';
import { inspectCapture } from '../ops/trace-inspect.ts';
import type { QqbotAdminConfig } from './config.ts';
import { decodeRouteParam, HttpError, readJsonBody, sendOk } from './http-utils.ts';
import { createDatabaseBackup, defaultRunOpsLifecycle, type OpsLifecycleRunner } from './ops-runner.ts';
import { probeOneBotQqStatus, type QqStatusProber } from './qq-status.ts';
import { requireReadyConfig, type MutableAdminState } from './routes-settings.ts';

const lifecycleSchema = z.object({
  action: z.enum(['start', 'stop', 'restart', 'check-model']),
  timeoutSeconds: z.number().int().min(2).max(90).optional(),
}).strict();

const recentMessagesQuerySchema = z.object({
  state: z.enum(['processing', 'sending', 'sent', 'uncertain', 'failed']).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

function isSignedMessageId(value: string): boolean {
  const start = value.startsWith('-') ? 1 : 0;
  const digits = value.slice(start);
  if (digits.length < 1 || digits.length > 20) return false;
  for (let i = 0; i < digits.length; i++) {
    const code = digits.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

const MAX_CAPTURE_INSPECT_FILES = 200;
const MAX_CAPTURE_PARSE_BYTES = 2 * 1024 * 1024;

interface CaptureListItem {
  readonly name: string;
  readonly bytes: number;
  readonly updatedAt: string;
  readonly group?: string;
  readonly messageId?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readCaptureMeta(filePath: string, size: number): { group?: string; messageId?: string } {
  if (size > MAX_CAPTURE_PARSE_BYTES) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as {
      capture?: { question?: { group?: unknown; messageId?: unknown } };
    };
    return {
      group: nonEmptyString(raw?.capture?.question?.group),
      messageId: nonEmptyString(raw?.capture?.question?.messageId),
    };
  } catch {
    return {};
  }
}

function toCaptureListItem(entry: {
  name: string;
  bytes: number;
  updatedAt: string;
  group?: string;
  messageId?: string;
}): CaptureListItem {
  return {
    name: entry.name,
    bytes: entry.bytes,
    updatedAt: entry.updatedAt,
    ...(entry.group ? { group: entry.group } : {}),
    ...(entry.messageId ? { messageId: entry.messageId } : {}),
  };
}

function listCaptureFiles(captureDir: string, targetGroup?: GroupScope) {
  const entries = readdirSync(captureDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json'));
  const stats = entries.map(entry => {
    const filePath = join(captureDir, entry.name);
    const info = statSync(filePath);
    return {
      filePath,
      name: entry.name,
      bytes: info.size,
      updatedAt: new Date(info.mtimeMs).toISOString(),
      mtimeMs: info.mtimeMs,
    };
  }).sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));

  const inspected = stats.slice(0, MAX_CAPTURE_INSPECT_FILES).map(entry => ({
    ...entry,
    ...readCaptureMeta(entry.filePath, entry.bytes),
  }));

  if (targetGroup) {
    const filtered = inspected.filter(entry => entry.group === targetGroup);
    return {
      group: targetGroup,
      total: filtered.length,
      totalAll: stats.length,
      files: filtered.slice(0, 50).map(toCaptureListItem),
    };
  }

  return {
    total: stats.length,
    files: inspected.slice(0, 50).map(toCaptureListItem),
  };
}

export interface OpsRouteContext {
  readonly state: MutableAdminState;
  readonly deps: QqbotMcpDeps;
  readonly runOpsLifecycle?: OpsLifecycleRunner;
  readonly probeQqStatus?: QqStatusProber;
}

type ReadyAdminConfig = QqbotAdminConfig & QqbotMcpConfig;

async function handleQqStatus(config: ReadyAdminConfig, ctx: OpsRouteContext, res: ServerResponse): Promise<void> {
  if (ctx.probeQqStatus) {
    sendOk(res, await ctx.probeQqStatus());
    return;
  }
  if (!config.onebotWsUrl) {
    sendOk(res, {
      configured: false,
      checkedAt: new Date((ctx.deps.now ?? Date.now)()).toISOString(),
      state: 'not-configured',
      online: null,
      good: null,
    });
    return;
  }
  const status = await probeOneBotQqStatus(config.onebotWsUrl, config.onebotToken ?? '', {
    now: ctx.deps.now,
  });
  sendOk(res, status);
}

async function handleBackup(config: ReadyAdminConfig, res: ServerResponse): Promise<void> {
  if (config.readonly) {
    throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
  }
  if (!config.backupDir) {
    throw new HttpError(400, 'BACKUP_DIR_REQUIRED', 'Backup directory (--backup-dir) is not configured');
  }
  sendOk(res, await createDatabaseBackup(config.database, config.backupDir));
}

function resolveGroupParam(config: ReadyAdminConfig, requestedGroup?: string): GroupScope {
  try {
    return resolveMcpGroup(config, requestedGroup);
  } catch (error) {
    throw new HttpError(400, 'INVALID_GROUP', error instanceof Error ? error.message : 'Invalid group');
  }
}

function resolveOptionalGroupParam(config: ReadyAdminConfig, url: URL): GroupScope | undefined {
  const requestedGroup = url.searchParams.get('group')?.trim() || undefined;
  return requestedGroup ? resolveGroupParam(config, requestedGroup) : undefined;
}

async function handleDiagnose(config: ReadyAdminConfig, deps: QqbotMcpDeps, url: URL, res: ServerResponse): Promise<void> {
  const messageId = url.searchParams.get('messageId')?.trim() ?? '';
  if (!isSignedMessageId(messageId)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'messageId must be a signed numeric OneBot message ID');
  }
  const targetGroup = resolveGroupParam(config, url.searchParams.get('group') ?? undefined);
  sendOk(res, await diagnose(config.database, targetGroup, messageId, deps.runtimeDeps));
}

function handleRecentMessages(config: ReadyAdminConfig, url: URL, res: ServerResponse): void {
  const targetGroup = resolveGroupParam(config, url.searchParams.get('group') ?? undefined);
  const parsed = recentMessagesQuerySchema.safeParse({
    state: url.searchParams.get('state') || undefined,
    offset: url.searchParams.get('offset') ?? undefined,
    limit: url.searchParams.get('limit') ?? undefined,
  });
  if (!parsed.success) {
    throw new HttpError(400, 'VALIDATION_ERROR', parsed.error.issues.map(issue => issue.message).join('; '));
  }
  sendOk(res, listRecentMessages(config.database, targetGroup, parsed.data));
}

function handleTracesList(config: ReadyAdminConfig, url: URL, res: ServerResponse): void {
  if (!config.captureDir) {
    throw new HttpError(400, 'CAPTURE_DIR_REQUIRED', 'Capture directory (--capture-dir) is not configured');
  }
  const targetGroup = resolveOptionalGroupParam(config, url);
  sendOk(res, listCaptureFiles(config.captureDir, targetGroup));
}

function handleTraceGet(config: ReadyAdminConfig, rawFile: string, res: ServerResponse): void {
  if (!config.captureDir) {
    throw new HttpError(400, 'CAPTURE_DIR_REQUIRED', 'Capture directory (--capture-dir) is not configured');
  }
  const decoded = decodeRouteParam(rawFile);
  let resolved: string;
  try {
    resolved = resolveConfinedFilename(config.captureDir, decoded, '.json');
  } catch (error) {
    throw new HttpError(404, 'TRACE_NOT_FOUND', error instanceof Error ? error.message : 'Trace file not found');
  }
  const summary = JSON.parse(inspectCapture(resolved, { content: false })) as unknown;
  sendOk(res, summary);
}

export function createOpsRouter(ctx: OpsRouteContext) {
  let lifecycleInFlight = false;

  async function handleLifecycle(config: ReadyAdminConfig, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (config.readonly) {
      throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
    }
    if (!config.manifestPath) {
      throw new HttpError(400, 'MANIFEST_REQUIRED', 'Deployment manifest (--manifest) is required for lifecycle actions');
    }
    const body = lifecycleSchema.parse(await readJsonBody(req, 16_384));
    if (lifecycleInFlight) {
      throw new HttpError(409, 'OPERATION_BUSY', 'Another lifecycle operation is already in progress');
    }
    lifecycleInFlight = true;
    try {
      const runner = ctx.runOpsLifecycle ?? defaultRunOpsLifecycle;
      const result = await runner({
        manifestPath: config.manifestPath,
        action: body.action,
        timeoutSeconds: body.timeoutSeconds,
      });
      sendOk(res, result);
    } finally {
      lifecycleInFlight = false;
    }
  }

  return async function routeOps(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (method === 'GET' && pathname === '/api/ops/health') {
      const config = requireReadyConfig(ctx.state);
      const targetGroup = resolveOptionalGroupParam(config, url);
      sendOk(res, await buildOpsHealthReport(config, ctx.deps, targetGroup));
      return true;
    }
    if (method === 'GET' && pathname === '/api/ops/qq-status') {
      await handleQqStatus(requireReadyConfig(ctx.state), ctx, res);
      return true;
    }
    if (method === 'POST' && pathname === '/api/ops/lifecycle') {
      await handleLifecycle(requireReadyConfig(ctx.state), req, res);
      return true;
    }
    if (method === 'POST' && pathname === '/api/ops/backup') {
      await handleBackup(requireReadyConfig(ctx.state), res);
      return true;
    }
    if (method === 'GET' && pathname === '/api/ops/diagnose') {
      await handleDiagnose(requireReadyConfig(ctx.state), ctx.deps, url, res);
      return true;
    }
    if (method === 'GET' && pathname === '/api/ops/messages') {
      handleRecentMessages(requireReadyConfig(ctx.state), url, res);
      return true;
    }
    if (method === 'GET' && pathname === '/api/ops/traces') {
      handleTracesList(requireReadyConfig(ctx.state), url, res);
      return true;
    }
    if (method === 'GET' && pathname.slice(0, 16) === '/api/ops/traces/') {
      const fileParam = pathname.slice(16);
      if (!fileParam) return false;
      handleTraceGet(requireReadyConfig(ctx.state), fileParam, res);
      return true;
    }
    return false;
  };
}
