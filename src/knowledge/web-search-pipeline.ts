import type { PageData } from "./html-extract.ts";
import { asNetworkError, PublicHttpFetcher, PublicWebError, type PublicWebErrorCode } from "./http-fetcher.ts";
import { SafePublicQuery } from "./safe-query.ts";
import { SEARCH_BUDGET } from "./search-budget.ts";
import {
  FallbackSearchCoordinator,
  type PublicSearchProvider,
  type SearchDiagnosticMeta,
} from "./search-provider.ts";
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

type ExtractUrls = (urls: readonly string[], deadline: number, signal?: AbortSignal) => Promise<Map<string, PageData>>;

export type WebSupplementPagesOptions = Readonly<{
  candidates: readonly SearchCandidate[];
  fetcher: PublicHttpFetcher;
  timeoutMs: number;
  deadline: number;
  signal?: AbortSignal;
  seenCandidates: Set<string>;
  extractUrls?: ExtractUrls;
}>;

export type WebSupplementPagesResult =
  | Readonly<{ status: "evidence"; pages: readonly SearchPage[]; pageFailures?: readonly PageReadFailure[] }>
  | Readonly<{ status: "no-evidence"; pageFailures?: readonly PageReadFailure[] }>
  | Readonly<{ status: "temporary-failure"; phase: "page"; reason: PublicWebErrorCode; httpStatus?: number; pageFailures?: readonly PageReadFailure[] }>;

function recordExtractedPage(
  index: number,
  candidate: AttemptedCandidate,
  extracted: PageData,
  slots: Array<SearchPage | undefined>,
  failures: Map<number, PageReadFailure>,
): void {
  slots[index] = {
    ...extracted,
    ...(extracted.url !== candidate.url ? { requestedUrl: candidate.url } : {}),
  };
  failures.delete(index);
}

function indexBatchExtractResults(batchResult: ReadonlyMap<string, PageData>): Map<string, PageData> {
  const byNormalizedUrl = new Map<string, PageData>();
  for (const [key, page] of batchResult.entries()) {
    const normKey = normalizePublicHttpsUrl(key);
    if (normKey && !byNormalizedUrl.has(normKey)) byNormalizedUrl.set(normKey, page);
    const normPageUrl = normalizePublicHttpsUrl(page.url);
    if (normPageUrl && !byNormalizedUrl.has(normPageUrl)) byNormalizedUrl.set(normPageUrl, page);
  }
  return byNormalizedUrl;
}

async function applyExtractFallback(
  extractUrls: ExtractUrls | undefined,
  attempted: readonly AttemptedCandidate[],
  slots: Array<SearchPage | undefined>,
  failures: Map<number, PageReadFailure>,
  cloudExtractableIndices: ReadonlySet<number>,
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!extractUrls || signal?.aborted || deadline - Date.now() <= 1500) return;
  const eligibleIndices: number[] = [];
  for (const [index, failure] of failures.entries()) {
    if (isRecoverablePageFailure(failure) || cloudExtractableIndices.has(index)) eligibleIndices.push(index);
  }
  if (eligibleIndices.length === 0) return;
  const extractDeadline = Math.min(deadline, Date.now() + 12_000);
  let remainingIndices: number[] = eligibleIndices;
  if (eligibleIndices.length > 1) {
    const batchDeadline = Date.now() + Math.min(6_000, Math.max(500, Math.floor((extractDeadline - Date.now()) * 0.5)));
    let batchResult: Map<string, PageData> | undefined;
    try {
      batchResult = await extractUrls(
        eligibleIndices.map(index => attempted[index]!.url),
        batchDeadline,
        signal,
      );
    } catch {
      batchResult = undefined;
    }
    if (batchResult && batchResult.size > 0) {
      const byNormalizedUrl = indexBatchExtractResults(batchResult);
      remainingIndices = [];
      for (const index of eligibleIndices) {
        const candidate = attempted[index]!;
        const normalized = normalizePublicHttpsUrl(candidate.url);
        const extracted =
          (normalized ? (batchResult.get(normalized) ?? byNormalizedUrl.get(normalized)) : undefined) ??
          batchResult.get(candidate.url);
        if (extracted) {
          recordExtractedPage(index, candidate, extracted, slots, failures);
        } else {
          remainingIndices.push(index);
        }
      }
    }
  }
  if (remainingIndices.length === 0 || signal?.aborted || extractDeadline - Date.now() <= 300) return;
  const settled = await Promise.allSettled(
    remainingIndices.map(index => extractUrls([attempted[index]!.url], extractDeadline, signal)),
  );
  for (const [pos, result] of settled.entries()) {
    if (result.status !== "fulfilled" || result.value.size === 0) continue;
    const index = remainingIndices[pos]!;
    const candidate = attempted[index]!;
    const normalized = normalizePublicHttpsUrl(candidate.url);
    if (!normalized) continue;
    const extracted = result.value.get(normalized) ?? result.value.values().next().value;
    if (!extracted) continue;
    recordExtractedPage(index, candidate, extracted, slots, failures);
  }
}

export async function runWebSupplementPages(options: WebSupplementPagesOptions): Promise<WebSupplementPagesResult> {
  const { candidates, fetcher, timeoutMs, deadline, signal, seenCandidates } = options;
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
    const pageBudgetMs = Math.min(fetcher.timeoutMs, SEARCH_BUDGET.supplementPageTimeoutMs, timeoutMs);
    const pageDeadline = Math.min(deadline, Date.now() + pageBudgetMs);
    const settled = await Promise.allSettled(
      missingIndices.map(index => fetcher.fetchByDeadline(attempted[index]!.url, pageDeadline, signal)),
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
          if (!candidateTitle || fetchedTitle !== candidateTitle) slots[index] = excerpt;
          continue;
        }
        slots[index] = {
          ...result.value,
          ...(result.value.url !== candidate.url ? { requestedUrl: candidate.url } : {}),
        };
        continue;
      }
      const error = result.status === "rejected" ? asNetworkError(result.reason) : undefined;
      if (error?.code === "denied" && error.cloudExtractable) cloudExtractableIndices.add(index);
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
  await applyExtractFallback(options.extractUrls, attempted, slots, failures, cloudExtractableIndices, deadline, signal);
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

export type SupplementResult = (
  | Readonly<{ status: "denied" }>
  | Readonly<{ status: "no-evidence" }>
  | Readonly<{ status: "evidence"; pages: readonly SearchPage[] }>
  | Readonly<{ status: "temporary-failure"; phase: "search" | "page"; reason: PublicWebErrorCode; httpStatus?: number }>
) & Readonly<{ pageFailures?: readonly PageReadFailure[] }>;

export type SupplementResultWithMeta = SupplementResult & Readonly<{ searchMeta?: SearchDiagnosticMeta }>;

export type CompositeWebSearchOptions = Readonly<{
  providers: readonly PublicSearchProvider[];
  timeoutMs?: number;
  maxResults?: number;
  extractFallback?: boolean;
  now?: () => number;
  perProviderTimeoutMs?: number;
  totalSearchTimeoutMs?: number;
  maxProviderAttempts?: number;
}>;

export class CompositeWebSearch {
  readonly #coordinator: FallbackSearchCoordinator;
  readonly #fetcher: PublicHttpFetcher;
  readonly #maxResults: number;
  readonly #timeoutMs: number;
  readonly #extractFallback: boolean;

  constructor(config: CompositeWebSearchOptions, fetcher = new PublicHttpFetcher()) {
    if (
      !Number.isFinite(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch) ||
      !Number.isFinite(config.timeoutMs ?? SEARCH_BUDGET.supplementMs) ||
      (config.timeoutMs ?? SEARCH_BUDGET.supplementMs) <= 0
    ) {
      throw new PublicWebError("denied", "Invalid search limits");
    }
    this.#maxResults = Math.max(1, Math.min(SEARCH_BUDGET.pagesPerSearch, Math.trunc(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch)));
    this.#timeoutMs = Math.min(SEARCH_BUDGET.supplementMs, config.timeoutMs ?? SEARCH_BUDGET.supplementMs);
    this.#extractFallback = Boolean(config.extractFallback);
    this.#fetcher = fetcher;
    this.#coordinator = new FallbackSearchCoordinator(config.providers, {
      ...(config.now ? { now: config.now } : {}),
      ...(config.perProviderTimeoutMs === undefined ? {} : { perProviderTimeoutMs: config.perProviderTimeoutMs }),
      ...(config.totalSearchTimeoutMs === undefined ? {} : { totalSearchTimeoutMs: config.totalSearchTimeoutMs }),
      ...(config.maxProviderAttempts === undefined ? {} : { maxProviderAttempts: config.maxProviderAttempts }),
    });
  }

  providerIds(): readonly string[] {
    return this.#coordinator.configuredProviderIds();
  }

  async extractPage(url: string, signal?: AbortSignal): Promise<PageData | undefined> {
    if (!this.#extractFallback || signal?.aborted) return undefined;
    const normalized = normalizePublicHttpsUrl(url);
    if (!normalized) return undefined;
    const results = await this.#coordinator.extractUrls(
      [normalized],
      Date.now() + Math.min(this.#timeoutMs, SEARCH_BUDGET.supplementPageTimeoutMs),
      signal,
    );
    return results.get(normalized) ?? results.values().next().value;
  }

  async supplement(
    question: string,
    proposedQuery = question,
    signal?: AbortSignal,
    seenCandidates = new Set<string>(),
    publicContext?: readonly string[],
    privateContext?: readonly string[],
  ): Promise<SupplementResultWithMeta> {
    const query = SafePublicQuery.fromProposal(question, proposedQuery, publicContext, privateContext);
    if (!query) return { status: "denied" };
    const deadline = Date.now() + this.#timeoutMs;
    const found = await this.#coordinator.search(query, this.#maxResults, deadline, signal);
    const searchMeta: SearchDiagnosticMeta = {
      ...(found.status === "ok" ? { provider: found.provider } : {}),
      attempts: found.attempts,
    };
    if (found.status === "failed") {
      return {
        status: "temporary-failure",
        phase: "search",
        reason: found.reason,
        ...(found.httpStatus === undefined ? {} : { httpStatus: found.httpStatus }),
        searchMeta,
      };
    }
    if (found.status === "empty") return { status: "no-evidence", searchMeta };
    const pages = await runWebSupplementPages({
      candidates: found.candidates,
      fetcher: this.#fetcher,
      timeoutMs: this.#timeoutMs,
      deadline,
      seenCandidates,
      ...(signal ? { signal } : {}),
      ...(this.#extractFallback ? { extractUrls: (urls, d, s) => this.#coordinator.extractUrls(urls, d, s) } : {}),
    });
    return { ...pages, searchMeta };
  }
}
