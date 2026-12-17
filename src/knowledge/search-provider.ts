import type { PageData } from "./html-extract.ts";
import { asNetworkError, type PublicWebErrorCode } from "./http-fetcher.ts";
import type { SafePublicQuery } from "./safe-query.ts";
import { SEARCH_BUDGET } from "./search-budget.ts";
import { normalizePublicHttpsUrl, type SearchCandidate } from "./tavily-helpers.ts";

export type PublicSearchProviderId = "tavily" | "tinyfish";
export const PUBLIC_SEARCH_PROVIDER_IDS: readonly PublicSearchProviderId[] = ["tavily", "tinyfish"];
export type SearchProviderAttemptStatus = "ok" | "empty" | "skipped-cooldown" | "skipped-unconfigured" | "failed";
export type SearchCooldownReason = "rate-limit" | "quota" | "auth" | "transient";

export type SearchProviderAttempt = Readonly<{
  provider: PublicSearchProviderId;
  status: SearchProviderAttemptStatus;
  keyIndex?: number;
  keyCount?: number;
  durationMs: number;
  candidateCount?: number;
  code?: PublicWebErrorCode;
  httpStatus?: number;
  cooldownReason?: SearchCooldownReason;
}>;

export type SearchDiagnosticMeta = Readonly<{
  provider?: PublicSearchProviderId;
  attempts: readonly SearchProviderAttempt[];
}>;

export interface PublicSearchProvider {
  readonly id: PublicSearchProviderId;
  readonly label: string;
  isConfigured(): boolean;
  keyCount(): number;
  searchCandidates(
    query: SafePublicQuery,
    maxResults: number,
    deadline: number,
    signal?: AbortSignal,
    keyIndex?: number,
  ): Promise<readonly SearchCandidate[]>;
  extractUrls?(urls: readonly string[], deadline: number, signal?: AbortSignal, keyIndex?: number): Promise<Map<string, PageData>>;
}

export function parseApiKeyList(raw: string | readonly string[] | undefined): readonly string[] {
  const parts = typeof raw === "string" ? raw.split(/[\r\n,;]+/u) : raw ?? [];
  const out: string[] = [];
  for (const part of parts) {
    const key = part.trim();
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

const isProviderId = (value: string): value is PublicSearchProviderId =>
  PUBLIC_SEARCH_PROVIDER_IDS.some(id => id === value);

export function parseProviderOrder(raw: string | readonly string[] | undefined): readonly PublicSearchProviderId[] {
  if (raw === undefined) return ["tavily", "tinyfish"];
  const parts = typeof raw === "string" ? raw.split(/[\s,;]+/u) : raw;
  const out: PublicSearchProviderId[] = [];
  for (const part of parts) {
    const id = part.trim().toLowerCase();
    if (isProviderId(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

const STATUSES: readonly SearchProviderAttemptStatus[] = ["ok", "empty", "skipped-cooldown", "skipped-unconfigured", "failed"];
const REASONS: readonly SearchCooldownReason[] = ["rate-limit", "quota", "auth", "transient"];
const CODES: readonly PublicWebErrorCode[] = [
  "denied", "dependency-unavailable", "challenge", "http-status", "invalid-response", "network", "timeout", "too-large", "unsupported-content-type",
];

function boundedInt(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, max) : undefined;
}

function pick<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find(entry => entry === value);
}

function sanitizeAttempt(value: unknown): SearchProviderAttempt | undefined {
  if (!value || typeof value !== "object") return undefined;
  const provider = pick(Reflect.get(value, "provider"), PUBLIC_SEARCH_PROVIDER_IDS);
  const status = pick(Reflect.get(value, "status"), STATUSES);
  if (!provider || !status) return undefined;
  const keyIndex = boundedInt(Reflect.get(value, "keyIndex"), 1000);
  const keyCount = boundedInt(Reflect.get(value, "keyCount"), 1000);
  const candidateCount = boundedInt(Reflect.get(value, "candidateCount"), 1000);
  const httpStatus = boundedInt(Reflect.get(value, "httpStatus"), 599);
  const code = pick(Reflect.get(value, "code"), CODES);
  const cooldownReason = pick(Reflect.get(value, "cooldownReason"), REASONS);
  return {
    provider,
    status,
    durationMs: boundedInt(Reflect.get(value, "durationMs"), 3_600_000) ?? 0,
    ...(keyIndex === undefined ? {} : { keyIndex }),
    ...(keyCount === undefined ? {} : { keyCount }),
    ...(candidateCount === undefined ? {} : { candidateCount }),
    ...(code ? { code } : {}),
    ...(httpStatus === undefined ? {} : { httpStatus }),
    ...(cooldownReason ? { cooldownReason } : {}),
  };
}

export function sanitizeSearchMeta(value: unknown): SearchDiagnosticMeta | undefined {
  if (!value || typeof value !== "object") return undefined;
  const rawAttempts = Reflect.get(value, "attempts");
  if (!Array.isArray(rawAttempts)) return undefined;
  const attempts = rawAttempts.slice(0, 16).flatMap(item => {
    const attempt = sanitizeAttempt(item);
    return attempt ? [attempt] : [];
  });
  const provider = pick(Reflect.get(value, "provider"), PUBLIC_SEARCH_PROVIDER_IDS);
  return { ...(provider ? { provider } : {}), attempts };
}

export type CoordinatorOptions = Readonly<{
  now?: () => number;
  perProviderTimeoutMs?: number;
  totalSearchTimeoutMs?: number;
  maxProviderAttempts?: number;
}>;

export type CoordinatorSearchResult =
  | Readonly<{ status: "ok"; provider: PublicSearchProviderId; candidates: readonly SearchCandidate[]; attempts: readonly SearchProviderAttempt[] }>
  | Readonly<{ status: "empty"; attempts: readonly SearchProviderAttempt[] }>
  | Readonly<{ status: "failed"; reason: PublicWebErrorCode; httpStatus?: number; attempts: readonly SearchProviderAttempt[] }>;

type Cooldown = { until: number; reason: SearchCooldownReason };
type Classified = Readonly<{ cooldown?: Readonly<{ ms: number; reason: SearchCooldownReason }>; transient: boolean }>;

const TRANSIENT_LIMIT = 3;

function classify(code: PublicWebErrorCode, httpStatus: number | undefined, retryAfterMs: number | undefined): Classified {
  if (httpStatus === 401 || httpStatus === 403) return { cooldown: { ms: 15 * 60_000, reason: "auth" }, transient: false };
  if (httpStatus === 402) return { cooldown: { ms: 30 * 60_000, reason: "quota" }, transient: false };
  if (httpStatus === 429) return { cooldown: { ms: retryAfterMs ?? 60_000, reason: "rate-limit" }, transient: false };
  const transient = code === "timeout" || code === "network" || code === "invalid-response" || code === "challenge"
    || (httpStatus !== undefined && httpStatus >= 500);
  return { transient };
}

export class FallbackSearchCoordinator {
  readonly #providers: readonly PublicSearchProvider[];
  readonly #now: () => number;
  readonly #perProviderTimeoutMs: number;
  readonly #totalSearchTimeoutMs: number;
  readonly #maxProviderAttempts: number;
  readonly #keyCooldowns = new Map<string, Cooldown>();
  readonly #transientFailures = new Map<PublicSearchProviderId, number>();
  readonly #providerCooldowns = new Map<PublicSearchProviderId, { until: number; reason: "transient" }>();

  constructor(providers: readonly PublicSearchProvider[], options: CoordinatorOptions = {}) {
    this.#providers = providers;
    this.#now = options.now ?? Date.now;
    this.#perProviderTimeoutMs = options.perProviderTimeoutMs ?? SEARCH_BUDGET.searchProviderTimeoutMs;
    this.#totalSearchTimeoutMs = options.totalSearchTimeoutMs ?? SEARCH_BUDGET.searchTotalTimeoutMs;
    this.#maxProviderAttempts = options.maxProviderAttempts ?? SEARCH_BUDGET.maxSearchProviderAttempts;
  }

  configuredProviderIds(): readonly PublicSearchProviderId[] {
    return this.#providers.filter(provider => provider.isConfigured()).map(provider => provider.id);
  }

  #keyCooldown(provider: PublicSearchProvider, keyIndex: number): Cooldown | undefined {
    const cooldown = this.#keyCooldowns.get(`${provider.id}:${keyIndex}`);
    return cooldown && cooldown.until > this.#now() ? cooldown : undefined;
  }

  #usableKeys(provider: PublicSearchProvider): { keys: number[]; lastReason?: SearchCooldownReason } {
    const keys: number[] = [];
    let lastReason: SearchCooldownReason | undefined;
    for (let index = 0; index < Math.max(1, provider.keyCount()); index++) {
      const cooldown = this.#keyCooldown(provider, index);
      if (cooldown) lastReason = cooldown.reason;
      else keys.push(index);
    }
    return { keys, ...(lastReason ? { lastReason } : {}) };
  }

  #providerCooled(provider: PublicSearchProvider): boolean {
    const cooldown = this.#providerCooldowns.get(provider.id);
    return Boolean(cooldown && cooldown.until > this.#now());
  }

  #available(provider: PublicSearchProvider): boolean {
    return provider.isConfigured() && !this.#providerCooled(provider) && this.#usableKeys(provider).keys.length > 0;
  }

  #recordFailure(provider: PublicSearchProvider, keyIndex: number, classified: Classified): void {
    if (classified.cooldown) {
      this.#keyCooldowns.set(`${provider.id}:${keyIndex}`, { until: this.#now() + classified.cooldown.ms, reason: classified.cooldown.reason });
    } else if (classified.transient) {
      const count = (this.#transientFailures.get(provider.id) ?? 0) + 1;
      this.#transientFailures.set(provider.id, count);
      if (count >= TRANSIENT_LIMIT) this.#providerCooldowns.set(provider.id, { until: this.#now() + 60_000, reason: "transient" });
    }
  }

  async search(query: SafePublicQuery, maxResults: number, deadline: number, signal?: AbortSignal): Promise<CoordinatorSearchResult> {
    const attempts: SearchProviderAttempt[] = [];
    const configuredCount = this.#providers.filter(provider => provider.isConfigured()).length;
    if (configuredCount === 0) {
      for (const provider of this.#providers) attempts.push({ provider: provider.id, status: "skipped-unconfigured", durationMs: 0 });
      return { status: "failed", reason: "dependency-unavailable", attempts };
    }
    const searchDeadline = configuredCount > 1 ? Math.min(deadline, Date.now() + this.#totalSearchTimeoutMs) : deadline;
    let attemptedProviders = 0;
    let sawEmpty = false;
    let firstFailure: { reason: PublicWebErrorCode; httpStatus?: number } | undefined;
    for (const [position, provider] of this.#providers.entries()) {
      if (signal?.aborted || Date.now() >= searchDeadline || attemptedProviders >= this.#maxProviderAttempts) break;
      if (!provider.isConfigured()) {
        attempts.push({ provider: provider.id, status: "skipped-unconfigured", durationMs: 0 });
        continue;
      }
      if (this.#providerCooled(provider)) {
        attempts.push({ provider: provider.id, status: "skipped-cooldown", durationMs: 0, cooldownReason: "transient" });
        continue;
      }
      const { keys, lastReason } = this.#usableKeys(provider);
      if (keys.length === 0) {
        attempts.push({ provider: provider.id, status: "skipped-cooldown", durationMs: 0, ...(lastReason ? { cooldownReason: lastReason } : {}) });
        continue;
      }
      attemptedProviders++;
      for (const keyIndex of keys) {
        const hasLater = this.#providers.slice(position + 1).some(next => this.#available(next));
        const attemptDeadline = hasLater ? Math.min(searchDeadline, Date.now() + this.#perProviderTimeoutMs) : searchDeadline;
        const started = this.#now();
        const base = { provider: provider.id, keyIndex, keyCount: provider.keyCount() } as const;
        try {
          const candidates = await provider.searchCandidates(query, maxResults, attemptDeadline, signal, keyIndex);
          const durationMs = Math.max(0, this.#now() - started);
          if (candidates.length > 0) {
            this.#transientFailures.delete(provider.id);
            attempts.push({ ...base, status: "ok", durationMs, candidateCount: candidates.length });
            return { status: "ok", provider: provider.id, candidates, attempts };
          }
          sawEmpty = true;
          attempts.push({ ...base, status: "empty", durationMs, candidateCount: 0 });
          break;
        } catch (error) {
          const err = asNetworkError(error);
          const classified = classify(err.code, err.httpStatus, err.retryAfterMs);
          this.#recordFailure(provider, keyIndex, classified);
          attempts.push({
            ...base,
            status: "failed",
            durationMs: Math.max(0, this.#now() - started),
            code: err.code,
            ...(err.httpStatus === undefined ? {} : { httpStatus: err.httpStatus }),
            ...(classified.cooldown ? { cooldownReason: classified.cooldown.reason } : {}),
          });
          firstFailure ??= { reason: err.code, ...(err.httpStatus === undefined ? {} : { httpStatus: err.httpStatus }) };
          if (!classified.cooldown || signal?.aborted || Date.now() >= searchDeadline) break;
        }
      }
    }
    if (sawEmpty) return { status: "empty", attempts };
    return { status: "failed", reason: firstFailure?.reason ?? "dependency-unavailable", ...(firstFailure?.httpStatus === undefined ? {} : { httpStatus: firstFailure.httpStatus }), attempts };
  }

  async extractUrls(urls: readonly string[], deadline: number, signal?: AbortSignal): Promise<Map<string, PageData>> {
    const results = new Map<string, PageData>();
    const wanted = new Set(urls.flatMap(url => normalizePublicHttpsUrl(url) ?? []));
    for (const provider of this.#providers) {
      if (signal?.aborted || Date.now() >= deadline || !provider.extractUrls || !this.#available(provider)) continue;
      const pending = [...wanted].filter(url => !results.has(url));
      if (pending.length === 0) break;
      for (const keyIndex of this.#usableKeys(provider).keys) {
        const extracted = await provider.extractUrls(pending, deadline, signal, keyIndex);
        for (const [key, page] of extracted) results.set(key, page);
        if (extracted.size > 0) break;
      }
    }
    return results;
  }
}
