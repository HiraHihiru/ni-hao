import type { PageData } from "./html-extract.ts";
import { PublicHttpFetcher, PublicWebError, type PublicWebErrorCode } from "./http-fetcher.ts";
import { SafePublicQuery } from "./safe-query.ts";
import { SEARCH_BUDGET } from "./search-budget.ts";
import {
  FallbackSearchCoordinator,
  type PublicSearchProvider,
  type SearchDiagnosticMeta,
} from "./search-provider.ts";
import {
  normalizePublicHttpsUrl,
  searchExcerpt,
  type PageReadFailure,
  type SearchCandidate,
  type SearchPage,
} from "./tavily-helpers.ts";

export function buildDiscoveryPages(
  candidates: readonly SearchCandidate[],
  seenCandidates: Set<string>,
  signal?: AbortSignal,
): SupplementResult {
  if (signal?.aborted) return { status: "no-evidence" };
  const pages: SearchPage[] = [];
  for (const candidate of candidates) {
    if (signal?.aborted) return { status: "no-evidence" };
    const normalized = normalizePublicHttpsUrl(candidate.url);
    if (!normalized || seenCandidates.has(normalized)) continue;
    seenCandidates.add(normalized);
    const excerpt = searchExcerpt({ ...candidate, url: normalized });
    if (excerpt) pages.push(excerpt);
  }
  return pages.length ? { status: "evidence", pages } : { status: "no-evidence" };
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
  readonly #maxResults: number;
  readonly #timeoutMs: number;
  readonly #extractFallback: boolean;

  constructor(config: CompositeWebSearchOptions, _fetcher = new PublicHttpFetcher()) {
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
    return { ...buildDiscoveryPages(found.candidates, seenCandidates, signal), searchMeta };
  }
}
