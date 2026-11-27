import { z } from 'zod';
import type { SessionMemory } from './memory.ts';
import { parseMemoryCommand } from './memory.ts';
import { asSlashCommand } from '../boundary/slash-command.ts';

export const historyBrowserSchema = z.object({
  revision: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative(),
  after: z.number().int().nonnegative(), before: z.number().int().nonnegative(),
  ids: z.array(z.string().min(1).max(80)).max(200), cursor: z.string().max(200).optional(),
  detail: z.object({ id: z.string().max(80), offset: z.number().int().nonnegative() }).strict().optional(),
  last: z.enum(['list', 'detail']), kind: z.enum(['list', 'search']),
}).strict();
export type HistoryBrowser = z.infer<typeof historyBrowserSchema>;
type HistoryIntent = { kind: 'list'; after: number; before: number } | { kind: 'continue' | 'continue-list' } | { kind: 'read'; index: number } | { kind: 'search'; query: string };
const DAY = 86400000;
const format = (time: number) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(time);
const clean = (text: string) => text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/gu, '');
const stateLabel = (state: string) => ({ processing: '处理中', sending: '正在发送', failed: '处理或发送失败', uncertain: '送达不确定', 'confirmed-answer': '回答已确认送达', 'confirmed-notice': '通知已确认送达' })[state] ?? '未知';

export function parseHistoryIntent(text: string, now: number, _active: boolean): HistoryIntent | undefined {
  const slash = asSlashCommand(text);
  if (!slash || parseMemoryCommand(slash)) return;
  const value = slash.replace(/[。！!？?]+$/u, '');
  // boundary-ok(explicit-command): explicit /历史 展开 slash command | owner: qqbot
  const read = value.match(/^\/历史\s+展开(?:\s*第?\s*)?([0-9]+)\s*(?:个|条)?$/u);
  if (read) return { kind: 'read', index: Number(read[1]) };
  // boundary-ok(explicit-command): explicit /历史 继续列表 slash command | owner: qqbot
  if (/^\/历史\s+继续列表$/u.test(value)) return { kind: 'continue-list' };
  // boundary-ok(explicit-command): explicit /历史 继续 slash command | owner: qqbot
  if (/^\/历史\s+(?:继续|继续展开)$/u.test(value)) return { kind: 'continue' };
  // boundary-ok(explicit-command): explicit /历史 搜索 slash command | owner: qqbot
  const search = value.match(/^\/历史\s+搜索\s+(.+)$/u);
  if (search) return { kind: 'search', query: search[1]!.slice(0, 500) };
  // boundary-ok(explicit-command): explicit /历史 date slash command | owner: qqbot
  if (!/^\/历史(?:\s+(?:今天|昨天|20[0-9]{2}-[0-9]{2}-[0-9]{2}))?(?:下午|上午)?$/u.test(value)) return;
  const localDay = Math.floor((now + 8 * 3600000) / DAY) * DAY - 8 * 3600000;
  const date = value.match(/\b(20[0-9]{2}-[0-9]{2}-[0-9]{2})\b/u)?.[1];
  let start = date ? Date.parse(date + 'T00:00:00+08:00') : localDay - (value.includes('昨天') ? DAY : 0);
  if (!Number.isFinite(start) || start < 0 || (date && new Date(start + 8 * 3600000).toISOString().slice(0, 10) !== date)) return;
  const afternoon = value.includes('下午'), morning = value.includes('上午');
  const end = start + (afternoon ? 18 : morning ? 12 : 24) * 3600000;
  if (afternoon) start += 12 * 3600000;
  return { kind: 'list', after: start, before: end };
}

export interface HistoryReader {
  list: (options: Parameters<SessionMemory['listHistory']>[1]) => ReturnType<SessionMemory['listHistory']>;
  read: (options: Parameters<SessionMemory['readHistory']>[1]) => ReturnType<SessionMemory['readHistory']>;
  search: (query: string) => ReturnType<SessionMemory['search']>;
}
export interface HistoryReply { text: string; browser?: HistoryBrowser }

export function routeHistory(text: string, current: HistoryBrowser | undefined, reader: HistoryReader, revision: number, operation: string, now: number): HistoryReply | undefined {
  const intent = parseHistoryIntent(text, now, !!current);
  if (!intent) return;
  const valid = current && current.expiresAt > now && current.revision === revision;
  const missing = { text: '历史浏览已失效或尚未开始，请用“/历史 今天”重新列出。' };
  const detail = (id: string, offset: number, browser: HistoryBrowser): HistoryReply => {
    const result = reader.read({ id, offset });
    if (result.kind !== 'detail') return { text: '该记录已删除、过期或不属于本人，请重新列出历史。' };
    const next = { ...browser, last: 'detail' as const, detail: result.nextOffset === undefined ? undefined : { id, offset: result.nextOffset } };
    return { text: `历史详情 · ${format(result.askedAt)}${result.timeSource === 'legacy-confirmed' ? '（旧记录按回复确认时间定位）' : ''}\n${clean(result.question)}${result.reply ? '\n' + clean(result.reply) : '\n没有可读取的确认回复。'}\n状态：${stateLabel(result.state)}\n记录 ID：${result.id}${result.hasMore ? '\n内容未完，可发送“/历史 继续展开”。' : '\n本条已展示完，可发送“/历史 继续列表”。'}`, browser: next };
  };
  if (intent.kind === 'read') {
    if (!valid) return missing;
    const id = current.ids[intent.index - 1];
    return id ? detail(id, 0, current) : { text: '该编号不在本次已显示的历史中。', browser: current };
  }
  if (intent.kind === 'continue' && valid && current.last === 'detail' && current.detail) return detail(current.detail.id, current.detail.offset, current);
  if (intent.kind === 'search') {
    const hits = reader.search(intent.query);
    return { text: `本次相关性搜索返回 ${hits.length} 条命中，不代表全部历史。\n${hits.map((hit, index) => `[${index + 1}] ${format(hit.confirmedAt)} ${clean(hit.question).slice(0, 250)}`).join('\n')}${hits.length ? '\n可发送“/历史 展开 1”查看详情。' : ''}`, browser: { kind: 'search', last: 'list', revision, expiresAt: now + 600000, after: 0, before: now + 1, ids: hits.map(hit => hit.id) } };
  }
  if (intent.kind !== 'list' && !valid) return missing;
  if (intent.kind !== 'list' && !current!.cursor) return { text: current!.kind === 'search' ? '主题搜索只显示有限命中。可换关键词，或用“/历史 今天”浏览时间线。' : '本次范围内的已保留记录已列完。', browser: current };
  const options = intent.kind === 'list' ? { after: intent.after, before: intent.before, excludeOperation: operation } : { after: current!.after, before: current!.before, cursor: current!.cursor };
  const page = reader.list(options);
  if (page.kind !== 'page') return missing;
  const ids = intent.kind === 'list' ? [] : current!.ids;
  const browser: HistoryBrowser = { kind: 'list', last: 'list', revision: page.historyRevision, expiresAt: intent.kind === 'list' ? now + 600000 : current!.expiresAt, after: page.range.after, before: page.range.before, ids: [...ids, ...page.items.map(item => item.id)].slice(0, 200), ...(page.nextCursor ? { cursor: page.nextCursor } : {}) };
  const items = page.items.map(item => `[${item.index}] ${format(item.askedAt)}${item.timeSource === 'legacy-confirmed' ? '（确认时间）' : ''} ${clean(item.question).slice(0, 250)} · ${stateLabel(item.state)}`);
  return { text: `历史时间线（Asia/Shanghai）\n${format(page.range.after)} 至 ${format(page.range.before)}（不含结束时刻）\n在已保留范围找到 ${page.totalMatched} 个问题，已显示 ${page.displayed} 个。\n${items.join('\n')}${page.hasMore ? '\n还有记录，可发送“/历史 继续”。' : '\n本范围内的已保留记录已列完。'}${items.length ? '\n可发送“/历史 展开 3”查看已显示的编号。' : ''}\n只包含本人在本群 @ bot 的已保留记录。`, browser };
}
