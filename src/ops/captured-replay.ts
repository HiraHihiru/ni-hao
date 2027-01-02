import { sendResultSchema } from './send-diagnostic.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { Assistant } from '../agent/assistant.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { groupScope } from '../agent/domain.ts';
import type { AnswerModel, Evidence, Supplement, Transport } from '../agent/domain.ts';
import { conversationKey } from '../memory/conversation.ts';
import { sessionCompactionDraftSchema, type CompactionRequest } from '../memory/compaction.ts';
import { memoryScope, recallHitSchema } from '../memory/memory.ts';
import { historyPageSchema, historyDetailSchema } from '../memory/history-types.ts';
import { agentActionSchema, modelResultSchema } from '../model/model-schema.ts';
import { sanitizeFailure, sanitizePageFailures } from '../model/model-failure.ts';
import { readCapture, sameCaptured, Transcript, TurnCapture, turnContext } from './turn-capture.ts';
import type { CaptureBody } from './turn-capture.ts';
import { readUrlResultSchema } from '../knowledge/url-reader.ts';

const evidenceSchema = z.object({ id: z.string().max(100), title: z.string().max(200), locator: z.string().max(300), text: z.string().max(100000), kind: z.enum(['web', 'local']), url: z.url().optional(), visibility: z.enum(['private', 'public']).optional(), origin: z.string().max(1000).optional() }).strict();
const recentGroupFileRefSchema = z.object({ ref: z.string().max(16), name: z.string().max(160), size: z.number().int().nonnegative().optional() }).strict();
const recentGroupImageRefSchema = z.object({ ref: z.string().max(16) }).strict();
const recentGroupForwardRefSchema = z.object({ ref: z.string().max(16), summary: z.string().max(80).optional() }).strict();
const recentGroupMessageSchema = z.object({
  ref: z.string().max(32).optional(),
  replyTo: z.string().max(32).optional(),
  speaker: z.string().max(80),
  text: z.string().max(2000),
  media: z.string().max(80).optional(),
  file: recentGroupFileRefSchema.optional(),
  images: z.array(recentGroupImageRefSchema).max(2).optional(),
  forward: recentGroupForwardRefSchema.optional(),
  minutesAgo: z.number().int().nonnegative(),
}).strict();
const recentGroupPageSchema = z.object({
  messages: z.array(recentGroupMessageSchema).max(20),
  windowMinutes: z.number().int().positive(),
  hasMore: z.boolean(),
  nextCursor: z.string().max(64).optional(),
}).strict();
const groupChatSearchMessageSchema = z.object({
  ref: z.string().max(32),
  rowId: z.number().int().nonnegative(),
  time: z.string().max(32),
  speaker: z.string().max(80),
  text: z.string().max(2000),
  isHit: z.boolean().optional(),
  replyTo: z.string().max(32).optional(),
  media: z.string().max(80).optional(),
}).strict();
const groupChatSearchSegmentSchema = z.object({
  segmentId: z.string().max(32),
  hitRefs: z.array(z.string().max(32)).max(60),
  messages: z.array(groupChatSearchMessageSchema).max(60),
}).strict();
const groupChatSearchResultSchema = z.object({
  segments: z.array(groupChatSearchSegmentSchema).max(12),
  hitRowIds: z.array(z.number().int().nonnegative()).max(60),
  returnedRowIds: z.array(z.number().int().nonnegative()).max(120),
  totalMatchedAnchors: z.number().int().nonnegative(),
  fallbackUsed: z.enum(['none', 'or-terms', 'seen-anchors', 'scan']),
}).strict();
const pageFailures = z.unknown().optional().refine(value => value === undefined || sameCaptured(sanitizePageFailures(value), value));
const resolveLocalSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('found'), sourceId: z.string().max(64), title: z.string().max(200) }).strict(),
  z.object({ kind: z.literal('ambiguous'), candidates: z.array(z.string().max(200)).max(5) }).strict(),
  z.object({ kind: z.literal('not-found') }).strict(),
]);
const localSourceDocumentSchema = z.object({
  sourceId: z.string().max(64),
  title: z.string().max(200),
  kind: z.enum(['local', 'web']),
  visibility: z.enum(['private', 'public']),
  url: z.string().max(2048).nullable(),
  origin: z.string().max(300).nullable(),
  text: z.string().max(200000),
  sections: z.array(z.object({ title: z.string().max(200), offset: z.number().int().nonnegative() }).strict()).max(100),
  totalChars: z.number().int().nonnegative(),
  truncated: z.boolean(),
}).strict();
const localCandidatePreviewSchema = z.object({ sourceId: z.string().min(1).max(64), title: z.string().max(160), heading: z.string().max(160), snippet: z.string().max(160), visibility: z.enum(['private', 'public']).optional() }).strict();
const linkedSourceHintSchema = z.object({ sourceId: z.string().min(1).max(64), title: z.string().max(160), relation: z.enum(['related', 'supplement', 'supersedes', 'conflicts']), direction: z.enum(['outgoing', 'incoming']), viaSourceId: z.string().min(1).max(64), note: z.string().max(300), visibility: z.enum(['private', 'public']).optional() }).strict();
const supplementSchema = z.union([
  z.object({ kind: z.literal('evidence'), evidence: z.array(evidenceSchema).max(128), pageFailures }).strict(),
  z.object({ kind: z.literal('empty'), pageFailures }).strict(),
  z.object({ kind: z.literal('denied') }).strict(),
  z.object({ kind: z.literal('failed'), failure: z.unknown().optional(), pageFailures }).strict()
    .refine(value => value.failure === undefined || (sanitizeFailure(value.failure)?.kind === 'supplement' && sameCaptured(sanitizeFailure(value.failure), value.failure))),
]);

const localDocOutlineSchema = z.object({
  sourceId: z.string().min(1).max(64),
  title: z.string().max(160),
  chars: z.number().int().nonnegative(),
  sections: z.array(z.object({ title: z.string().min(1).max(160), offset: z.number().int().nonnegative() }).strict()).max(100),
}).strict();

export function validateTranscript(body: CaptureBody): void {
  for (const entry of body.entries) {
    if (('result' in entry) === ('failure' in entry)) throw new Error('Invalid captured dependency result');
    if ('failure' in entry) {
      const failure = sanitizeFailure(entry.failure);
      if (!failure || !sameCaptured(failure, entry.failure)) throw new Error('Invalid captured failure');
      continue;
    }
    if (entry.port === 'act') {
      if ((entry.result as { kind?: string })?.kind === 'invalid') z.object({ kind: z.literal('invalid'), failure: z.unknown().optional() }).strict().parse(entry.result);
      else agentActionSchema.parse(entry.result);
    } else if (entry.port === 'answer') modelResultSchema.parse(entry.result);
    else if (entry.port === 'retrieve') {
      if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'history-list') historyPageSchema.parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'history-read') historyDetailSchema.parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'history') z.array(recallHitSchema).max(8).parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'source-list') z.object({ total: z.number().int().nonnegative(), titles: z.array(z.string().max(160)).max(20) }).strict().parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'resolve-local-source') resolveLocalSourceSchema.parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'read-local-source') { if (entry.result !== undefined) localSourceDocumentSchema.parse(entry.result); }
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'recent-group-context') z.union([z.array(recentGroupMessageSchema).max(20), recentGroupPageSchema]).parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'group-chat-search') groupChatSearchResultSchema.parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'local-candidates') z.array(localCandidatePreviewSchema).max(12).parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'source-links') z.array(linkedSourceHintSchema).max(12).parse(entry.result);
      else if (entry.input && typeof entry.input === 'object' && 'target' in entry.input && entry.input.target === 'local-doc-outlines') z.array(localDocOutlineSchema).max(8).parse(entry.result);
      else z.array(evidenceSchema).max(8).parse(entry.result);
    }
    else if (entry.port === 'supplement') supplementSchema.parse(entry.result);
    else if (entry.port === 'url-read') readUrlResultSchema.parse(entry.result);
    else if (entry.port === 'compact') sessionCompactionDraftSchema.parse(entry.result);
    else sendResultSchema.parse(entry.result);
  }
}

function hasRetrieveTarget(body: ReturnType<typeof readCapture>, target: string): boolean {
  return body.entries.some(e => e.port === 'retrieve' && e.input && typeof e.input === 'object' && 'target' in e.input && e.input.target === target);
}

function wireSourceLinkAndOutlineStubs(store: KnowledgeStore, body: ReturnType<typeof readCapture>, transcript: Transcript): void {
  store.listNeighborLinks = hasRetrieveTarget(body, 'source-links')
    ? (group, sourceIds, options) => transcript.consume('retrieve', { target: 'source-links', group, sourceIds: [...sourceIds], ...(options?.clearance && options.clearance !== 'private' ? { clearance: options.clearance } : {}) })
    : () => [];
  store.localDocOutlines = hasRetrieveTarget(body, 'local-doc-outlines')
    ? (group, sourceIds, clearance = 'private') => transcript.consume('retrieve', { target: 'local-doc-outlines', group, sourceIds: [...sourceIds], ...(clearance !== 'private' ? { clearance } : {}) })
    : () => [];
}

type CapturedActContext = {
  recentGroupActivity?: ReturnType<KnowledgeStore['groupMessages']['recentActivity']>;
  groupChatHistory?: { totalMessages: number; earliestDate: string; latestDate: string };
  sourceCatalog?: { total: number; titles: string[] };
  sourceMap?: readonly import('../agent/domain.ts').SourceMapEntry[];
};

function wireGroupMessageStubs(store: KnowledgeStore, actContext: CapturedActContext | undefined, transcript: Transcript): void {
  store.groupMessages.recentActivity = () => actContext?.recentGroupActivity;
  store.groupMessages.historySummary = () => actContext?.groupChatHistory
    ? { totalMessages: actContext.groupChatHistory.totalMessages, earliestAt: Date.parse(`${actContext.groupChatHistory.earliestDate}T12:00:00Z`), latestAt: Date.parse(`${actContext.groupChatHistory.latestDate}T12:00:00Z`) }
    : undefined;
  store.groupMessages.searchHistory = (group, _currentMessageId, _currentSenderId, _now, options) => transcript.consume('retrieve', {
    target: 'group-chat-search',
    group,
    query: options.query,
    ...(options.speaker ? { speaker: options.speaker } : {}),
    ...(options.after !== undefined ? { after: options.after } : {}),
    ...(options.before !== undefined ? { before: options.before } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  });
  store.groupMessages.recentContext = (group, _currentMessageId, _currentSenderId, _now, options) => transcript.consume('retrieve', { target: 'recent-group-context', group, ...(options?.minutes !== undefined ? { minutes: options.minutes } : {}), ...(options?.limit !== undefined ? { limit: options.limit } : {}) });
  store.groupMessages.recentContextPage = (group, _currentMessageId, _currentSenderId, _now, options) => {
    const page = transcript.consume<ReturnType<KnowledgeStore['groupMessages']['recentContextPage']>>('retrieve', {
      target: 'recent-group-context',
      group,
      ...(options?.minutes !== undefined ? { minutes: options.minutes } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.cursor ? { cursor: options.cursor } : {}),
    });
    for (const item of page.messages) {
      if (item.file && options?.registerFile) {
        options.registerFile({ fileId: item.file.ref, name: item.file.name, ...(item.file.size !== undefined ? { size: item.file.size } : {}) });
      }
      if (item.images && options?.registerImage) {
        for (const img of item.images) {
          options.registerImage({ file: img.ref });
        }
      }
      if (item.forward && options?.registerForward) {
        options.registerForward({ forwardId: item.forward.ref, ...(item.forward.summary ? { summary: item.forward.summary } : {}) });
      }
    }
    return page;
  };
}

export async function replayCapture(filename: string): Promise<{ status: 'matched'; runId: string; replayOf: string; checks: string[] }> {
  const body = readCapture(filename);
  if ((body.schemaVersion !== 11 && body.schemaVersion !== 12) || !body.complete || !body.replayable || !body.conversation || !body.outcome || body.memoryTime === undefined || (body.outcome?.delivery === 'confirmed' && body.commitTime === undefined)) throw new Error(`Capture is view-only: ${body.replayReason ?? body.incompleteReason ?? 'missing-outcome'}`);
  validateTranscript(body);
  const transcript = new Transcript(body.entries);
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-captured-replay-'));
  const store = new KnowledgeStore(join(scratch, 'scratch.sqlite'));
  try {
    const question = { ...body.question, group: groupScope(body.question.group) };
    const scope = memoryScope(body.selfId, question);
    if (scope) {
      if (!body.memoryBefore || !body.memoryAfter) throw new Error('Captured memory state unavailable');
      store.memory.restore(scope, body.memoryBefore);
    }
    const session = conversationKey(body.selfId, question);
    if (session) {
      const db = new DatabaseSync(store.databasePath());
      const { promptEpoch, ...semantic } = body.conversation;
      try {
        db.prepare('INSERT INTO conversations(key,value,prompt_epoch,updated_at,conversation_seq) VALUES(?,?,?,?,?)')
          .run(session, JSON.stringify(semantic), promptEpoch ? JSON.stringify(promptEpoch) : null, body.memoryTime, body.conversationSeqBefore ?? 0);
      } finally { db.close(); }
    }
    store.retrieve = (group, question, limit = 4, clearance = 'private') => transcript.consume<Evidence[]>('retrieve', { group, question, limit, ...(clearance !== 'private' ? { clearance } : {}) });
    store.sourceCatalog = (group, clearance = 'private') => transcript.consume('retrieve', { target: 'source-list', group, ...(clearance !== 'private' ? { clearance } : {}) });
    store.resolveReadableSource = (group, source, clearance = 'private') => transcript.consume('retrieve', { target: 'resolve-local-source', group, source, ...(clearance !== 'private' ? { clearance } : {}) });
    store.readLocalSourceDocument = (group, sourceId, clearance = 'private') => transcript.consume('retrieve', { target: 'read-local-source', group, sourceId, ...(clearance !== 'private' ? { clearance } : {}) });
    store.retrieveCandidatePreviews = (group, question, options) => transcript.consume('retrieve', { target: 'local-candidates', group, question, ...(options?.clearance && options.clearance !== 'private' ? { clearance: options.clearance } : {}) });
    wireSourceLinkAndOutlineStubs(store, body, transcript);
    const firstAct = body.entries.find(entry => entry.port === 'act');
    const actContext = firstAct && typeof firstAct.input === 'object' && firstAct.input !== null
      && 'context' in firstAct.input && typeof firstAct.input.context === 'object' && firstAct.input.context !== null
      ? (firstAct.input.context as CapturedActContext)
      : undefined;
    wireGroupMessageStubs(store, actContext, transcript);
    store.turnSourceCatalog = () => actContext?.sourceCatalog ? { total: actContext.sourceCatalog.total, titles: [...actContext.sourceCatalog.titles] } : { total: 0, titles: [] };
    store.turnSourceMap = () => actContext?.sourceMap ? { entries: actContext.sourceMap.map(e => ({ ...e })), privateTexts: [] } : undefined;
    store.memory.archiveHint = () => body.archiveHint;
    store.memory.search = (scope, query, options = {}) => transcript.consume('retrieve', { target: 'history', scope, query, ...(options.after !== undefined ? { after: options.after } : {}), ...(options.before !== undefined ? { before: options.before } : {}) });
    const listHistory = store.memory.listHistory.bind(store.memory);
    const readHistory = store.memory.readHistory.bind(store.memory);
    store.memory.listHistory = (scope, options, now) => {
      const expected = transcript.consume('retrieve', { target: 'history-list', scope, options });
      const actual = listHistory(scope, options, now);
      if (!sameCaptured(actual, expected)) throw new Error('Captured history list divergence');
      return actual;
    };
    store.memory.readHistory = (scope, options, now) => {
      const expected = transcript.consume('retrieve', { target: 'history-read', scope, options });
      const actual = readHistory(scope, options, now);
      if (!sameCaptured(actual, expected)) throw new Error('Captured history read divergence');
      return actual;
    };
    const common = { ...(body.promptIdentity ? { promptIdentity: body.promptIdentity } : {}), ...(body.modelInfo ? { publicInfo: body.modelInfo } : {}) };
    const model: AnswerModel = body.agent ? { ...common,
      async answer(question, evidence) { return transcript.consume('answer', { question, evidence }); },
      async act(question, evidence, step, context) { return transcript.consume('act', { question, evidence, step, context }); },
      ...(body.entries.some(entry => entry.port === 'compact') ? {
        async compactConversation(request: CompactionRequest) {
          const payload = JSON.stringify({
            previousCompaction: request.previous ?? null,
            evictedTurns: request.evictedTurns.map(({ role, text, historyId }) => ({ role, text, ...(historyId ? { historyId } : {}) })),
            now: request.now,
            ...(request.timeZone ? { timeZone: request.timeZone } : {}),
          });
          return sessionCompactionDraftSchema.parse(transcript.consume('compact', { payload }));
        },
      } : {}),
    } : { ...common, async answer(question, evidence) { return transcript.consume('answer', { question, evidence }); } };
    const supplement: Supplement | undefined = body.supplement ? { async retrieve(question, proposedQuery) { return transcript.consume('supplement', { question, ...(proposedQuery !== undefined ? { proposedQuery } : {}) }); } } : undefined;
    const transport: Transport = { async send(question, text) { return transcript.consume('send', { question, text }); } };
    const urlReader = { async read(url: string, offset = 0, _signal?: AbortSignal, focus?: string, find?: string) {
      return readUrlResultSchema.parse(transcript.consume('url-read', { url, offset, ...(focus ? { focus } : {}), ...(find ? { find } : {}) }));
    } };
    const app = new Assistant({ store, model, groups: new Set([question.group]), selfId: body.selfId, supplement, transport, urlReader });
    const runId = randomUUID();
    const replay = new TurnCapture({ ...body, runId, replayOf: body.runId, entries: [], observations: [], outcome: undefined });
    const raw = { post_type: 'message', message_type: 'group', self_id: body.selfId, user_id: question.senderId, message_id: question.messageId, group_id: question.group, message: [{ type: 'at', data: { qq: body.selfId } }, { type: 'text', data: { text: question.text } }] };
    const result = await turnContext.run(replay, () => app.handle(raw));
    transcript.assertConsumed();
    const after = session ? store.readConversation(session, body.commitTime ?? body.memoryTime) : { history: [] };
    if (scope && !sameCaptured(store.memory.snapshot(scope), body.memoryAfter)) throw new Error('Captured replay memory state divergence');
    const expected = { semantic: body.outcome.semantic, delivery: body.outcome.delivery, reason: body.outcome.reason, result: undefined };
    if (!sameCaptured(result, body.outcome.result) || store.state(question.key) !== body.outcome.ledger || !sameCaptured(after, body.afterConversation) || !sameCaptured(replay.body.outcome, expected)) throw new Error('Captured replay outcome/state divergence');
    return { status: 'matched', runId, replayOf: body.runId, checks: ['exact-inputs-and-order', 'full-consumption', 'rendered-send', 'typed-outcome', 'scratch-ledger', 'conversation', 'memory-state'] };
  } finally { store.close(); rmSync(scratch, { recursive: true, force: true }); }
}
