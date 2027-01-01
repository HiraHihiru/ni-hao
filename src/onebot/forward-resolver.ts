import type { ForwardLoadResult, IncomingForwardRef } from '../agent/domain.ts';
import { sanitizeGroupDisplayName } from '../boundary/display-name.ts';
import type { OneBotActionResult } from './onebot-client.ts';

export const FORWARD_REPLY_PREVIEW_CHARS = 4500;
export const FORWARD_MAX_CHARS = 32_000;

const MAX_FORWARD_DEPTH = 3;
const MAX_FORWARD_CALLS = 6;
const FORWARD_CALL_TIMEOUT_MS = 5_000;
const FORWARD_TOTAL_TIMEOUT_MS = 12_000;
const FILE_TYPES = new Set(['file', 'onlinefile', 'flashtransfer']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanToken(value: unknown, maxLen: number): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/[\r\n\x00-\x1f\x7f]/gu, ' ').trim();
  return trimmed && trimmed.length <= maxLen ? trimmed : trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function safeId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 512 && !/[\s\x00-\x1f\x7f]/u.test(trimmed) ? trimmed : undefined;
}

function parseJsonCard(raw: unknown): Record<string, unknown> | undefined {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || raw.length > 64_000) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseForwardSegment(segment: unknown, messageId?: string): IncomingForwardRef | undefined {
  if (!isRecord(segment) || !isRecord(segment.data)) return undefined;
  const data = segment.data;
  if (segment.type === 'forward') {
    const forwardId = safeId(data.id);
    if (!forwardId && !messageId) return undefined;
    const summary = cleanToken(data.summary ?? data.prompt, 80);
    return {
      ...(messageId ? { messageId } : {}),
      ...(forwardId ? { forwardId } : {}),
      ...(summary ? { summary } : {}),
    };
  }
  if (segment.type === 'node') {
    const forwardId = safeId(data.id);
    if (!forwardId && !messageId) return undefined;
    return {
      ...(messageId ? { messageId } : {}),
      ...(forwardId ? { forwardId } : {}),
    };
  }
  if (segment.type === 'json') {
    const card = parseJsonCard(data.data);
    if (!card || card.app !== 'com.tencent.multimsg') return undefined;
    const meta = isRecord(card.meta) ? card.meta : undefined;
    const detail = meta && isRecord(meta.detail) ? meta.detail : undefined;
    const resid = safeId(detail?.resid);
    if (!resid && !messageId) return undefined;
    const summary = cleanToken(card.prompt ?? detail?.source, 80);
    return {
      ...(messageId ? { messageId } : {}),
      ...(resid ? { resid } : {}),
      ...(summary ? { summary } : {}),
    };
  }
  return undefined;
}

interface WalkState {
  readonly client: { getForwardMsg(id: string, timeoutMs?: number): Promise<OneBotActionResult> };
  readonly signal?: AbortSignal;
  readonly now: () => number;
  readonly deadline: number;
  readonly seen: Set<string>;
  readonly warnings: string[];
  calls: number;
  nodeCount: number;
  remaining: number;
  truncated: boolean;
}

function appendText(state: WalkState, chunk: string): string {
  if (!chunk || state.remaining <= 0) {
    if (chunk) state.truncated = true;
    return '';
  }
  if (chunk.length > state.remaining) {
    state.truncated = true;
    const slice = chunk.slice(0, state.remaining);
    state.remaining = 0;
    return slice;
  }
  state.remaining -= chunk.length;
  return chunk;
}

function extractNodeList(data: unknown): unknown[] | undefined {
  if (!isRecord(data)) return undefined;
  if (Array.isArray(data.messages)) return data.messages;
  if (Array.isArray(data.message)) return data.message;
  return undefined;
}

type FetchForwardOutcome = {
  nodes?: unknown[];
  seenKey?: string;
  code?: 'timeout' | 'unavailable' | 'empty' | 'failed' | 'duplicate' | 'cap-exceeded';
};

async function fetchForwardNodesRaw(
  state: WalkState,
  candidateIds: readonly (string | undefined)[],
): Promise<FetchForwardOutcome> {
  const uniqueIds = [...new Set(candidateIds.filter((id): id is string => Boolean(id)))];
  if (!uniqueIds.length) return { code: 'failed' };
  let lastCode: 'timeout' | 'unavailable' | 'empty' | 'failed' = 'failed';
  for (const id of uniqueIds) {
    const seenKey = `fw:${id}`;
    if (state.seen.has(seenKey)) return { code: 'duplicate' };
    const leftMs = state.deadline - state.now();
    if (state.signal?.aborted || leftMs <= 0) return { code: 'timeout' };
    if (state.calls >= MAX_FORWARD_CALLS) return { code: 'cap-exceeded' };
    state.calls++;
    let res: OneBotActionResult;
    try {
      res = await state.client.getForwardMsg(id, Math.min(FORWARD_CALL_TIMEOUT_MS, leftMs));
    } catch {
      lastCode = 'failed';
      continue;
    }
    if (!res.ok) {
      lastCode = res.reason === 'timeout' ? 'timeout' : res.reason === 'unavailable' ? 'unavailable' : 'failed';
      continue;
    }
    const list = extractNodeList(res.data);
    if (!list || list.length === 0) {
      lastCode = 'empty';
      continue;
    }
    return { nodes: list, seenKey };
  }
  return { code: lastCode };
}

function applyFetchOutcome(
  state: WalkState,
  outcome: FetchForwardOutcome,
): { nodes?: unknown[]; code?: 'timeout' | 'unavailable' | 'empty' | 'failed' } {
  if (outcome.code === 'duplicate') {
    state.warnings.push('检测到重复合并转发节点，已跳过。');
    return { nodes: [] };
  }
  if (outcome.code === 'cap-exceeded') {
    state.truncated = true;
    state.warnings.push('嵌套转发调用次数已达上限，剩余内容未展开。');
    return { code: 'failed' };
  }
  if (outcome.nodes && outcome.seenKey) {
    if (state.seen.has(outcome.seenKey)) {
      state.warnings.push('检测到重复合并转发节点，已跳过。');
      return { nodes: [] };
    }
    state.seen.add(outcome.seenKey);
    return { nodes: outcome.nodes };
  }
  return { code: outcome.code };
}

function extractNodePayload(rawNode: Record<string, unknown>): unknown {
  const node = rawNode.type === 'node' && isRecord(rawNode.data) ? rawNode.data : rawNode;
  return Array.isArray(node.message) ? node.message
    : Array.isArray(node.content) ? node.content
      : node.message ?? node.content;
}

function prefetchSiblingForwards(state: WalkState, list: readonly unknown[]): Map<unknown, Promise<FetchForwardOutcome>> {
  const prefetched = new Map<unknown, Promise<FetchForwardOutcome>>();
  const batchClaimed = new Set<string>();
  for (const rawNode of list) {
    if (!isRecord(rawNode)) continue;
    const payload = extractNodePayload(rawNode);
    if (!Array.isArray(payload)) continue;
    for (const seg of payload) {
      if (!isRecord(seg)) continue;
      const type = String(seg.type ?? '');
      const data = isRecord(seg.data) ? seg.data : {};
      const nested = parseForwardSegment(seg);
      if (!nested || (type === 'forward' && Array.isArray(data.content) && data.content.length > 0)) continue;
      const uniqueIds = [...new Set([nested.forwardId, nested.resid, nested.messageId].filter((id): id is string => Boolean(id)))];
      if (!uniqueIds.length) continue;
      if (uniqueIds.some(id => state.seen.has(`fw:${id}`) || batchClaimed.has(`fw:${id}`))) continue;
      for (const id of uniqueIds) batchClaimed.add(`fw:${id}`);
      prefetched.set(seg, fetchForwardNodesRaw(state, uniqueIds));
    }
  }
  return prefetched;
}

async function renderSegment(
  state: WalkState,
  segment: unknown,
  depth: number,
  prefetched?: ReadonlyMap<unknown, Promise<FetchForwardOutcome>>,
): Promise<string> {
  if (!isRecord(segment)) return '';
  const type = String(segment.type ?? '');
  const data = isRecord(segment.data) ? segment.data : {};
  if (type === 'text') return appendText(state, String(data.text ?? ''));
  if (type === 'markdown' && typeof data.content === 'string') return appendText(state, data.content);
  if (type === 'at') {
    if (data.qq === 'all') return appendText(state, '@全体成员');
    const name = sanitizeGroupDisplayName(typeof data.name === 'string' ? data.name : undefined);
    return appendText(state, name ? `@${name}` : '[@成员]');
  }
  if (type === 'image') return appendText(state, '[图片]');
  if (FILE_TYPES.has(type)) {
    const fileName = cleanToken(data.file_name ?? data.name ?? data.file, 80);
    return appendText(state, fileName ? `[文件: ${fileName}]` : '[文件]');
  }
  if (type === 'record') return appendText(state, '[语音]');
  if (type === 'video') return appendText(state, '[视频]');
  if (type === 'face') return appendText(state, '[表情]');
  if (type === 'reply') return appendText(state, '[转发内引用未追溯]');
  const nested = parseForwardSegment(segment);
  if (nested || type === 'forward' || type === 'node') {
    if (depth >= MAX_FORWARD_DEPTH) {
      state.truncated = true;
      return appendText(state, `[嵌套超过 ${MAX_FORWARD_DEPTH} 层，未继续展开]`);
    }
    if (type === 'forward' && Array.isArray(data.content) && data.content.length > 0) {
      return renderNodeList(state, data.content, depth + 1);
    }
    if (!nested) return appendText(state, '[嵌套转发缺少标识，未展开]');
    const raw = prefetched?.has(segment)
      ? await prefetched.get(segment)!
      : await fetchForwardNodesRaw(state, [nested.forwardId, nested.resid, nested.messageId]);
    const fetched = applyFetchOutcome(state, raw);
    if (!fetched.nodes?.length) return appendText(state, '[嵌套转发读取失败或为空]');
    return renderNodeList(state, fetched.nodes, depth + 1);
  }
  return appendText(state, '[卡片/未读取消息段]');
}

async function renderNodeList(state: WalkState, list: readonly unknown[], depth: number): Promise<string> {
  const prefetched = depth < MAX_FORWARD_DEPTH && state.remaining > 0 && !state.signal?.aborted && state.now() < state.deadline
    ? prefetchSiblingForwards(state, list)
    : undefined;
  const lines: string[] = [];
  for (const rawNode of list) {
    if (state.remaining <= 0 || state.signal?.aborted || state.now() >= state.deadline) {
      state.truncated = true;
      break;
    }
    if (!isRecord(rawNode)) continue;
    const node = rawNode.type === 'node' && isRecord(rawNode.data) ? rawNode.data : rawNode;
    const senderObj = isRecord(node.sender) ? node.sender : undefined;
    const senderName = sanitizeGroupDisplayName(
      typeof senderObj?.card === 'string' && senderObj.card.trim() ? senderObj.card
        : typeof senderObj?.nickname === 'string' ? senderObj.nickname
          : typeof node.nickname === 'string' ? node.nickname
            : typeof node.name === 'string' ? node.name : undefined,
    ) ?? '群友';
    state.nodeCount++;
    const prefix = appendText(state, `${lines.length ? '\n' : ''}[${senderName}]: `);
    if (!prefix) break;
    const payload = extractNodePayload(rawNode);
    let body = '';
    if (Array.isArray(payload)) {
      for (const seg of payload) {
        if (state.remaining <= 0) break;
        body += await renderSegment(state, seg, depth, prefetched);
      }
    } else if (typeof payload === 'string') {
      body = appendText(state, payload);
    } else {
      body = appendText(state, '[未读取节点内容]');
    }
    lines.push(`${prefix}${body}`);
  }
  return lines.join('');
}

export async function resolveForwardMessage(options: {
  client: { getForwardMsg(id: string, timeoutMs?: number): Promise<OneBotActionResult> };
  ref: IncomingForwardRef;
  signal?: AbortSignal;
  maxChars?: number;
  now?: () => number;
}): Promise<ForwardLoadResult> {
  const now = options.now ?? Date.now;
  const maxChars = options.maxChars ?? FORWARD_MAX_CHARS;
  const state: WalkState = {
    client: options.client,
    signal: options.signal,
    now,
    deadline: now() + FORWARD_TOTAL_TIMEOUT_MS,
    seen: new Set<string>(),
    warnings: [],
    calls: 0,
    nodeCount: 0,
    remaining: maxChars,
    truncated: false,
  };
  const root = applyFetchOutcome(state, await fetchForwardNodesRaw(state, [options.ref.messageId, options.ref.forwardId, options.ref.resid]));
  if (!root.nodes) {
    const code = root.code ?? 'failed';
    const message = code === 'timeout' ? '合并转发读取超时，请稍后重试或粘贴关键内容。'
      : code === 'unavailable' ? 'OneBot 连接当前不可用，无法读取合并转发内容。'
        : code === 'empty' ? '合并转发内容为空或已过期，未能读取到聊天节点。'
          : '合并转发读取失败，无法获取其中的聊天内容。';
    return { ok: false, code, message };
  }
  const text = (await renderNodeList(state, root.nodes, 1)).trim();
  if (!text) {
    return { ok: false, code: 'empty', message: '合并转发内容为空，未包含可读取文本。' };
  }
  return {
    ok: true,
    text,
    nodeCount: state.nodeCount,
    truncated: state.truncated,
    ...(state.warnings.length ? { warnings: state.warnings } : {}),
  };
}
