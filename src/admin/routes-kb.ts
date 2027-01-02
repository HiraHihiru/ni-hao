import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { ImportTagGenerator } from '../knowledge/import-tagging.ts';
import { type QqbotMcpDeps, withReadonlyKnowledgeStore, withWritableKnowledgeStore } from '../mcp/shared.ts';
import { decodeRouteParam, HttpError, parseOptionalIntParam, readJsonBody, sendOk } from './http-utils.ts';
import {
  executeImport,
  groupField,
  importSchema,
  maybeApplyImportTagging,
  resolveGroup,
  visibilityEnum,
} from './routes-kb-helpers.ts';
import { requireReadyConfig, type MutableAdminState } from './routes-settings.ts';
import { createWindowsDpapiCipher, type SecretCipher } from './secret-store.ts';

const MAX_IMPORT_BODY_BYTES = 24 * 1024 * 1024;
const statusEnum = z.enum(['draft', 'verified', 'rejected']);
const sourceTypeEnum = z.enum(['document', 'qa', 'web', 'notion', 'pdf', 'group-distilled']);
const sourceIdSchema = z.string().trim().min(1).max(64);

const listSourcesQuerySchema = z.object({
  status: statusEnum.optional(),
  visibility: visibilityEnum.optional(),
  sourceType: sourceTypeEnum.optional(),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict();

const readSourceQuerySchema = z.object({
  offset: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(200).max(32_000).optional(),
}).strict();

const patchStatusSchema = z.object({
  group: groupField,
  status: statusEnum,
  visibility: visibilityEnum.optional(),
}).strict();

const searchSchema = z.object({
  group: groupField,
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(8).optional(),
  clearance: visibilityEnum.optional(),
}).strict();

function handleListSources(state: MutableAdminState, deps: QqbotMcpDeps, url: URL, res: ServerResponse): void {
  const config = requireReadyConfig(state);
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const filters = listSourcesQuerySchema.parse({
    status: url.searchParams.get('status') ?? undefined,
    visibility: url.searchParams.get('visibility') ?? undefined,
    sourceType: url.searchParams.get('sourceType') ?? undefined,
    offset: parseOptionalIntParam(url.searchParams.get('offset'), 'offset'),
    limit: parseOptionalIntParam(url.searchParams.get('limit'), 'limit'),
  });
  const data = withReadonlyKnowledgeStore(config.database, store => ({
    group: targetGroup,
    ...store.listSources(targetGroup, filters),
  }), deps.readonlyPool);
  sendOk(res, data);
}

function handleGetSource(state: MutableAdminState, deps: QqbotMcpDeps, rawId: string, url: URL, res: ServerResponse): void {
  const config = requireReadyConfig(state);
  const sourceId = sourceIdSchema.parse(decodeRouteParam(rawId));
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const query = readSourceQuerySchema.parse({
    offset: parseOptionalIntParam(url.searchParams.get('offset'), 'offset'),
    maxChars: parseOptionalIntParam(url.searchParams.get('maxChars'), 'maxChars'),
  });
  const source = withReadonlyKnowledgeStore(config.database, store =>
    store.readSource(targetGroup, sourceId, query), deps.readonlyPool);
  if (!source) {
    throw new HttpError(404, 'NOT_FOUND', `Source not found: ${sourceId}`);
  }
  sendOk(res, { group: targetGroup, ...source });
}

async function handleDeleteSource(state: MutableAdminState, deps: QqbotMcpDeps, rawId: string, url: URL, res: ServerResponse): Promise<void> {
  const config = requireReadyConfig(state);
  if (config.readonly) throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
  const sourceId = sourceIdSchema.parse(decodeRouteParam(rawId));
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const result = await withWritableKnowledgeStore(
    config.database,
    store => store.deleteSource(targetGroup, sourceId),
    deps.readonlyPool,
  );
  if (!result.deleted) {
    if (result.reason === 'active-source') {
      throw new HttpError(409, 'SOURCE_ACTIVE', '请先将已生效 (verified) 资料下线为 rejected，再执行永久删除');
    }
    throw new HttpError(404, 'NOT_FOUND', `Source not found: ${sourceId}`);
  }
  sendOk(res, { group: targetGroup, sourceId, deleted: true, title: result.title, deletedChunks: result.deletedChunks });
}

export function createKbRouter(
  state: MutableAdminState,
  deps: QqbotMcpDeps,
  options: { cipher?: SecretCipher; tagGenerator?: ImportTagGenerator } = {},
) {
  const cipher = options.cipher ?? createWindowsDpapiCipher();
  async function handlePatchStatus(rawId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = requireReadyConfig(state);
    if (config.readonly) {
      throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
    }
    const sourceId = sourceIdSchema.parse(decodeRouteParam(rawId));
    const body = patchStatusSchema.parse(await readJsonBody(req, 16_384));
    const targetGroup = resolveGroup(config, body.group);
    const result = await withWritableKnowledgeStore(config.database, store =>
      store.updateSourceStatus(targetGroup, sourceId, body.status, body.visibility), deps.readonlyPool);
    if (!result.updated) {
      throw new HttpError(404, 'NOT_FOUND', `Source not found: ${sourceId}`);
    }
    sendOk(res, { group: targetGroup, sourceId, ...result });
  }

  async function handleSearch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = requireReadyConfig(state);
    const body = searchSchema.parse(await readJsonBody(req, 32_768));
    const targetGroup = resolveGroup(config, body.group);
    const clearance = body.clearance ?? 'private';
    const data = withReadonlyKnowledgeStore(config.database, store => {
      const hits = store.retrieve(targetGroup, body.query, body.limit ?? 4, clearance);
      return {
        group: targetGroup,
        clearance,
        count: hits.length,
        results: hits.map(hit => ({
          evidenceId: hit.id,
          sourceId: hit.id.split(':')[0] ?? hit.id,
          title: hit.title,
          locator: hit.locator,
          text: hit.text,
          kind: hit.kind,
          visibility: hit.visibility ?? (hit.kind === 'web' ? 'public' : 'private'),
          ...(hit.url ? { url: hit.url } : {}),
          ...(hit.origin ? { origin: hit.origin } : {}),
        })),
      };
    }, deps.readonlyPool);
    sendOk(res, data);
  }

  async function handleImport(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = requireReadyConfig(state);
    if (config.readonly) {
      throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
    }
    const body = importSchema.parse(await readJsonBody(req, MAX_IMPORT_BODY_BYTES));
    const executed = await executeImport(config, deps, body);
    if (body.aiTagging === true) {
      const tagging = await maybeApplyImportTagging({
        config,
        deps,
        cipher,
        tagGenerator: options.tagGenerator,
        group: executed.targetGroup,
        visibility: body.visibility ?? 'private',
        targets: executed.tagTargets,
      });
      sendOk(res, { ...executed.response, tagging });
      return;
    }
    sendOk(res, executed.response);
  }

  return async function routeKb(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (method === 'GET' && pathname === '/api/kb/sources') {
      handleListSources(state, deps, url, res);
      return true;
    }
    if (method === 'POST' && pathname === '/api/kb/search') {
      await handleSearch(req, res);
      return true;
    }
    if (method === 'POST' && pathname === '/api/kb/import') {
      await handleImport(req, res);
      return true;
    }
    if (pathname.slice(0, 16) === '/api/kb/sources/') {
      const rest = pathname.slice(16);
      if (!rest) return false;
      if (method === 'PATCH' && rest.slice(-7) === '/status') {
        const sourceId = rest.slice(0, -7);
        if (!sourceId || sourceId.includes('/')) return false;
        await handlePatchStatus(sourceId, req, res);
        return true;
      }
      if (method === 'GET' && !rest.includes('/')) {
        handleGetSource(state, deps, rest, url, res);
        return true;
      }
      if (method === 'DELETE' && !rest.includes('/')) {
        await handleDeleteSource(state, deps, rest, url, res);
        return true;
      }
    }
    return false;
  };
}
