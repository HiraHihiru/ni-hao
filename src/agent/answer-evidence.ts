import type { Evidence } from './domain.ts';
import { hasPrivateCredential } from '../knowledge/public-web.ts';

const ALWAYS_FORBIDDEN_SYNTAX = /file:\/\/|ftp:\/\/|mailto:|\\\\|~\/[^\s<>"'`，。！？；、（）【】「」《》]+|(?:^|[\s（(【「])\/(?:etc|home|root|var|tmp|Users|proc|sys|mnt)\/[^\s<>"'`，。！？；、（）【】「」《》]+|[\uE200-\uE202]|\b[a-f0-9]{16}\/[A-Za-z0-9:_-]+/i;
const WINDOWS_DRIVE_PATH = /(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s<>"'`，。！？；、（）【】「」《》]*/gu;
const RAW_URL = /https?:\/\/[^\s<>"'`，。！？；、（）【】「」《》]+/giu;

function cleanUrl(raw: string): string {
  let clean = raw.replace(/[.,!?;:]+$/u, '');
  while (clean.endsWith(')') && (clean.match(/\)/gu)?.length ?? 0) > (clean.match(/\(/gu)?.length ?? 0)) clean = clean.slice(0, -1);
  while (clean.endsWith(']') && (clean.match(/\]/gu)?.length ?? 0) > (clean.match(/\[/gu)?.length ?? 0)) clean = clean.slice(0, -1);
  return clean;
}

function normalizeUrl(raw: string): string {
  const cleaned = cleanUrl(raw);
  try {
    const parsed = new URL(cleaned);
    parsed.hash = '';
    return parsed.href.replace(/\/$/u, '');
  } catch {
    return cleaned.replace(/\/$/u, '');
  }
}

function extractUrls(value: string): string[] {
  return (value.match(RAW_URL) ?? []).map(normalizeUrl);
}

function hasOnlyGroundedSyntax(text: string, citedTexts: readonly string[]): boolean {
  if (ALWAYS_FORBIDDEN_SYNTAX.test(text) || hasPrivateCredential(text)) return false;
  const winPaths = text.match(WINDOWS_DRIVE_PATH) ?? [];
  return winPaths.every(winPath => citedTexts.some(src => src.includes(winPath)));
}

export function hasValidAnswerEvidence(text: string, ids: readonly string[], evidence: readonly Evidence[]): boolean {
  const byId = new Map(evidence.map(item => [item.id, item]));
  if (ids.length === 0 || !ids.every(id => byId.has(id))) return false;
  if (!hasOnlyGroundedSyntax(text, ids.map(id => byId.get(id)!.text))) return false;
  const textUrls = extractUrls(text);
  if (textUrls.length === 0) return true;
  const grounded = new Set<string>();
  for (const id of ids) {
    const item = byId.get(id)!;
    if (item.url) grounded.add(normalizeUrl(item.url));
    for (const url of extractUrls(item.text)) grounded.add(url);
  }
  return textUrls.every(url => grounded.has(url));
}

export function hasValidReferences(text: string, ids: readonly string[], availableIds: readonly string[]): boolean {
  const available = new Set(availableIds);
  return ids.length > 0 && ids.every(id => available.has(id)) && !hasPrivateCredential(text) && !ALWAYS_FORBIDDEN_SYNTAX.test(text) && !/https?:\/\/|[A-Za-z]:[\\/]/i.test(text);
}

export function hasSafeContextualText(text: string, sourceText: string): boolean {
  if (!hasOnlyGroundedSyntax(text, [sourceText])) return false;
  const urls = extractUrls(text);
  if (urls.length === 0) return true;
  const grounded = new Set(extractUrls(sourceText));
  return urls.every(url => grounded.has(url));
}

export function hasSafeConversationDiscussionText(text: string, replyText: string): boolean {
  return hasSafeContextualText(text, replyText);
}
