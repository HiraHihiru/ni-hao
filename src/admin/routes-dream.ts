import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { resolveMcpGroup, type QqbotMcpConfig } from '../mcp/config.ts';
import { type QqbotMcpDeps, withReadonlyDreamStores, withWritableDreamStores } from '../mcp/shared.ts';
import { runDream } from '../ops/dream-engine.ts';
import { DemoDreamModel, OpenAIDreamModel, type DreamModel } from '../ops/dream-model.ts';
import { approveDreamItem, listDreamItems, rejectDreamItem } from '../ops/dream-review.ts';
import {
  isValidDailyTime,
  type ManagedDreamScheduleConfig,
  type ManagedGroupDreamSchedule,
} from './admin-feature-types.ts';
import type { QqbotAdminConfig } from './config.ts';
import {
  inspectDreamModelSummary, resolveDreamModelSelection, type DreamScheduler,
} from './dream-runtime.ts';
import {
  buildNextGlobalSchedule,
  buildNextGroupSchedule,
  computeNextDreamRunAt,
  readSavedDreamSchedule,
  resolveEffectiveGroupSchedule,
  writeSavedDreamSchedule,
} from './dream-schedule.ts';
import { decodeRouteParam, HttpError, parseOptionalIntParam, readJsonBody, sendOk } from './http-utils.ts';
import { requireReadyConfig, type MutableAdminState } from './routes-settings.ts';
import { createWindowsDpapiCipher, type SecretCipher } from './secret-store.ts';

const dreamStatusEnum = z.enum(['pending', 'approved', 'rejected']);
const dreamKindEnum = z.enum(['gap-fill-kb', 'gap-promote-eval', 'group-distill', 'source-tag-enrich']);
const visibilityEnum = z.enum(['private', 'public']);
const groupField = z.string().trim().min(1).max(64).optional();
const itemIdSchema = z.string().trim().min(1).max(64);

const queueQuerySchema = z.object({
  status: dreamStatusEnum.optional(),
  kind: dreamKindEnum.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  gapSinceHours: z.number().int().min(1).max(720).optional(),
}).strict();

const runDreamSchema = z.object({
  group: groupField,
  mode: z.enum(['all', 'gaps', 'group']).optional(),
  sinceHours: z.number().int().min(1).max(720).optional(),
  maxMessages: z.number().int().min(1).max(500).optional(),
  maxGaps: z.number().int().min(1).max(200).optional(),
  maxLlmCalls: z.number().int().min(1).max(10).optional(),
  dryRun: z.boolean().optional(),
  useCursor: z.boolean().optional(),
  resetCursor: z.boolean().optional(),
  demo: z.boolean().optional(),
  includeReport: z.boolean().optional(),
}).strict();

const resetCursorSchema = z.object({
  group: groupField,
}).strict();

const updateScheduleSchema = z.object({
  group: groupField,
  enabled: z.boolean(),
  frequency: z.enum(['daily', 'interval']),
  dailyTime: z.string().trim().refine(isValidDailyTime, 'Invalid dailyTime (expected HH:MM)'),
  intervalHours: z.number().int().min(1).max(168),
  mode: z.enum(['all', 'gaps', 'group']),
  groups: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  sinceHours: z.number().int().min(1).max(720),
  maxMessages: z.number().int().min(1).max(500),
  maxGaps: z.number().int().min(1).max(200).optional(),
  maxLlmCalls: z.number().int().min(1).max(10).optional(),
  demo: z.boolean(),
  includeReport: z.boolean().optional(),
}).strict();

const reviewSchema = z.object({
  group: groupField,
  action: z.enum(['approve', 'reject']),
  visibility: visibilityEnum.optional(),
  reviewer: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  markdown: z.string().trim().min(1).max(24_000).optional(),
}).strict();

type ReadyAdminConfig = QqbotAdminConfig & QqbotMcpConfig;

function resolveGroup(config: ReadyAdminConfig, requested?: string) {
  try {
    return resolveMcpGroup(config, requested);
  } catch (error) {
    throw new HttpError(400, 'INVALID_GROUP', error instanceof Error ? error.message : 'Invalid group');
  }
}

function assertWritable(config: ReadyAdminConfig): void {
  if (config.readonly) {
    throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
  }
}

function buildRuntimeBlock(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  runtimeStatus: { running: boolean; nextRunAt: string | null },
) {
  return {
    running: runtimeStatus.running,
    nextRunAt: runtimeStatus.nextRunAt,
    model: inspectDreamModelSummary(config, deps.env ?? process.env),
  };
}

function buildScheduleResponse(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  options: DreamRouterOptions,
  schedule: ManagedDreamScheduleConfig,
) {
  const runtimeStatus = options.scheduler?.status() ?? {
    running: false,
    nextRunAt: computeNextDreamRunAt(schedule, (deps.now ?? Date.now)()),
  };
  return { config: schedule, runtime: buildRuntimeBlock(config, deps, runtimeStatus) };
}

function buildGroupScheduleResponse(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  options: DreamRouterOptions,
  targetGroup: string,
  scope: 'group' | 'global-fallback' | 'default',
  entry: ManagedGroupDreamSchedule,
) {
  const runtimeStatus = options.scheduler?.status(targetGroup) ?? {
    running: false,
    nextRunAt: computeNextDreamRunAt(entry, (deps.now ?? Date.now)()),
  };
  return {
    group: targetGroup,
    scope,
    config: { ...entry, groups: [targetGroup] },
    runtime: buildRuntimeBlock(config, deps, runtimeStatus),
  };
}

function handleGetSchedule(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  options: DreamRouterOptions,
  url: URL,
  res: ServerResponse,
): void {
  const saved = readSavedDreamSchedule(config.workspaceDir);
  const rawGroup = url.searchParams.get('group');
  if (rawGroup) {
    const targetGroup = resolveGroup(config, rawGroup);
    const effective = resolveEffectiveGroupSchedule(config, saved, targetGroup);
    sendOk(res, buildGroupScheduleResponse(config, deps, options, targetGroup, effective.scope, effective.config));
    return;
  }
  sendOk(res, buildScheduleResponse(config, deps, options, saved));
}

function handleQueue(config: ReadyAdminConfig, deps: QqbotMcpDeps, url: URL, res: ServerResponse): void {
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const query = queueQuerySchema.parse({
    status: url.searchParams.get('status') ?? undefined,
    kind: url.searchParams.get('kind') ?? undefined,
    limit: parseOptionalIntParam(url.searchParams.get('limit'), 'limit'),
    gapSinceHours: parseOptionalIntParam(url.searchParams.get('gapSinceHours'), 'gapSinceHours'),
  });
  const status = query.status ?? 'pending';
  const data = withReadonlyDreamStores(config.database, (store, dreamStore) => {
    const items = listDreamItems(dreamStore, targetGroup, {
      status,
      kind: query.kind,
      limit: query.limit ?? 20,
    });
    const now = (deps.now ?? Date.now)();
    const after = query.gapSinceHours !== undefined
      ? Math.max(0, now - query.gapSinceHours * 60 * 60 * 1000)
      : undefined;
    const openGaps = store.gaps.summarizeOpen(targetGroup, after !== undefined ? { after } : {});
    return {
      group: targetGroup, status, count: items.length, openGaps, items,
      cursor: dreamStore.getGroupCursor(targetGroup) ?? null,
      lastRun: dreamStore.lastRun(targetGroup, { includeReport: false }) ?? null,
    };
  });
  sendOk(res, { ...data, modelInfo: inspectDreamModelSummary(config, deps.env ?? process.env) });
}

function handleListReports(config: ReadyAdminConfig, url: URL, res: ServerResponse): void {
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const rawLimit = parseOptionalIntParam(url.searchParams.get('limit'), 'limit');
  const limit = Math.max(1, Math.min(30, rawLimit ?? 15));
  const items = withReadonlyDreamStores(config.database, (_store, dreamStore) =>
    dreamStore.listRuns(targetGroup, { limit, withReportOnly: true }).map(run => ({
      runId: run.runId, group: run.group, mode: run.mode,
      startedAt: run.startedAt, finishedAt: run.finishedAt,
      date: new Date(run.startedAt).toISOString().slice(0, 10),
      gapsProcessed: run.gapsProcessed, messagesProcessed: run.messagesProcessed,
      llmCalls: run.llmCalls, reportMarkdown: run.reportMarkdown!,
    })),
  );
  sendOk(res, { group: targetGroup, count: items.length, items });
}

async function handleRun(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  cipher: SecretCipher,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  assertWritable(config);
  const body = runDreamSchema.parse(await readJsonBody(req, 32_768));
  const targetGroup = resolveGroup(config, body.group);
  let model: DreamModel;
  let modelSource: string;
  let modelName: string;
  let modelProfileLabel: string;

  if (body.demo) {
    model = new DemoDreamModel();
    modelSource = 'demo';
    modelName = 'synthetic-offline-demo';
    modelProfileLabel = 'Demo';
  } else if (deps.dreamModel) {
    model = deps.dreamModel;
    modelSource = 'injected';
    modelName = 'custom';
    modelProfileLabel = 'Custom';
  } else {
    const selection = await resolveDreamModelSelection(config, deps.env ?? process.env, cipher);
    if (!selection.ok) throw new HttpError(400, 'MODEL_NOT_CONFIGURED', selection.reason);
    model = new OpenAIDreamModel(selection.modelConfig);
    modelSource = selection.source;
    modelName = selection.modelConfig.model;
    modelProfileLabel = selection.profileLabel;
  }

  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort(new DOMException('Client disconnected', 'AbortError'));
  };
  res.on('close', onClose);
  let data;
  try {
    data = await withWritableDreamStores(config.database, async (store, dreamStore) => {
      const report = await runDream({
        store, dreamStore, model, group: targetGroup, mode: body.mode ?? 'all',
        sinceMs: (body.sinceHours ?? 24) * 60 * 60 * 1000,
        ...(body.maxMessages !== undefined ? { maxMessages: body.maxMessages } : {}),
        ...(body.maxGaps !== undefined ? { maxGaps: body.maxGaps } : {}),
        ...(body.maxLlmCalls !== undefined ? { maxLlmCalls: body.maxLlmCalls } : {}),
        dryRun: body.dryRun ?? true, useCursor: body.useCursor ?? true,
        resetCursor: body.resetCursor ?? false, includeReport: body.includeReport ?? true,
        signal: ac.signal, ...(deps.now ? { now: deps.now() } : {}),
      });
      return { ...report, modelMode: body.demo ? 'synthetic-offline-demo' : 'live-dream-model', modelSource, modelName, modelProfileLabel };
    });
  } finally {
    res.off('close', onClose);
  }
  sendOk(res, data);
}

async function handleResetCursor(config: ReadyAdminConfig, req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertWritable(config);
  const body = resetCursorSchema.parse(await readJsonBody(req, 8192));
  const targetGroup = resolveGroup(config, body.group);
  await withWritableDreamStores(config.database, (_store, dreamStore) => {
    dreamStore.resetGroupCursor(targetGroup);
  });
  sendOk(res, { group: targetGroup, reset: true });
}

async function handlePutSchedule(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  options: DreamRouterOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  assertWritable(config);
  if (!config.workspaceDir) throw new HttpError(400, 'WORKSPACE_REQUIRED', 'Workspace directory is not configured');
  const body = updateScheduleSchema.parse(await readJsonBody(req, 16_384));
  const saved = readSavedDreamSchedule(config.workspaceDir);
  const nowMs = (deps.now ?? Date.now)();
  if (body.group !== undefined) {
    const targetGroup = resolveGroup(config, body.group);
    const nextEntry = buildNextGroupSchedule(saved.byGroup?.[targetGroup], body, nowMs);
    const nextSchedule: ManagedDreamScheduleConfig = {
      ...saved,
      byGroup: {
        ...(saved.byGroup ?? {}),
        [targetGroup]: nextEntry,
      },
    };
    writeSavedDreamSchedule(config.workspaceDir, nextSchedule);
    options.scheduler?.refresh();
    sendOk(res, buildGroupScheduleResponse(config, deps, options, targetGroup, 'group', nextEntry));
    return;
  }
  const validatedGroups = [...new Set((body.groups ?? saved.groups).map(raw => resolveGroup(config, raw)))];
  const nextSchedule = buildNextGlobalSchedule(saved, body, validatedGroups, nowMs);
  writeSavedDreamSchedule(config.workspaceDir, nextSchedule);
  options.scheduler?.refresh();
  sendOk(res, buildScheduleResponse(config, deps, options, nextSchedule));
}

async function handleReview(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  rawId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  assertWritable(config);
  const itemId = itemIdSchema.parse(decodeRouteParam(rawId));
  const body = reviewSchema.parse(await readJsonBody(req, 65_536));
  const targetGroup = resolveGroup(config, body.group);
  const data = await withWritableDreamStores(config.database, (store, dreamStore) => {
    if (!dreamStore.getItem(targetGroup, itemId)) {
      throw new HttpError(404, 'NOT_FOUND', `Dream item not found: ${itemId}`);
    }
    if (body.action === 'reject') {
      if (body.title !== undefined || body.markdown !== undefined || body.visibility !== undefined) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'title, markdown, and visibility are only valid when action is approve');
      }
      return rejectDreamItem({
        store, dreamStore, group: targetGroup, itemId, reviewer: body.reviewer,
        ...(deps.now ? { now: deps.now() } : {}),
      });
    }
    return approveDreamItem({
      store, dreamStore, group: targetGroup, itemId, visibility: body.visibility,
      reviewer: body.reviewer, title: body.title, markdown: body.markdown, inlineArtifacts: true,
      ...(config.evalDraftsDir ? { outPath: config.evalDraftsDir } : {}),
      ...(deps.now ? { now: deps.now() } : {}),
    });
  });
  sendOk(res, data);
}

export interface DreamRouterOptions {
  readonly cipher?: SecretCipher;
  readonly scheduler?: DreamScheduler;
}

export function createDreamRouter(
  state: MutableAdminState,
  deps: QqbotMcpDeps,
  options: DreamRouterOptions = {},
) {
  const cipher = options.cipher ?? createWindowsDpapiCipher();
  return async function routeDream(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
  if (method === 'GET' && pathname === '/api/dream/queue') { handleQueue(requireReadyConfig(state), deps, url, res); return true; }
  if (method === 'GET' && pathname === '/api/dream/reports') { handleListReports(requireReadyConfig(state), url, res); return true; }
  if (method === 'POST' && pathname === '/api/dream/run') { await handleRun(requireReadyConfig(state), deps, cipher, req, res); return true; }
  if (method === 'POST' && pathname === '/api/dream/cursor/reset') { await handleResetCursor(requireReadyConfig(state), req, res); return true; }
  if (method === 'GET' && pathname === '/api/dream/schedule') { handleGetSchedule(requireReadyConfig(state), deps, options, url, res); return true; }
  if (method === 'PUT' && pathname === '/api/dream/schedule') { await handlePutSchedule(requireReadyConfig(state), deps, options, req, res); return true; }
    if (method === 'POST' && pathname.slice(0, 17) === '/api/dream/items/' && pathname.slice(-7) === '/review') {
      const itemId = pathname.slice(17, -7);
      if (!itemId || itemId.indexOf('/') !== -1) return false;
      await handleReview(requireReadyConfig(state), deps, itemId, req, res);
      return true;
    }
    return false;
  };
}
