import { isIP } from 'node:net';
import { isPublicIp } from '../knowledge/public-web.ts';

function literalUrls(question: string): string[] {
  return (question.match(/https:\/\/[^\s<>"'`，。！？；、（）【】「」《》]+/giu) ?? []).map(value => {
    let clean = value.replace(/[.,!?;:]+$/u, '');
    while (clean.endsWith(')') && (clean.match(/\)/gu)?.length ?? 0) > (clean.match(/\(/gu)?.length ?? 0)) clean = clean.slice(0, -1);
    while (clean.endsWith(']') && (clean.match(/\]/gu)?.length ?? 0) > (clean.match(/\[/gu)?.length ?? 0)) clean = clean.slice(0, -1);
    return clean;
  });
}

export function requestedUrls(question: string): string[] {
  const urls = new Set<string>();
  for (const literal of literalUrls(question)) {
    if (literal.length > 4000) continue;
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
