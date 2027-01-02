import { sanitizeSendResultDiagnostic } from '../ops/send-diagnostic.ts';
import type { SendDiagnostic } from '../ops/send-diagnostic.ts';
import { capturePort, observe, outcome } from '../ops/turn-capture.ts';
import { formatLocalDateTime } from '../boundary/time-bound.ts';
import type { TurnCapture } from '../ops/turn-capture.ts';
import { agentActionSchema } from '../model/model-schema.ts';
import { boundedConversation, conversationKey, confirmedConversation } from '../memory/conversation.ts';
import type { AgentAction, AnswerModel, TraceEvent, Transport, TurnResult } from './domain.ts';
import type { SearchDiagnosticMeta } from '../knowledge/public-web.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { historyEntryId } from '../memory/memory.ts';
import { PromptTurn } from './prompt-context.ts';
import { CompactionRunner } from './compaction-runner.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { failureReply, sanitizeFailure, sanitizePageFailures } from '../model/model-failure.ts';
import type { FailureDetail } from '../model/model-failure.ts';
import { overviewOffsets } from '../knowledge/url-reader.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import { buildNextRecentEvidence, resolveCommandIngress } from './task-context.ts';
import {
  assertTurnCurrent,
  cancellable,
  describeUrlReadFailure,
  publicDeniedNotice,
  publicFailureNotice,
  recordFailureNotice,
  type TurnState,
  type TurnTraceFn,
} from './turn-state.ts';
import { commitReadUrl, startReadUrl, type PendingUrlRead } from './turn-doc-tools.ts';
import { executeToolAction, executeToolBatch } from './turn-tools.ts';
import { isAgentToolAction, recordAssistantGroupReply } from './turn-group-context.ts';
import { executeTerminalAction } from './turn-terminals.ts';

export function createTraceFn(store: KnowledgeStore, questionKey: string): TurnTraceFn {
  return (stage: TraceEvent['stage'], result: TraceEvent['result'], started: number, evidenceIds: readonly string[] = [], errorCategory?: TraceEvent['errorCategory'], detail?: FailureDetail, sendDiagnostic?: SendDiagnostic, pageFailures?: ReturnType<typeof sanitizePageFailures>, searchMeta?: SearchDiagnosticMeta) => {
    const payload = { stage, result, evidenceIds, ...(errorCategory ? { errorCategory } : {}), ...(detail ? { failure: detail } : {}), ...(sendDiagnostic ? { sendDiagnostic } : {}), ...(pageFailures ? { pageFailures } : {}), ...(searchMeta ? { searchMeta } : {}) };
    observe({ type: 'stage', ...payload, durationMs: Math.max(0, Math.min(600000, Math.round(performance.now() - started))) });
    try { store.recordTrace(questionKey, { ...payload, durationMs: performance.now() - started }); }
    catch { console.error(JSON.stringify({ type: 'diagnostic-write', status: 'failed' })); }
  };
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
      remainingLocalSearches: state.sourceCatalog && state.sourceCatalog.total > 0 ? Math.max(0, SEARCH_BUDGET.localSearches - state.localQueries.size) : 0,
      remainingLocalSourceReads: state.sourceCatalog && state.sourceCatalog.total > 0 ? Math.max(0, SEARCH_BUDGET.localSourceReads - state.localSourceReads.count) : 0,
      ...(state.toolPolicy.publicWeb === 'allowed' && state.supplement ? { remainingPublicSearches: Math.max(0, SEARCH_BUDGET.publicSearches - state.publicQueries.size) } : {}),
      remainingHistorySearches: Math.max(0, SEARCH_BUDGET.historySearches - state.historyQueries.size),
      remainingHistoryReads: Math.max(0, SEARCH_BUDGET.historyReads - state.historyReads.size),
      ...(state.toolPolicy.groupChatSearch !== 'forbidden' && state.groupChatHistory ? { remainingGroupChatSearches: Math.max(0, SEARCH_BUDGET.groupChatSearches - state.groupChatSearchCalls), groupChatHistory: state.groupChatHistory } : {}),
      conversation: state.conversation,
      ...(state.preferences.length ? { preferences: state.preferences } : {}),
      ...(state.recalled.length ? { recalled: state.recalled } : {}),
      ...(state.recalledTopics.length ? { recalledTopics: state.recalledTopics } : {}),
      ...(state.replies.length ? { replies: state.replies } : {}),
      ...(state.recentGroupActivity && !state.recentGroupContextFetched ? { recentGroupActivity: state.recentGroupActivity } : {}),
      ...(state.sourceCatalog ? { sourceCatalog: state.sourceCatalog } : {}),
      ...(state.sourceMap?.length ? { sourceMap: state.sourceMap } : {}),
      ...(state.evidenceAliases.size ? { evidenceAliases: Object.fromEntries(state.evidenceAliases) } : {}),
      ...(state.evictedEvidence.size ? { evictedEvidenceIds: [...state.evictedEvidence.keys()] } : {}),
      ...(state.replyContext ? { replyContext: state.replyContext } : {}),
      ...(state.images.length ? { images: state.images } : {}),
      ...(state.feedback ? { feedback: state.feedback } : {}),
      now: state.memoryNow, ...(state.timeZone ? { timeZone: state.timeZone } : {}),
      ...(state.lastToolResult ? { lastToolResult: state.lastToolResult } : {}),
      ...(state.lastToolResults?.length ? { toolResults: state.lastToolResults } : {}),
      ...(state.lastActionInvalid ? { lastActionInvalid: true } : {}),
    };
    if (state.scope && (state.store.memory.revision(state.scope) !== state.memoryRevision || state.store.memory.isStale(state.scope, state.question.key))) throw new Error('Memory changed during turn');
    const prompt = promptTurn?.request(state.evidence, state.recalled, { ...context, step: state.step });
    const modelContext = { ...context, ...(prompt ? { prompt } : {}) };
    const captureContext = state.images.length
      ? { ...modelContext, images: state.images.map(item => ({ mediaType: item.mediaType, byteLength: item.byteLength, source: item.source })) }
      : modelContext;
    const clonedModelContext = structuredClone(state.images.length ? { ...modelContext, images: [] } : modelContext);
    if (state.images.length) clonedModelContext.images = state.images.map(item => ({ ...item }));
    const result = await cancellable(() => capturePort('act', { question: state.localQuestion, evidence: state.evidence, step: state.step, context: captureContext }, () => model.act!(state.localQuestion, state.evidence.map(item => ({ ...item })), state.step, clonedModelContext, state.deadlineSignal)), state.deadlineSignal);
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
  const traceResult = invalid ? 'invalid' : isAgentToolAction(action) || action.kind === 'tool-batch' ? 'need-more' : action.kind === 'chat' || action.kind === 'clarify' || action.kind === 'recalled' || action.kind === 'contextual' || action.kind === 'manage-preference' ? 'answered' : action.kind;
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
      state.feedback = {
        code: 'invalid-action',
        message: action.failure?.code === 'output-limit'
          ? '上一步因思考或输出过长被截断。请大幅压缩推理篇幅，直接调用工具或立即用简洁的 reply_* 工具作答。'
          : '上一步动作无效。请按工具 schema 修正参数或使用允许的动作，不能把无效动作当成没有资料。',
      };
      state.text = failureReply(action.failure ?? state.failure ?? { kind: 'format', code: 'invalid-action' });
      return { done: false };
    }
    state.feedback = undefined;
    state.lastToolResults = undefined;
    const recoveredInvalid = state.lastActionInvalid;
    state.lastActionInvalid = false;
    if (recoveredInvalid) { state.text = '现有证据不足以支持可靠答案，暂时不知道。'; state.failure = undefined; state.failureNotice = undefined; }
    if (isAgentToolAction(action)) {
      const { page } = await executeToolAction(state, action);
      return { done: false, page };
    }
    if (action.kind === 'tool-batch') {
      await executeToolBatch(state, action.actions);
      return { done: false };
    }
    return executeTerminalAction(state, action);
  } catch (error) { state.toolFailure = { error }; state.finished = true; return { done: true }; }
}

async function executeBootstrapReadBatch(
  state: TurnState,
  actions: readonly Extract<AgentAction, { kind: 'read-url' }>[],
): Promise<Array<{ url: string; page?: UrlReadEvidence }>> {
  const pages: Array<{ url: string; page?: UrlReadEvidence }> = [];
  if (!actions.length) return pages;
  try {
    assertTurnCurrent(state);
  } catch (error) {
    state.toolFailure = { error };
    state.finished = true;
    return pages;
  }
  state.feedback = undefined;
  state.lastToolResults = undefined;
  const entries: Array<
    | { url: string; kind: 'immediate'; feedback: NonNullable<TurnState['feedback']>; lastToolResult: TurnState['lastToolResult'] }
    | { url: string; kind: 'pending'; pending: PendingUrlRead }
  > = [];
  for (const action of actions) {
    state.bootstrapSteps++;
    if (state.toolReserveMs > 0 && state.turnDeadlineAt - Date.now() <= state.toolReserveMs) {
      entries.push({
        url: action.url,
        kind: 'immediate',
        lastToolResult: 'budget-exhausted',
        feedback: {
          code: 'tool-result',
          message: '本轮剩余时间不足以继续执行新的检索或读取工具，请立即依据目前已获取的证据直接作答；如证据仍不足请如实说明缺失项。',
        },
      });
      continue;
    }
    const started = startReadUrl(state, action);
    if (started.kind === 'immediate') {
      entries.push({ url: action.url, kind: 'immediate', feedback: started.feedback, lastToolResult: started.lastToolResult });
    } else {
      entries.push({ url: action.url, kind: 'pending', pending: started.pending });
    }
  }
  const settled = await Promise.allSettled(
    entries.map(entry => (entry.kind === 'pending' ? entry.pending.promise : Promise.resolve(undefined))),
  );
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const result = settled[i]!;
    if (result.status === 'rejected') {
      state.toolFailure = { error: result.reason };
      state.finished = true;
      return pages;
    }
    if (entry.kind === 'immediate') {
      state.lastToolResult = entry.lastToolResult;
      state.feedback = entry.feedback;
      pages.push({ url: entry.url });
      continue;
    }
    try {
      const committed = commitReadUrl(state, entry.pending, result.value!);
      pages.push({ url: entry.url, ...(committed.page ? { page: committed.page } : {}) });
    } catch (error) {
      state.toolFailure = { error };
      state.finished = true;
      return pages;
    }
  }
  return pages;
}

async function runBootstrapUrlReads(state: TurnState): Promise<void> {
  if (!state.urls.length || state.toolPolicy.publicWeb === 'forbidden') return;
  const initialPages = await executeBootstrapReadBatch(
    state,
    state.urls.map(url => ({ kind: 'read-url' as const, url })),
  );
  if (state.finished) return;
  const slots = Math.floor(2 / state.urls.length);
  const overviewActions: Array<Extract<AgentAction, { kind: 'read-url' }>> = [];
  for (const item of initialPages) {
    if (!item.page) continue;
    for (const offset of overviewOffsets(item.page, slots)) {
      overviewActions.push({ kind: 'read-url', url: item.url, offset });
    }
  }
  if (overviewActions.length > 0) {
    await executeBootstrapReadBatch(state, overviewActions);
  }
}

export async function runAgentLoop(state: TurnState, model: AnswerModel, promptTurn?: PromptTurn): Promise<void> {
  await runBootstrapUrlReads(state);
  if (state.urls.length && state.toolPolicy.publicWeb === 'allowed' && !state.evidence.length && !state.toolFailure) {
    state.text = `未能读取你提供的网页，原因：${describeUrlReadFailure(state.urlReadFailure)}。未能获取网页原文，当前没有可用依据确认你问的内容，也不会凭空猜测。请检查链接或直接提供正文。`;
    state.terminalOutcome = 'failed';
    outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'supplement-error' });
    state.finished = true;
  }
  while (state.step + state.bootstrapSteps < SEARCH_BUDGET.steps && !state.finished) {
    state.deadlineSignal.throwIfAborted();
    await dispatchAgentAction(state, await requestAgentAction(state, model, promptTurn));
  }
  if (state.toolFailure) throw state.toolFailure.error;
  if (!state.finished && state.evidence.length > 0 && !state.supplementUnavailable && !state.publicSearchFailed && !state.publicSearchDenied && !state.historySearchFailed) {
    state.feedback = { code: 'tool-result', message: '已达最大检索步数，禁止继续调用检索或读取工具；请立即基于本轮已获取的证据调用终结型 reply_* 工具作答。' };
    state.deadlineSignal.throwIfAborted();
    await dispatchAgentAction(state, await requestAgentAction(state, model, promptTurn));
    const graceFailure = (state as TurnState).toolFailure;
    if (graceFailure) throw graceFailure.error;
  }
  if (!state.finished) {
    state.terminalOutcome = 'failed';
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

export async function deliverReply(state: TurnState, transport: Transport, clockNow: () => number, capture: TurnCapture | undefined, overflow: boolean, historyReply: ReturnType<typeof resolveCommandIngress>['historyReply'], ephemeralCommand: boolean, promptTurn?: PromptTurn, model?: AnswerModel, compaction?: CompactionRunner): Promise<TurnResult> {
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
      const recentEvidence = state.semantic ? buildNextRecentEvidence({ previous: state.conversation.recentEvidence, evidence: state.evictedEvidence.size ? [...state.evidence, ...state.evictedEvidence.values()] : state.evidence, usedEvidenceIds: state.usedEvidenceIds, urlSnapshots: state.urlCoverage.readSnapshots(), turnTainted: state.turnTainted, publicWebForbidden: state.publicWebForbidden, now: commitTime }) : state.conversation.recentEvidence;
      const ephemeralGroupTurn = state.recentGroupContextFetched || state.groupChatSearchFetched || state.groupFileReadCount > 0 || state.recentImageReadCount > 0 || state.forwardReadCount > 0 || Boolean(state.replyContext?.forward);
      const ephemeralHistoryTurn = ephemeralGroupTurn || ephemeralCommand;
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
          : state.semantic ? confirmedConversation(state.conversation, state.effectiveText, state.text, state.pending, state.turnTainted ? 'private' : undefined, !ephemeralGroupTurn && state.scope ? historyEntryId(state.scope, state.question.key) : undefined, recentEvidence, ephemeralGroupTurn, { user: formatLocalDateTime(state.memoryNow, state.timeZone), assistant: formatLocalDateTime(commitTime, state.timeZone) }) : undefined;
      const epoch = !historyReply && !overflow && !state.pendingCapacityExceeded && state.semantic && nextConversation ? promptTurn?.confirmed(state.text, nextConversation) : undefined;
      if (nextConversation && epoch) nextConversation.promptEpoch = epoch;
      const persistedIds = state.recalledIds.length ? state.recalledIds : state.usedEvidenceIds;
      if (!state.store.confirmSent(state.question, state.selfId, nextConversation, commitTime, state.semantic && !ephemeralHistoryTurn ? { text: state.text, messageId: result.messageId, evidenceIds: persistedIds, revision: state.memoryRevision } : undefined, state.memoryRevision, { text: state.text, messageId: result.messageId, semantic: state.semantic && !ephemeralHistoryTurn, evidenceIds: persistedIds, ...(ephemeralHistoryTurn ? { ephemeral: true } : {}) })) {
        state.store.markUncertain(state.question, state.selfId, capture?.body.commitTime ?? state.memoryNow);
        return { kind: 'uncertain' };
      }
      recordAssistantGroupReply(state, result.messageId, commitTime);
      const sessionKey = conversationKey(state.selfId, state.question);
      if (compaction && model && nextConversation && state.scope && sessionKey && state.semantic && !ephemeralGroupTurn && !historyReply && !overflow && !state.pendingCapacityExceeded) {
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
