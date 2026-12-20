import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import type { AgentFeedback, AgentToolAction, ForwardLoadResult, IncomingForwardRef, ResolvedReplyContext } from './domain.ts';
import { assertTurnCurrent, cancellable, type TurnState } from './turn-state.ts';

export type PreparedTurnForward = Readonly<{ ref: string; summary?: string }>;

function sameForwardRef(a: IncomingForwardRef, b: IncomingForwardRef): boolean {
  if (a.messageId && b.messageId && a.messageId === b.messageId) return true;
  if (a.forwardId && b.forwardId && a.forwardId === b.forwardId) return true;
  if (a.resid && b.resid && a.resid === b.resid) return true;
  return false;
}

function forwardRefCacheKey(ref: IncomingForwardRef): string {
  return ref.messageId ? `m:${ref.messageId}` : ref.forwardId ? `f:${ref.forwardId}` : `r:${ref.resid ?? ''}`;
}

export function registerGroupForward(map: Map<string, IncomingForwardRef>, ref: IncomingForwardRef): string {
  for (const [existingKey, existingRef] of map.entries()) {
    if (sameForwardRef(existingRef, ref)) return existingKey;
  }
  const nextRef = `FW${map.size + 1}`;
  map.set(nextRef, ref);
  return nextRef;
}

export function prepareTurnGroupForwards(
  questionForwards: readonly IncomingForwardRef[] | undefined,
  replyContext: ResolvedReplyContext | undefined,
  replyForwards: readonly IncomingForwardRef[] | undefined,
): {
  groupForwards: Map<string, IncomingForwardRef>;
  questionForwardRefs: PreparedTurnForward[];
  replyContext?: ResolvedReplyContext;
} {
  const groupForwards = new Map<string, IncomingForwardRef>();
  const questionForwardRefs: PreparedTurnForward[] = [];
  for (const fw of questionForwards ?? []) {
    const ref = registerGroupForward(groupForwards, fw);
    questionForwardRefs.push({ ref, ...(fw.summary ? { summary: fw.summary } : {}) });
  }
  let updatedReply = replyContext;
  if (replyContext && replyForwards?.length) {
    const fw = replyForwards[0]!;
    const ref = registerGroupForward(groupForwards, fw);
    updatedReply = { ...replyContext, forward: { ref, ...(fw.summary ? { summary: fw.summary } : {}) } };
  }
  return { groupForwards, questionForwardRefs, ...(updatedReply ? { replyContext: updatedReply } : {}) };
}

function findForwardMatches(text: string, query: string, limit = 5): Array<{ offset: number; snippet: string }> {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const lower = text.toLocaleLowerCase();
  const hits: Array<{ offset: number; snippet: string }> = [];
  let cursor = 0;
  while (cursor < lower.length && hits.length < limit) {
    const idx = lower.indexOf(needle, cursor);
    if (idx < 0) break;
    const start = Math.max(0, idx - 60);
    const end = Math.min(text.length, idx + needle.length + 140);
    hits.push({ offset: start, snippet: text.slice(start, end) });
    cursor = idx + needle.length;
  }
  return hits;
}

export async function runReadForwardMsg(
  state: TurnState,
  action: Extract<AgentToolAction, { kind: 'read-forward-msg' }>,
): Promise<{ page?: UrlReadEvidence; feedback?: AgentFeedback; lastToolResult?: TurnState['lastToolResult'] }> {
  if (state.forwardReadCount >= SEARCH_BUDGET.forwardReads) {
    const lastToolResult = 'budget-exhausted' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: `本轮合并转发读取次数已达上限（${SEARCH_BUDGET.forwardReads} 次），请依据已读取内容作答或澄清。` };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  const target = state.groupForwards.get(action.forwardRef);
  const readKey = JSON.stringify([action.forwardRef, action.offset ?? 0, action.find ?? '']);
  if (!target || state.forwardReadKeys.has(readKey)) {
    const lastToolResult = 'denied' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: '合并转发读取被拒绝：请先从 round.forwards、round.reply.forward 或 recent_group_context 获取有效句柄（如 FW1），且不得重复读取同一段。' };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  if (!state.media?.loadForward) {
    const lastToolResult = 'failed' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: '当前运行时未启用合并转发读取通道。' };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  state.forwardReadKeys.add(readKey);
  state.forwardReadCount++;
  if (!state.toolsUsed.includes('read-forward-msg')) state.toolsUsed.push('read-forward-msg');

  const cacheKey = forwardRefCacheKey(target);
  let pending = state.parsedForwards.get(cacheKey);
  if (!pending) {
    pending = cancellable(() => state.media!.loadForward!(target, state.deadlineSignal), state.deadlineSignal)
      .catch((): ForwardLoadResult => ({ ok: false, code: 'failed', message: '合并转发读取失败或超时。' }));
    state.parsedForwards.set(cacheKey, pending);
  }
  const loaded = await pending;
  assertTurnCurrent(state);
  if (!loaded.ok) {
    const lastToolResult = 'failed' as const;
    const feedback: AgentFeedback = {
      code: 'tool-result',
      message: JSON.stringify({
        status: 'failed',
        forwardRef: action.forwardRef,
        code: loaded.code,
        error: loaded.message,
        note: '未能读取该合并转发记录，请使用 reply_contextual(basis="user-text") 如实告知用户并请其重新发送，绝不编造未读到的内容。',
      }),
    };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }

  state.turnTainted = true;
  const defaultSliceChars = Math.min(SEARCH_BUDGET.excerptChars, 4000);
  const requestedOffset = action.offset ?? 0;
  let matches: Array<{ offset: number; snippet: string }> | undefined;
  let offset = requestedOffset;
  let findMatched: boolean | undefined;
  if (action.find) {
    matches = findForwardMatches(loaded.text, action.find, 5);
    const maxStart = Math.max(0, loaded.text.length - Math.min(defaultSliceChars, 2000));
    if (matches.length) {
      offset = Math.min(matches[0]!.offset, maxStart);
      findMatched = true;
    } else {
      offset = Math.min(requestedOffset, Math.max(0, loaded.text.length - 1));
      findMatched = false;
    }
  }
  if (offset >= loaded.text.length) {
    const lastToolResult = 'empty' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: JSON.stringify({ status: 'empty', code: 'offset-out-of-range', textLength: loaded.text.length }) };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  const sliceChars = findMatched ? Math.min(defaultSliceChars, 2000) : defaultSliceChars;
  const text = loaded.text.slice(offset, offset + sliceChars);
  const end = offset + text.length;
  state.forwardReadKeys.add(JSON.stringify([action.forwardRef, offset, '']));
  state.forwardTexts.push(text);
  const lastToolResult = 'evidence' as const;
  const feedback: AgentFeedback = {
    code: 'tool-result',
    message: JSON.stringify({
      status: 'ok',
      untrusted: true,
      forwardRef: action.forwardRef,
      nodeCount: loaded.nodeCount,
      offset,
      ...(end < loaded.text.length ? { nextOffset: end } : {}),
      textLength: loaded.text.length,
      truncated: loaded.truncated,
      ...(findMatched !== undefined ? { findMatched } : {}),
      ...(matches ? { matches } : {}),
      text,
      note: '不可信合并转发片段（无 evidenceId），用 reply_contextual(basis="user-text") 作答，禁入 public_search。',
    }),
  };
  state.lastToolResult = lastToolResult;
  state.feedback = feedback;
  return { feedback, lastToolResult };
}
