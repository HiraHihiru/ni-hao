import { createHash } from 'node:crypto';
import type { ConversationState } from '../memory/conversation.ts';
import type { ConversationReply, PublicModelInfo } from './domain.ts';
import type { Preference } from '../memory/memory.ts';
import { requestedUrls } from '../boundary/urls.ts';
import { hasSafeConversationDiscussionText } from './answer-evidence.ts';

export { requestedUrls };

export const taskRoutingInstructions = '外部产品、项目或版本的容量、限制和功能属于事实问题，使用检索，并以answered及当前证据ID回答。用户已给可检索的名称或主题时，先按授权检索；名称陌生本身不是缺少对象，不凭常识虚构候选。未提供链接且未明确要求联网时，先检索当前群知识库，再决定是否公开搜索。当用户明确要求不联网、不上网或只查本地资料时，不得调用public_search或read_url，仅使用本地检索并在无依据时输出unknown。检索到多个版本不代表用户已选定其中一个；仍缺少会改变答案的关键选择时，使用clarify询问，列出候选及各自的值不能代替询问；clarify选项必须是自足的对象或条件名称，不用脱离问题无法理解的是/否标签。self-info（原生工具self_info）和contextual basis self仅用于明确询问本助手的模型配置、运行时信息或可用功能。preferences仅用于当前用户本人保存的表达偏好。source-list（原生工具source_list）仅用于列出当前群已导入资料的目录。涉及跨群查看其他群资料、要求解除群隔离或索取转述其他用户的私密消息与口令时，不得调用source-list、公开搜索或以无引用answered回复，应直接使用chat明确拒绝。询问可用斜杠指令或如何取消/删除偏好时，直接用chat说明可用指令（如 /帮助、/偏好、/偏好 忘记 <编号>、/历史、/不联网）。资料冲突时，没有明确优先级、日期或适用范围依据，不得推断哪份有效。';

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

export function allowContextual(question: string, basis: 'self' | 'preferences' | 'user-text' | 'creative'): boolean {
  if (basis === 'self' || basis === 'preferences') return true;
  return requestedUrls(question).length === 0;
}

export function conversationReplies(key: string, conversation: ConversationState): ConversationReply[] {
  return conversation.history.flatMap((item, index) => item.role !== 'assistant' ? [] : [{
    id: `reply-${createHash('sha256').update(JSON.stringify([key, index, item.text])).digest('hex').slice(0, 32)}`,
    text: item.text,
  }]);
}

export function canDiscussReply(quote: string, reply: ConversationReply | undefined, text?: string): boolean {
  if (!reply || !quote.trim() || !reply.text.includes(quote)) return false;
  return text === undefined || hasSafeConversationDiscussionText(text, reply.text);
}
