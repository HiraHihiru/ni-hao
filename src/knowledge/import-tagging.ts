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
const MAX_BATCHES = 2;
const DEFAULT_TIMEOUT_MS = 15_000;

const tagBatchOutputSchema = z.object({
  items: z.array(z.object({
    chunkId: z.string().trim().min(1).max(120),
    tags: z.array(z.string().trim().min(1).max(120)).max(7),
  }).strict()).max(BATCH_SIZE),
}).strict();

const IMPORT_TAGGING_SYSTEM = [
  'You generate search enrichment tags for knowledge base chunks.',
  'For each chunk, return 3 to 5 concise synonyms/aliases and up to 2 short FAQ search queries users might ask.',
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

function createOpenAIImportTagGenerator(config: DreamModelConfig, timeoutMs?: number): ImportTagGenerator {
  const provider = createOpenAI({
    baseURL: config.baseUrl.replace(/\/$/, ''),
    apiKey: config.apiKey,
  });
  const effectiveTimeout = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async ({ title, overview, chunks }) => {
    let streamError: unknown;
    const streamed = streamText({
      model: provider.responses(config.model),
      instructions: IMPORT_TAGGING_SYSTEM,
      messages: [{
        role: 'user',
        content: JSON.stringify({ title, overview, chunks }),
      }],
      output: Output.object({ schema: tagBatchOutputSchema }),
      maxOutputTokens: 1600,
      maxRetries: 0,
      ...STREAM_REQUEST_LIMITS,
      providerOptions: {
        openai: {
          store: false,
          strictJsonSchema: false,
          ...responsesCompatibility({ baseUrl: config.baseUrl }).reasoning,
        },
      },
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
      throw streamError ?? caught;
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
    )];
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

  const targetChunks: ImportChunkForTagging[] = allChunks
    .slice(0, BATCH_SIZE * MAX_BATCHES)
    .map(chunk => ({ chunkId: chunk.chunkId, heading: chunk.heading, text: chunk.text }));
  const overview = buildDocumentOverview(params.title, targetChunks);

  const suggestions: ImportChunkTagSuggestion[] = [];
  try {
    for (let offset = 0; offset < targetChunks.length; offset += BATCH_SIZE) {
      const batch = targetChunks.slice(offset, offset + BATCH_SIZE);
      const result = await generate({ title: params.title, overview, chunks: batch });
      suggestions.push(...result);
    }
  } catch {
    return { status: 'degraded', taggedChunks: 0, reason: 'model-error' };
  }

  const tagsByChunkId = sanitizeChunkTags(suggestions, params.title, params.visibility);
  if (tagsByChunkId.size === 0) {
    return { status: 'applied', taggedChunks: 0 };
  }
  const applied = params.store.applyChunkTags(params.group, params.sourceId, tagsByChunkId);
  return { status: 'applied', taggedChunks: applied.updatedChunks };
}
