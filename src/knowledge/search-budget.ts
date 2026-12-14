export const SEARCH_BUDGET = Object.freeze({
  steps: 8,
  localSearches: 3,
  localSourceReads: 4,
  historySearches: 2,
  historyReads: 4,
  recalledCount: 4,
  recalledChars: 12000,
  turnMs: 180_000,
  supplementMs: 45_000,
  supplementPageTimeoutMs: 12_000,
  pageTimeoutMs: 30_000,
  pagesPerSearch: 5,
  pageBytes: 5 * 1024 * 1024,
  excerptChars: 8000,
  documentMaxChars: 160_000,
  urlReads: 6,
  groupFileReads: 6,
  tocSectionsLimit: 30,
  evidenceCount: 12,
  evidenceChars: 64_000,
});

export const SEARCH_TRACE_LIMIT = SEARCH_BUDGET.steps * 4 + 2;
