import { asSlashCommand, parseNewTopicCommand, type SlashCommandText } from '../boundary/slash-command.ts';
import { createHash } from 'node:crypto';
import type { KnowledgeStore } from '../knowledge/store.ts';
import type { ConversationState } from '../memory/conversation.ts';
import { canonicalWebUrl, mergeRecentEvidence, type EvidenceIndexEntry } from '../memory/evidence-index.ts';
import type { UrlReadSnapshot } from '../knowledge/url-coverage.ts';
import { SEARCH_EXCERPT_LOCATOR, type ConversationReply, type Evidence, type PublicModelInfo } from './domain.ts';
import type { MemoryScope, Preference } from '../memory/memory.ts';
import { hasSafeConversationDiscussionText } from './answer-evidence.ts';

export function publicCapabilities(webAvailable: boolean): string[] {
  return ['当前群资料检索', '本人在当前群的历史对话检索', '本人在当前群的显式偏好', '公开 HTTPS 网页正文读取', ...(webAvailable ? ['公开网页搜索'] : []), '用户提供文本的改写与总结', '创作'];
}

export function renderCapabilities(webAvailable: boolean): string {
  return `我可以提供：${publicCapabilities(webAvailable).join('、')}。\n可用斜杠指令：/帮助、/偏好、/历史、/新话题、/不联网。\n未提供交互式站内搜索、登录或表单操作。`;
}

export function renderPublicInfo(info: PublicModelInfo & { capabilities?: readonly string[] }): string {
  return `当前配置的模型提供方：${info.provider}\n当前配置的模型名称：${info.configuredModel}${info.capabilities ? `\n可用能力：${info.capabilities.join('、')}。\n未提供交互式站内搜索、登录或表单操作。` : ''}`;
}

export function renderPreferences(preferences: readonly Preference[]): string {
  return preferences.length ? `你在当前群为本人保存的显式偏好：\n${preferences.map(item => `- ${item.text}`).join('\n')}` : '你在当前群尚未为本人保存显式偏好。';
}

export function conversationReplies(key: string, conversation: ConversationState): ConversationReply[] {
  return conversation.history.flatMap((item, index) => item.role !== 'assistant' ? [] : [{
    id: `reply-${createHash('sha256').update(JSON.stringify([key, index, item.text])).digest('hex').slice(0, 32)}`,
    text: item.text,
    ...(item.taint === 'private' ? { taint: 'private' as const } : {}),
  }]);
}

const normalizeQuote = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();

export function canDiscussReply(quote: string, reply: ConversationReply | undefined, text?: string): boolean {
  const normalizedQuote = normalizeQuote(quote);
  if (!reply || !normalizedQuote || !normalizeQuote(reply.text).includes(normalizedQuote)) return false;
  return text === undefined || hasSafeConversationDiscussionText(text, reply.text);
}

export function buildNextRecentEvidence(input: {
  previous?: readonly EvidenceIndexEntry[];
  evidence: readonly Evidence[];
  usedEvidenceIds: readonly string[];
  urlSnapshots: readonly UrlReadSnapshot[];
  turnTainted: boolean;
  publicWebForbidden: boolean;
  now: number;
}): EvidenceIndexEntry[] {
  const taint = input.turnTainted || input.publicWebForbidden ? ('private' as const) : undefined;
  const additions: EvidenceIndexEntry[] = [];
  for (const snapshot of input.urlSnapshots) {
    const url = canonicalWebUrl(snapshot.url);
    if (!url) continue;
    additions.push({
      kind: 'web',
      title: snapshot.title.slice(0, 160),
      url,
      readOffsets: snapshot.offsets.slice(0, 8),
      ...(snapshot.nextOffset !== undefined ? { nextOffset: snapshot.nextOffset } : {}),
      ...(snapshot.textLength !== undefined ? { textLength: snapshot.textLength } : {}),
      ...(taint ? { taint } : {}),
      recordedAt: input.now,
    });
  }
  const used = new Set(input.usedEvidenceIds);
  for (const item of input.evidence) {
    if (!used.has(item.id)) continue;
    if (item.kind === 'local') {
      additions.push({
        kind: 'local',
        title: item.title.slice(0, 160),
        ...(item.locator ? { locator: item.locator.slice(0, 160) } : {}),
        taint: 'private',
        recordedAt: input.now,
      });
    } else if (item.kind === 'web' && item.locator !== SEARCH_EXCERPT_LOCATOR) {
      const url = canonicalWebUrl(item.url);
      if (!url) continue;
      additions.push({
        kind: 'web',
        title: item.title.slice(0, 160),
        url,
        ...(item.locator ? { locator: item.locator.slice(0, 160) } : {}),
        ...(taint ? { taint } : {}),
        recordedAt: input.now,
      });
    }
  }
  return mergeRecentEvidence(input.previous, additions);
}

export function handleNewTopicIngress(
  store: KnowledgeStore,
  sessionKey: string | undefined,
  scope: MemoryScope | undefined,
  slashCommand: SlashCommandText | undefined,
  memoryNow: number,
): { handled: boolean; text?: string; activeText?: string; activeSlash?: SlashCommandText } {
  const parsed = slashCommand ? parseNewTopicCommand(slashCommand) : undefined;
  if (!parsed) return { handled: false };
  const archived = sessionKey && scope ? store.archiveAndResetConversation(sessionKey, scope, 'manual-reset', memoryNow) : false;
  if (!parsed.question) {
    return {
      handled: true,
      text: archived ? '已归档当前话题并开启新会话；历史记录仍保留，可随时通过 /历史 或提问回忆。' : '当前没有进行中的话题，可直接开始新提问。',
    };
  }
  return { handled: false, activeText: parsed.question, activeSlash: asSlashCommand(parsed.question) };
}
