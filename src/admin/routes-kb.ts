import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { parseGroupFileBytes } from '../knowledge/file-parser.ts';
import { importLinkUrls, importMarkdownContent, importQaRecords } from '../knowledge/importer.ts';
import { importNotionSnapshotObject } from '../knowledge/notion-snapshot.ts';
import { resolveMcpGroup, type QqbotMcpConfig } from '../mcp/config.ts';
import {
  type QqbotMcpDeps,
  withReadonlyKnowledgeStore,
  withWritableKnowledgeStore,
} from '../mcp/shared.ts';
import type { QqbotAdminConfig } from './config.ts';
import {
  decodeRouteParam,
  HttpError,
  parseOptionalIntParam,
  readJsonBody,
  sendOk,
} from './http-utils.ts';
import { requireReadyConfig, type MutableAdminState } from './routes-settings.ts';

const MAX_IMPORT_BODY_BYTES = 24 * 1024 * 1024;
const visibilityEnum = z.enum(['private', 'public']);
const statusEnum = z.enum(['draft', 'verified', 'rejected']);
const sourceTypeEnum = z.enum(['document', 'qa', 'web', 'notion', 'pdf', 'group-distilled']);
const groupField = z.string().trim().min(1).max(64).optional();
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

const importSchema = z.object({
  group: groupField,
  format: z.enum(['markdown', 'qa', 'urls', 'notion_pages', 'file']),
  key: z.string().trim().min(1).max(160).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  markdown: z.string().min(1).max(4_000_000).optional(),
  origin: z.string().trim().min(1).max(300).optional(),
  records: z.array(z.object({
    question: z.string().min(1).max(500),
    answer: z.string().min(1).max(16_000),
    origin: z.string().max(1000).optional(),
  }).strict()).min(1).max(100).optional(),
  urls: z.array(z.string().min(1).max(2048)).min(1).max(20).optional(),
  fetchedAt: z.string().min(1).max(64).optional(),
  pages: z.array(z.object({
    id: z.string().min(32).max(36),
    title: z.string().min(1).max(160),
    url: z.string().min(1).max(2048),
    lastEditedAt: z.string().min(1).max(64),
    markdown: z.string().min(1).max(4_000_000),
  }).strict()).min(1).max(20).optional(),
  fileName: z.string().trim().min(1).max(200).optional(),
  contentBase64: z.string().min(1).max(24_000_000).optional(),
  visibility: visibilityEnum.optional(),
}).strict();

type ReadyAdminConfig = QqbotAdminConfig & QqbotMcpConfig;

function resolveGroup(config: ReadyAdminConfig, requested?: string) {
  try {
    return resolveMcpGroup(config, requested);
  } catch (error) {
    throw new HttpError(400, 'INVALID_GROUP', error instanceof Error ? error.message : 'Invalid group');
  }
}

async function executeImport(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  input: z.infer<typeof importSchema>,
) {
  const targetGroup = resolveGroup(config, input.group);
  if (input.format === 'urls') {
    if (!input.urls?.length) throw new HttpError(400, 'VALIDATION_ERROR', 'urls is required');
    return withWritableKnowledgeStore(config.database, store =>
      importLinkUrls(store, targetGroup, input.urls!, deps.fetcher));
  }
  if (input.format === 'markdown') {
    if (!input.key || !input.title || !input.markdown) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'key, title, and markdown are required');
    }
    return withWritableKnowledgeStore(config.database, store =>
      importMarkdownContent(store, targetGroup, {
        key: input.key!,
        title: input.title!,
        markdown: input.markdown!,
        visibility: input.visibility,
        origin: input.origin,
      }));
  }
  if (input.format === 'qa') {
    if (!input.key || !input.title || !input.records?.length) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'key, title, and records are required');
    }
    return withWritableKnowledgeStore(config.database, store =>
      importQaRecords(store, targetGroup, {
        key: input.key!,
        title: input.title!,
        records: input.records,
        visibility: input.visibility,
      }));
  }
  if (input.format === 'file') {
    if (!input.fileName || !input.contentBase64) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'fileName and contentBase64 are required');
    }
    const bytes = Buffer.from(input.contentBase64, 'base64');
    const parsed = await parseGroupFileBytes(bytes, input.fileName);
    if (!parsed.ok) {
      throw new HttpError(400, parsed.code.toUpperCase(), parsed.message);
    }
    return withWritableKnowledgeStore(config.database, store => ({
      ...importMarkdownContent(store, targetGroup, {
        key: input.key ?? `file:${input.fileName!}`,
        title: input.title ?? parsed.document.title,
        markdown: parsed.document.text,
        visibility: input.visibility,
        origin: input.origin ?? input.fileName,
      }),
      fileFormat: parsed.document.format,
      truncated: parsed.document.truncated,
      totalExtractedChars: parsed.document.totalExtractedChars,
    }));
  }
  if (!input.pages?.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'pages is required');
  }
  const fetchedAt = input.fetchedAt ?? new Date((deps.now ?? Date.now)()).toISOString();
  return withWritableKnowledgeStore(config.database, store =>
    importNotionSnapshotObject(
      store,
      targetGroup,
      { version: 1, fetchedAt, pages: input.pages! },
      { visibility: input.visibility },
    ));
}

function handleListSources(state: MutableAdminState, url: URL, res: ServerResponse): void {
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
  }));
  sendOk(res, data);
}

function handleGetSource(state: MutableAdminState, rawId: string, url: URL, res: ServerResponse): void {
  const config = requireReadyConfig(state);
  const sourceId = sourceIdSchema.parse(decodeRouteParam(rawId));
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const query = readSourceQuerySchema.parse({
    offset: parseOptionalIntParam(url.searchParams.get('offset'), 'offset'),
    maxChars: parseOptionalIntParam(url.searchParams.get('maxChars'), 'maxChars'),
  });
  const source = withReadonlyKnowledgeStore(config.database, store =>
    store.readSource(targetGroup, sourceId, query));
  if (!source) {
    throw new HttpError(404, 'NOT_FOUND', `Source not found: ${sourceId}`);
  }
  sendOk(res, { group: targetGroup, ...source });
}

export function createKbRouter(state: MutableAdminState, deps: QqbotMcpDeps) {
  async function handlePatchStatus(rawId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = requireReadyConfig(state);
    if (config.readonly) {
      throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
    }
    const sourceId = sourceIdSchema.parse(decodeRouteParam(rawId));
    const body = patchStatusSchema.parse(await readJsonBody(req, 16_384));
    const targetGroup = resolveGroup(config, body.group);
    const result = await withWritableKnowledgeStore(config.database, store =>
      store.updateSourceStatus(targetGroup, sourceId, body.status, body.visibility));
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
    });
    sendOk(res, data);
  }

  async function handleImport(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = requireReadyConfig(state);
    if (config.readonly) {
      throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
    }
    const body = importSchema.parse(await readJsonBody(req, MAX_IMPORT_BODY_BYTES));
    const result = await executeImport(config, deps, body);
    sendOk(res, result);
  }

  return async function routeKb(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (method === 'GET' && pathname === '/api/kb/sources') {
      handleListSources(state, url, res);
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
        handleGetSource(state, rest, url, res);
        return true;
      }
    }
    return false;
  };
}
