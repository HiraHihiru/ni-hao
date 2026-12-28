import { isIP } from "node:net";
import { hasPrivateSecret } from "../boundary/dlp.ts";
import { isPublicIp } from "../boundary/urls.ts";
import { readableText, type PageData } from "./html-extract.ts";
import { type PublicWebErrorCode } from "./http-fetcher.ts";

export type PageReadFailure = Readonly<{
  candidate: number;
  code: PublicWebErrorCode | "no-readable-text";
  httpStatus?: number;
}>;

export type SearchPage = PageData & Readonly<{ source?: "search-excerpt"; requestedUrl?: string }>;
export type SearchCandidate = Readonly<{ url: string; title?: string; content?: string; rawContent?: string }>;

export function normalizePublicHttpsUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, "");
    const unbracketed = host.replace(/^\[|\]$/gu, "");
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      (parsed.port && parsed.port !== "443") ||
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      (isIP(unbracketed) !== 0 && !isPublicIp(unbracketed))
    ) {
      return undefined;
    }
    parsed.hash = "";
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function isUnusableWebPage(_title: string, text: string, _url?: string): boolean {
  const trimmed = text.trim();
  return !trimmed || !/\p{L}/u.test(trimmed);
}

export function searchExcerpt(candidate: SearchCandidate): SearchPage | undefined {
  const normalized = normalizePublicHttpsUrl(candidate.url);
  if (!normalized) return undefined;
  const source = new URL(normalized);
  if ([...source.searchParams].some(([name, value]) => hasPrivateSecret(`${name}=${value}`))) return undefined;

  const rawTitle = candidate.title ? readableText(candidate.title) : "";
  const rawContent = candidate.content ? readableText(candidate.content) : "";
  if (hasPrivateSecret(rawTitle) || hasPrivateSecret(rawContent)) return undefined;

  const text = !isUnusableWebPage(rawTitle, rawContent, normalized)
    ? rawContent
    : !isUnusableWebPage(rawTitle, rawTitle, normalized)
      ? rawTitle
      : "";
  if (!text) return undefined;

  return { title: rawTitle || source.hostname, url: normalized, text, source: "search-excerpt" };
}
