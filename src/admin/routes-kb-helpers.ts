import { z } from 'zod';
import { mapWithConcurrency } from '../knowledge/concurrency.ts';
import { parseGroupFileBytes } from '../knowledge/file-parser.ts';
import {
  createLimitedImportTagGenerator,
  generateChunkTagsForSource,
  type ImportTagGenerator,
  type ImportTaggingOutcome,
} from '../knowledge/import-tagging.ts';
import {
  fetchLinkUrls,
  importMarkdownContent,
  importQaRecords,
  persistFetchedLinkUrls,
} from '../knowledge/importer.ts';
import { importNotionSnapshotObject } from '../knowledge/notion-snapshot.ts';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceVisibility } from '../boundary/access.ts';
import type { DreamModelConfig } from '../ops/dream-model.ts';
import { resolveMcpGroup, type QqbotMcpConfig } from '../mcp/config.ts';
import { type QqbotMcpDeps, withReadonlyKnowledgeStore, withWritableKnowledgeStore } from '../mcp/shared.ts';
import type { QqbotAdminConfig } from './config.ts';
import { resolveDreamModelSelection } from './dream-runtime.ts';
import { HttpError } from './http-utils.ts';
import type { SecretCipher } from './secret-store.ts';

export const visibilityEnum = z.enum(['private', 'public']);
export const groupField = z.string().trim().min(1).max(64).optional();

export const importSchema = z.object({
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
  aiTagging: z.boolean().optional(),
}).strict();

export type ReadyAdminConfig = QqbotAdminConfig & QqbotMcpConfig;

export function resolveGroup(config: ReadyAdminConfig, requested?: string) {
  try {
    return resolveMcpGroup(config, requested);
  } catch (error) {
    throw new HttpError(400, 'INVALID_GROUP', error instanceof Error ? error.message : 'Invalid group');
  }
}

interface ImportTagTarget {
  readonly sourceId: string;
  readonly title: string;
}

interface ExecutedImport {
  readonly targetGroup: GroupScope;
  readonly response: Record<string, unknown>;
  readonly tagTargets: readonly ImportTagTarget[];
}

export async function executeImport(
  config: ReadyAdminConfig,
  deps: QqbotMcpDeps,
  input: z.infer<typeof importSchema>,
): Promise<ExecutedImport> {
  const targetGroup = resolveGroup(config, input.group);
  if (input.format === 'urls') {
    if (!input.urls?.length) throw new HttpError(400, 'VALIDATION_ERROR', 'urls is required');
    const fetched = await fetchLinkUrls(input.urls, deps.fetcher);
    const response = await withWritableKnowledgeStore(config.database, store =>
      persistFetchedLinkUrls(store, targetGroup, fetched), deps.readonlyPool);
    return { targetGroup, response, tagTargets: [] };
  }
  if (input.format === 'markdown') {
    if (!input.key || !input.title || !input.markdown) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'key, title, and markdown are required');
    }
    const response = await withWritableKnowledgeStore(config.database, store =>
      importMarkdownContent(store, targetGroup, {
        key: input.key!,
        title: input.title!,
        markdown: input.markdown!,
        visibility: input.visibility,
        origin: input.origin,
      }), deps.readonlyPool);
    return { targetGroup, response, tagTargets: [{ sourceId: response.sourceId, title: input.title }] };
  }
  if (input.format === 'qa') {
    if (!input.key || !input.title || !input.records?.length) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'key, title, and records are required');
    }
    const response = await withWritableKnowledgeStore(config.database, store =>
      importQaRecords(store, targetGroup, {
        key: input.key!,
        title: input.title!,
        records: input.records,
        visibility: input.visibility,
      }), deps.readonlyPool);
    return { targetGroup, response, tagTargets: [] };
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
    const title = input.title ?? parsed.document.title;
    const response = await withWritableKnowledgeStore(config.database, store => ({
      ...importMarkdownContent(store, targetGroup, {
        key: input.key ?? `file:${input.fileName!}`,
        title,
        markdown: parsed.document.text,
        visibility: input.visibility,
        origin: input.origin ?? input.fileName,
      }),
      fileFormat: parsed.document.format,
      truncated: parsed.document.truncated,
      totalExtractedChars: parsed.document.totalExtractedChars,
    }), deps.readonlyPool);
    return { targetGroup, response, tagTargets: [{ sourceId: response.sourceId, title }] };
  }
  if (!input.pages?.length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'pages is required');
  }
  const fetchedAt = input.fetchedAt ?? new Date((deps.now ?? Date.now)()).toISOString();
  const titleByPageId = new Map(input.pages.map(page => [page.id.replace(/-/g, '').toLowerCase(), page.title]));
  const response = await withWritableKnowledgeStore(config.database, store =>
    importNotionSnapshotObject(
      store,
      targetGroup,
      { version: 1, fetchedAt, pages: input.pages! },
      { visibility: input.visibility },
    ), deps.readonlyPool);
  const tagTargets = response.pages
    .filter(page => page.kind === 'imported' || page.kind === 'updated')
    .map(page => ({
      sourceId: page.sourceId,
      title: titleByPageId.get(page.pageId) ?? page.sourceId,
    }));
  return { targetGroup, response: response as unknown as Record<string, unknown>, tagTargets };
}

export async function maybeApplyImportTagging(params: {
  readonly config: ReadyAdminConfig;
  readonly deps: QqbotMcpDeps;
  readonly cipher: SecretCipher;
  readonly tagGenerator?: ImportTagGenerator;
  readonly group: GroupScope;
  readonly visibility: SourceVisibility;
  readonly targets: readonly ImportTagTarget[];
}): Promise<ImportTaggingOutcome> {
  const { config, deps, cipher, tagGenerator, group, visibility, targets } = params;
  if (!targets.length) {
    return { status: 'skipped', taggedChunks: 0, reason: 'no-updated-sources' };
  }
  let modelConfig: DreamModelConfig | undefined;
  if (!tagGenerator) {
    const selection = await resolveDreamModelSelection(config, deps.env ?? process.env, cipher);
    if (!selection.ok) {
      return { status: 'skipped', taggedChunks: 0, reason: 'model-not-configured' };
    }
    modelConfig = selection.modelConfig;
  }
  const TAG_TARGET_CONCURRENCY = 4;
  try {
    const targetChunks = withReadonlyKnowledgeStore(config.database, store =>
      targets.map(target => ({
        target,
        chunks: store.listSourceChunks(group, target.sourceId).map(chunk => ({
          chunkId: chunk.chunkId,
          heading: chunk.heading,
          text: chunk.text,
        })),
      })), deps.readonlyPool);
    const limitedGenerator = createLimitedImportTagGenerator({ modelConfig, tagGenerator });
    const preparedList = await mapWithConcurrency(targetChunks, TAG_TARGET_CONCURRENCY, entry =>
      generateChunkTagsForSource({
        title: entry.target.title,
        visibility,
        chunks: entry.chunks,
        generator: limitedGenerator,
      }));
    const hasUpdates = preparedList.some(item => item.status === 'ready' && item.tagsByChunkId.size > 0);
    const outcomes: ImportTaggingOutcome[] = hasUpdates
      ? await withWritableKnowledgeStore(config.database, store =>
        preparedList.map((prepared, index): ImportTaggingOutcome => {
          if (prepared.status !== 'ready') {
            return { status: prepared.status, taggedChunks: 0, reason: prepared.reason };
          }
          if (prepared.tagsByChunkId.size === 0) {
            return { status: 'applied', taggedChunks: 0 };
          }
          const applied = store.applyChunkTags(group, targets[index]!.sourceId, prepared.tagsByChunkId);
          return { status: 'applied', taggedChunks: applied.updatedChunks };
        }), deps.readonlyPool)
      : preparedList.map((prepared): ImportTaggingOutcome => (
        prepared.status === 'ready'
          ? { status: 'applied', taggedChunks: 0 }
          : { status: prepared.status, taggedChunks: 0, reason: prepared.reason }
      ));

    let taggedChunks = 0;
    let lastOutcome: ImportTaggingOutcome = { status: 'skipped', taggedChunks: 0, reason: 'no-updated-sources' };
    for (const outcome of outcomes) {
      taggedChunks += outcome.taggedChunks;
      lastOutcome = outcome;
    }
    if (targets.length === 1) return lastOutcome;
    return {
      status: taggedChunks > 0 ? 'ok' : lastOutcome.status,
      taggedChunks,
      ...(taggedChunks === 0 && lastOutcome.reason ? { reason: lastOutcome.reason } : {}),
    };
  } catch (error) {
    return {
      status: 'failed',
      taggedChunks: 0,
      reason: error instanceof Error ? error.message : 'tagging-failed',
    };
  }
}
