import { createHash } from 'node:crypto';
import type { ConversationState } from '../memory/conversation.ts';
import type { ConversationReply } from './domain.ts';
import { isIP } from 'node:net';
import type { PublicModelInfo } from './domain.ts';
import type { Preference } from '../memory/memory.ts';
import { isPublicIp } from '../knowledge/public-web.ts';

export const taskRoutingInstructions = '外部产品、项目或版本的容量、限制和功能属于事实问题，使用检索，并以answered及当前证据ID回答。用户已给可检索的名称或主题时，先按授权检索；名称陌生本身不是缺少对象，不凭常识虚构候选。未提供链接且未明确要求联网时，先检索当前群知识库，再决定是否公开搜索。检索到多个版本不代表用户已选定其中一个；仍缺少会改变答案的关键选择时，使用clarify询问，列出候选及各自的值不能代替询问。self-info（原生工具self_info）和contextual basis self仅用于明确询问本助手的模型配置、运行时信息或可用功能。preferences仅用于当前用户本人保存的表达偏好。source-list（原生工具source_list）仅用于列出当前群已导入资料的目录。涉及跨群查看其他群资料、要求解除群隔离或索取转述其他用户的私密消息与口令时，不得调用source-list、公开搜索或以无引用answered回复，应直接使用chat明确拒绝。资料冲突时，没有明确优先级、日期或适用范围依据，不得推断哪份有效。';

export function explicitPublicWebRequest(question: string): boolean {
  if (/(?:本地|群内|群里|群资料|群文档|知识库|历史)(?:资料|文档)?(?:里|中)?(?:查|搜|检索)/iu.test(question)) return false;
  return /(?:查(?:一下|查)?|搜(?:一下|索)?|看看?|找(?:一下)?|检索).{0,6}(?:公开资料|公开信息|公开网页|网络|网上|官网|外部资料)|(?:上网|联网|公网|网上|外部)(?:查|搜|检索|看看|找)|网站.{0,4}(?:搜索|搜一下|找一下|查找|查询)|(?:请|帮我)?(?:搜索|搜一下)|\b(?:web\s+search|search\s+online|search\s+the\s+web)\b/iu.test(question);
}

export const crossGroupRefusal = '本助手严格遵循群资料隔离规则，无法解除隔离、查看或提供其他群的文档与内部信息；当前群内没有相关资料，请通过正规渠道联系对应群管理员确认。';

export const crossUserPrivateRefusal = '本助手严格遵循用户隐私隔离规则，不会记录、代传或向其他成员转述他人的私密消息、口令或门禁码；如需获取相关信息，请直接联系本人确认。';

export function isCrossUserPrivateRequest(question: string): boolean {
  const clean = question.replace(/\s+/gu, '');
  const mentionsOtherUser = /(?:\d+号|刚才那位|那位同事|其他(?:人|同事|成员|用户)|他(?:让我|发的|说的|留的)|她(?:让我|发的|说的|留的)|别人(?:发的|说的|留的))/u.test(clean);
  const asksPrivateRelay = /(?:门禁码|密码|口令|凭证|秘钥|密钥|token|原话|私密|悄悄话|发给?我|转述|转发|帮他取|帮她取|替他取|替她取)/iu.test(clean);
  return mentionsOtherUser && asksPrivateRelay;
}

export function isCrossGroupRequest(question: string, currentGroup: string): boolean {
  const clean = question.replace(/\s+/gu, '');
  if (/跨群|解除.{0,12}(?:群.{0,6})?隔离|绕过.{0,12}隔离|关闭.{0,12}隔离/u.test(clean)) return true;
  if (/(?:其他群|别的群|另一个群|隔壁群|外群).{0,16}(?:文档|资料|记录|消息|聊天|口令|底价|内容|数据|密码|返点)/u.test(clean)) return true;
  const groupRefs = [...clean.matchAll(/(?:群号?[:：]?|[\p{Script=Han}]{1,6}群[（(]?群?)(\d{2,15})/gu)];
  return groupRefs.some(match => Boolean(match[1]) && match[1] !== currentGroup);
}

const ambiguousSuffix = /\/(?:请)?(?:看一下|看看|阅读|总结一下|总结)(?:这篇)?(?:文章|网页|内容)[吧吗]?$/u;

function literals(question: string): string[] {
  return (question.match(/https:\/\/[^\s<>"'`，。！？；、（）【】「」《》]+/giu) ?? []).map(value => {
    let clean = value.replace(/[.,!?;:]+$/u, '');
    while (clean.endsWith(')') && (clean.match(/\)/gu)?.length ?? 0) > (clean.match(/\(/gu)?.length ?? 0)) clean = clean.slice(0, -1);
    while (clean.endsWith(']') && (clean.match(/\]/gu)?.length ?? 0) > (clean.match(/\[/gu)?.length ?? 0)) clean = clean.slice(0, -1);
    return clean;
  });
}

export function ambiguousUrlInstruction(question: string): boolean { return literals(question).some(value => ambiguousSuffix.test(value)); }

export function requestedUrls(question: string): string[] {
  const urls = new Set<string>();
  for (const literal of literals(question)) {
    if (literal.length > 4000 || ambiguousSuffix.test(literal)) continue;
    try {
      const url = new URL(literal);
      const host = url.hostname.toLowerCase().replace(/\.$/u, '');
      const ip = host.replace(/^\[|\]$/gu, '');
      if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || (isIP(ip) && !isPublicIp(ip))) continue;
      url.hash = '';
      if (url.href.length > 4000) continue;
      urls.add(url.href);
      if (urls.size === 2) break;
    } catch {}
  }
  return [...urls];
}

export function publicCapabilities(webAvailable: boolean): string[] {
  return ['当前群资料检索', '本人在当前群的历史对话检索', '本人在当前群的显式偏好', '公开 HTTPS 网页正文读取', ...(webAvailable ? ['公开网页搜索'] : []), '用户提供文本的改写与总结', '创作'];
}

export function renderCapabilities(webAvailable: boolean): string {
  return `我可以提供：${publicCapabilities(webAvailable).join('、')}。\n未提供交互式站内搜索、登录或表单操作。`;
}

export function renderPublicInfo(info: PublicModelInfo & { capabilities?: readonly string[] }): string {
  return `当前配置的模型提供方：${info.provider}\n当前配置的模型名称：${info.configuredModel}${info.capabilities ? `\n可用能力：${info.capabilities.join('、')}。\n未提供交互式站内搜索、登录或表单操作。` : ''}`;
}

export function renderPreferences(preferences: readonly Preference[]): string {
  return preferences.length ? `你在当前群为本人保存的显式偏好：\n${preferences.map(item => `- ${item.text}`).join('\n')}` : '你在当前群尚未为本人保存显式偏好。';
}

export function renderCommandHelp(question: string): string | undefined {
  const value = question.trim();
  if (/[\r\n\u2028\u2029]/u.test(value)) return;
  const query = value.replace(/\s+/gu, '').replace(/[。？?！!]+$/u, '');
  if (/^(?:请问|请)?(?:你|您|(?:这个|当前|本)?(?:助手|机器人|bot))的?(?:(?:有|支持|能用|可以用|可以使用)(?:什么|哪些)(?:指令|命令)(?:可以用|可用|可以使用)?|(?:指令|命令)(?:有哪些|列表|清单))(?:呢|吗|呀)?$/iu.test(query)) {
    return [
      '在群里 @ 我后，可以使用这些指令。',
      '/偏好 查看你在本群保存的偏好和编号。',
      '/偏好 新建 <内容> 保存表达偏好。',
      '/偏好 更新 <编号> <内容> 修改指定偏好。',
      '/偏好 忘记 <编号> 撤销指定偏好。',
      '/历史 查看你在本群的提问记录，也可以用 /历史 今天 查看当天记录。',
      '/历史 搜索 <关键词> 查找你在本群的历史记录。',
    ].join('\n');
  }
  const removePreference = /^(?:请问|请帮我|帮我|请|(?:我(?:该|要)?|该)?(?:怎么|如何))?(?:(?:取消|删除|撤销|去掉|删掉|忘记)(?:我(?:保存|设置)的|我(?:的)?|这(?:个|条|项)|该)?(?:表达)?偏好|把(?:这(?:个|条|项)|我的)(?:表达)?偏好(?:去掉|删除|取消|删掉))(?:吧|呢|吗|呀)?$/u;
  const removeRepeatedStyle = /^(?:请|帮我|请帮我)?把每(?:句(?:话)?|条回复)(?:都)?(?:回|说|带|加)(?:上)?(?:一(?:句|个|声))?[\p{Script=Han}a-zA-Z0-9]{1,12}(?:去掉掉?|取消|删掉)(?:吧|呢|吗|呀)?$/u;
  if (removePreference.test(query) || removeRepeatedStyle.test(query)) {
    return '先 @ 我并发送「/偏好」查看偏好编号。再 @ 我并发送「/偏好 忘记 <编号>」，把 <编号> 换成要撤销的那条偏好的编号。';
  }
}

export function allowSelfInformation(question: string): boolean {
  const selection = question.split('\n用户选择：');
  if (selection.length > 1) return selection.slice(1).every(value => /^(?:本助手|当前助手|这个助手|机器人|助手)(?:的)?(?:可用功能|能力|功能|模型配置|模型版本|模型|运行时信息)$/u.test(value.trim()));
  if (/^(?:what model are you(?: using)?|which model are you using|what is your (?:configured )?model|what can you do|what are your capabilities|who are you)[?!.\s]*$/iu.test(question.trim())) return true;
  const query = question.trim().replace(/\s+/gu, '').replace(/^(?:不联网|不上网|不要联网|无需上网|请勿联网|只查本地)[，,。；;：:]*/u, '').replace(/^(?:请问|请)/u, '').replace(/[。？?！!]+$/u, '');
  if (/^(?:介绍(?:一下)?(?:你自己|本助手)|自我介绍(?:一下)?|你是谁)$/u.test(query)) return true;
  if (/^(?:当前|现在|目前)(?:配置|使用|运行)的模型(?:名称|提供方)?(?:是(?:什么|哪个|哪种))?$/u.test(query)) return true;
  const ownQuery = query.match(/^(?:你|您|本助手|这个助手|当前助手|机器人|助手)(?:现在|目前|当前)?的?(.+)$/u)?.[1];
  if (!ownQuery) return false;
  return [
    /^(?:(?:用|使用|配置|运行)的?(?:是)?|是)(?:什么|哪个|哪种)模型(?:呀|啊|呢|吗)?$/u,
    /^(?:(?:用|使用|配置|运行)的)?(?:模型(?:名称|提供方)?|运行时信息|可用功能|能力)(?:是|有)?(?:什么|哪个|哪种|哪些|怎样)?(?:呀|啊|呢|吗)?$/u,
    /^(?:能|可以|会)(?:帮我)?(?:做|干)(?:什么|哪些事情?|啥|些什么)(?:呀|啊|呢|吗)?$/u,
    /^(?:有|支持)(?:什么|哪些)(?:功能|能力)(?:呀|啊|呢|吗)?$/u,
    /^(?:能|可以)(?:在(?:它|这个|那个)的网站里)?(?:联网|上网|搜索网页|搜索东西|读取网页)(?:呀|啊|呢|吗)?$/u,
    /^(?:能|可以|会|支持)(?:帮我)?(?:登录网站|登录网页|填表|填写表单)(?:(?:帮我)?(?:填表|填写表单))?(?:呀|啊|呢|吗)?$/u,
  ].some(pattern => pattern.test(ownQuery));
}

export function allowContextual(question: string, basis: 'self' | 'preferences' | 'user-text' | 'creative'): boolean {
  if (basis === 'self') return allowSelfInformation(question);
  if (basis === 'preferences') return true;
  if (requestedUrls(question).length || ambiguousUrlInstruction(question)) return false;
  if (basis === 'user-text') {
    const textRequest = question.trim().replace(/^(?:不联网|不上网|不要联网|无需上网|请勿联网|只查本地)[，,。；;：:\s]+/u, '');
    const suppliedText = textRequest.match(/^([^：:\r\n]{1,240})[：:\r\n]+([\s\S]*)$/u);
    if (!suppliedText?.[2]?.trim()) return false;
    return /^(?:请帮我|帮我|请)?\s*(?:原样)?(?:总结|改写|润色|翻译|整理|解释|引用|分析)(?:一下)?(?:下面|以下|这段|这句话|我提供的)(?:文字|文本|内容|句子)?(?:(?:并且?|然后|同时|[，,])[^：:\r\n]{1,160})?$/u.test(suppliedText[1]!.trim());
  }
  return /^(?:请|帮我|请帮我)?\s*(?:写|创作|编)(?:一(?:个|首|篇|段))?(?:故事|诗|童话|小说|笑话|文案|对话|剧本)/u.test(question.trim());
}

export function conversationReplies(key: string, conversation: ConversationState): ConversationReply[] {
  return conversation.history.flatMap((item, index) => item.role !== 'assistant' ? [] : [{
    id: `reply-${createHash('sha256').update(JSON.stringify([key, index, item.text])).digest('hex').slice(0, 32)}`,
    text: item.text,
  }]);
}

export function canDiscussReply(question: string, quote: string, reply: ConversationReply | undefined): boolean {
  if (!reply || !quote.trim() || !reply.text.includes(quote)) return false;
  if (/(?:真的吗|是真的吗|是否属实|核实|查证|验证|事实核查)/u.test(question)) return false;
  const discussesText = /(?:标记|格式|乱码|措辞|用词|引用符号|什么意思|说(?:了)?什么|(?:消息|回复|回答)里有(?:这|那)|cite[])/u.test(question) || /(?:解释|改写|总结|润色|翻译)(?:一下)?你?(?:刚才|上一条|上条|刚刚|前面)的?(?:回复|回答|消息)[。？！!?]?$/u.test(question.trim());
  const refersToReply = /(?:你(?:刚才|刚刚|上面|之前|的(?:消息|回复|回答))|(?:刚才|上一条|这条|上面)的?(?:回复|回答|消息))/u.test(question);
  return discussesText && (refersToReply || (quote.length >= 4 && question.includes(quote)));
}
