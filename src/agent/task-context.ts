import { createHash } from 'node:crypto';
import type { ConversationState } from '../memory/conversation.ts';
import type { ConversationReply, PublicModelInfo } from './domain.ts';
import type { Preference } from '../memory/memory.ts';
import { requestedUrls } from '../boundary/urls.ts';
import { hasSafeConversationDiscussionText } from './answer-evidence.ts';

export { requestedUrls };

export function publicCapabilities(webAvailable: boolean): string[] {
  return ['当前群资料检索', '本人在当前群的历史对话检索', '本人在当前群的显式偏好', '公开 HTTPS 网页正文读取', ...(webAvailable ? ['公开网页搜索'] : []), '用户提供文本的改写与总结', '创作'];
}

export function renderCapabilities(webAvailable: boolean): string {
  return `我可以提供：${publicCapabilities(webAvailable).join('、')}。\n可用斜杠指令：/帮助、/偏好、/历史、/不联网。\n未提供交互式站内搜索、登录或表单操作。`;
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
