import { sanitizeSendResultDiagnostic } from '../ops/send-diagnostic.ts';
import type { SendDiagnostic } from '../ops/send-diagnostic.ts';
import { captureManager, capturePort, captureRetrieve, observe, outcome, turnContext } from '../ops/turn-capture.ts';
import type { TurnCapture } from '../ops/turn-capture.ts';
import { agentActionSchema } from '../model/model-schema.ts';
import { boundedConversation, conversationKey, confirmedConversation, resolveConversation } from '../memory/conversation.ts';
import type { AgentAction, AnswerModel, GroupScope, Question, Supplement, TraceEvent, Transport, TurnResult } from './domain.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { resolveUserRole, type AccessConfig } from '../boundary/access.ts';
import { parseGroupEvent, parseGroupMessageLog } from '../onebot/onebot.ts';
import { historyEntryId, memoryScope, memorySnapshotSchema, parseMemoryCommand, renderMemoryResult } from '../memory/memory.ts';
import { modelUsageContext } from '../model/model-usage.ts';
import { modelProgressContext } from '../model/model-progress.ts';
import { routeHistory } from '../memory/history-browser.ts';
import { PromptTurn } from './prompt-context.ts';
import { CompactionRunner } from './compaction-runner.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { failureReply, ModelFailureError, sanitizeFailure, sanitizePageFailures } from '../model/model-failure.ts';
import type { FailureDetail } from '../model/model-failure.ts';
import { overviewOffsets, UrlReader } from '../knowledge/url-reader.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import { asSlashCommand, parseHelpCommand, parseWebDirective } from '../boundary/slash-command.ts';
import { requestedUrls } from '../boundary/urls.ts';
import { buildNextRecentEvidence, handleNewTopicIngress, publicCapabilities, conversationReplies } from './task-context.ts';
import { assertTurnCurrent, cancellable, createTurnState, describeUrlReadFailure, publicDeniedNotice, publicFailureNotice, recordFailureNotice, type TurnState, type TurnTraceFn } from './turn-state.ts';
import { executeToolAction } from './turn-tools.ts';
import { isAgentToolAction } from './turn-group-context.ts';
import { executeTerminalAction, runSinglePassTurn } from './turn-terminals.ts';

interface AssistantOptions {
  store: KnowledgeStore;
  model: AnswerModel;
  transport: Transport;
  groups: ReadonlySet<GroupScope>;
  selfId: string;
  publicWeb?: 'allowed' | 'forbidden';
  supplement?: Supplement;
  turnTimeoutMs?: number;
  urlReader?: Pick<UrlReader, 'read'>;
  now?: () => number;
  timeZone?: string;
  access?: AccessConfig;
  rateLimit?: { maxRequests: number; windowMs: number };
}

function createTraceFn(store: KnowledgeStore, questionKey: string): TurnTraceFn {
  return (stage: TraceEvent['stage'], result: TraceEvent['result'], started: number, evidenceIds: readonly string[] = [], errorCategory?: TraceEvent['errorCategory'], detail?: FailureDetail, sendDiagnostic?: SendDiagnostic, pageFailures?: ReturnType<typeof sanitizePageFailures>) => {
    const payload = { stage, result, evidenceIds, ...(errorCategory ? { errorCategory } : {}), ...(detail ? { failure: detail } : {}), ...(sendDiagnostic ? { sendDiagnostic } : {}), ...(pageFailures ? { pageFailures } : {}) };
    observe({ type: 'stage', ...payload, durationMs: Math.max(0, Math.min(600000, Math.round(performance.now() - started))) });
    try { store.recordTrace(questionKey, { ...payload, durationMs: performance.now() - started }); }
    catch { console.error(JSON.stringify({ type: 'diagnostic-write', status: 'failed' })); }
  };
}

function resolveCommandIngress(store: KnowledgeStore, selfId: string, question: Question, scope: ReturnType<typeof memoryScope>, memoryNow: number) {
  const slashCommand = asSlashCommand(question.text);
  const command = slashCommand ? parseMemoryCommand(slashCommand) : undefined;
  const previousOperation = scope ? store.memory.operation(scope, question.key) : undefined;
  const staleRequest = scope ? store.memory.isStale(scope, question.key) : false;
  let commandHandled = Boolean(previousOperation || command || staleRequest);
  let commandFailed = false;
  let commandText: string | undefined;
  try {
    if (scope && (previousOperation || command)) commandText = renderMemoryResult(previousOperation ?? store.memory.execute(scope, question.key, command!, memoryNow), store.memory.preferences(scope));
    else if (staleRequest) commandText = '这条旧请求早于最近一次记忆变更，请重新提问。';
    else if (command) commandText = '缺少提问者身份，不能管理个人记忆。';
  } catch { commandText = '记忆操作失败，请稍后重试。'; commandHandled = true; commandFailed = true; }
  const memoryRevision = scope ? store.memory.revision(scope) : 0;
  const preferences = scope ? store.memory.preferences(scope) : [];
  const sessionKey = conversationKey(selfId, question);
  const newTopic = !commandHandled ? handleNewTopicIngress(store, sessionKey, scope, slashCommand, memoryNow) : { handled: false };
  if (newTopic.handled) { commandHandled = true; commandText = newTopic.text; }
  const activeText = newTopic.activeText ?? question.text;
  const activeSlash = newTopic.activeText !== undefined ? newTopic.activeSlash : slashCommand;
  const conversation = sessionKey ? store.readConversation(sessionKey, memoryNow) : { history: [] };
  const historyReply = scope && !commandHandled && activeSlash ? routeHistory(activeSlash, conversation.browser, {
    list: options => captureRetrieve({ target: 'history-list', scope, options }, () => store.memory.listHistory(scope, options, memoryNow)),
    read: options => captureRetrieve({ target: 'history-read', scope, options }, () => store.memory.readHistory(scope, options, memoryNow)),
    search: query => captureRetrieve({ target: 'history', scope, query }, () => store.memory.search(scope, query, {}, memoryNow)),
  }, store.memory.historyRevision(scope), question.key, memoryNow) : undefined;
  if (historyReply) { commandHandled = true; commandText = historyReply.text; }
  const helpReply = !commandHandled && activeSlash ? parseHelpCommand(activeSlash) : undefined;
  if (helpReply) { commandHandled = true; commandText = helpReply; }
  const webDirective = !commandHandled && activeSlash ? parseWebDirective(activeSlash) : undefined;
  if (webDirective && !webDirective.question) { commandHandled = true; commandText = '请在 /不联网 或 /本地 后输入具体问题。'; }
  const effectiveText = webDirective?.question ? webDirective.question : activeText;
  const resolvedConversation = resolveConversation(effectiveText, conversation);
  if (!commandHandled && resolvedConversation.overflow) { commandHandled = true; commandText = '澄清内容已超过短会话容量，请重新完整说明问题和已选条件。'; }
  return { commandHandled, commandFailed, commandText, memoryRevision, preferences, conversation, historyReply, webDirective, effectiveText, resolvedConversation };
}

function traceModelError(state: TurnState, started: number, error: unknown): never {
  const detail = state.classifyFailure(error);
  const cancelled = detail.kind === 'cancelled' || (detail.kind === 'request' && detail.code === 'timeout');
  state.trace('model', detail.kind === 'format' ? 'invalid' : cancelled ? 'cancelled' : 'failed', started, state.evidence.map(item => item.id), cancelled ? 'cancelled' : 'model', detail);
  recordFailureNotice(state, detail);
  throw error;
}

async function requestAgentAction(state: TurnState, model: AnswerModel, promptTurn?: PromptTurn): Promise<AgentAction> {
  state.step++;
  const modelStarted = performance.now();
  state.trace('model', 'started', modelStarted, state.evidence.map(item => item.id));
  let action: AgentAction;
  try {
    const context = {
      toolPolicy: state.toolPolicy, toolsUsed: [...state.toolsUsed],
      maxSteps: Math.max(1, SEARCH_BUDGET.steps - state.bootstrapSteps),
      remainingLocalSearches: Math.max(0, SEARCH_BUDGET.localSearches - state.localQueries.size),
      remainingHistorySearches: Math.max(0, SEARCH_BUDGET.historySearches - state.historyQueries.size),
      remainingHistoryReads: Math.max(0, SEARCH_BUDGET.historyReads - state.historyReads.size),
      conversation: structuredClone(state.conversation),
      ...(state.preferences.length ? { preferences: structuredClone(state.preferences) } : {}),
      ...(state.recalled.length ? { recalled: structuredClone(state.recalled) } : {}),
      ...(state.recalledTopics.length ? { recalledTopics: structuredClone(state.recalledTopics) } : {}),
      ...(state.replies.length ? { replies: state.replies } : {}),
      ...(state.feedback ? { feedback: state.feedback } : {}),
      now: state.memoryNow, ...(state.timeZone ? { timeZone: state.timeZone } : {}),
      ...(state.lastToolResult ? { lastToolResult: state.lastToolResult } : {}),
      ...(state.lastActionInvalid ? { lastActionInvalid: true } : {}),
    };
    if (state.scope && (state.store.memory.revision(state.scope) !== state.memoryRevision || state.store.memory.isStale(state.scope, state.question.key))) throw new Error('Memory changed during turn');
    const prompt = promptTurn?.request(state.evidence, state.recalled, { ...context, step: state.step });
    const modelContext = { ...context, ...(prompt ? { prompt } : {}) };
    const result = await cancellable(() => capturePort('act', { question: state.localQuestion, evidence: state.evidence, step: state.step, context: modelContext }, () => model.act!(state.localQuestion, state.evidence.map(item => ({ ...item })), state.step, structuredClone(modelContext), state.deadlineSignal)), state.deadlineSignal);
    if (result.kind === 'invalid') {
      const safe = sanitizeFailure(result.failure);
      action = { kind: 'invalid', ...(safe?.kind === 'format' ? { failure: safe } : {}) };
    } else {
      const parsed = agentActionSchema.safeParse(result);
      action = parsed.success ? parsed.data : { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } };
    }
  } catch (error) { return traceModelError(state, modelStarted, error); }
  const invalid = action.kind === 'invalid';
  const detail = action.kind === 'invalid' ? action.failure ?? { kind: 'format', code: 'invalid-action' } : undefined;
  const traceResult = invalid ? 'invalid' : isAgentToolAction(action) ? 'need-more' : action.kind === 'chat' || action.kind === 'clarify' || action.kind === 'recalled' || action.kind === 'contextual' || action.kind === 'manage-preference' ? 'answered' : action.kind;
  state.trace('model', traceResult, modelStarted, action.kind === 'answered' ? action.evidenceIds : state.evidence.map(item => item.id), invalid ? 'model' : undefined, detail);
  state.failure = detail;
  if (detail) state.failureNotice = failureReply(detail);
  return action;
}

async function dispatchAgentAction(state: TurnState, action: AgentAction): Promise<{ done: boolean; page?: UrlReadEvidence }> {
  try {
    assertTurnCurrent(state);
    if (action.kind === 'invalid') {
      state.lastActionInvalid = true;
      state.feedback = { code: 'invalid-action', message: '上一步动作无效。请按工具 schema 修正参数或使用允许的动作，不能把无效动作当成没有资料。' };
      state.text = failureReply(action.failure ?? state.failure ?? { kind: 'format', code: 'invalid-action' });
      return { done: false };
    }
    state.feedback = undefined;
    const recoveredInvalid = state.lastActionInvalid;
    state.lastActionInvalid = false;
    if (recoveredInvalid) { state.text = '现有证据不足以支持可靠答案，暂时不知道。'; state.failure = undefined; state.failureNotice = undefined; }
    if (isAgentToolAction(action)) {
      const { page } = await executeToolAction(state, action);
      return { done: false, page };
    }
    return executeTerminalAction(state, action);
  } catch (error) { state.toolFailure = { error }; state.finished = true; return { done: true }; }
}

async function runAgentLoop(state: TurnState, model: AnswerModel, promptTurn?: PromptTurn): Promise<void> {
  for (const url of state.urls) {
    if (state.toolPolicy.publicWeb === 'forbidden') break;
    state.bootstrapSteps++;
    const { page } = await dispatchAgentAction(state, { kind: 'read-url', url });
    if (state.finished) break;
    if (page) {
      for (const offset of overviewOffsets(page, Math.floor(2 / state.urls.length))) {
        state.bootstrapSteps++;
        await dispatchAgentAction(state, { kind: 'read-url', url, offset });
        if (state.finished) break;
      }
    }
    if (state.finished) break;
  }
  if (state.urls.length && state.toolPolicy.publicWeb === 'allowed' && !state.evidence.length && !state.toolFailure) {
    state.text = `未能读取你提供的网页，原因：${describeUrlReadFailure(state.urlReadFailure)}。未能获取网页原文，当前没有可用依据确认你问的内容，也不会凭空猜测。请检查链接或直接提供正文。`;
    outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'supplement-error' });
    state.finished = true;
  }
  while (state.step + state.bootstrapSteps < SEARCH_BUDGET.steps && !state.finished) {
    state.deadlineSignal.throwIfAborted();
    await dispatchAgentAction(state, await requestAgentAction(state, model, promptTurn));
  }
  if (state.toolFailure) throw state.toolFailure.error;
  if (!state.finished) {
    outcome({ semantic: 'failed', delivery: 'not-attempted', reason: !state.lastActionInvalid && state.supplementUnavailable ? 'missing-service' : !state.lastActionInvalid && state.publicSearchFailed ? 'supplement-error' : !state.lastActionInvalid && state.publicSearchDenied ? 'public-policy' : 'budget' });
    if (!state.lastActionInvalid) {
      if (state.supplementUnavailable) state.text = '公开检索尚未配置，现有证据不足以回答。';
      else if (state.publicWebForbidden && state.publicSearchDenied) state.text = '按照你的要求未联网，现有知识不足以回答。';
      else if (state.publicSearchFailed || state.publicPageIncomplete) state.text = publicFailureNotice(state);
      else if (state.historySearchFailed) state.text = '历史检索暂时不可用，暂时不能可靠回忆。';
      else if (state.publicSearchDenied) state.text = publicDeniedNotice();
      else if (state.lastToolResult === 'empty' && state.toolsUsed.at(-1) === 'public-search') state.text = '公开检索未取得可用资料，现有证据不足以回答。';
    }
  }
}

async function deliverReply(state: TurnState, transport: Transport, clockNow: () => number, capture: TurnCapture | undefined, overflow: boolean, historyReply: ReturnType<typeof routeHistory>, promptTurn?: PromptTurn, model?: AnswerModel, compaction?: CompactionRunner): Promise<TurnResult> {
  const sendStarted = performance.now();
  if (!state.store.transition(state.question.key, 'processing', 'sending', state.memoryNow)) return { kind: 'duplicate' };
  state.trace('send', 'started', sendStarted);
  try {
    if (!capture?.body.outcome) outcome({ semantic: state.semantic ? 'answered' : 'failed', delivery: 'not-attempted', reason: state.semantic ? 'complete' : state.failure ? 'model-error' : 'budget' });
    const result = await capturePort('send', { question: state.question, text: state.text }, async () => sanitizeSendResultDiagnostic(await transport.send(state.question, state.text)));
    if (capture?.body.outcome) capture.body.outcome.delivery = result.kind === 'confirmed' ? 'confirmed' : result.kind === 'unknown' ? 'unknown' : 'failed';
    const commitTime = capture?.body.commitTime ?? clockNow();
    if (capture) capture.body.commitTime = commitTime;
    if (result.kind === 'confirmed') {
      state.trace('send', 'confirmed', sendStarted, [], undefined, undefined, result.diagnostic);
      const recentEvidence = state.semantic ? buildNextRecentEvidence({ previous: state.conversation.recentEvidence, evidence: state.evidence, usedEvidenceIds: state.usedEvidenceIds, urlSnapshots: state.urlCoverage.readSnapshots(), turnTainted: state.turnTainted, publicWebForbidden: state.publicWebForbidden, now: commitTime }) : state.conversation.recentEvidence;
      const nextConversation = historyReply
        ? boundedConversation({
            history: state.conversation.history,
            ...(state.conversation.compaction ? { compaction: state.conversation.compaction } : {}),
            ...(state.conversation.recentEvidence?.length ? { recentEvidence: state.conversation.recentEvidence } : {}),
            ...(state.conversation.pending ? { pending: state.conversation.pending } : {}),
            ...(state.conversation.promptEpoch ? { promptEpoch: state.conversation.promptEpoch } : {}),
            ...(historyReply.browser ? { browser: historyReply.browser } : {}),
          })
        : overflow || state.pendingCapacityExceeded
          ? boundedConversation({ history: state.conversation.history, ...(state.conversation.compaction ? { compaction: state.conversation.compaction } : {}), ...(state.conversation.recentEvidence?.length ? { recentEvidence: state.conversation.recentEvidence } : {}), ...(state.conversation.browser ? { browser: state.conversation.browser } : {}) })
          : state.semantic ? confirmedConversation(state.conversation, state.effectiveText, state.text, state.pending, state.turnTainted ? 'private' : undefined, state.scope ? historyEntryId(state.scope, state.question.key) : undefined, recentEvidence) : undefined;
      const epoch = !historyReply && !overflow && !state.pendingCapacityExceeded && state.semantic && nextConversation ? promptTurn?.confirmed(state.text, nextConversation) : undefined;
      if (nextConversation && epoch) nextConversation.promptEpoch = epoch;
      const persistedIds = state.recalledIds.length ? state.recalledIds : state.usedEvidenceIds;
      if (!state.store.confirmSent(state.question, state.selfId, nextConversation, commitTime, state.semantic ? { text: state.text, messageId: result.messageId, evidenceIds: persistedIds, revision: state.memoryRevision } : undefined, state.memoryRevision, { text: state.text, messageId: result.messageId, semantic: state.semantic, evidenceIds: persistedIds })) {
        state.store.markUncertain(state.question, state.selfId, capture?.body.commitTime ?? state.memoryNow);
        return { kind: 'uncertain' };
      }
      const sessionKey = conversationKey(state.selfId, state.question);
      if (compaction && model && nextConversation && state.scope && sessionKey && state.semantic && !historyReply && !overflow && !state.pendingCapacityExceeded) {
        compaction.schedulePostConfirmCompaction({ key: sessionKey, scope: state.scope, triggerQuestionKey: state.question.key, conversation: nextConversation, memoryRevision: state.memoryRevision, historyRevision: state.store.memory.historyRevision(state.scope), conversationSeq: state.store.conversationSeq(sessionKey), model, store: state.store, now: commitTime, timeZone: state.timeZone });
      }
      return { kind: 'replied', text: state.text };
    }
    state.trace('send', result.kind === 'unknown' ? 'uncertain' : 'failed', sendStarted, [], 'send', undefined, result.diagnostic);
    if (result.kind === 'unknown') state.store.markUncertain(state.question, state.selfId, capture?.body.commitTime ?? state.memoryNow);
    else state.store.transition(state.question.key, 'sending', 'failed', capture?.body.commitTime ?? state.memoryNow);
    return { kind: result.kind === 'unknown' ? 'uncertain' : 'failed' };
  } catch {
    if (capture?.body.outcome && capture.body.outcome.delivery !== 'confirmed') capture.body.outcome.delivery = 'unknown';
    state.trace('send', 'uncertain', sendStarted, [], 'send');
    state.store.markUncertain(state.question, state.selfId, capture?.body.commitTime ?? state.memoryNow);
    return { kind: 'uncertain' };
  }
}

export class Assistant {
  private options: AssistantOptions;
  private sessions = new Map<string, Promise<TurnResult>>();
  private senderWindows = new Map<string, number[]>();
  private compaction = new CompactionRunner();

  constructor(options: AssistantOptions) { this.options = options; }
  drainBackground(): Promise<void> { return this.compaction.drain(); }
  private clockNow(): number { return this.options.now?.() ?? Date.now(); }

  private allowSender(question: Question, now: number): boolean {
    const limit = this.options.rateLimit;
    if (!limit || !question.senderId) return true;
    if (limit.maxRequests <= 0 || limit.windowMs <= 0) return false;
    const key = `${this.options.selfId}:${question.group}:${question.senderId}`;
    const cutoff = now - limit.windowMs;
    const recent = (this.senderWindows.get(key) ?? []).filter(ts => ts > cutoff);
    if (recent.length >= limit.maxRequests) { this.senderWindows.set(key, recent); return false; }
    recent.push(now);
    this.senderWindows.set(key, recent);
    if (this.senderWindows.size > 1024) { const oldest = this.senderWindows.keys().next().value; if (oldest !== undefined) this.senderWindows.delete(oldest); }
    return true;
  }

  async handle(raw: unknown, signal?: AbortSignal): Promise<TurnResult> {
    if (signal?.aborted) return { kind: 'ignored' };
    const claimedAt = turnContext.getStore()?.body.memoryTime ?? this.clockNow();
    try { const logEntry = parseGroupMessageLog(raw, this.options.groups, this.options.selfId); if (logEntry) this.options.store.groupMessages.record(logEntry, claimedAt); } catch {}
    const question = parseGroupEvent(raw, this.options.groups, this.options.selfId);
    if (!question) return { kind: 'ignored' };
    if (!this.allowSender(question, claimedAt)) return { kind: 'ignored' };
    if (!this.options.store.claim(question, claimedAt)) return { kind: 'duplicate' };
    return this.enqueue(question, signal, 'incoming');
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
      try {
        await (prior ? prior.catch(() => undefined) : Promise.resolve());
        queue?.end();
        result = await modelProgressContext.run(progress => { observe({ type: 'model-progress', ...progress }); this.options.store.recordModelProgress(question.key, progress); }, () => modelUsageContext.run(usage => { observe({ type: 'model-usage', ...usage }); this.options.store.recordModelUsage(question.key, usage); }, () => this.process(question, signal)));
        return result;
      } finally {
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
          try { manager.end(capture, result, this.options.store.state(question.key), after); } catch { console.error('{"type":"trace-capture","status":"finalize-failed"}'); }
        }
      }
    };
    const current = capture && manager ? manager.run(capture, execute) : execute();
    this.sessions.set(key, current);
    void current.finally(() => { if (this.sessions.get(key) === current) this.sessions.delete(key); }).catch(() => undefined);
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
    store.memory.prune(memoryNow);
    if (capture && scope) {
      try {
        const snapshot = memorySnapshotSchema.safeParse(store.memory.snapshot(scope));
        if (snapshot.success) capture.body.memoryBefore = snapshot.data;
        else capture.incomplete('initial-memory-quota');
      } catch { capture.incomplete('initial-memory-unavailable'); }
    }
    if (capture) { const session = conversationKey(this.options.selfId, question); capture.body.conversation = structuredClone(session ? store.readConversation(session, memoryNow) : { history: [] }); }
    const ingress = resolveCommandIngress(store, this.options.selfId, question, scope, memoryNow);
    const sessionKey = conversationKey(this.options.selfId, question);
    if (capture && sessionKey) capture.body.conversationSeqBefore = store.conversationSeq(sessionKey);
    const conversation = !ingress.commandHandled && scope && sessionKey
      ? await this.compaction.maybeCompactBeforeTurn({ key: sessionKey, scope, conversation: ingress.conversation, memoryRevision: ingress.memoryRevision, historyRevision: store.memory.historyRevision(scope), conversationSeq: store.conversationSeq(sessionKey), model, store, now: memoryNow, timeZone: this.options.timeZone, signal })
      : ingress.conversation;
    const { resolvedConversation, effectiveText, historyReply, webDirective } = ingress;
    const archiveHint = conversation.history.length === 0 && !conversation.compaction && scope ? store.memory.archiveHint(scope, memoryNow) : undefined;
    if (capture && archiveHint) capture.body.archiveHint = archiveHint;
    const promptTurn = model.promptIdentity && model.act ? new PromptTurn({ format: model.promptIdentity, revision: ingress.memoryRevision, key: question.key, question: resolvedConversation.localQuestion, preferences: ingress.preferences, conversation, ...(archiveHint ? { archiveHint } : {}) }) : undefined;
    const deadlineSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(this.options.turnTimeoutMs ?? SEARCH_BUDGET.turnMs)]);
    const state = createTurnState({
      selfId: this.options.selfId, store, supplement, urlReader: this.options.urlReader, timeZone: this.options.timeZone,
      optionsPublicWeb: this.options.publicWeb, webDirectivePublicWeb: webDirective?.publicWeb, question, effectiveText,
      localQuestion: resolvedConversation.localQuestion, publicOrigin: resolvedConversation.publicOrigin, scope, conversation,
      resolvedConversation, preferences: ingress.preferences, memoryRevision: ingress.memoryRevision, memoryNow, signal, deadlineSignal,
      initialText: ingress.commandText ?? '现有证据不足以支持可靠答案，暂时不知道。',
      urls: requestedUrls(effectiveText), replies: conversationReplies(question.key, conversation),
      self: model.publicInfo ? { ...model.publicInfo, capabilities: publicCapabilities(Boolean(supplement)) } : undefined,
      userRole: resolveUserRole(question.senderId, this.options.access),
      channelClearance: this.options.access?.channelClearance ?? 'private',
      trace: createTraceFn(store, question.key),
    });
    try {
      if (ingress.commandHandled) outcome({ semantic: ingress.commandFailed ? 'failed' : 'chat', delivery: 'not-attempted', reason: ingress.commandFailed ? 'retrieval-error' : 'complete' });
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
      outcome({ semantic: 'failed', delivery: 'not-attempted', reason: deadlineSignal.aborted ? 'timeout' : state.failureReason });
      state.text = state.failureNotice ?? failureReply(state.failure ?? { kind: 'internal', code: 'unexpected' });
    }
    if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
    if (scope && store.memory.revision(scope) !== state.memoryRevision) {
      outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' });
      store.transition(question.key, 'processing', 'failed', memoryNow);
      return { kind: 'failed' };
    }
    const delivered = await deliverReply(state, transport, () => this.clockNow(), capture, resolvedConversation.overflow, historyReply, promptTurn, model, this.compaction);
    if (capture && sessionKey) capture.body.conversationSeqAfter = store.conversationSeq(sessionKey);
    return delivered;
  }
}
