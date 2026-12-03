import { hasPrivateSecret } from "../boundary/dlp.ts";
import { readableText, type PageData } from "./html-extract.ts";
import { asNetworkError, PublicHttpFetcher, PublicWebError, type PublicWebErrorCode } from "./http-fetcher.ts";
import { SafePublicQuery } from "./safe-query.ts";
import { SEARCH_BUDGET } from "./search-budget.ts";

export type PageReadFailure = Readonly<{
  candidate: number;
  code: PublicWebErrorCode | "no-readable-text";
  httpStatus?: number;
}>;

type SearchPage = PageData & Readonly<{ source?: "search-excerpt" }>;
type SearchCandidate = Readonly<{ url: string; title?: string; content?: string }>;

export type SupplementResult = (
  | Readonly<{ status: "denied" }>
  | Readonly<{ status: "no-evidence" }>
  | Readonly<{ status: "evidence"; pages: readonly SearchPage[] }>
  | Readonly<{ status: "temporary-failure"; phase: "search" | "page"; reason: PublicWebErrorCode; httpStatus?: number }>
) & Readonly<{ pageFailures?: readonly PageReadFailure[] }>;

export type TavilySearchOptions = Readonly<{ apiKey?: string; maxResults?: number; timeoutMs?: number }>;

function isUnusableWebPage(_title: string, text: string, _url?: string): boolean {
  const trimmed = text.trim();
  return !trimmed || !/\p{L}/u.test(trimmed);
}

function lexicalTokens(value: string): Set<string> {
  const normalized = value.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();
  for (const match of normalized.matchAll(/[a-z0-9]{2,}/gu)) {
    tokens.add(match[0]);
  }
  for (const match of normalized.matchAll(/[\p{Script=Han}]+/gu)) {
    const run = match[0];
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function isShortDisjointFromExcerpt(fetched: PageData, excerpt: SearchPage): boolean {
  if (fetched.text.length > 600) return false;
  const excerptTokens = lexicalTokens(excerpt.text);
  if (excerptTokens.size === 0) return false;
  const fetchedTokens = lexicalTokens(`${fetched.title}\n${fetched.text}`);
  return ![...excerptTokens].some(token => fetchedTokens.has(token));
}

function searchExcerpt(candidate: SearchCandidate, error?: PublicWebError): SearchPage | undefined {
  if (!candidate.content || error?.code === "denied") return undefined;
  const { title, url } = candidate;
  const text = readableText(candidate.content);
  if (
    isUnusableWebPage(title ?? "", text, url) ||
    hasPrivateSecret(text) ||
    hasPrivateSecret(title ?? "")
  ) {
    return undefined;
  }
  const source = new URL(url);
  if ([...source.searchParams].some(([name, value]) => hasPrivateSecret(`${name}=${value}`))) return undefined;
  return { title: title || source.hostname, url, text, source: "search-excerpt" };
}

export class TavilySearch {
  readonly #apiKey: string | undefined;
  readonly #fetcher: PublicHttpFetcher;
  readonly #maxResults: number;
  readonly #timeoutMs: number;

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
    this.#fetcher = fetcher;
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
        include_raw_content: false,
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
      candidates.push({
        url,
        ...(typeof title === "string" ? { title: readableText(title.slice(0, 160)) } : {}),
        ...(typeof content === "string" ? { content: content.slice(0, SEARCH_BUDGET.excerptChars) } : {}),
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
    const pageBudgetMs = Math.min(this.#fetcher.timeoutMs, SEARCH_BUDGET.supplementPageTimeoutMs, this.#timeoutMs);
    const pageDeadline = Math.min(deadline, Date.now() + pageBudgetMs);
    const settled = await Promise.allSettled(attempted.map(result => this.#fetcher.fetchByDeadline(result.url, pageDeadline, signal)));
    const pages: SearchPage[] = [];
    const pageFailures: PageReadFailure[] = [];
    for (const [index, result] of settled.entries()) {
      const candidate = attempted[index]!;
      if (result.status === "fulfilled" && !isUnusableWebPage(result.value.title, result.value.text, result.value.url)) {
        const excerpt = !signal?.aborted ? searchExcerpt(candidate) : undefined;
        if (excerpt && isShortDisjointFromExcerpt(result.value, excerpt)) {
          pageFailures.push({ candidate: candidate.candidate, code: "no-readable-text" });
          const fetchedTitle = result.value.title.trim().toLocaleLowerCase();
          const candidateTitle = candidate.title?.trim().toLocaleLowerCase();
          if (!candidateTitle || fetchedTitle !== candidateTitle) {
            pages.push(excerpt);
          }
          continue;
        }
        pages.push(result.value);
        continue;
      }
      const error = result.status === "rejected" ? asNetworkError(result.reason) : undefined;
      const httpStatus = error?.httpStatus;
      pageFailures.push({
        candidate: candidate.candidate,
        code: error?.code ?? "no-readable-text",
        ...(httpStatus === undefined ? {} : { httpStatus }),
      });
      if (!signal?.aborted) {
        const excerpt = searchExcerpt(candidate, error);
        if (excerpt) pages.push(excerpt);
      }
    }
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
}
