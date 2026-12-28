import { captureRetrieve } from '../ops/turn-capture.ts';
import { formatLocalDateTime } from '../boundary/time-bound.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import type { RecallHit } from '../memory/memory.ts';
import type { AgentToolAction, Evidence } from './domain.ts';
import type { TurnState } from './turn-state.ts';

function mergeRecalledHits(existing: readonly RecallHit[], incoming: readonly RecallHit[], evidence: readonly Evidence[]): RecallHit[] {
  const maxCount = Math.min(SEARCH_BUDGET.recalledCount, Math.max(SEARCH_BUDGET.historySearchLimit, SEARCH_BUDGET.evidenceCount - evidence.length));
  const merged = new Map(existing.map(item => [item.id, item]));
  for (const hit of incoming) {
    if (merged.has(hit.id) || merged.size < maxCount) {
      merged.set(hit.id, hit);
    }
  }
  let used = 0;
  const room = Math.min(SEARCH_BUDGET.recalledChars, Math.max(6000, SEARCH_BUDGET.evidenceChars - evidence.reduce((size, item) => size + item.text.length, 0)));
  return [...merged.values()].filter(hit => { used += hit.question.length + hit.reply.length; return used <= room; });
}

export function runHistoryRead(state: TurnState, action: Extract<AgentToolAction, { kind: 'history-read' }>): { page?: UrlReadEvidence } {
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
          confirmedTime: previous.confirmedTime ?? formatLocalDateTime(detail.confirmedAt, state.timeZone),
          questionOffset: detail.questionOffset,
          replyOffset: detail.replyOffset,
        }
      : {
          id: detail.id,
          question: detail.question.slice(0, 1000),
          reply: (detail.reply ?? '').slice(0, 2000),
          confirmedAt: detail.confirmedAt,
          confirmedTime: formatLocalDateTime(detail.confirmedAt, state.timeZone),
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

export function runHistorySearch(state: TurnState, action: Extract<AgentToolAction, { kind: 'history-search' }>): { page?: UrlReadEvidence } {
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
    const limit = action.query.trim() ? SEARCH_BUDGET.historySearchLimit : SEARCH_BUDGET.historyEmptyQueryLimit;
    const rawHits = captureRetrieve(
      { target: 'history', scope, query: action.query, ...(action.after !== undefined ? { after: action.after } : {}), ...(action.before !== undefined ? { before: action.before } : {}) },
      () => state.store.memory.search(scope, action.query, { after: action.after, before: action.before, limit, excludeIds: state.recalled.map(item => item.id) }, state.memoryNow),
    );
    const hits = rawHits.map(hit => ({ ...hit, confirmedTime: hit.confirmedTime ?? formatLocalDateTime(hit.confirmedAt, state.timeZone) }));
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
