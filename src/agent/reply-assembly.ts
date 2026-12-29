import { formatReplyText } from './reply-text.ts';
import { hasValidAnswerEvidence } from './answer-evidence.ts';
import { SEARCH_EXCERPT_LOCATOR } from './domain.ts';
import { canonicalMatchWebUrl } from './evidence-merge.ts';
import type { Evidence, ReplyFormat } from './domain.ts';
import type { RecallHit } from '../memory/memory.ts';

export type ModelAuthoredBody = string & { readonly __modelBody: unique symbol };

export function formatModelBody(text: string, format?: ReplyFormat): ModelAuthoredBody {
  return formatReplyText(text, format) as ModelAuthoredBody;
}

export function renderAnswer(body: ModelAuthoredBody, ids: readonly string[], evidence: readonly Evidence[]): string {
  const sources = new Map(evidence.map(item => [item.id, item]));
  const used = [...new Set(ids)];
  if (!hasValidAnswerEvidence(body, used, evidence)) return '无法核实回答的来源，暂时不能给出可靠答案。';
  const grouped = new Map<string, { source: Evidence; locators: Set<string> }>();
  for (const id of used) {
    const source = sources.get(id)!;
    const key = source.kind === 'web' && source.url ? `url:${canonicalMatchWebUrl(source.url) ?? source.url.split('#', 1)[0]}` : `id:${id}`;
    const entry = grouped.get(key) ?? { source, locators: new Set<string>() };
    if (source.locator !== SEARCH_EXCERPT_LOCATOR && entry.source.locator === SEARCH_EXCERPT_LOCATOR) {
      entry.source = source;
    }
    entry.locators.add(source.locator);
    grouped.set(key, entry);
  }
  const entries = [...grouped.values()].map(({ source, locators }) => {
    if (locators.size > 1 && locators.has(SEARCH_EXCERPT_LOCATOR)) {
      locators.delete(SEARCH_EXCERPT_LOCATOR);
    }
    const isExcerptOnly = locators.size === 1 && locators.has(SEARCH_EXCERPT_LOCATOR);
    return { source, locators, isExcerptOnly };
  });
  const ordered = [
    ...entries.filter(entry => !entry.isExcerptOnly),
    ...entries.filter(entry => entry.isExcerptOnly),
  ];
  const label = (value: string) => value.replace(/https?:\/\/\S+/gi, '(链接已省略)').replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s|]*/g, '(本地路径已省略)').replace(/[|\r\n\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 200);
  const displayLocator = (loc: string) => label(loc === SEARCH_EXCERPT_LOCATOR ? '搜索摘要' : loc);
  const references = ordered.map(({ source, locators }, index) => {
    const originPart = source.origin ? ` | ${label(source.origin)}` : '';
    return `[${index + 1}] ${label(source.title)}${originPart} | ${[...locators].map(displayLocator).join('、')}${source.url ? ` | ${source.url}` : ''}`;
  });
  const allExcerptOnly = ordered.length > 0 && ordered.every(entry => entry.isExcerptOnly);
  const footerTitle = allExcerptOnly ? '来源（以下仅依据搜索摘要整理）' : '来源';
  const content = body.trim();
  const footer = `\n\n${footerTitle}\n${references.join('\n')}`;
  return content.endsWith(footer) ? content : content + footer;
}

export function renderClarify(body: ModelAuthoredBody, options: readonly string[]): string {
  return options.length > 0
    ? `${body}\n${options.map((option, index) => `${index + 1}. ${option}`).join('\n')}`
    : body;
}

export function renderRecalled(body: ModelAuthoredBody, selected: readonly RecallHit[]): string {
  return `${body.trim()}\n\n历史记录\n${selected.map((item, index) => `[${index + 1}] ${item.confirmedTime ?? new Date(item.confirmedAt).toISOString()} | 用户消息 ${item.messageId} | 已确认回复 ${item.replyMessageId} | 摘录位置 ${item.questionOffset}/${item.replyOffset}`).join('\n')}`;
}
