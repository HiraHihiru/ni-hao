import { captureManager, observe, outcome, turnContext } from '../ops/turn-capture.ts';
import type { TurnCapture } from '../ops/turn-capture.ts';
import { conversationKey } from '../memory/conversation.ts';
import type { AnswerModel, GroupScope, IncomingImageRef, MediaPort, Question, Supplement, Transport, TurnResult } from './domain.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { resolveGroupAccess, resolveUserRole, type AccessConfig } from '../boundary/access.ts';
import { parseGroupEvent, parseGroupMessageLog } from '../onebot/onebot.ts';
import { memoryScope, memorySnapshotSchema } from '../memory/memory.ts';
import { modelUsageContext } from '../model/model-usage.ts';
import { modelProgressContext } from '../model/model-progress.ts';
import { formatExecutionTime, PromptTurn } from './prompt-context.ts';
import { CompactionRunner } from './compaction-runner.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { failureReply, ModelFailureError } from '../model/model-failure.ts';
import { UrlReader } from '../knowledge/url-reader.ts';
import { requestedUrls } from '../boundary/urls.ts';
import { conversationReplies, publicCapabilities, resolveCommandIngress } from './task-context.ts';
import { createTurnState, recordFailureNotice } from './turn-state.ts';
import { prepareTurnGroupFiles, registerGroupFile } from './turn-doc-tools.ts';
import { prepareTurnGroupForwards, registerGroupForward } from './turn-forward-tools.ts';
import { registerGroupImage, resolveTurnMedia, type TurnMediaResolution } from './turn-media.ts';
import { classifyAndRecordGap } from './turn-gap.ts';
import { runSinglePassTurn } from './turn-terminals.ts';
import { TurnRateLimiter, type RateLimitWindow } from './rate-limit.ts';
import { DEFAULT_MAX_CONCURRENT_TURNS, TurnSemaphore } from './turn-semaphore.ts';
import { createTraceFn, deliverReply, runAgentLoop } from './assistant-helpers.ts';

type IngressResult =
  | { kind: 'ignored' }
  | { kind: 'duplicate' }
  | { kind: 'accepted'; turn: Promise<TurnResult> };

interface AssistantOptions {
  store: KnowledgeStore;
  model: AnswerModel;
  transport: Transport;
  groups: ReadonlySet<GroupScope>;
  selfId: string;
  publicWeb?: 'allowed' | 'forbidden';
  supplement?: Supplement;
  turnTimeoutMs?: number;
  toolReserveMs?: number;
  urlReader?: Pick<UrlReader, 'read'> & { seedPage?: UrlReader['seedPage']; seedExcerpt?: UrlReader['seedExcerpt'] };
  now?: () => number;
  timeZone?: string;
  access?: AccessConfig;
  media?: MediaPort;
  rateLimit?: RateLimitWindow;
  groupRateLimit?: RateLimitWindow;
  maxConcurrentTurns?: number;
}

export class Assistant {
  private options: AssistantOptions;
  private sessions = new Map<string, Promise<TurnResult>>();
  private activeTurns = new Set<Promise<TurnResult>>();
  private turnSemaphore: TurnSemaphore;
  private rateLimiter: TurnRateLimiter;
  private compaction = new CompactionRunner();

  constructor(options: AssistantOptions) {
    this.options = options;
    this.turnSemaphore = new TurnSemaphore(options.maxConcurrentTurns ?? DEFAULT_MAX_CONCURRENT_TURNS);
    this.rateLimiter = new TurnRateLimiter({
      selfId: options.selfId,
      senderLimit: options.rateLimit,
      groupLimit: options.groupRateLimit,
    });
  }
  drainBackground(): Promise<void> { return this.compaction.drain(); }
  async drainTurns(): Promise<void> {
    while (this.activeTurns.size > 0) {
      await Promise.allSettled([...this.activeTurns]);
    }
  }
  private clockNow(): number { return this.options.now?.() ?? Date.now(); }

  ingest(raw: unknown, signal?: AbortSignal): IngressResult {
    if (signal?.aborted) return { kind: 'ignored' };
    const claimedAt = turnContext.getStore()?.body.memoryTime ?? this.clockNow();
    try { const logEntry = parseGroupMessageLog(raw, this.options.groups, this.options.selfId); if (logEntry) this.options.store.groupMessages.record(logEntry, claimedAt); } catch {}
    const question = parseGroupEvent(raw, this.options.groups, this.options.selfId);
    if (!question) return { kind: 'ignored' };
    if (!this.rateLimiter.allow(question, claimedAt)) return { kind: 'ignored' };
    if (!this.options.store.claim(question, claimedAt)) return { kind: 'duplicate' };
    return { kind: 'accepted', turn: this.enqueue(question, signal, 'incoming') };
  }

  async handle(raw: unknown, signal?: AbortSignal): Promise<TurnResult> {
    const res = this.ingest(raw, signal);
    return res.kind === 'accepted' ? res.turn : res;
  }

  async recover(): Promise<TurnResult[]> {
    const results: TurnResult[] = [];
    for (const question of this.options.store.recover()) {
      if (this.options.groups.has(question.group) && question.key.startsWith(`${this.options.selfId}:`)) results.push(await this.enqueue(question, undefined, 'recovery'));
      else this.options.store.transition(question.key, 'processing', 'failed');
    }
    return results;
  }

  private enqueue(question: Question, signal?: AbortSignal, provenance: 'incoming' | 'recovery' = 'incoming'): Promise<TurnResult> {
    const manager = captureManager();
    let capture: TurnCapture | undefined;
    try { capture = manager?.start(question, this.options.selfId, Boolean(this.options.model.act), Boolean(this.options.supplement), provenance); } catch { console.error('{"type":"trace-capture","status":"start-failed"}'); }
    const key = conversationKey(this.options.selfId, question) ?? question.key;
    const prior = this.sessions.get(key);
    const execute = async () => {
      let result: TurnResult = { kind: 'failed' };
      const queue = capture ? manager?.queue() : undefined;
      let slotHeld = false;
      try {
        await (prior ? prior.catch(() => undefined) : Promise.resolve());
        slotHeld = await this.turnSemaphore.acquire(signal);
        queue?.end();
        if (!slotHeld) {
          outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' });
          return result;
        }
        result = await modelProgressContext.run(progress => { observe({ type: 'model-progress', ...progress }); this.options.store.recordModelProgress(question.key, progress); }, () => modelUsageContext.run(usage => { observe({ type: 'model-usage', ...usage }); this.options.store.recordModelUsage(question.key, usage); }, () => this.process(question, signal)));
        return result;
      } finally {
        if (slotHeld) this.turnSemaphore.release();
        if (capture && manager) {
          const session = conversationKey(this.options.selfId, question);
          let after;
          try { after = session ? this.options.store.observeConversation(session) : { history: [] }; } catch { capture.incomplete('final-state-unavailable'); }
          const scope = memoryScope(this.options.selfId, question);
          try {
            if (scope) {
              const snapshot = memorySnapshotSchema.safeParse(this.options.store.memory.snapshot(scope));
              if (snapshot.success) capture.body.memoryAfter = snapshot.data;
              else capture.incomplete('final-memory-quota');
            }
          } catch { capture.incomplete('final-memory-unavailable'); }
          try { await manager.end(capture, result, this.options.store.state(question.key), after); } catch { console.error('{"type":"trace-capture","status":"finalize-failed"}'); }
        }
      }
    };
    const current = capture && manager ? manager.run(capture, execute) : execute();
    this.sessions.set(key, current);
    this.activeTurns.add(current);
    void current.finally(() => {
      if (this.sessions.get(key) === current) this.sessions.delete(key);
      this.activeTurns.delete(current);
    }).catch(() => undefined);
    return current;
  }

  private async process(question: Question, signal?: AbortSignal): Promise<TurnResult> {
    const { store, supplement, transport } = this.options;
    const model = this.options.model.forTurn?.() ?? this.options.model;
    if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
    const capture = turnContext.getStore();
    if (capture && model.promptIdentity) capture.body.promptIdentity = model.promptIdentity;
    if (capture && model.publicInfo) capture.body.modelInfo = model.publicInfo;
    const memoryNow = capture?.body.memoryTime ?? this.clockNow();
    if (capture) capture.body.memoryTime = memoryNow;
    const scope = memoryScope(this.options.selfId, question);
    store.memory.maybePrune(memoryNow);
    if (capture && scope) {
      try {
        const snapshot = memorySnapshotSchema.safeParse(store.memory.snapshot(scope));
        if (snapshot.success) capture.body.memoryBefore = snapshot.data;
        else capture.incomplete('initial-memory-quota');
      } catch { capture.incomplete('initial-memory-unavailable'); }
    }
    const sessionKey = conversationKey(this.options.selfId, question);
    const previousTurnAt = sessionKey ? store.lastConversationTime(sessionKey) : undefined;
    if (capture) { capture.body.conversation = structuredClone(sessionKey ? store.readConversation(sessionKey, memoryNow) : { history: [] }); }
    const ingress = resolveCommandIngress(store, this.options.selfId, question, scope, memoryNow);
    if (capture && sessionKey) capture.body.conversationSeqBefore = store.conversationSeq(sessionKey);
    const turnTimeoutMs = this.options.turnTimeoutMs ?? SEARCH_BUDGET.turnMs;
    const deadlineSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(turnTimeoutMs)]);
    const turnDeadlineAt = Date.now() + turnTimeoutMs;
    const toolReserveMs = this.options.toolReserveMs ?? Math.min(SEARCH_BUDGET.toolReserveMs, Math.floor(turnTimeoutMs / 4));
    const supportsVision = model.supportsVision !== false;
    const [compactionSettled, mediaSettled] = await Promise.allSettled([
      !ingress.commandHandled && scope && sessionKey
        ? this.compaction.maybeCompactBeforeTurn({ key: sessionKey, scope, conversation: ingress.conversation, memoryRevision: ingress.memoryRevision, historyRevision: store.memory.historyRevision(scope), conversationSeq: store.conversationSeq(sessionKey), model, store, now: memoryNow, timeZone: this.options.timeZone, signal: deadlineSignal })
        : Promise.resolve(ingress.conversation),
      !ingress.commandHandled
        ? resolveTurnMedia({ question, media: this.options.media, supportsVision, signal: deadlineSignal })
        : Promise.resolve<TurnMediaResolution>({ images: [] }),
    ]);
    if (compactionSettled.status === 'rejected') throw compactionSettled.reason;
    if (mediaSettled.status === 'rejected') throw mediaSettled.reason;
    const conversation = compactionSettled.value;
    const mediaRes = mediaSettled.value;
    if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
    const { resolvedConversation, effectiveText, historyReply, webDirective } = ingress;
    const archiveHint = conversation.history.length === 0 && !conversation.compaction && scope ? store.memory.archiveHint(scope, memoryNow) : undefined;
    if (capture && archiveHint) capture.body.archiveHint = archiveHint;
    const groupAccess = resolveGroupAccess(question.group, this.options.access);
    const filePrep = !ingress.commandHandled ? prepareTurnGroupFiles(question.files, mediaRes.replyContext, mediaRes.replyFiles) : undefined;
    const fwPrep = !ingress.commandHandled ? prepareTurnGroupForwards(question.forwards, filePrep?.replyContext ?? mediaRes.replyContext, mediaRes.replyForwards) : undefined;
    const groupFiles = filePrep?.groupFiles ?? new Map();
    const groupForwards = fwPrep?.groupForwards ?? new Map();
    const groupImages = new Map<string, IncomingImageRef>();
    const recentGroupActivity = !ingress.commandHandled
      ? store.groupMessages.recentActivity(question.group, question.messageId, question.senderId, memoryNow, {
        after: previousTurnAt,
        maxMinutes: groupAccess.recentGroupMaxMinutes,
        registerFile: ref => registerGroupFile(groupFiles, ref),
        registerImage: ref => registerGroupImage(groupImages, ref),
        registerForward: ref => registerGroupForward(groupForwards, ref),
      })
      : undefined;
    const rawGroupHistory = !ingress.commandHandled && Boolean(model.act) && groupAccess.groupChatSearch === 'allowed'
      ? store.groupMessages.historySummary(question.group, memoryNow, question.messageId)
      : undefined;
    const groupChatHistory = rawGroupHistory
      ? {
          totalMessages: rawGroupHistory.totalMessages,
          earliestDate: formatExecutionTime(rawGroupHistory.earliestAt, this.options.timeZone).currentDate,
          latestDate: formatExecutionTime(rawGroupHistory.latestAt, this.options.timeZone).currentDate,
        }
      : undefined;
    const catalog = !ingress.commandHandled && Boolean(model.act) ? store.turnSourceCatalog(question.group, groupAccess.channelClearance) : undefined;
    const sourceCatalog = catalog ? { total: catalog.total, titles: catalog.titles, truncated: catalog.total > catalog.titles.length } : undefined;
    const sourceMapResult = !ingress.commandHandled && Boolean(model.act) ? store.turnSourceMap(question.group, groupAccess.channelClearance) : undefined;
    const privateCatalogTitles = !ingress.commandHandled && Boolean(model.act) && groupAccess.channelClearance !== 'public' ? store.privateCatalogTitles(question.group) : [];
    const replyContext = fwPrep?.replyContext ?? filePrep?.replyContext ?? mediaRes.replyContext;
    const groupPref = store.groupPreferences.get(question.group);
    const groupPreferences = groupPref.defaultPersona || groupPref.hardPolicy ? { ...(groupPref.defaultPersona ? { defaultPersona: groupPref.defaultPersona } : {}), ...(groupPref.hardPolicy ? { hardPolicy: groupPref.hardPolicy } : {}) } : undefined;
    const promptTurn = model.promptIdentity && model.act ? new PromptTurn({ format: model.promptIdentity, revision: ingress.memoryRevision, ...(groupPref.revision ? { groupRevision: groupPref.revision } : {}), channelClearance: groupAccess.channelClearance, key: question.key, question: resolvedConversation.localQuestion, preferences: ingress.preferences, ...(groupPreferences ? { groupPreferences } : {}), conversation, ...(archiveHint ? { archiveHint } : {}), ...(replyContext ? { replyContext } : {}), ...(filePrep?.questionFileRefs.length ? { files: filePrep.questionFileRefs } : {}), ...(fwPrep?.questionForwardRefs.length ? { forwards: fwPrep.questionForwardRefs } : {}), ...(mediaRes.images.length ? { imageCount: mediaRes.images.length } : {}), ...(mediaRes.warnings?.length ? { mediaWarnings: mediaRes.warnings } : {}) }) : undefined;
    const state = createTurnState({
      selfId: this.options.selfId, store, supplement, media: this.options.media, urlReader: this.options.urlReader, timeZone: this.options.timeZone,
      optionsPublicWeb: groupAccess.publicWeb ?? this.options.publicWeb, webDirectivePublicWeb: webDirective?.publicWeb, question, effectiveText,
      localQuestion: resolvedConversation.localQuestion, publicOrigin: resolvedConversation.publicOrigin, scope, conversation,
      resolvedConversation, preferences: ingress.preferences, memoryRevision: ingress.memoryRevision, memoryNow, signal, deadlineSignal, turnDeadlineAt, toolReserveMs,
      initialText: mediaRes.fatal ? mediaRes.notice! : ingress.commandText ?? '现有证据不足以支持可靠答案，暂时不知道。',
      urls: requestedUrls(effectiveText), replies: conversationReplies(question.key, conversation),
      self: model.publicInfo ? { ...model.publicInfo, capabilities: publicCapabilities(Boolean(supplement), supportsVision) } : undefined,
      userRole: resolveUserRole(question.senderId, this.options.access), channelClearance: groupAccess.channelClearance,
      recentGroupMaxMinutes: groupAccess.recentGroupMaxMinutes, recentGroupTaintMode: groupAccess.recentGroupTaintMode,
      groupChatSearchPolicy: groupAccess.groupChatSearch, groupChatHistory,
      recentGroupActivity, sourceCatalog, sourceMap: sourceMapResult?.entries, privateMapTexts: sourceMapResult?.privateTexts ?? [], privateCatalogTitles, supportsVision, replyContext, images: mediaRes.images, groupFiles, groupForwards, groupImages, previousTurnAt, trace: createTraceFn(store, question.key),
    });
    try {
      if (ingress.commandHandled) outcome({ semantic: ingress.commandFailed ? 'failed' : 'chat', delivery: 'not-attempted', reason: ingress.commandFailed ? 'retrieval-error' : 'complete' });
      else if (mediaRes.fatal) outcome({ semantic: 'chat', delivery: 'not-attempted', reason: 'complete' });
      else if (this.options.model.act && !model.act) {
        const detail = { kind: 'format' as const, code: 'invalid-action' as const };
        state.trace('model', 'invalid', performance.now(), [], 'model', detail);
        recordFailureNotice(state, detail);
        throw new ModelFailureError(detail);
      } else if (model.act) await runAgentLoop(state, model, promptTurn);
      else await runSinglePassTurn(state, model);
    } catch {
      if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
      state.semantic = false;
      state.terminalOutcome = 'failed';
      outcome({ semantic: 'failed', delivery: 'not-attempted', reason: deadlineSignal.aborted ? 'timeout' : state.failureReason });
      state.text = state.failureNotice ?? failureReply(state.failure ?? { kind: 'internal', code: 'unexpected' });
    }
    if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
    if (scope && store.memory.revision(scope) !== state.memoryRevision) {
      outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' });
      store.transition(question.key, 'processing', 'failed', memoryNow);
      return { kind: 'failed' };
    }
    const delivered = await deliverReply(state, transport, () => this.clockNow(), capture, resolvedConversation.overflow, historyReply, ingress.ephemeralCommand, promptTurn, model, this.compaction);
    if (!ingress.commandHandled && !mediaRes.fatal) classifyAndRecordGap(state, memoryNow);
    if (capture && sessionKey) capture.body.conversationSeqAfter = store.conversationSeq(sessionKey);
    return delivered;
  }
}
