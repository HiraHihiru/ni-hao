import { capturePort, captureRetrieve } from '../ops/turn-capture.ts';
import { sanitizeSearchMeta, SafePublicQuery } from '../knowledge/public-web.ts';
import { isPrivateEvidence } from '../knowledge/source-policy.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import { compactionPrivateTexts } from '../memory/compaction.ts';
import { evidenceIndexPrivateTexts } from '../memory/evidence-index.ts';
import { sanitizeFailure, sanitizePageFailures } from '../model/model-failure.ts';
import type { AgentFeedback, AgentToolAction, Evidence, ToolCallResult } from './domain.ts';
import { renderCapabilities, renderPreferences, renderPublicInfo } from './task-context.ts';
import { runReadGroupFile, runReadUrl, seedSupplementPages } from './turn-doc-tools.ts';
import { runReadForwardMsg } from './turn-forward-tools.ts';
import { runGroupChatSearch, runRecentGroupContext } from './turn-group-context.ts';
import { runHistoryRead, runHistorySearch } from './turn-history-tools.ts';
import { collectHitDocOutlines, collectNeighborLinks, runReadLocalSource } from './turn-local-source.ts';
import { runReadRecentImage } from './turn-media.ts';
import { addEvidence, cancellable, createRepairHelper, describePublicQueryDenial, normalizeAllowedWebUrl, recordSuppressedFailure } from './turn-state.ts';
import type { TurnState } from './turn-state.ts';

export interface ToolExecutionResult {
  page?: UrlReadEvidence;
  feedback?: AgentFeedback;
  lastToolResult?: TurnState['lastToolResult'];
}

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
  const emptyCatalog = !state.sourceCatalog || state.sourceCatalog.total === 0;
  if (emptyCatalog && state.localQueries.size >= 1) {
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
    localEvidence = captureRetrieve({ group: state.question.group, question: query, limit: 4, ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}) }, () => state.store.retrieve(state.question.group, query, 4, state.channelClearance, beforeIds.size > 0 ? beforeIds : undefined));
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
  const remainingLocalSearches = !emptyCatalog ? Math.max(0, SEARCH_BUDGET.localSearches - state.localQueries.size) : 0;
  const emptyCatalogHint = localEvidence.length === 0 && emptyCatalog
    ? { totalLocalSources: 0, hint: '当前群本地知识库暂无任何资料，不要再调用 local_search；如问题属公开知识且允许联网请改用 public_search，否则直接说明未知。' }
    : {};
  const seenSourceIds = new Set(state.evidence.filter(e => e.kind === 'local').map(e => e.id.split(':', 1)[0] ?? '').filter(Boolean));
  const moreCandidates = localEvidence.length >= 4 && (state.sourceCatalog?.total ?? 0) >= SEARCH_BUDGET.moreCandidatesMinSources
    ? captureRetrieve(
      { target: 'local-candidates', group: state.question.group, question: query, ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}) },
      () => state.store.retrieveCandidatePreviews(state.question.group, query, { excludeSourceIds: seenSourceIds, limit: 8, clearance: state.channelClearance }),
    )
    : [];
  for (const candidate of moreCandidates) {
    if (candidate.visibility === 'private' && !state.privateCatalogTitles.includes(candidate.title)) {
      (state.privateCatalogTitles as string[]).push(candidate.title);
    }
  }
  const hitSourceIds = [...new Set(localEvidence.map(e => e.id.split(':', 1)[0] ?? '').filter(Boolean))];
  const linkedSources = collectNeighborLinks(state, hitSourceIds, seenSourceIds);
  const allHitsComplete = localEvidence.length > 0 && state.store.areLocalEvidenceDocsComplete(state.question.group, localEvidence);
  const docOutlines = collectHitDocOutlines(state, hitSourceIds, allHitsComplete);
  const hasFollowupCandidates = moreCandidates.length > 0 || linkedSources.length > 0;
  const followupHint = '若 moreCandidates 或 linkedSources 中有匹配或替代/冲突/补充条目，请优先调 read_local_source(source=<sourceId>) 精读。';
  const completeHint = allHitsComplete
    ? {
      allHitsComplete: true,
      hint: hasFollowupCandidates ? `已返回当前命中文档完整正文，勿重复读取；${followupHint}` : '已返回命中文档完整正文，无需再调 read_local_source。',
    }
    : hasFollowupCandidates ? { hint: followupHint } : {};
  const moreCandidatesHint = moreCandidates.length > 0
    ? { moreCandidates: moreCandidates.map(({ sourceId, title, heading, snippet }) => ({ sourceId, title, heading, snippet })) }
    : {};
  const linkedSourcesHint = linkedSources.length > 0 ? { linkedSources } : {};
  state.trace('retrieval', localEvidence.length ? 'ok' : 'empty', toolStarted, localEvidence.map(item => item.id));
  state.lastToolResult = localEvidence.length ? 'evidence' : 'empty';
  state.feedback = { code: 'tool-result', message: JSON.stringify({ status: localEvidence.length ? 'ok' : 'empty', matched: localEvidence.length, newlyAdded, totalEvidence: state.evidence.length, remainingLocalSearches, consecutiveEmpty: state.consecutiveEmptyLocalSearches, ...emptyCatalogHint, ...completeHint, ...moreCandidatesHint, ...linkedSourcesHint, ...(docOutlines.length > 0 ? { docOutlines } : {}) }) };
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
    ...(state.recentGroupTaintMode === 'strict' ? [...state.recentGroupContext, ...(state.replyContext?.text ? [state.replyContext.text] : [])] : []),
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
    ...state.privateCatalogTitles, ...state.privateMapTexts,
  ];
  const sensitiveSources = [
    ...(state.recentGroupTaintMode !== 'strict' && state.replyContext?.text ? [state.replyContext.text] : []),
    ...(state.recentGroupTaintMode !== 'strict' ? state.recentGroupContext : []),
  ];
  return { publicContext, privateContext, sensitiveSources };
}

async function runPublicSearch(state: TurnState, action: Extract<AgentToolAction, { kind: 'search' }>): Promise<ToolExecutionResult> {
  const repair = createRepairHelper(state);
  if (state.toolPolicy.publicWeb === 'forbidden') {
    const lastToolResult = 'denied' as const;
    state.lastToolResult = lastToolResult;
    state.publicSearchDenied = true;
    const feedback: AgentFeedback = { code: 'tool-result', message: '用户禁止联网，未执行公开检索。请使用本地资料、说明已有能力或澄清。' };
    if (!repair(feedback.code, feedback.message)) state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  if (!state.supplement) {
    state.supplementUnavailable = true;
    const lastToolResult = 'failed' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: '公开检索尚未配置，请使用本地资料或说明限制。' };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  if (state.publicSearchProviderFailures >= 2) {
    const lastToolResult = 'budget-exhausted' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: '本轮公网搜索引擎连续故障，换词重试无法恢复，不再继续调用 public_search。请直接依据已有本地资料作答，或用 reply_unknown 如实说明公网检索暂时不可用。' };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  if (state.publicQueries.size >= SEARCH_BUDGET.publicSearches) {
    const lastToolResult = 'budget-exhausted' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: `本轮公开检索次数已达上限（${SEARCH_BUDGET.publicSearches} 次），不再执行新的 public_search。请对已发现的候选 URL 调用 read_url 精读正文，或依据已有证据作答、澄清或说明未知。` };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  const { publicContext, privateContext, sensitiveSources } = collectPublicSearchContexts(state);
  const plannedQuery = SafePublicQuery.planProposal(state.publicOrigin, action.query, publicContext, privateContext, sensitiveSources.length ? sensitiveSources : undefined);
  if (!plannedQuery.ok) {
    const lastToolResult = 'denied' as const;
    state.lastToolResult = lastToolResult;
    state.publicSearchDenied = true;
    const exhausted = ++state.consecutivePublicQueryDenials >= 3;
    const feedback: AgentFeedback = {
      code: 'tool-result',
      message: exhausted
        ? '公开检索查询连续被边界拒绝，不要再搜索。请依据已有证据作答、说明未知或请用户澄清。'
        : describePublicQueryDenial(plannedQuery.reason),
    };
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  const query = plannedQuery.query.value();
  const queryKey = query.toLocaleLowerCase().replace(/[\s，。！？；：、,!?]+/gu, ' ').trim();
  if (state.publicQueries.has(queryKey)) {
    const lastToolResult = 'denied' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: '该公开查询已执行，不能重复同一请求。请换合法查询、使用已有资料或说明限制。' };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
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
  const lastToolResult = result.kind;
  state.lastToolResult = lastToolResult;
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
    const feedback: AgentFeedback = { code: 'tool-result', message: JSON.stringify({ status: 'failed', failure: detail, next }) };
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  if (result.kind === 'denied') state.publicSearchDenied = true;
  if (result.kind === 'denied' || result.kind === 'empty') {
    const feedback: AgentFeedback = {
      code: 'tool-result',
      message: result.kind === 'denied' ? '公开检索边界拒绝，未执行查询。请修正、澄清或说明限制。' : '本次未取得可用网页正文，不代表目标网站没有该内容。不要重复相同查询。',
    };
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  if (result.kind !== 'evidence') return { lastToolResult };
  return recordPublicSearchEvidence(state, result.evidence, pageFailures);
}

function recordPublicSearchEvidence(
  state: TurnState,
  evidence: readonly Evidence[],
  pageFailures: ReturnType<typeof sanitizePageFailures>,
): ToolExecutionResult {
  state.publicSearchDenied = false;
  state.publicSearchFailed = false;
  if (!pageFailures) state.publicPageIncomplete = false;
  state.consecutivePublicQueryDenials = 0;
  for (const item of evidence) {
    const normalized = normalizeAllowedWebUrl(item.url);
    if (normalized) state.allowedSearchUrls.add(normalized);
  }
  const beforeIds = new Set(state.evidence.map(item => item.id));
  state.evidence = addEvidence(state, evidence);
  const newlyAdded = state.evidence.filter(item => !beforeIds.has(item.id)).length;
  const pages = seedSupplementPages(state, evidence);
  const remainingPublicSearches = Math.max(0, SEARCH_BUDGET.publicSearches - state.publicQueries.size);
  const remainingUrlReads = Math.max(0, SEARCH_BUDGET.urlReads - state.urlReadCount);
  const candidates = evidence.filter(item => item.url).map(item => ({ url: item.url!, title: item.title }));
  const hint = remainingPublicSearches === 0 && candidates.length > 0 && remainingUrlReads > 0
    ? `以上仅为搜索摘录（原网页未读），且本轮 public_search 预算已用完。切勿仅凭搜索摘录就放弃并回答未知——请立即从已有 candidates 挑选 1-3 个最可能含答案的 URL 并行调用 read_url(url, find=关键词) 精读正文核验（本轮还剩 ${remainingUrlReads} 次 read_url 额度）。`
    : '以上为搜索摘录（原网页未读）。若摘录已直接证明问题可直接作答；若缺细节或需核验，切勿直接回答未知或急于重复搜索，请先从 candidates 挑选 1-3 个最权威的 url 并行调用 read_url(url, find=关键词) 精读正文。';
  const feedback: AgentFeedback = {
    code: 'tool-result',
    message: JSON.stringify({
      status: 'ok',
      matched: evidence.length,
      newlyAdded,
      totalEvidence: state.evidence.length,
      remainingPublicSearches,
      ...(candidates.length ? { candidates } : {}),
      ...(pages.length ? { pages } : {}),
      ...(pageFailures ? { pageFailures } : {}),
      hint,
    }),
  };
  state.feedback = feedback;
  return { feedback, lastToolResult: 'evidence' };
}

function finishSync(state: TurnState, res: { page?: UrlReadEvidence }): ToolExecutionResult {
  return { ...(res.page ? { page: res.page } : {}), feedback: state.feedback, lastToolResult: state.lastToolResult };
}

export async function executeToolAction(state: TurnState, action: AgentToolAction, focus?: string): Promise<ToolExecutionResult> {
  if (action.kind !== 'self-info' && action.kind !== 'source-list' && state.toolReserveMs > 0 && state.turnDeadlineAt - Date.now() <= state.toolReserveMs) {
    const lastToolResult = 'budget-exhausted' as const;
    const feedback: AgentFeedback = {
      code: 'tool-result',
      message: '本轮剩余时间不足以继续执行新的检索或读取工具，请立即依据目前已获取的证据直接作答；如证据仍不足请如实说明缺失项。',
    };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  switch (action.kind) {
    case 'self-info': return finishSync(state, runSelfInfo(state, action));
    case 'source-list': return finishSync(state, runSourceList(state));
    case 'read-url': return runReadUrl(state, action, focus);
    case 'read-group-file': return runReadGroupFile(state, action);
    case 'read-forward-msg': return runReadForwardMsg(state, action);
    case 'read-recent-image': return runReadRecentImage(state, action);
    case 'local-search': return finishSync(state, runLocalSearch(state, action));
    case 'read-local-source': return finishSync(state, runReadLocalSource(state, action));
    case 'history-read': return finishSync(state, runHistoryRead(state, action));
    case 'history-search': return finishSync(state, runHistorySearch(state, action));
    case 'search': return runPublicSearch(state, action);
    case 'recent-group-context': return finishSync(state, runRecentGroupContext(state, action));
    case 'group-chat-search': return finishSync(state, runGroupChatSearch(state, action));
  }
}

const ASYNC_TOOL_KINDS = new Set<AgentToolAction['kind']>(['search', 'read-url', 'read-group-file', 'read-forward-msg', 'read-recent-image']);

function toToolCallResult(res: ToolExecutionResult): ToolCallResult {
  return {
    feedback: res.feedback ?? { code: 'tool-result', message: 'Action processed.' },
    ...(res.lastToolResult !== undefined ? { result: res.lastToolResult } : {}),
  };
}

export async function executeToolBatch(state: TurnState, actions: readonly AgentToolAction[]): Promise<void> {
  const results: Array<ToolCallResult | undefined> = Array.from({ length: actions.length });
  const asyncIndices: number[] = [];
  let searchCount = 0;
  for (let idx = 0; idx < actions.length; idx++) {
    const action = actions[idx]!;
    if (action.kind === 'search') {
      searchCount++;
      if (searchCount > 2) {
        results[idx] = {
          result: 'denied',
          feedback: {
            code: 'tool-result',
            message: '单步最多并行执行 2 条 public_search；请先查看候选结果，或改用 read_url 并行精读（最多 4 个）。',
          },
        };
        continue;
      }
    }
    if (ASYNC_TOOL_KINDS.has(action.kind)) asyncIndices.push(idx);
    else results[idx] = toToolCallResult(await executeToolAction(state, action));
  }
  if (asyncIndices.length > 0) {
    const settled = await Promise.allSettled(asyncIndices.map(idx => executeToolAction(state, actions[idx]!)));
    let firstError: unknown;
    let hasError = false;
    for (let i = 0; i < asyncIndices.length; i++) {
      const outcome = settled[i]!;
      if (outcome.status === 'fulfilled') results[asyncIndices[i]!] = toToolCallResult(outcome.value);
      else if (!hasError) { hasError = true; firstError = outcome.reason; }
    }
    if (hasError) throw firstError;
  }
  const finalResults: ToolCallResult[] = results.map(item => item ?? { feedback: { code: 'tool-result', message: 'Action processed.' } });
  state.lastToolResults = finalResults;
  state.feedback = finalResults.at(-1)?.feedback;
  state.lastToolResult = finalResults.some(r => r.result === 'evidence') ? 'evidence' : finalResults.at(-1)?.result;
}
