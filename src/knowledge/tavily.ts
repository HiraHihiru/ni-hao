import { hasPrivateSecret } from "../boundary/dlp.ts";
import { extractReadablePage, readableText, type PageData } from "./html-extract.ts";
import { asNetworkError, PublicHttpFetcher, PublicWebError, type PublicWebErrorCode } from "./http-fetcher.ts";
import { SafePublicQuery } from "./safe-query.ts";
import { SEARCH_BUDGET } from "./search-budget.ts";
import {
  isRecoverablePageFailure,
  isShortDisjointFromExcerpt,
  isUnusableWebPage,
  normalizePublicHttpsUrl,
  searchExcerpt,
  tryExtractRawContent,
  type AttemptedCandidate,
  type PageReadFailure,
  type SearchCandidate,
  type SearchPage,
} from "./tavily-helpers.ts";

export type { PageReadFailure };

export type SupplementResult = (
  | Readonly<{ status: "denied" }>
  | Readonly<{ status: "no-evidence" }>
  | Readonly<{ status: "evidence"; pages: readonly SearchPage[] }>
  | Readonly<{ status: "temporary-failure"; phase: "search" | "page"; reason: PublicWebErrorCode; httpStatus?: number }>
) & Readonly<{ pageFailures?: readonly PageReadFailure[] }>;

export type TavilySearchOptions = Readonly<{
  apiKey?: string;
  maxResults?: number;
  timeoutMs?: number;
  extractFallback?: boolean;
  includeRawContent?: boolean;
}>;

export class TavilySearch {
  readonly #apiKey: string | undefined;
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
    this.#apiKey = config.apiKey?.trim() || undefined;
    this.#maxResults = Math.max(1, Math.min(SEARCH_BUDGET.pagesPerSearch, Math.trunc(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch)));
    this.#timeoutMs = Math.min(SEARCH_BUDGET.supplementMs, config.timeoutMs ?? SEARCH_BUDGET.supplementMs);
    this.#extractFallback = Boolean(config.extractFallback);
    this.#includeRawContent = Boolean(config.includeRawContent);
    this.#fetcher = fetcher;
  }

  async extractUrls(urls: readonly string[], deadline: number, signal?: AbortSignal): Promise<Map<string, PageData>> {
    if (!this.#apiKey || urls.length === 0 || signal?.aborted || Date.now() >= deadline) {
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
        { authorization: `Bearer ${this.#apiKey}` },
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
    if (!this.#extractFallback || !this.#apiKey || signal?.aborted) return undefined;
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
    return (await this.#searchCandidates(query, deadline, signal)).map(candidate => candidate.url);
  }

  async #searchCandidates(query: SafePublicQuery, deadline: number, signal?: AbortSignal): Promise<readonly SearchCandidate[]> {
    if (!(query instanceof SafePublicQuery)) throw new PublicWebError("denied", "A planned public query is required");
    const queryText = query.value();
    if (!queryText) throw new PublicWebError("denied", "A planned public query is required");
    if (!this.#apiKey) throw new PublicWebError("dependency-unavailable", "Tavily search is not configured");
    const raw = await this.#fetcher.postJson(
      "https://api.tavily.com/search",
      { authorization: `Bearer ${this.#apiKey}` },
      {
        query: queryText,
        search_depth: "basic",
        max_results: this.#maxResults,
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
      if (candidates.length === this.#maxResults) break;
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
      candidates = await this.#searchCandidates(query, deadline, signal);
    } catch (error) {
      const { code, httpStatus } = asNetworkError(error);
      return { status: "temporary-failure", phase: "search", reason: code, ...(httpStatus === undefined ? {} : { httpStatus }) };
    }
    const attempted = candidates.flatMap((result, index) => {
      const canonical = new URL(result.url);
      const url = canonical.href;
      canonical.hash = "";
      if (seenCandidates.has(canonical.href)) return [];
      seenCandidates.add(canonical.href);
      return [{ ...result, url, candidate: index + 1 }];
    });
    const slots: Array<SearchPage | undefined> = new Array(attempted.length).fill(undefined);
    for (const [index, candidate] of attempted.entries()) {
      const rawPage = tryExtractRawContent(candidate, signal);
      if (rawPage) slots[index] = rawPage;
    }
    const missingIndices = attempted.flatMap((_, index) => (slots[index] === undefined ? [index] : []));
    const failures = new Map<number, PageReadFailure>();
    const cloudExtractableIndices = new Set<number>();
    if (missingIndices.length > 0) {
      const pageBudgetMs = Math.min(this.#fetcher.timeoutMs, SEARCH_BUDGET.supplementPageTimeoutMs, this.#timeoutMs);
      const pageDeadline = Math.min(deadline, Date.now() + pageBudgetMs);
      const settled = await Promise.allSettled(
        missingIndices.map(index => this.#fetcher.fetchByDeadline(attempted[index]!.url, pageDeadline, signal)),
      );
      for (const [pos, result] of settled.entries()) {
        const index = missingIndices[pos]!;
        const candidate = attempted[index]!;
        if (result.status === "fulfilled" && !isUnusableWebPage(result.value.title, result.value.text, result.value.url)) {
          const excerpt = !signal?.aborted ? searchExcerpt(candidate) : undefined;
          if (excerpt && isShortDisjointFromExcerpt(result.value, excerpt)) {
            failures.set(index, { candidate: candidate.candidate, code: "no-readable-text" });
            const fetchedTitle = result.value.title.trim().toLocaleLowerCase();
            const candidateTitle = candidate.title?.trim().toLocaleLowerCase();
            if (!candidateTitle || fetchedTitle !== candidateTitle) {
              slots[index] = excerpt;
            }
            continue;
          }
          slots[index] = {
            ...result.value,
            ...(result.value.url !== candidate.url ? { requestedUrl: candidate.url } : {}),
          };
          continue;
        }
        const error = result.status === "rejected" ? asNetworkError(result.reason) : undefined;
        if (error?.code === "denied" && error.cloudExtractable) {
          cloudExtractableIndices.add(index);
        }
        const httpStatus = error?.httpStatus;
        failures.set(index, {
          candidate: candidate.candidate,
          code: error?.code ?? "no-readable-text",
          ...(httpStatus === undefined ? {} : { httpStatus }),
        });
        if (!signal?.aborted) {
          const excerpt = searchExcerpt(candidate, error);
          if (excerpt) slots[index] = excerpt;
        }
      }
    }
    await this.#applyExtractFallback(attempted, slots, failures, cloudExtractableIndices, deadline, signal);
    const pages = slots.filter((page): page is SearchPage => page !== undefined);
    const pageFailures = [...failures.values()];
    const diagnostics = pageFailures.length ? { pageFailures } : {};
    if (pages.length) return { status: "evidence", pages, ...diagnostics };
    const first = pageFailures.find(failure => failure.code !== "no-readable-text");
    if (first && first.code !== "no-readable-text") {
      const { code, httpStatus } = first;
      return {
        status: "temporary-failure",
        phase: "page",
        reason: code,
        ...(httpStatus === undefined ? {} : { httpStatus }),
        ...diagnostics,
      };
    }
    return { status: "no-evidence", ...diagnostics };
  }

  async #applyExtractFallback(
    attempted: readonly AttemptedCandidate[],
    slots: Array<SearchPage | undefined>,
    failures: Map<number, PageReadFailure>,
    cloudExtractableIndices: ReadonlySet<number>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.#extractFallback || !this.#apiKey || signal?.aborted || deadline - Date.now() <= 1500) {
      return;
    }
    const eligibleIndices: number[] = [];
    for (const [index, failure] of failures.entries()) {
      if (isRecoverablePageFailure(failure) || cloudExtractableIndices.has(index)) {
        eligibleIndices.push(index);
      }
    }
    if (eligibleIndices.length === 0) return;
    const extractDeadline = Math.min(deadline, Date.now() + 12_000);
    const settled = await Promise.allSettled(
      eligibleIndices.map(index => this.extractUrls([attempted[index]!.url], extractDeadline, signal)),
    );
    for (const [pos, result] of settled.entries()) {
      if (result.status !== "fulfilled" || result.value.size === 0) continue;
      const index = eligibleIndices[pos]!;
      const candidate = attempted[index]!;
      const normalized = normalizePublicHttpsUrl(candidate.url);
      if (!normalized) continue;
      const extracted = result.value.get(normalized) ?? result.value.values().next().value;
      if (!extracted) continue;
      slots[index] = {
        ...extracted,
        ...(extracted.url !== candidate.url ? { requestedUrl: candidate.url } : {}),
      };
      failures.delete(index);
    }
  }
}
