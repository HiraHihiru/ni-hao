import { createOpenAI } from '@ai-sdk/openai';
import { Output, streamText } from 'ai';
import { z } from 'zod';
import type { GroupScope } from '../agent/domain.ts';
import type { ChannelClearance } from '../boundary/access.ts';
import { openAIProviderHeaders, responsesCompatibility, STREAM_REQUEST_LIMITS } from '../model/model-settings.ts';
import { assertHttpsDreamEndpoint, type DreamModelConfig } from '../ops/dream-model.ts';
import { redactForDream } from '../ops/dream-redact.ts';
import type { KnowledgeStore } from './store.ts';

export interface RelatedSourceMatch {
  readonly sourceId: string;
  readonly title: string;
  readonly snippet: string;
}

export interface ImportConflictFinding {
  readonly targetSourceId: string;
  readonly targetTitle: string;
  readonly relation: 'supplement' | 'conflict' | 'supersede';
  readonly note: string;
}

export type ImportConflictOutcome = {
  readonly status: 'clear' | 'related-only' | 'checked' | 'degraded';
  readonly related: readonly RelatedSourceMatch[];
  readonly conflicts: readonly ImportConflictFinding[];
  readonly reason?: string;
};

export type ConflictClassifier = (input: {
  incomingTitle: string;
  incomingText: string;
  related: readonly RelatedSourceMatch[];
}) => Promise<readonly ImportConflictFinding[]>;

const DEFAULT_LIMIT = 5;
const RETRIEVE_POOL_LIMIT = 8;
const MAX_QUERY_TEXT_CHARS = 400;
const MAX_SNIPPET_CHARS = 180;
const MAX_INCOMING_TEXT_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 15_000;

const conflictOutputSchema = z.object({
  conflicts: z.array(z.object({
    targetSourceId: z.string().trim().min(1).max(64),
    targetTitle: z.string().trim().min(1).max(160),
    relation: z.enum(['supplement', 'conflict', 'supersede']),
    note: z.string().trim().min(1).max(300),
  }).strict()).max(10),
}).strict();

const IMPORT_CONFLICT_SYSTEM = [
  'You compare an incoming knowledge document against existing related verified sources.',
  'Identify whether the incoming document supplements, contradicts (conflict), or replaces/updates (supersede) any of the provided related sources.',
  'Only reference targetSourceId values that appear in the provided related list. Keep notes concise and factual. Never output credentials, emails, or local paths.',
].join('\n');

function collapseWhitespace(text: string): string {
  return text.split(/\s+/u).filter(Boolean).join(' ');
}

function createOpenAIConflictClassifier(
  config: DreamModelConfig,
  timeoutMs?: number,
  request: typeof fetch = fetch,
): ConflictClassifier {
  assertHttpsDreamEndpoint(config.baseUrl);
  const headers = openAIProviderHeaders(config.baseUrl, 'qqbot-import-conflict');
  const provider = createOpenAI({
    baseURL: config.baseUrl.replace(/\/$/, ''),
    apiKey: config.apiKey,
    ...(headers ? { headers } : {}),
    fetch: (input, init) => request(input, { ...init, redirect: 'error' }),
  });
  const effectiveTimeout = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async ({ incomingTitle, incomingText, related }) => {
    let streamError: unknown;
    const streamed = streamText({
      model: provider.responses(config.model),
      instructions: IMPORT_CONFLICT_SYSTEM,
      messages: [{
        role: 'user',
        content: JSON.stringify({ incomingTitle, incomingText, related }),
      }],
      output: Output.object({ schema: conflictOutputSchema }),
      maxOutputTokens: 1200,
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
      if (finishReason !== 'stop') throw new Error(`Import conflict stream ended with ${finishReason}`);
      return value.conflicts;
    } catch (caught) {
      throw streamError ?? caught;
    }
  };
}

export function findRelatedVerifiedSources(
  store: KnowledgeStore,
  group: GroupScope,
  params: {
    title: string;
    text: string;
    excludeSourceId?: string;
    limit?: number;
    clearance?: ChannelClearance;
  },
): RelatedSourceMatch[] {
  const query = `${params.title}\n${params.text.slice(0, MAX_QUERY_TEXT_CHARS)}`.trim();
  if (!query) return [];
  const limit = Number.isFinite(params.limit) ? Math.max(1, Math.min(20, Math.trunc(params.limit!))) : DEFAULT_LIMIT;
  let items;
  try {
    items = store.retrieve(group, query, RETRIEVE_POOL_LIMIT, params.clearance ?? 'private');
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const matches: RelatedSourceMatch[] = [];
  for (const item of items) {
    const sourceId = item.id.split(':', 1)[0] ?? '';
    if (!sourceId || sourceId === params.excludeSourceId || seen.has(sourceId)) continue;
    seen.add(sourceId);
    matches.push({
      sourceId,
      title: item.title,
      snippet: collapseWhitespace(item.text).slice(0, MAX_SNIPPET_CHARS),
    });
    if (matches.length >= limit) break;
  }
  return matches;
}

export async function detectImportConflicts(params: {
  store: KnowledgeStore;
  group: GroupScope;
  title: string;
  text: string;
  excludeSourceId?: string;
  modelConfig?: DreamModelConfig;
  classifier?: ConflictClassifier;
  timeoutMs?: number;
  request?: typeof fetch;
}): Promise<ImportConflictOutcome> {
  const related = findRelatedVerifiedSources(params.store, params.group, {
    title: params.title,
    text: params.text,
    excludeSourceId: params.excludeSourceId,
  });
  if (related.length === 0) {
    return { status: 'clear', related: [], conflicts: [] };
  }
  const classify = params.classifier
    ?? (params.modelConfig ? createOpenAIConflictClassifier(params.modelConfig, params.timeoutMs, params.request) : undefined);
  if (!classify) {
    return { status: 'related-only', related, conflicts: [] };
  }

  const incomingTitle = redactForDream(params.title).slice(0, 160);
  const incomingText = redactForDream(params.text.slice(0, MAX_INCOMING_TEXT_CHARS));
  const redactedRelated: RelatedSourceMatch[] = related.map(item => ({
    sourceId: item.sourceId,
    title: redactForDream(item.title).slice(0, 160),
    snippet: redactForDream(item.snippet).slice(0, MAX_SNIPPET_CHARS),
  }));
  const relatedById = new Map(redactedRelated.map(item => [item.sourceId, item]));

  try {
    const rawFindings = await classify({ incomingTitle, incomingText, related: redactedRelated });
    const conflicts: ImportConflictFinding[] = [];
    for (const finding of rawFindings) {
      const target = relatedById.get(finding.targetSourceId);
      if (!target) continue;
      const note = redactForDream(finding.note).trim().slice(0, 300);
      if (!note) continue;
      conflicts.push({
        targetSourceId: target.sourceId,
        targetTitle: target.title,
        relation: finding.relation,
        note,
      });
    }
    return { status: 'checked', related, conflicts };
  } catch {
    return { status: 'degraded', related, conflicts: [], reason: 'model-error' };
  }
}
