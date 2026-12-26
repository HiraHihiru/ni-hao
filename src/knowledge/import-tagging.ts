import { createOpenAI } from '@ai-sdk/openai';
import { Output, streamText } from 'ai';
import { z } from 'zod';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceVisibility } from '../boundary/access.ts';
import { responsesCompatibility, STREAM_REQUEST_LIMITS } from '../model/model-settings.ts';
import type { DreamModelConfig } from '../ops/dream-model.ts';
import { redactForDream } from '../ops/dream-redact.ts';
import { assertPublicSourceSafe } from './source-policy.ts';
import type { KnowledgeStore } from './store.ts';

export interface ImportChunkForTagging {
  readonly chunkId: string;
  readonly heading: string;
  readonly text: string;
}

export interface ImportChunkTagSuggestion {
  readonly chunkId: string;
  readonly tags: readonly string[];
}

export type ImportTagGenerator = (input: {
  title: string;
  overview: string;
  chunks: readonly ImportChunkForTagging[];
}) => Promise<readonly ImportChunkTagSuggestion[]>;

export type ImportTaggingOutcome =
  | { readonly status: 'applied' | 'ok'; readonly taggedChunks: number; readonly reason?: string }
  | { readonly status: 'skipped' | 'degraded' | 'failed'; readonly taggedChunks: number; readonly reason?: string };

const MAX_OVERVIEW_CHARS = 20_000;
const BATCH_SIZE = 8;
const DEFAULT_MAX_BATCHES = 4;
const MAX_ALLOWED_BATCHES = 8;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TAGS_PER_CHUNK = 7;
const MAX_SCHEMA_TAGS_PER_CHUNK = 16;

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

const tagBatchOutputSchema = z.object({
  items: z.array(z.object({
    chunkId: z.string().trim().min(1).max(120),
    tags: z.array(z.string().trim().min(1).max(120)).max(MAX_SCHEMA_TAGS_PER_CHUNK),
  }).strict()).max(BATCH_SIZE),
}).strict();

const IMPORT_TAGGING_SYSTEM = [
  'You generate search enrichment tags for knowledge base chunks.',
  'For each chunk, return 3 to 5 concise synonyms, colloquial aliases, common abbreviations, and Traditional/Simplified Chinese equivalents where applicable, plus up to 2 short FAQ search queries in natural user phrasing.',
  'Keep tags grounded in the document title, overview, and chunk text. Never output credentials, emails, or local paths.',
].join('\n');

function buildDocumentOverview(title: string, chunks: readonly ImportChunkForTagging[]): string {
  const lines = [`# ${title}`];
  let total = lines[0]!.length;
  for (const chunk of chunks) {
    const block = `\n\n## ${chunk.heading}\n${chunk.text}`;
    if (total + block.length > MAX_OVERVIEW_CHARS) {
      const remaining = MAX_OVERVIEW_CHARS - total;
      if (remaining > 32) lines.push(block.slice(0, remaining));
      break;
    }
    lines.push(block);
    total += block.length;
  }
  return lines.join('');
}

function tryParseJsonCandidate(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch { /* fall through to delimiter slicing */ }
  const pairs: Array<[number, number]> = [
    [trimmed.indexOf('{'), trimmed.lastIndexOf('}')],
    [trimmed.indexOf('['), trimmed.lastIndexOf(']')],
  ];
  const ranges = pairs.filter(([s, e]) => s >= 0 && e > s).sort((a, b) => a[0] - b[0]);
  for (const [start, end] of ranges) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    } catch { /* try next range */ }
  }
  return undefined;
}

function normalizeTagList(rawTags: unknown): string[] {
  if (!Array.isArray(rawTags)) return [];
  const tags: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().slice(0, 120).trim();
    if (cleaned.length > 0) tags.push(cleaned);
    if (tags.length >= MAX_SCHEMA_TAGS_PER_CHUNK) break;
  }
  return tags;
}

function extractSuggestionFromEntry(
  entry: unknown,
  validChunkIds: ReadonlySet<string>,
  soleChunkId: string | undefined,
): ImportChunkTagSuggestion | undefined {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
  const record = entry as Record<string, unknown>;
  const rawId = typeof record.chunkId === 'string' && record.chunkId.trim().length > 0
    ? record.chunkId.trim()
    : typeof record.id === 'string' && record.id.trim().length > 0
      ? record.id.trim()
      : soleChunkId;
  if (!rawId || !validChunkIds.has(rawId)) return undefined;
  const tags = normalizeTagList(record.tags);
  return tags.length > 0 ? { chunkId: rawId, tags } : undefined;
}

export function parseLenientTagBatchText(
  rawText: string,
  validChunkIds: ReadonlySet<string>,
): ImportChunkTagSuggestion[] | undefined {
  if (validChunkIds.size === 0) return undefined;
  const parsed = tryParseJsonCandidate(rawText);
  if (parsed === undefined || parsed === null) return undefined;
  const soleChunkId = validChunkIds.size === 1 ? validChunkIds.values().next().value : undefined;
  const collectList = (list: readonly unknown[]): ImportChunkTagSuggestion[] | undefined => {
    const out = list
      .map(entry => extractSuggestionFromEntry(entry, validChunkIds, soleChunkId))
      .filter((item): item is ImportChunkTagSuggestion => item !== undefined);
    return out.length > 0 ? out : undefined;
  };
  if (Array.isArray(parsed)) return collectList(parsed);
  if (typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  const nestedList = [record.items, record.chunks, record.results].find(Array.isArray);
  if (nestedList) return collectList(nestedList);
  if (soleChunkId && Array.isArray(record.tags)) {
    const single = extractSuggestionFromEntry(record, validChunkIds, soleChunkId);
    return single ? [single] : undefined;
  }
  const mapped: ImportChunkTagSuggestion[] = [];
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const key = rawKey.trim();
    if (!validChunkIds.has(key) || !Array.isArray(rawValue)) continue;
    const tags = normalizeTagList(rawValue);
    if (tags.length > 0) mapped.push({ chunkId: key, tags });
  }
  return mapped.length > 0 ? mapped : undefined;
}

function createOpenAIImportTagGenerator(config: DreamModelConfig, timeoutMs?: number): ImportTagGenerator {
  const provider = createOpenAI({
    baseURL: config.baseUrl.replace(/\/$/, ''),
    apiKey: config.apiKey,
  });
  const effectiveTimeout = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async ({ title, overview, chunks }) => {
    const validChunkIds = new Set(chunks.map(c => c.chunkId));
    const startedAt = Date.now();
    const userContent = JSON.stringify({ title, overview, chunks });
    const providerOptions = {
      openai: {
        store: false,
        strictJsonSchema: false,
        ...responsesCompatibility({ baseUrl: config.baseUrl }).reasoning,
      },
    };
    let streamError: unknown;
    const streamed = streamText({
      model: provider.responses(config.model),
      instructions: IMPORT_TAGGING_SYSTEM,
      messages: [{ role: 'user', content: userContent }],
      output: Output.object({ schema: tagBatchOutputSchema }),
      maxOutputTokens: 1600,
      maxRetries: 1,
      ...STREAM_REQUEST_LIMITS,
      providerOptions,
      onError: ({ error }) => {
        streamError ??= error;
      },
      abortSignal: AbortSignal.timeout(effectiveTimeout),
    });
    try {
      const [value, finishReason] = await Promise.all([streamed.output, streamed.finishReason]);
      if (streamError) throw streamError;
      if (finishReason !== 'stop') throw new Error(`Import tagging stream ended with ${finishReason}`);
      return value.items;
    } catch (caught) {
      const primaryError = streamError ?? caught;
      if (classifyTaggingErrorReason(primaryError) !== 'schema-error') {
        throw primaryError;
      }
      const rawText = await Promise.resolve(streamed.text).catch(() => '');
      const recovered = parseLenientTagBatchText(rawText, validChunkIds);
      if (recovered) return recovered;

      const remainingMs = effectiveTimeout - (Date.now() - startedAt);
      if (remainingMs <= 2000) throw primaryError;

      const fallback = streamText({
        model: provider.responses(config.model),
        instructions: `${IMPORT_TAGGING_SYSTEM}\nReturn ONLY valid JSON matching {"items":[{"chunkId":"...","tags":["..."]}]}.`,
        messages: [{ role: 'user', content: userContent }],
        maxOutputTokens: 1600,
        maxRetries: 0,
        ...STREAM_REQUEST_LIMITS,
        providerOptions,
        abortSignal: AbortSignal.timeout(remainingMs),
      });
      try {
        const fallbackRecovered = parseLenientTagBatchText(await fallback.text, validChunkIds);
        if (fallbackRecovered) return fallbackRecovered;
      } catch {
        // Rethrow primary schema error below if fallback fails or returns unparseable text.
      }
      throw primaryError;
    }
  };
}

function isSafePublicTag(title: string, tag: string): boolean {
  try {
    assertPublicSourceSafe(title, tag);
    return true;
  } catch {
    return false;
  }
}

function classifyTaggingErrorReason(caught: unknown): string {
  if (!(caught instanceof Error)) return 'model-error';
  if (caught.name === 'TimeoutError' || caught.name === 'AbortError') return 'timeout';
  if (caught.name.includes('NoObjectGenerated') || caught.name.includes('TypeValidation') || caught.name.includes('Zod')) {
    return 'schema-error';
  }
  return 'model-error';
}

function sanitizeChunkTags(
  suggestions: readonly ImportChunkTagSuggestion[],
  title: string,
  visibility: SourceVisibility,
): Map<string, string> {
  const tagsByChunkId = new Map<string, string>();
  for (const item of suggestions) {
    const cleaned = [...new Set(
      item.tags
        .map(tag => redactForDream(tag).trim())
        .filter(tag => tag.length > 0 && (visibility !== 'public' || isSafePublicTag(title, tag))),
    )].slice(0, MAX_TAGS_PER_CHUNK);
    if (cleaned.length > 0) {
      tagsByChunkId.set(item.chunkId, cleaned.join('\n'));
    }
  }
  return tagsByChunkId;
}

export async function tagImportedSourceChunks(params: {
  store: KnowledgeStore;
  group: GroupScope;
  sourceId: string;
  title: string;
  visibility: SourceVisibility;
  modelConfig?: DreamModelConfig;
  generator?: ImportTagGenerator;
  tagGenerator?: ImportTagGenerator;
  maxBatches?: number;
  timeoutMs?: number;
}): Promise<ImportTaggingOutcome> {
  const allChunks = params.store.listSourceChunks(params.group, params.sourceId);
  if (allChunks.length === 0) {
    return { status: 'skipped', taggedChunks: 0, reason: 'empty-source' };
  }
  const generate = params.generator
    ?? params.tagGenerator
    ?? (params.modelConfig ? createOpenAIImportTagGenerator(params.modelConfig, params.timeoutMs) : undefined);
  if (!generate) {
    return { status: 'skipped', taggedChunks: 0, reason: 'no-model' };
  }

  const maxBatches = clampInt(params.maxBatches ?? DEFAULT_MAX_BATCHES, 1, MAX_ALLOWED_BATCHES, DEFAULT_MAX_BATCHES);
  const targetChunks: ImportChunkForTagging[] = allChunks
    .slice(0, BATCH_SIZE * maxBatches)
    .map(chunk => ({ chunkId: chunk.chunkId, heading: chunk.heading, text: chunk.text }));
  const overview = buildDocumentOverview(params.title, targetChunks);

  const suggestions: ImportChunkTagSuggestion[] = [];
  try {
    for (let offset = 0; offset < targetChunks.length; offset += BATCH_SIZE) {
      const batch = targetChunks.slice(offset, offset + BATCH_SIZE);
      const result = await generate({ title: params.title, overview, chunks: batch });
      suggestions.push(...result);
    }
  } catch (caught) {
    return { status: 'degraded', taggedChunks: 0, reason: classifyTaggingErrorReason(caught) };
  }

  const tagsByChunkId = sanitizeChunkTags(suggestions, params.title, params.visibility);
  if (tagsByChunkId.size === 0) {
    return { status: 'applied', taggedChunks: 0 };
  }
  const applied = params.store.applyChunkTags(params.group, params.sourceId, tagsByChunkId);
  return { status: 'applied', taggedChunks: applied.updatedChunks };
}

export interface UntaggedGroupSourcesResult {
  readonly status: 'dry-run' | 'ok';
  readonly candidates: ReadonlyArray<{ readonly sourceId: string; readonly title: string; readonly visibility: SourceVisibility }>;
  readonly taggedSources: number;
  readonly taggedChunks: number;
  readonly degradedSources: number;
  readonly skippedSources: number;
}

export async function tagUntaggedGroupSources(params: {
  store: KnowledgeStore;
  group: GroupScope;
  modelConfig?: DreamModelConfig;
  generator?: ImportTagGenerator;
  limit?: number;
  dryRun?: boolean;
  maxBatches?: number;
  timeoutMs?: number;
}): Promise<UntaggedGroupSourcesResult> {
  const limit = clampInt(params.limit ?? 50, 1, 200, 50);
  const candidates = params.store.listUntaggedVerifiedSources(params.group, limit);
  if (params.dryRun) {
    return {
      status: 'dry-run',
      candidates,
      taggedSources: 0,
      taggedChunks: 0,
      degradedSources: 0,
      skippedSources: 0,
    };
  }

  let taggedSources = 0;
  let taggedChunks = 0;
  let degradedSources = 0;
  let skippedSources = 0;
  for (const candidate of candidates) {
    const outcome = await tagImportedSourceChunks({
      store: params.store,
      group: params.group,
      sourceId: candidate.sourceId,
      title: candidate.title,
      visibility: candidate.visibility,
      modelConfig: params.modelConfig,
      generator: params.generator,
      maxBatches: params.maxBatches,
      timeoutMs: params.timeoutMs,
    });
    if (outcome.status === 'degraded' || outcome.status === 'failed') {
      degradedSources += 1;
    } else if (outcome.status === 'skipped' || outcome.taggedChunks === 0) {
      skippedSources += 1;
    } else {
      taggedSources += 1;
      taggedChunks += outcome.taggedChunks;
    }
  }
  return { status: 'ok', candidates, taggedSources, taggedChunks, degradedSources, skippedSources };
}
