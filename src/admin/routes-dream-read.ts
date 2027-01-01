import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { resolveMcpGroup, type QqbotMcpConfig } from '../mcp/config.ts';
import { type QqbotMcpDeps, withReadonlyDreamStores } from '../mcp/shared.ts';
import { listDreamItems, listDreamItemSummaries } from '../ops/dream-review.ts';
import type { DreamRunRecord } from '../ops/dream-store.ts';
import type { QqbotAdminConfig } from './config.ts';
import { inspectDreamModelSummary } from './dream-runtime.ts';
import { decodeRouteParam, HttpError, parseOptionalIntParam, sendOk } from './http-utils.ts';

type ReadyAdminConfig = QqbotAdminConfig & QqbotMcpConfig;

const dreamStatusEnum = z.enum(['pending', 'approved', 'rejected']);
const dreamKindEnum = z.enum(['gap-fill-kb', 'gap-promote-eval', 'group-distill', 'source-tag-enrich']);
const dreamViewEnum = z.enum(['full', 'summary']);
const itemIdSchema = z.string().trim().min(1).max(64);
const runIdSchema = z.string().trim().min(1).max(128);

const queueQuerySchema = z.object({
  status: dreamStatusEnum.optional(),
  kind: dreamKindEnum.optional(),
  view: dreamViewEnum.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  gapSinceHours: z.number().int().min(1).max(720).optional(),
}).strict();

function resolveGroup(config: ReadyAdminConfig, requested?: string) {
  try {
    return resolveMcpGroup(config, requested);
  } catch (error) {
    throw new HttpError(400, 'INVALID_GROUP', error instanceof Error ? error.message : 'Invalid group');
  }
}

function parseOptionalBoolParam(raw: string | null, label: string): boolean | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'true' || trimmed === '1') return true;
  if (trimmed === 'false' || trimmed === '0') return false;
  throw new HttpError(400, 'VALIDATION_ERROR', `Invalid boolean query parameter: ${label}`);
}

function formatRunReport(run: DreamRunRecord, includeReport: boolean) {
  return {
    runId: run.runId,
    group: run.group,
    mode: run.mode,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    date: new Date(run.startedAt).toISOString().slice(0, 10),
    gapsProcessed: run.gapsProcessed,
    messagesProcessed: run.messagesProcessed,
    llmCalls: run.llmCalls,
    ...(includeReport ? { reportMarkdown: run.reportMarkdown! } : { hasReport: true }),
  };
}

export function handleDreamQueue(config: ReadyAdminConfig, deps: QqbotMcpDeps, url: URL, res: ServerResponse): void {
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const query = queueQuerySchema.parse({
    status: url.searchParams.get('status') ?? undefined,
    kind: url.searchParams.get('kind') ?? undefined,
    view: url.searchParams.get('view') ?? undefined,
    limit: parseOptionalIntParam(url.searchParams.get('limit'), 'limit'),
    gapSinceHours: parseOptionalIntParam(url.searchParams.get('gapSinceHours'), 'gapSinceHours'),
  });
  const status = query.status ?? 'pending';
  const view = query.view ?? 'full';
  const data = withReadonlyDreamStores(config.database, (store, dreamStore) => {
    const items = view === 'summary'
      ? listDreamItemSummaries(dreamStore, targetGroup, {
        status,
        kind: query.kind,
        limit: query.limit ?? 20,
      })
      : listDreamItems(dreamStore, targetGroup, {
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
      group: targetGroup,
      status,
      ...(query.view !== undefined ? { view } : {}),
      count: items.length,
      openGaps,
      items,
      cursor: dreamStore.getGroupCursor(targetGroup) ?? null,
      lastRun: dreamStore.lastRun(targetGroup, { includeReport: false }) ?? null,
    };
  }, deps.readonlyPool);
  sendOk(res, { ...data, modelInfo: inspectDreamModelSummary(config, deps.env ?? process.env) });
}

export function handleGetDreamItem(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  rawId: string,
  url: URL,
  res: ServerResponse,
): void {
  const itemId = itemIdSchema.parse(decodeRouteParam(rawId));
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const item = withReadonlyDreamStores(config.database, (_store, dreamStore) =>
    dreamStore.getItem(targetGroup, itemId),
  deps.readonlyPool);
  if (!item) {
    throw new HttpError(404, 'NOT_FOUND', `Dream item not found: ${itemId}`);
  }
  sendOk(res, { group: targetGroup, item });
}

export function handleListDreamReports(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  url: URL,
  res: ServerResponse,
): void {
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const rawLimit = parseOptionalIntParam(url.searchParams.get('limit'), 'limit');
  const limit = Math.max(1, Math.min(30, rawLimit ?? 15));
  const includeReport = parseOptionalBoolParam(url.searchParams.get('includeReport'), 'includeReport') ?? true;
  const items = withReadonlyDreamStores(config.database, (_store, dreamStore) =>
    dreamStore
      .listRuns(targetGroup, { limit, withReportOnly: true, includeReport })
      .map(run => formatRunReport(run, includeReport)),
  deps.readonlyPool);
  sendOk(res, { group: targetGroup, count: items.length, items });
}

export function handleGetDreamReport(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  rawRunId: string,
  url: URL,
  res: ServerResponse,
): void {
  const runId = runIdSchema.parse(decodeRouteParam(rawRunId));
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const run = withReadonlyDreamStores(config.database, (_store, dreamStore) =>
    dreamStore.getRun(targetGroup, runId, { includeReport: true }),
  deps.readonlyPool);
  if (!run || !run.reportMarkdown) {
    throw new HttpError(404, 'NOT_FOUND', `Dream report not found: ${runId}`);
  }
  sendOk(res, { group: targetGroup, report: formatRunReport(run, true) });
}
