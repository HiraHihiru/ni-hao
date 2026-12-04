export const SEARCH_BUDGET = Object.freeze({
  steps: 8,
  localSearches: 3,
  historySearches: 2,
  historyReads: 4,
  recalledCount: 4,
  recalledChars: 12000,
  turnMs: 120_000,
  supplementMs: 45_000,
  supplementPageTimeoutMs: 12_000,
  pageTimeoutMs: 30_000,
  pagesPerSearch: 5,
  pageBytes: 2 * 1024 * 1024,
  excerptChars: 6000,
  evidenceCount: 12,
  evidenceChars: 48_000,
});

export const SEARCH_TRACE_LIMIT = SEARCH_BUDGET.steps * 4 + 2;
