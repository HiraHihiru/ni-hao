import { hasPrivateSecret } from "../boundary/dlp.ts";
import { extractReadablePage, readableText, type PageData } from "./html-extract.ts";
import { PublicHttpFetcher, PublicWebError, asNetworkError } from "./http-fetcher.ts";
import { SafePublicQuery } from "./safe-query.ts";
import { SEARCH_BUDGET } from "./search-budget.ts";
import { parseApiKeyList, type PublicSearchProvider } from "./search-provider.ts";
import {
  isUnusableWebPage,
  normalizePublicHttpsUrl,
  type PageReadFailure,
  type SearchCandidate,
} from "./tavily-helpers.ts";
import { runWebSupplementPages, type SupplementResult } from "./web-search-pipeline.ts";

export type { PageReadFailure, SupplementResult };

export type TavilySearchOptions = Readonly<{
  apiKey?: string;
  apiKeys?: readonly string[];
  maxResults?: number;
  timeoutMs?: number;
  extractFallback?: boolean;
  includeRawContent?: boolean;
}>;

export class TavilySearch implements PublicSearchProvider {
  readonly id = "tavily" as const;
  readonly label = "Tavily";
  readonly #apiKeys: readonly string[];
  readonly #fetcher: PublicHttpFetcher;
  readonly #maxResults: number;
  readonly #timeoutMs: number;
  readonly #extractFallback: boolean;
  readonly #includeRawContent: boolean;

  constructor(config: TavilySearchOptions, fetcher = new PublicHttpFetcher()) {
    if (
      !Number.isFinite(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch) ||
      !Number.isFinite(config.timeoutMs ?? SEARCH_BUDGET.supplementMs) ||
      (config.timeoutMs ?? SEARCH_BUDGET.supplementMs) <= 0
    ) {
      throw new PublicWebError("denied", "Invalid search limits");
    }
    this.#apiKeys = parseApiKeyList(config.apiKeys ?? config.apiKey);
    this.#maxResults = Math.max(1, Math.min(SEARCH_BUDGET.pagesPerSearch, Math.trunc(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch)));
    this.#timeoutMs = Math.min(SEARCH_BUDGET.supplementMs, config.timeoutMs ?? SEARCH_BUDGET.supplementMs);
    this.#extractFallback = Boolean(config.extractFallback);
    this.#includeRawContent = Boolean(config.includeRawContent);
    this.#fetcher = fetcher;
  }

  isConfigured(): boolean {
    return this.#apiKeys.length > 0;
  }

  keyCount(): number {
    return this.#apiKeys.length;
  }

  async extractUrls(urls: readonly string[], deadline: number, signal?: AbortSignal, keyIndex = 0): Promise<Map<string, PageData>> {
    const apiKey = this.#apiKeys[keyIndex];
    if (!apiKey || urls.length === 0 || signal?.aborted || Date.now() >= deadline) {
      return new Map();
    }
    const batch: string[] = [];
    const seen = new Set<string>();
    for (const raw of urls) {
      const normalized = normalizePublicHttpsUrl(raw);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      batch.push(normalized);
      if (batch.length === 5) break;
    }
    if (batch.length === 0) return new Map();
    try {
      const raw = await this.#fetcher.postJson(
        "https://api.tavily.com/extract",
        { authorization: `Bearer ${apiKey}` },
        { urls: batch, extract_depth: "basic", format: "markdown" },
        deadline,
        signal,
      );
      if (!raw || typeof raw !== "object" || !Array.isArray(Reflect.get(raw, "results"))) {
        return new Map();
      }
      const extracted = new Map<string, PageData>();
      for (const item of Reflect.get(raw, "results")) {
        if (!item || typeof item !== "object") continue;
        const itemUrl = Reflect.get(item, "url");
        const rawContent = Reflect.get(item, "raw_content");
        if (typeof itemUrl !== "string" || typeof rawContent !== "string") continue;
        const normalizedKey = normalizePublicHttpsUrl(itemUrl);
        if (!normalizedKey) continue;
        const page = extractReadablePage(rawContent, itemUrl, "text/markdown");
        if (
          isUnusableWebPage(page.title, page.text, page.url) ||
          hasPrivateSecret(page.text) ||
          hasPrivateSecret(page.title)
        ) {
          continue;
        }
        extracted.set(normalizedKey, page);
      }
      return extracted;
    } catch {
      return new Map();
    }
  }

  async extractPage(url: string, signal?: AbortSignal): Promise<PageData | undefined> {
    if (!this.#extractFallback || !this.isConfigured() || signal?.aborted) return undefined;
    const normalized = normalizePublicHttpsUrl(url);
    if (!normalized) return undefined;
    const results = await this.extractUrls(
      [normalized],
      Date.now() + Math.min(this.#timeoutMs, SEARCH_BUDGET.supplementPageTimeoutMs),
      signal,
    );
    return results.get(normalized) ?? results.values().next().value;
  }

  async search(query: SafePublicQuery, deadline = Date.now() + this.#timeoutMs, signal?: AbortSignal): Promise<readonly string[]> {
    return (await this.searchCandidates(query, this.#maxResults, deadline, signal)).map(candidate => candidate.url);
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
    if (!apiKey) throw new PublicWebError("dependency-unavailable", "Tavily search is not configured");
    const limit = Math.max(1, Math.min(maxResults, this.#maxResults));
    const raw = await this.#fetcher.postJson(
      "https://api.tavily.com/search",
      { authorization: `Bearer ${apiKey}` },
      {
        query: queryText,
        search_depth: "basic",
        max_results: limit,
        include_answer: false,
        include_raw_content: this.#includeRawContent ? "markdown" : false,
      },
      deadline,
      signal,
    );
    if (!raw || typeof raw !== "object" || !Array.isArray(Reflect.get(raw, "results"))) {
      throw new PublicWebError("invalid-response", "Tavily response has an invalid shape");
    }
    const candidates: SearchCandidate[] = [];
    for (const item of Reflect.get(raw, "results")) {
      if (!item || typeof item !== "object") throw new PublicWebError("invalid-response", "Tavily result has an invalid shape");
      const url = Reflect.get(item, "url");
      if (typeof url !== "string") throw new PublicWebError("invalid-response", "Tavily result URL is invalid");
      try {
        if (new URL(url).protocol !== "https:") continue;
      } catch {
        continue;
      }
      const title = Reflect.get(item, "title");
      const content = Reflect.get(item, "content");
      const rawContent = Reflect.get(item, "raw_content");
      candidates.push({
        url,
        ...(typeof title === "string" ? { title: readableText(title.slice(0, 160)) } : {}),
        ...(typeof content === "string" ? { content: content.slice(0, SEARCH_BUDGET.excerptChars) } : {}),
        ...(typeof rawContent === "string" ? { rawContent: rawContent.slice(0, SEARCH_BUDGET.documentMaxChars * 2) } : {}),
      });
      if (candidates.length === limit) break;
    }
    return candidates;
  }

  async supplement(
    question: string,
    proposedQuery = question,
    signal?: AbortSignal,
    seenCandidates = new Set<string>(),
    publicContext?: readonly string[],
    privateContext?: readonly string[],
  ): Promise<SupplementResult> {
    const query = SafePublicQuery.fromProposal(question, proposedQuery, publicContext, privateContext);
    if (!query) return { status: "denied" };
    const deadline = Date.now() + this.#timeoutMs;
    let candidates: readonly SearchCandidate[];
    try {
      candidates = await this.searchCandidates(query, this.#maxResults, deadline, signal);
    } catch (error) {
      const { code, httpStatus } = asNetworkError(error);
      return { status: "temporary-failure", phase: "search", reason: code, ...(httpStatus === undefined ? {} : { httpStatus }) };
    }
    return runWebSupplementPages({
      candidates,
      fetcher: this.#fetcher,
      timeoutMs: this.#timeoutMs,
      deadline,
      seenCandidates,
      ...(signal ? { signal } : {}),
      ...(this.#extractFallback && this.isConfigured() ? { extractUrls: (urls, d, s) => this.extractUrls(urls, d, s) } : {}),
    });
  }
}
