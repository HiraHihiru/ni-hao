import { hasPrivateSecret } from "../boundary/dlp.ts";
import { extractReadablePage, readableText, type PageData } from "./html-extract.ts";
import { PublicHttpFetcher, PublicWebError } from "./http-fetcher.ts";
import { SafePublicQuery } from "./safe-query.ts";
import { SEARCH_BUDGET } from "./search-budget.ts";
import { parseApiKeyList, type PublicSearchProvider } from "./search-provider.ts";
import { isUnusableWebPage, normalizePublicHttpsUrl, type SearchCandidate } from "./tavily-helpers.ts";

export type TinyFishSearchOptions = Readonly<{
  apiKey?: string;
  apiKeys?: readonly string[];
  maxResults?: number;
  timeoutMs?: number;
  fetchTtlSec?: number;
  extractFallback?: boolean;
}>;

const firstString = (item: object, names: readonly string[]): string | undefined => {
  for (const name of names) {
    const value = Reflect.get(item, name);
    if (typeof value === "string") return value;
  }
  return undefined;
};

export class TinyFishSearchProvider implements PublicSearchProvider {
  readonly id = "tinyfish" as const;
  readonly label = "TinyFish";
  readonly #apiKeys: readonly string[];
  readonly #fetcher: PublicHttpFetcher;
  readonly #maxResults: number;
  readonly #fetchTtlSec: number;

  constructor(config: TinyFishSearchOptions, fetcher = new PublicHttpFetcher()) {
    if (!Number.isFinite(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch)) {
      throw new PublicWebError("denied", "Invalid search limits");
    }
    this.#apiKeys = parseApiKeyList(config.apiKeys ?? config.apiKey);
    this.#maxResults = Math.max(1, Math.min(SEARCH_BUDGET.pagesPerSearch, Math.trunc(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch)));
    const ttl = config.fetchTtlSec ?? 3600;
    this.#fetchTtlSec = Number.isFinite(ttl) ? Math.max(0, Math.trunc(ttl)) : 3600;
    this.#fetcher = fetcher;
  }

  isConfigured(): boolean {
    return this.#apiKeys.length > 0;
  }

  keyCount(): number {
    return this.#apiKeys.length;
  }

  async searchCandidates(
    query: SafePublicQuery,
    maxResults: number,
    deadline: number,
    signal?: AbortSignal,
    keyIndex = 0,
  ): Promise<readonly SearchCandidate[]> {
    if (!(query instanceof SafePublicQuery)) throw new PublicWebError("denied", "A planned public query is required");
    const queryText = query.value();
    if (!queryText) throw new PublicWebError("denied", "A planned public query is required");
    const apiKey = this.#apiKeys[keyIndex];
    if (!apiKey) throw new PublicWebError("dependency-unavailable", "TinyFish search is not configured");
    const raw = await this.#fetcher.getJson(
      `https://api.search.tinyfish.ai?query=${encodeURIComponent(queryText)}`,
      { "x-api-key": apiKey },
      deadline,
      signal,
      ["api.search.tinyfish.ai"],
    );
    if (!raw || typeof raw !== "object" || !Array.isArray(Reflect.get(raw, "results"))) {
      throw new PublicWebError("invalid-response", "TinyFish response has an invalid shape");
    }
    const limit = Math.max(1, Math.min(maxResults, this.#maxResults));
    const candidates: SearchCandidate[] = [];
    for (const item of Reflect.get(raw, "results")) {
      if (!item || typeof item !== "object") continue;
      const url = firstString(item, ["url"]);
      if (!url) continue;
      try {
        if (new URL(url).protocol !== "https:") continue;
      } catch {
        continue;
      }
      const title = firstString(item, ["title"]);
      const content = firstString(item, ["snippet", "content"]);
      candidates.push({
        url,
        ...(title === undefined ? {} : { title: readableText(title.slice(0, 160)) }),
        ...(content === undefined ? {} : { content: content.slice(0, SEARCH_BUDGET.excerptChars) }),
      });
      if (candidates.length === limit) break;
    }
    return candidates;
  }

  async extractUrls(urls: readonly string[], deadline: number, signal?: AbortSignal, keyIndex = 0): Promise<Map<string, PageData>> {
    const apiKey = this.#apiKeys[keyIndex];
    if (!apiKey || urls.length === 0 || signal?.aborted || Date.now() >= deadline) return new Map();
    const batch = [...new Set(urls.flatMap(url => normalizePublicHttpsUrl(url) ?? []))].slice(0, 5);
    if (batch.length === 0) return new Map();
    try {
      const raw = await this.#fetcher.postJson(
        "https://api.fetch.tinyfish.ai",
        { "x-api-key": apiKey },
        { urls: batch, format: "markdown", ttl: this.#fetchTtlSec },
        deadline,
        signal,
      );
      if (!raw || typeof raw !== "object" || !Array.isArray(Reflect.get(raw, "results"))) return new Map();
      const extracted = new Map<string, PageData>();
      for (const item of Reflect.get(raw, "results")) {
        if (!item || typeof item !== "object") continue;
        const itemUrl = firstString(item, ["final_url", "url"]);
        const text = firstString(item, ["text", "markdown", "content"]);
        if (!itemUrl || text === undefined) continue;
        const key = normalizePublicHttpsUrl(itemUrl);
        if (!key) continue;
        const page = extractReadablePage(text, itemUrl, "text/markdown");
        if (isUnusableWebPage(page.title, page.text, page.url) || hasPrivateSecret(page.text) || hasPrivateSecret(page.title)) continue;
        extracted.set(key, page);
      }
      return extracted;
    } catch {
      return new Map();
    }
  }
}
