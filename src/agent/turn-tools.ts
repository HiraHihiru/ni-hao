import { capturePort, captureRetrieve } from '../ops/turn-capture.ts';
import { sanitizeSearchMeta, SafePublicQuery } from '../knowledge/public-web.ts';
import { isPrivateEvidence } from '../knowledge/source-policy.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import { compactionPrivateTexts } from '../memory/compaction.ts';
import { evidenceIndexPrivateTexts } from '../memory/evidence-index.ts';
import type { RecallHit } from '../memory/memory.ts';
import { sanitizeFailure, sanitizePageFailures } from '../model/model-failure.ts';
import { SEARCH_EXCERPT_LOCATOR } from './domain.ts';
import type { AgentToolAction, Evidence } from './domain.ts';
import { renderCapabilities, renderPreferences, renderPublicInfo } from './task-context.ts';
import { runReadGroupFile, runReadUrl, seedSupplementPages } from './turn-doc-tools.ts';
import { runReadForwardMsg } from './turn-forward-tools.ts';
import { runRecentGroupContext } from './turn-group-context.ts';
import { runReadLocalSource } from './turn-local-source.ts';
import { runReadRecentImage } from './turn-media.ts';
import { addEvidence, cancellable, createRepairHelper, describePublicQueryDenial, recordSuppressedFailure } from './turn-state.ts';
import type { TurnState } from './turn-state.ts';

function runSelfInfo(state: TurnState, action: Extract<AgentToolAction, { kind: 'self-info' }>): { page?: UrlReadEvidence } {
  if (state.selfInfoQueries.has(action.topic)) {
    state.lastToolResult = 'denied';
    state.feedback = { code: 'tool-result', message: '该 self_info 主题已查询，请直接依据已返回数据用 reply_contextual 作答。' };
    return {};
  }
  state.selfInfoQueries.add(action.topic);
  state.selfInfoFetched = true;
  if (!state.toolsUsed.includes('self-info')) state.toolsUsed.push('self-info');
  state.lastToolResult = 'evidence';
  const payload = action.topic === 'preferences'
    ? { topic: 'preferences', preferences: state.preferences.map(item => ({ id: item.id, text: item.text })), summary: renderPreferences(state.preferences) }
    : action.topic === 'capabilities'
      ? { topic: 'capabilities', publicWebConfigured: Boolean(state.supplement), publicWebPolicy: state.toolPolicy.publicWeb, visionSupported: state.supportsVision, summary: renderCapabilities(Boolean(state.supplement), state.supportsVision), usageHint: '若用户询问指令用法或如何操作，请直接依据 summary 用 reply_contextual(basis="self") 作答，不要调用偏好写入或删除工具。' }
      : { topic: 'runtime', configured: Boolean(state.self), ...(state.self ? { provider: state.self.provider, configuredModel: state.self.configuredModel, summary: renderPublicInfo(state.self) } : { summary: '当前会话没有可公开的模型配置。' }) };
  const serialized = JSON.stringify(payload);
  state.trustedSelfFacts.push(serialized);
  state.feedback = { code: 'tool-result', message: serialized };
  return {};
}

function runSourceList(state: TurnState): { page?: UrlReadEvidence } {
  if (state.sourceListFetched) {
    state.lastToolResult = 'denied';
    state.feedback = { code: 'tool-result', message: '当前群资料目录已获取，请直接依据已返回数据用 reply_contextual 作答。' };
    return {};
  }
  const catalog = captureRetrieve({ target: 'source-list', group: state.question.group, ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}) }, () => state.store.sourceCatalog(state.question.group, state.channelClearance));
  state.sourceListFetched = true;
  if (!state.toolsUsed.includes('source-list')) state.toolsUsed.push('source-list');
  state.lastToolResult = catalog.total ? 'evidence' : 'empty';
  const summary = catalog.total
    ? `当前群可用的知识资料共 ${catalog.total} 项：\n${catalog.titles.map(title => `- ${title}`).join('\n')}${catalog.total > catalog.titles.length ? '\n这里只列出前 20 项。' : ''}`
    : '当前群还没有导入知识资料。';
  const payload = { status: 'ok', total: catalog.total, titles: catalog.titles, truncated: catalog.total > catalog.titles.length, summary };
  const serialized = JSON.stringify(payload);
  state.trustedSelfFacts.push(serialized);
  state.feedback = { code: 'tool-result', message: serialized };
  return {};
}

function runLocalSearch(state: TurnState, action: Extract<AgentToolAction, { kind: 'local-search' }>): { page?: UrlReadEvidence } {
  const query = action.query ?? state.localQuestion;
  const localKey = query.toLocaleLowerCase().replace(/[\s，。！？；：、,!?]+/gu, ' ').trim();
  if (state.localQueries.size >= SEARCH_BUDGET.localSearches) {
    state.lastToolResult = 'budget-exhausted';
    state.feedback = { code: 'tool-result', message: '本地检索次数已达上限，请依据已有证据回答、澄清或输出 unknown。' };
    return {};
  }
  if (!state.sourceCatalog && state.localQueries.size >= 1) {
    state.lastToolResult = 'budget-exhausted';
    state.feedback = { code: 'tool-result', message: '当前群本地知识库暂无任何资料，无需再调用 local_search；如问题属公开知识且允许联网请改用 public_search，否则直接说明未知。' };
    return {};
  }
  if (state.localQueries.has(localKey)) {
    state.lastToolResult = 'denied';
    state.feedback = { code: 'tool-result', message: '该本地查询已执行，不能重复同一查询。请直接依据已有证据回答、换用显著不同的关键词，或在无相关资料时输出 unknown。' };
    return {};
  }
  state.localQueries.add(localKey);
  if (!state.toolsUsed.includes('local-search')) state.toolsUsed.push('local-search');
  const toolStarted = performance.now();
  state.trace('retrieval', 'started', toolStarted);
  let localEvidence: Evidence[];
  const beforeIds = new Set(state.evidence.map(item => item.id));
  try {
    localEvidence = captureRetrieve({ group: state.question.group, question: query, limit: 4, ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}) }, () => state.store.retrieve(state.question.group, query, 4, state.channelClearance));
    state.evidence = addEvidence(state, localEvidence);
  } catch (error) {
    const detail = state.classifyFailure(error);
    state.trace('retrieval', detail.kind === 'cancelled' ? 'cancelled' : 'failed', toolStarted, [], detail.kind === 'cancelled' ? 'cancelled' : 'retrieval', detail);
    state.failureReason = 'retrieval-error';
    recordSuppressedFailure(state, error, '知识库检索失败，请稍后重试。', '知识库检索超时，请稍后重试。');
    throw error;
  }
  const newlyAdded = state.evidence.filter(item => !beforeIds.has(item.id)).length;
  state.consecutiveEmptyLocalSearches = localEvidence.length > 0 ? 0 : state.consecutiveEmptyLocalSearches + 1;
  const remainingLocalSearches = state.sourceCatalog ? Math.max(0, SEARCH_BUDGET.localSearches - state.localQueries.size) : 0;
  const emptyCatalogHint = localEvidence.length === 0 && !state.sourceCatalog
    ? { totalLocalSources: 0, hint: '当前群本地知识库暂无任何资料，不要再调用 local_search；如问题属公开知识且允许联网请改用 public_search，否则直接说明未知。' }
    : {};
  state.trace('retrieval', localEvidence.length ? 'ok' : 'empty', toolStarted, localEvidence.map(item => item.id));
  state.lastToolResult = localEvidence.length ? 'evidence' : 'empty';
  state.feedback = { code: 'tool-result', message: JSON.stringify({ status: localEvidence.length ? 'ok' : 'empty', matched: localEvidence.length, newlyAdded, totalEvidence: state.evidence.length, remainingLocalSearches, consecutiveEmpty: state.consecutiveEmptyLocalSearches, ...emptyCatalogHint }) };
  return {};
}

function mergeRecalledHits(existing: readonly RecallHit[], incoming: readonly RecallHit[], evidence: readonly Evidence[]): RecallHit[] {
  const merged = new Map(existing.map(item => [item.id, item]));
  for (const hit of incoming) {
    if (merged.has(hit.id) || merged.size < Math.min(SEARCH_BUDGET.recalledCount, SEARCH_BUDGET.evidenceCount - evidence.length)) {
      merged.set(hit.id, hit);
    }
  }
  let used = 0;
  const room = Math.min(SEARCH_BUDGET.recalledChars, SEARCH_BUDGET.evidenceChars - evidence.reduce((size, item) => size + item.text.length, 0));
  return [...merged.values()].filter(hit => { used += hit.question.length + hit.reply.length; return used <= room; });
}

function runHistoryRead(state: TurnState, action: Extract<AgentToolAction, { kind: 'history-read' }>): { page?: UrlReadEvidence } {
  const inRecalled = state.recalled.some(hit => hit.id === action.id);
  const inCompaction = state.conversation.compaction?.referencedHistoryIds.includes(action.id) ?? false;
  const inTopic = state.recalledTopics.some(topic => topic.referencedHistoryIds.includes(action.id));
  if (state.historyReads.size >= SEARCH_BUDGET.historyReads) {
    state.lastToolResult = 'budget-exhausted';
    state.feedback = { code: 'tool-result', message: '历史详情读取次数已达上限，请依据已读取记录作答。' };
    return {};
  }
  const queryKey = JSON.stringify(['read', action.id, action.offset ?? 0]);
  if (!state.scope || (!inRecalled && !inCompaction && !inTopic) || state.historyReads.has(queryKey)) {
    state.lastToolResult = 'denied';
    state.feedback = { code: 'tool-result', message: '历史详情读取被拒绝：只允许读取本轮已检索或归档引用的历史编号，且不得重复同一段。' };
    return {};
  }
  state.historyReads.add(queryKey);
  if (!state.toolsUsed.includes('history-read')) state.toolsUsed.push('history-read');
  const toolStarted = performance.now();
  state.trace('retrieval', 'started', toolStarted);
  const scope = state.scope;
  const detail = captureRetrieve(
    { target: 'history-read', scope, options: { id: action.id, offset: action.offset ?? 0 } },
    () => state.store.memory.readHistory(scope, { id: action.id, offset: action.offset ?? 0 }, state.memoryNow),
  );
  const remainingHistoryReads = Math.max(0, SEARCH_BUDGET.historyReads - state.historyReads.size);
  if (detail.kind === 'detail' && detail.state === 'confirmed-answer' && detail.replyMessageId && detail.confirmedAt !== undefined) {
    const previous = state.recalled.find(hit => hit.id === action.id);
    const updatedHit: RecallHit = previous
      ? {
          ...previous,
          question: detail.question.slice(0, 1000),
          reply: (detail.reply ?? '').slice(0, 2000),
          questionOffset: detail.questionOffset,
          replyOffset: detail.replyOffset,
        }
      : {
          id: detail.id,
          question: detail.question.slice(0, 1000),
          reply: (detail.reply ?? '').slice(0, 2000),
          confirmedAt: detail.confirmedAt,
          messageId: detail.messageId,
          replyMessageId: detail.replyMessageId,
          evidenceIds: [],
          questionOffset: detail.questionOffset,
          replyOffset: detail.replyOffset,
        };
    state.recalled = mergeRecalledHits(state.recalled, [updatedHit], state.evidence);
    state.lastToolResult = 'evidence';
    state.feedback = { code: 'tool-result', message: JSON.stringify({ status: 'ok', id: action.id, offset: detail.offset, hasMore: detail.hasMore, ...(detail.nextOffset !== undefined ? { nextOffset: detail.nextOffset } : {}), remainingHistoryReads }) };
    state.trace('retrieval', 'ok', toolStarted, [action.id]);
  } else {
    state.lastToolResult = 'empty';
    state.feedback = { code: 'tool-result', message: JSON.stringify({ status: 'empty', id: action.id, remainingHistoryReads }) };
    state.trace('retrieval', 'empty', toolStarted);
  }
  return {};
}

function runHistorySearch(state: TurnState, action: Extract<AgentToolAction, { kind: 'history-search' }>): { page?: UrlReadEvidence } {
  const queryKey = JSON.stringify([action.query, action.after, action.before]);
  if (!state.scope) {
    state.lastToolResult = 'denied';
    state.feedback = { code: 'tool-result', message: '当前会话不支持历史检索。' };
    return {};
  }
  if (state.historyQueries.size >= SEARCH_BUDGET.historySearches) {
    state.lastToolResult = 'budget-exhausted';
    state.feedback = { code: 'tool-result', message: '历史检索次数已达上限，请依据已有证据或对话记录作答。' };
    return {};
  }
  if (state.historyQueries.has(queryKey) || (action.after !== undefined && action.before !== undefined && action.after > action.before)) {
    state.lastToolResult = 'denied';
    state.feedback = { code: 'tool-result', message: '该历史查询已执行或时间范围无效，请更换查询条件或依据已有记录作答。' };
    return {};
  }
  state.historyQueries.add(queryKey);
  if (!state.toolsUsed.includes('history-search')) state.toolsUsed.push('history-search');
  const toolStarted = performance.now();
  state.trace('retrieval', 'started', toolStarted);
  const scope = state.scope;
  try {
    const hits = captureRetrieve(
      { target: 'history', scope, query: action.query, ...(action.after !== undefined ? { after: action.after } : {}), ...(action.before !== undefined ? { before: action.before } : {}) },
      () => state.store.memory.search(scope, action.query, { after: action.after, before: action.before, limit: SEARCH_BUDGET.recalledCount }, state.memoryNow),
    );
    const topics = state.store.memory.searchArchivedTopics(scope, action.query, { after: action.after, before: action.before, limit: 3 }, state.memoryNow);
    const seenTopicIds = new Set(state.recalledTopics.map(topic => topic.id));
    for (const topic of topics) if (!seenTopicIds.has(topic.id)) state.recalledTopics.push(topic);
    if (topics.some(topic => topic.taint === 'private')) state.turnTainted = true;
    const beforeIds = new Set(state.recalled.map(item => item.id));
    state.recalled = mergeRecalledHits(state.recalled, hits, state.evidence);
    const newlyAdded = state.recalled.filter(item => !beforeIds.has(item.id)).length;
    const remainingHistorySearches = Math.max(0, SEARCH_BUDGET.historySearches - state.historyQueries.size);
    const ok = hits.length > 0 || topics.length > 0;
    state.lastToolResult = ok ? 'evidence' : 'empty';
    state.feedback = {
      code: 'tool-result',
      message: JSON.stringify({ status: ok ? 'ok' : 'empty', matched: hits.length, newlyAdded, totalRecalled: state.recalled.length, archivedTopicsMatched: topics.length, remainingHistorySearches }),
    };
    state.trace('retrieval', ok ? 'ok' : 'empty', toolStarted, hits.map(item => item.id));
  } catch {
    state.historySearchFailed = true;
    state.lastToolResult = 'failed';
    state.feedback = { code: 'tool-result', message: JSON.stringify({ status: 'failed', next: '历史检索暂时不可用，请依据已有记录作答或说明无法可靠回忆。' }) };
    state.trace('retrieval', 'failed', toolStarted, [], 'retrieval');
  }
  return {};
}

function collectPublicSearchContexts(state: TurnState): {
  publicContext: string[];
  privateContext: string[];
  sensitiveSources: string[];
} {
  const publicContext = state.evidence.filter(item => !isPrivateEvidence(item)).flatMap(item => [item.title, item.text]);
  const taintedHistory = state.conversation.history.filter(turn => turn.taint === 'private').map(turn => turn.text);
  const privateContext: string[] = [
    ...state.evidence.filter(isPrivateEvidence).flatMap(item => [item.title, item.text]),
    ...state.recalled.flatMap(item => [item.question, item.reply]),
    ...(state.recentGroupTaintMode === 'strict' ? state.recentGroupContext : []),
    ...state.preferences.flatMap(item => (item.text.match(/[a-z0-9][a-z0-9_-]{2,}/giu) ?? []).filter(token => /_/u.test(token))),
    ...(state.conversation.pending
      ? state.conversation.pending.taint === 'private'
        ? [state.conversation.pending.localTask ?? '', state.conversation.pending.prompt, ...state.conversation.pending.options].filter(Boolean)
        : [state.conversation.pending.localTask ?? '', ...state.conversation.pending.options].filter(Boolean)
      : []),
    ...taintedHistory,
    ...compactionPrivateTexts(state.conversation.compaction),
    ...evidenceIndexPrivateTexts(state.conversation.recentEvidence),
    ...state.recalledTopics.flatMap(topic => [topic.topic, topic.summary, ...topic.decisions]),
    ...state.groupFileTexts,
    ...state.forwardTexts,
    ...state.privateCatalogTitles,
  ];
  const sensitiveSources = [
    ...(state.replyContext?.text ? [state.replyContext.text] : []),
    ...(state.recentGroupTaintMode !== 'strict' ? state.recentGroupContext : []),
  ];
  return { publicContext, privateContext, sensitiveSources };
}

async function runPublicSearch(state: TurnState, action: Extract<AgentToolAction, { kind: 'search' }>): Promise<{ page?: UrlReadEvidence }> {
  const repair = createRepairHelper(state);
  if (state.toolPolicy.publicWeb === 'forbidden') {
    state.lastToolResult = 'denied';
    state.publicSearchDenied = true;
    if (!repair('tool-result', '用户禁止联网，未执行公开检索。请使用本地资料、说明已有能力或澄清。')) {
      state.feedback = { code: 'tool-result', message: '用户禁止联网，未执行公开检索。请使用本地资料、说明已有能力或澄清。' };
    }
    return {};
  }
  if (!state.supplement) {
    state.supplementUnavailable = true;
    state.lastToolResult = 'failed';
    state.feedback = { code: 'tool-result', message: '公开检索尚未配置，请使用本地资料或说明限制。' };
    return {};
  }
  if (state.publicSearchProviderFailures >= 2) {
    state.lastToolResult = 'budget-exhausted';
    state.feedback = { code: 'tool-result', message: '本轮公网搜索引擎连续故障，换词重试无法恢复，不再继续调用 public_search。请直接依据已有本地资料作答，或用 reply_unknown 如实说明公网检索暂时不可用。' };
    return {};
  }
  const { publicContext, privateContext, sensitiveSources } = collectPublicSearchContexts(state);
  const plannedQuery = SafePublicQuery.planProposal(state.publicOrigin, action.query, publicContext, privateContext, sensitiveSources.length ? sensitiveSources : undefined);
  if (!plannedQuery.ok) {
    state.lastToolResult = 'denied';
    state.publicSearchDenied = true;
    const exhausted = ++state.consecutivePublicQueryDenials >= 3;
    state.feedback = {
      code: 'tool-result',
      message: exhausted
        ? '公开检索查询连续被边界拒绝，不要再搜索。请依据已有证据作答、说明未知或请用户澄清。'
        : describePublicQueryDenial(plannedQuery.reason),
    };
    return {};
  }
  const query = plannedQuery.query.value();
  const queryKey = query.toLocaleLowerCase().replace(/[\s，。！？；：、,!?]+/gu, ' ').trim();
  if (state.publicQueries.has(queryKey)) {
    state.lastToolResult = 'denied';
    state.feedback = { code: 'tool-result', message: '该公开查询已执行，不能重复同一请求。请换合法查询、使用已有资料或说明限制。' };
    return {};
  }
  state.publicQueries.add(queryKey);
  const toolStarted = performance.now();
  state.trace('supplement', 'started', toolStarted);
  const supplement = state.supplement;
  let result;
  try {
    result = await cancellable(
      () => capturePort('supplement', { question: state.publicOrigin, proposedQuery: query }, () => supplement.retrieve(state.publicOrigin, query, state.deadlineSignal, state.seenPublicCandidates, publicContext, privateContext)),
      state.deadlineSignal,
    );
  } catch (error) {
    const detail = state.classifyFailure(error);
    state.trace('supplement', detail.kind === 'cancelled' ? 'cancelled' : 'failed', toolStarted, [], detail.kind === 'cancelled' ? 'cancelled' : 'supplement', detail);
    state.failureReason = 'supplement-error';
    recordSuppressedFailure(state, error, '公开检索服务暂时不可用，请稍后重试。', '公开检索超时，请稍后重试。');
    throw error;
  }
  if (!state.toolsUsed.includes('public-search')) state.toolsUsed.push('public-search');
  state.lastToolResult = result.kind;
  const pageFailures = sanitizePageFailures(result.pageFailures);
  const searchMeta = sanitizeSearchMeta(result.searchMeta);
  const detail = result.kind === 'failed' ? sanitizeFailure(result.failure) : undefined;
  if (pageFailures || (detail?.kind === 'supplement' && detail.phase === 'page')) state.publicPageIncomplete = true;
  state.trace('supplement', result.kind === 'evidence' ? 'ok' : result.kind, toolStarted, result.kind === 'evidence' ? result.evidence.map(item => item.id) : [], result.kind === 'failed' ? 'supplement' : undefined, detail, undefined, pageFailures, searchMeta);
  if (result.kind === 'failed') {
    state.publicSearchFailed = true;
    const searchPhaseFailed = detail?.kind === 'supplement' && detail.phase === 'search';
    if (searchPhaseFailed) state.publicSearchProviderFailures++;
    const next = searchPhaseFailed
      ? '所有公网搜索引擎当前均发生服务故障（超时/不可用），更换查询词无法恢复。本轮不要再调用 public_search，请直接依据已有本地资料作答，或用 reply_unknown 如实说明检索失败。'
      : '尚未取得可用资料，不得重复相同查询。可换合法查询、使用已有资料或说明限制。';
    state.feedback = { code: 'tool-result', message: JSON.stringify({ status: 'failed', failure: detail, next }) };
    return {};
  }
  if (result.kind === 'denied') state.publicSearchDenied = true;
  if (result.kind === 'denied' || result.kind === 'empty') {
    state.feedback = {
      code: 'tool-result',
      message: result.kind === 'denied' ? '公开检索边界拒绝，未执行查询。请修正、澄清或说明限制。' : '本次未取得可用网页正文，不代表目标网站没有该内容。不要重复相同查询。',
    };
  }
  if (result.kind !== 'evidence') return {};
  state.publicSearchDenied = false;
  state.publicSearchFailed = false;
  if (!pageFailures) state.publicPageIncomplete = false;
  state.consecutivePublicQueryDenials = 0;
  const beforeIds = new Set(state.evidence.map(item => item.id));
  state.evidence = addEvidence(state, result.evidence);
  const newlyAdded = state.evidence.filter(item => !beforeIds.has(item.id)).length;
  const pages = seedSupplementPages(state, result.evidence);
  const shouldHintReadUrl = pages.length > 0 || result.evidence.some(item => item.url && item.locator !== SEARCH_EXCERPT_LOCATOR && item.text.length >= 1500);
  state.feedback = {
    code: 'tool-result',
    message: JSON.stringify({
      status: 'ok',
      matched: result.evidence.length,
      newlyAdded,
      totalEvidence: state.evidence.length,
      ...(pages.length ? { pages } : {}),
      ...(pageFailures ? { pageFailures } : {}),
      ...(shouldHintReadUrl ? { hint: '公开检索已返回网页节选，可能不包含目标页面全部章节。若所需章节、参数或数值未出现在当前节选中，请对该结果中的 url 调用 read_url（可传 find 关键词在全文定位命中偏移、传 focus 直达小节，或传 offset 分页）读取完整正文后再作答。' } : {}),
    }),
  };
  return {};
}

export async function executeToolAction(state: TurnState, action: AgentToolAction, focus?: string): Promise<{ page?: UrlReadEvidence }> {
  if (action.kind !== 'self-info' && action.kind !== 'source-list' && state.toolReserveMs > 0 && state.turnDeadlineAt - Date.now() <= state.toolReserveMs) {
    state.lastToolResult = 'budget-exhausted';
    state.feedback = {
      code: 'tool-result',
      message: '本轮剩余时间不足以继续执行新的检索或读取工具，请立即依据目前已获取的证据直接作答；如证据仍不足请如实说明缺失项。',
    };
    return {};
  }
  switch (action.kind) {
    case 'self-info': return runSelfInfo(state, action);
    case 'source-list': return runSourceList(state);
    case 'read-url': return runReadUrl(state, action, focus);
    case 'read-group-file': return runReadGroupFile(state, action);
    case 'read-forward-msg': return runReadForwardMsg(state, action);
    case 'read-recent-image': return runReadRecentImage(state, action);
    case 'local-search': return runLocalSearch(state, action);
    case 'read-local-source': return runReadLocalSource(state, action);
    case 'history-read': return runHistoryRead(state, action);
    case 'history-search': return runHistorySearch(state, action);
    case 'search': return runPublicSearch(state, action);
    case 'recent-group-context': return runRecentGroupContext(state, action);
  }
}
