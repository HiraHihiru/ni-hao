import { capturePort, captureRetrieve, outcome } from '../ops/turn-capture.ts';
import { clarificationPending } from '../memory/conversation.ts';
import { renderMemoryResult } from '../memory/memory.ts';
import type { MemoryCommand } from '../memory/memory.ts';
import { isPrivateEvidence } from '../knowledge/source-policy.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { failureReply, sanitizeFailure, sanitizePageFailures } from '../model/model-failure.ts';
import { hasSafeContextualText, hasValidAnswerEvidence, hasValidReferences } from './answer-evidence.ts';
import type { AgentAction, AgentToolAction, AnswerModel } from './domain.ts';
import { canDiscussReply } from './task-context.ts';
import { formatReplyText } from './reply-text.ts';
import { formatModelBody, renderAnswer, renderClarify, renderRecalled } from './reply-assembly.ts';
import { collectPublicSearchContexts } from './turn-private-context.ts';
import {
  assertTurnCurrent,
  cancellable,
  createRepairHelper,
  hasUnsafeReplySyntax,
  loadedPrivateContext,
  mergeEvidence,
  publicDeniedNotice,
  publicFailureNotice,
  recordFailureNotice,
  recordSuppressedFailure,
  unknownNotice,
} from './turn-state.ts';
import type { TurnState } from './turn-state.ts';

export type AgentTerminalAction = Exclude<AgentAction, AgentToolAction | { kind: 'tool-batch' } | { kind: 'invalid' }>;

function handleChatOrClarify(
  state: TurnState,
  action: Extract<AgentTerminalAction, { kind: 'chat' | 'clarify' }>,
): { done: boolean } {
  const repair = createRepairHelper(state);
  let current = action;
  if (current.kind === 'clarify' && current.task === 'pending' && !state.conversation.pending) {
    if (repair('invalid-action', '当前没有有效待澄清任务。若要澄清当前用户的新问题，请使用task=current；不能恢复过期或不存在的待澄清任务。')) return { done: false };
    state.text = '没有可接续的待澄清任务，请重新完整说明问题。';
    state.terminalOutcome = 'failed';
    outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
    state.finished = true;
    return { done: true };
  }
  if (current.kind === 'clarify' && current.options.length) {
    const options = [...new Set(current.options.map(option => formatReplyText(option)).filter(Boolean))];
    if (options.length === 1) {
      if (repair('invalid-action', '去重后仅剩 1 个澄清选项；请提供 2 至 5 个互不相同的选项，或设 options=[] 改为开放追问。')) return { done: false };
      state.text = '尚未形成明确的澄清选项，请补充需要查询的对象或条件。';
      state.terminalOutcome = 'failed';
      outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
      state.finished = true;
      return { done: true };
    }
    current = { ...current, options };
  }
  const replySourceTexts = [state.effectiveText, ...state.evidence.map(item => item.text)];
  if (hasUnsafeReplySyntax(state, current.text, replySourceTexts) || (current.kind === 'clarify' && current.options.some(option => hasUnsafeReplySyntax(state, option, replySourceTexts)))) {
    if (repair('invalid-citation', '回复不能包含敏感凭据、未核实邮箱或未在上下文中出现的链接，请修正后重试。')) return { done: false };
    state.text = '回复包含敏感凭据或未核实链接，已阻止发送。';
    state.terminalOutcome = 'failed';
    outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'citation' });
    state.finished = true;
    return { done: true };
  }
  const body = formatModelBody(current.text, current.kind === 'chat' ? current.format : 'plain');
  state.text = body;
  state.terminalOutcome = current.kind;
  outcome({ semantic: current.kind, delivery: 'not-attempted', reason: current.kind === 'clarify' && state.publicSearchFailed ? 'supplement-error' : 'complete' });
  if (current.kind === 'clarify') {
    const keepOffline = state.optionsPublicWeb === 'forbidden'
      || state.webDirectivePublicWeb === 'forbidden'
      || (current.task === 'pending' && state.conversation.pending?.publicWeb === 'forbidden');
    const compactionTainted = state.conversation.compaction?.taint === 'private';
    const clarifyTainted = state.publicWebForbidden || ((state.resolvedConversation.selected || current.task === 'pending') && state.carriedPendingTaint) || loadedPrivateContext(state) || compactionTainted;
    state.pending = clarificationPending(state.effectiveText, state.conversation, state.resolvedConversation, {
      ...current,
      text: body.slice(0, 500),
      ...(keepOffline ? { publicWeb: 'forbidden' as const } : {}),
      ...(clarifyTainted ? { taint: 'private' as const } : {}),
    }, state.memoryNow);
    if (!state.pending) {
      state.pendingCapacityExceeded = true;
      state.text = '澄清内容已超过短会话容量，请重新完整说明问题和已选条件。';
      state.terminalOutcome = 'failed';
      outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
      state.finished = true;
      return { done: true };
    }
    state.text = renderClarify(body, current.options);
    state.turnTainted = state.turnTainted || clarifyTainted;
  } else {
    state.turnTainted = state.turnTainted || state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || loadedPrivateContext(state) || state.conversation.compaction?.taint === 'private';
  }
  state.semantic = true;
  state.finished = true;
  return { done: true };
}

function handleAnswered(
  state: TurnState,
  action: Extract<AgentTerminalAction, { kind: 'answered' }>,
): { done: boolean } {
  const repair = createRepairHelper(state);
  const citableEvidence = state.evictedEvidence.size ? [...state.evidence, ...state.evictedEvidence.values()] : state.evidence;
  const valid = hasValidAnswerEvidence(action.text, action.evidenceIds, citableEvidence);
  if (!valid && repair('invalid-citation', '答案引用不合法。只通过evidenceIds引用本轮来源，正文不要写未在已引用来源中出现的链接、cite标记或内部handle；讨论先前回复用contextual conversation及当前replyId。外部事实仍须检索。')) {
    return { done: false };
  }
  state.terminalOutcome = valid ? 'answered' : 'failed';
  outcome({ semantic: valid ? 'answered' : 'failed', delivery: 'not-attempted', reason: valid ? 'complete' : 'citation' });
  state.text = renderAnswer(formatModelBody(action.text, action.format), action.evidenceIds, citableEvidence);
  state.semantic = valid;
  if (valid) {
    state.usedEvidenceIds = [...action.evidenceIds];
    state.turnTainted = state.turnTainted
      || state.publicWebForbidden
      || (state.resolvedConversation.selected && state.carriedPendingTaint)
      || state.conversation.compaction?.taint === 'private'
      || state.recalled.length > 0
      || state.recalledTopics.some(topic => topic.taint === 'private')
      || state.recentGroupContext.length > 0
      || state.groupFileTexts.length > 0
      || state.forwardTexts.length > 0
      || state.usedEvidenceIds.some(id => {
        const found = citableEvidence.find(item => item.id === id);
        return found ? isPrivateEvidence(found) : false;
      });
  }
  state.finished = true;
  return { done: true };
}

function handleRecalled(
  state: TurnState,
  action: Extract<AgentTerminalAction, { kind: 'recalled' }>,
): { done: boolean } {
  const repair = createRepairHelper(state);
  const historyIds = action.historyIds;
  const selected = state.recalled.filter(item => historyIds.includes(item.id));
  const valid = hasValidReferences(action.text, historyIds, state.recalled.map(item => item.id), selected.flatMap(item => [item.question, item.reply]));
  if (!valid && repair('invalid-citation', '历史引用无效。只能通过historyIds引用本轮历史，正文不要写cite标记或内部handle。请补查或缩小回答。')) {
    return { done: false };
  }
  state.text = valid ? renderRecalled(formatModelBody(action.text, action.format), selected) : '无法核实历史记录，暂时不能可靠回忆。';
  state.semantic = valid;
  state.recalledIds = valid ? selected.map(item => `recall:${item.id}`) : [];
  if (valid) state.turnTainted = true;
  state.terminalOutcome = valid ? 'answered' : 'failed';
  outcome({ semantic: valid ? 'answered' : 'failed', delivery: 'not-attempted', reason: valid ? 'complete' : 'citation' });
  state.finished = true;
  return { done: true };
}

function handleUnknownOrNeedMore(
  state: TurnState,
  action: Extract<AgentTerminalAction, { kind: 'unknown' | 'need-more' }>,
): { done: boolean } {
  const repair = createRepairHelper(state);
  if (action.kind === 'need-more' && !state.toolsUsed.length && !state.publicSearchDenied && state.step + state.bootstrapSteps < SEARCH_BUDGET.steps) {
    if (repair('acquisition-required', '尚未获取信息。知识问题请先使用允许的检索工具；私人历史使用历史工具；自身配置、偏好和用户文本使用对应 contextual 来源。')) return { done: false };
    state.text = '尚未执行必要的信息获取，暂时无法可靠完成请求。';
    state.terminalOutcome = 'failed';
    outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
    state.finished = true;
    return { done: true };
  }
  const unknownText = action.kind === 'unknown' ? action.text?.trim() : undefined;
  const unknownSources = [state.effectiveText, ...state.evidence.map(item => item.text)];
  if (unknownText) {
    if (!hasUnsafeReplySyntax(state, unknownText, unknownSources) && hasSafeContextualText(unknownText, unknownSources.join('\n'))) {
      state.text = formatReplyText(unknownText, 'plain');
    } else {
      if (repair('invalid-citation', 'reply_unknown 说明不能包含敏感凭据、宿主机路径、内部标记或未核实链接，请修正后重试。')) return { done: false };
      state.text = unknownNotice(state.effectiveText, state.toolsUsed.includes('local-search'));
    }
  } else {
    state.text = state.publicSearchFailed || state.publicPageIncomplete
      ? publicFailureNotice(state)
      : state.historySearchFailed
        ? '历史检索暂时不可用，暂时不能可靠回忆。'
        : state.publicSearchDenied
          ? publicDeniedNotice()
          : unknownNotice(state.effectiveText, state.toolsUsed.includes('local-search'));
  }
  state.semantic = !state.publicSearchFailed && !state.historySearchFailed && !state.publicSearchDenied;
  state.turnTainted = state.turnTainted || state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || loadedPrivateContext(state) || state.conversation.compaction?.taint === 'private';
  state.terminalOutcome = state.semantic ? 'unknown' : 'failed';
  outcome({
    semantic: state.semantic ? 'unknown' : 'failed',
    delivery: 'not-attempted',
    reason: state.publicSearchFailed ? 'supplement-error' : state.historySearchFailed ? 'retrieval-error' : state.publicSearchDenied ? 'public-policy' : 'complete',
  });
  state.finished = true;
  return { done: true };
}

function handleContextual(
  state: TurnState,
  action: Extract<AgentTerminalAction, { kind: 'contextual' }>,
): { done: boolean } {
  const repair = createRepairHelper(state);
  const replyId = action.basis === 'conversation' ? action.replyId : undefined;
  const discussedReply = action.basis === 'conversation' ? state.replies.find(reply => reply.id === replyId) : undefined;
  if (action.basis === 'self' && !state.selfInfoFetched && !state.sourceListFetched) {
    if (repair('acquisition-required', '回答自身配置、能力或群资料目录前，请先调用 self_info 或 source_list 获取真实数据，再使用 reply_contextual 作答。')) return { done: false };
    state.text = '尚未获取自身配置或资料目录，暂时无法确认。';
    state.terminalOutcome = 'failed';
    outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
    state.finished = true;
    return { done: true };
  }
  const allowed = action.basis === 'conversation'
    ? canDiscussReply(action.quote, discussedReply, action.text)
    : action.basis === 'self'
      ? hasSafeContextualText(action.text, [state.effectiveText, ...state.trustedSelfFacts].join('\n'))
      : action.basis === 'preferences'
        ? hasSafeContextualText(action.text, [state.effectiveText, ...state.preferences.map(item => item.text)].join('\n'))
        : !(action.basis === 'user-text' && state.urls.length > 0 && state.evidence.some(item => item.kind === 'web')) && hasSafeContextualText(action.text, state.effectiveText);
  if (!allowed) {
    if (repair('acquisition-required', action.basis === 'conversation' ? '先前回复引用无效或正文包含禁止语法、未在原回复中出现的链接。需要当前replies中的replyId及原文quote，且不得引用未出现过的链接。' : '上下文回复无效或包含禁止语法、内部句柄或未在用户原文中出现的链接。请移除未核实链接与内部标记，或按当前任务先检索来源作答。')) {
      return { done: false };
    }
    state.text = '无法确认这次回答的依据，请补充需要处理的文本或问题。';
    state.terminalOutcome = 'failed';
    outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'citation' });
  } else {
    state.text = formatReplyText(action.text, action.format);
    state.semantic = true;
    const compactionTainted = state.conversation.compaction?.taint === 'private';
    state.turnTainted = state.turnTainted
      || (action.basis === 'preferences'
        ? true
        : action.basis === 'self'
          ? state.sourceListFetched || state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || loadedPrivateContext(state) || compactionTainted
          : action.basis === 'conversation'
            ? state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || discussedReply?.taint === 'private' || compactionTainted
            : state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || loadedPrivateContext(state) || compactionTainted);
    state.terminalOutcome = 'chat';
    outcome({ semantic: 'chat', delivery: 'not-attempted', reason: 'complete' });
  }
  state.finished = true;
  return { done: true };
}

function handleManagePreference(
  state: TurnState,
  action: Extract<AgentTerminalAction, { kind: 'manage-preference' }>,
): { done: boolean } {
  if (!state.scope) {
    state.text = '缺少提问者身份，不能管理个人记忆。';
    state.semantic = false;
    outcome({ semantic: 'chat', delivery: 'not-attempted', reason: 'complete' });
    state.finished = true;
    return { done: true };
  }
  if (state.selfInfoQueries.has('capabilities') && !state.capabilityHelpRepairSent) {
    state.capabilityHelpRepairSent = true;
    const repair = createRepairHelper(state);
    if (repair('invalid-action', '你刚查询了指令说明；若用户只是询问用法，请用 reply_contextual(basis="self") 说明指令，仅在当前 round.question 明确要求立即执行偏好变更时再重发。')) {
      return { done: false };
    }
  }
  assertTurnCurrent(state);
  const preferenceCommand: MemoryCommand = action.operation === 'remember'
    ? { kind: 'remember', text: action.text }
    : action.operation === 'update'
      ? { kind: 'update', id: action.id, text: action.text }
      : { kind: 'forget', target: action.target };
  const mutationResult = state.store.memory.execute(state.scope, state.question.key, preferenceCommand, state.memoryNow);
  state.memoryRevision = state.store.memory.revision(state.scope);
  state.text = renderMemoryResult(mutationResult, state.store.memory.preferences(state.scope));
  state.semantic = false;
  state.terminalOutcome = 'chat';
  outcome({ semantic: 'chat', delivery: 'not-attempted', reason: 'complete' });
  state.finished = true;
  return { done: true };
}

export function executeTerminalAction(state: TurnState, action: AgentTerminalAction): { done: boolean } {
  switch (action.kind) {
    case 'chat':
    case 'clarify':
      return handleChatOrClarify(state, action);
    case 'answered':
      return handleAnswered(state, action);
    case 'recalled':
      return handleRecalled(state, action);
    case 'unknown':
    case 'need-more':
      return handleUnknownOrNeedMore(state, action);
    case 'contextual':
      return handleContextual(state, action);
    case 'manage-preference':
      return handleManagePreference(state, action);
  }
}

async function askSinglePassModel(state: TurnState, model: AnswerModel) {
  const started = performance.now();
  state.trace('model', 'started', started, state.evidence.map(item => item.id));
  try {
    const answer = await cancellable(() => capturePort('answer', { question: state.localQuestion, evidence: state.evidence }, () => model.answer(state.localQuestion, state.evidence, state.deadlineSignal)), state.deadlineSignal);
    const rejected = answer.kind === 'answered' && !hasValidAnswerEvidence(answer.text, answer.evidenceIds, state.evidence);
    const ids = answer.kind === 'answered' ? answer.evidenceIds.filter(id => state.evidence.some(item => item.id === id)) : state.evidence.map(item => item.id);
    state.trace('model', rejected ? 'rejected' : answer.kind, started, ids, rejected ? 'citation' : undefined);
    return answer;
  } catch (error) {
    const detail = state.classifyFailure(error);
    const cancelled = detail.kind === 'cancelled' || (detail.kind === 'request' && detail.code === 'timeout');
    state.trace('model', detail.kind === 'format' ? 'invalid' : cancelled ? 'cancelled' : 'failed', started, state.evidence.map(item => item.id), cancelled ? 'cancelled' : 'model', detail);
    recordFailureNotice(state, detail);
    throw error;
  }
}

export async function runSinglePassTurn(state: TurnState, model: AnswerModel): Promise<void> {
  const started = performance.now();
  try { state.evidence = mergeEvidence([], captureRetrieve({ group: state.question.group, question: state.localQuestion, limit: 4, ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}) }, () => state.store.retrieve(state.question.group, state.localQuestion, 4, state.channelClearance))); }
  catch (error) {
    const detail = state.classifyFailure(error);
    state.trace('retrieval', detail.kind === 'cancelled' ? 'cancelled' : 'failed', started, [], detail.kind === 'cancelled' ? 'cancelled' : 'retrieval', detail);
    state.failureReason = 'retrieval-error';
    recordSuppressedFailure(state, error, '知识库检索失败，请稍后重试。', '知识库检索超时，请稍后重试。');
    throw error;
  }
  state.trace('retrieval', state.evidence.length ? 'ok' : 'empty', started, state.evidence.map(item => item.id));
  let answer = await askSinglePassModel(state, model);
  if (answer.kind === 'answered') {
    state.text = renderAnswer(formatModelBody(answer.text, answer.format), answer.evidenceIds, state.evidence);
    state.semantic = hasValidAnswerEvidence(answer.text, answer.evidenceIds, state.evidence);
    if (state.semantic) {
      state.usedEvidenceIds = [...answer.evidenceIds];
      state.turnTainted = state.turnTainted || state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || state.usedEvidenceIds.some(id => state.evidence.find(item => item.id === id)?.kind === 'local');
    }
    state.terminalOutcome = state.semantic ? 'answered' : 'failed';
    outcome({ semantic: state.semantic ? 'answered' : 'failed', delivery: 'not-attempted', reason: state.semantic ? 'complete' : 'citation' });
    return;
  }
  if (state.publicWebForbidden) { state.terminalOutcome = 'failed'; outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'public-policy' }); state.text = '按照你的要求未联网，现有知识不足以回答。'; state.semantic = false; return; }
  state.terminalOutcome = 'unknown';
  outcome({ semantic: 'unknown', delivery: 'not-attempted', reason: state.supplement ? 'complete' : 'missing-service' });
  if (!state.supplement) { state.text = `${unknownNotice(state.effectiveText)}联网补充尚未配置。`; state.semantic = true; state.turnTainted = state.turnTainted || state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || loadedPrivateContext(state); return; }
  const supStarted = performance.now();
  state.trace('supplement', 'started', supStarted);
  const supplement = state.supplement;
  const { publicContext, privateContext } = collectPublicSearchContexts(state);
  let result;
  try { result = await cancellable(() => capturePort('supplement', { question: state.publicOrigin }, () => supplement.retrieve(state.publicOrigin, undefined, state.deadlineSignal, state.seenPublicCandidates, publicContext, privateContext)), state.deadlineSignal); }
  catch (error) {
    const detail = state.classifyFailure(error);
    state.trace('supplement', detail.kind === 'cancelled' ? 'cancelled' : 'failed', supStarted, [], detail.kind === 'cancelled' ? 'cancelled' : 'supplement', detail);
    state.failureReason = 'supplement-error';
    recordSuppressedFailure(state, error, '公开检索服务暂时不可用，请稍后重试。', '公开检索超时，请稍后重试。');
    throw error;
  }
  const pageFailures = sanitizePageFailures(result.pageFailures);
  const detail = result.kind === 'failed' ? sanitizeFailure(result.failure) : undefined;
  state.trace('supplement', result.kind === 'evidence' ? 'ok' : result.kind, supStarted, result.kind === 'evidence' ? result.evidence.map(item => item.id) : [], result.kind === 'failed' ? 'supplement' : undefined, detail, undefined, pageFailures);
  if (result.kind === 'failed') { state.failureReason = 'supplement-error'; state.failureNotice = detail ? failureReply(detail) : '公开检索服务暂时不可用，请稍后重试。'; throw new Error('Web supplement returned a failure'); }
  const insufficientNotice = pageFailures ? '公开搜索找到了结果，但有原网页未能读取。现有证据不足以回答。' : unknownNotice(state.effectiveText);
  if (result.kind === 'denied') { state.terminalOutcome = 'failed'; outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'public-policy' }); state.text = '现有知识不足，而且无法形成符合数据边界的联网查询。暂时不知道。'; state.semantic = false; }
  else if (result.kind === 'empty') { state.text = insufficientNotice; state.semantic = true; state.terminalOutcome = 'unknown'; state.turnTainted = state.turnTainted || state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || loadedPrivateContext(state); }
  else {
    state.evidence = mergeEvidence(state.evidence, result.evidence);
    answer = await askSinglePassModel(state, model);
    state.text = answer.kind === 'answered' ? renderAnswer(formatModelBody(answer.text, answer.format), answer.evidenceIds, state.evidence) : insufficientNotice;
    state.semantic = answer.kind !== 'answered' || hasValidAnswerEvidence(answer.text, answer.evidenceIds, state.evidence);
    if (answer.kind === 'answered' && state.semantic) {
      state.usedEvidenceIds = [...answer.evidenceIds];
      state.turnTainted = state.turnTainted || state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || state.usedEvidenceIds.some(id => {
        const found = state.evidence.find(item => item.id === id);
        return found ? isPrivateEvidence(found) : false;
      });
    } else if (state.semantic) state.turnTainted = state.turnTainted || state.publicWebForbidden || (state.resolvedConversation.selected && state.carriedPendingTaint) || loadedPrivateContext(state);
    state.terminalOutcome = answer.kind === 'answered' ? state.semantic ? 'answered' : 'failed' : 'unknown';
    outcome({ semantic: answer.kind === 'answered' ? state.semantic ? 'answered' : 'failed' : 'unknown', delivery: 'not-attempted', reason: state.semantic ? 'complete' : 'citation' });
  }
}
