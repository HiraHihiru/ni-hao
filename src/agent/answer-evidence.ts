import type { Evidence } from './domain.ts';
import { extractEmails, hasPrivateSecret } from '../boundary/dlp.ts';
import { ALWAYS_FORBIDDEN_SYNTAX, WINDOWS_DRIVE_PATH, POSIX_HOST_PATH, NON_HTTP_LINK } from '../boundary/syntax-guard.ts';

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

export function extractUrls(value: string): string[] {
  return (value.match(RAW_URL) ?? []).map(normalizeUrl);
}

export function extractUngroundedEmails(text: string, sourceTexts: readonly string[]): string[] {
  return extractEmails(text).filter(email => !sourceTexts.some(src => src.includes(email)));
}

function extractUngroundedUrls(text: string, groundedUrls: ReadonlySet<string>): string[] {
  return extractUrls(text).filter(url => !groundedUrls.has(url));
}

function hasOnlyGroundedSyntax(text: string, citedTexts: readonly string[]): boolean {
  if (ALWAYS_FORBIDDEN_SYNTAX.test(text) || hasPrivateSecret(text)) return false;
  const winPaths = text.match(WINDOWS_DRIVE_PATH) ?? [];
  if (!winPaths.every(winPath => citedTexts.some(src => src.includes(winPath)))) return false;
  for (const match of text.matchAll(POSIX_HOST_PATH)) {
    const posixPath = match[1];
    if (posixPath && !citedTexts.some(src => src.includes(posixPath))) return false;
  }
  const nonHttpLinks = text.match(NON_HTTP_LINK) ?? [];
  if (!nonHttpLinks.every(link => citedTexts.some(src => src.includes(link)))) return false;
  if (extractUngroundedEmails(text, citedTexts).length > 0) return false;
  return true;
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

export function hasValidReferences(text: string, ids: readonly string[], availableIds: readonly string[], citedTexts: readonly string[] = []): boolean {
  const available = new Set(availableIds);
  return ids.length > 0 && ids.every(id => available.has(id)) && hasOnlyGroundedSyntax(text, citedTexts) && !/https?:\/\/|[A-Za-z]:[\\/]/i.test(text);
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
