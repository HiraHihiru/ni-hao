import { isIP } from 'node:net';
import type { PublicModelInfo } from './domain.ts';
import type { Preference } from './memory.ts';
import { isPublicIp } from './public-web.ts';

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

export function renderPublicInfo(info: PublicModelInfo & { capabilities?: readonly string[] }): string {
  return `当前配置的模型提供方：${info.provider}\n当前配置的模型名称：${info.configuredModel}${info.capabilities ? `\n可用能力：${info.capabilities.join('、')}` : ''}`;
}

export function renderPreferences(preferences: readonly Preference[]): string {
  return preferences.length ? `你在当前群为本人保存的显式偏好：\n${preferences.map(item => `- ${item.text}`).join('\n')}` : '你在当前群尚未为本人保存显式偏好。';
}

export function allowContextual(question: string, basis: 'self' | 'preferences' | 'user-text' | 'creative'): boolean {
  if (basis === 'self' || basis === 'preferences') return true;
  if (requestedUrls(question).length || ambiguousUrlInstruction(question)) return false;
  if (basis === 'user-text') return /(?:总结|改写|润色|翻译|整理|解释)(?:一下)?(?:下面|以下|这段|这句话|我提供的)(?:文字|文本|内容|句子)?[：:\s]/u.test(question) && /[：:\n]\s*\S/u.test(question);
  return /^(?:请|帮我|请帮我)?\s*(?:写|创作|编)(?:一(?:个|首|篇|段))?(?:故事|诗|童话|小说|笑话|文案|对话|剧本)/u.test(question.trim());
}
