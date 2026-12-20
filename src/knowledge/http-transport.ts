import { Agent as HttpsAgent, request as httpsRequest, type AgentOptions, type RequestOptions } from "node:https";
import type { PublicWebErrorCode } from "./http-decode.ts";

export type ResolvedAddress = Readonly<{ address: string; family: 4 | 6 }>;
export type DnsResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export type WireResponse = Readonly<{
  statusCode: number;
  headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  body: AsyncIterable<Uint8Array>;
  destroy(): void;
}>;
export type WireRequest = {
  once(event: "error", listener: (error: Error) => void): void;
  end(body?: Uint8Array): void;
  destroy(error?: Error): void;
};
export type DialOptions = Readonly<{
  protocol: "https:";
  hostname: string;
  port: 443;
  path: string;
  method: "GET" | "POST";
  servername: string;
  headers: Readonly<Record<string, string>>;
  lookup: (hostname: string, options: unknown, callback: (error: Error | null, address?: string, family?: number) => void) => void;
}>;
export type HttpDial = (options: DialOptions, response: (value: WireResponse) => void) => WireRequest;

export type CachedDnsOptions = Readonly<{
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}>;

type DnsCacheEntry = Readonly<{
  addresses: readonly ResolvedAddress[];
  expiresAt: number;
}>;

export type NegativeFailureCode =
  | PublicWebErrorCode
  | "no-readable-text"
  | "offset-out-of-range"
  | "cancelled"
  | "invalid-url"
  | "url-limit"
  | "invalid-offset";
export type CachedNegativeResult =
  | Readonly<{ kind: "denied"; code: "denied" }>
  | Readonly<{ kind: "empty"; code: "no-readable-text" }>
  | Readonly<{ kind: "failed"; code: "unsupported-content-type" | "too-large" }>;

type NegativeCacheEntry = Readonly<{
  result: CachedNegativeResult;
  expiresAt: number;
}>;

export type NegativeUrlCacheOptions = Readonly<{
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}>;

function setBoundedLru<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createCachedDnsResolver(baseResolver: DnsResolver, options: CachedDnsOptions = {}): DnsResolver {
  const ttlMs = options.ttlMs ?? 30_000;
  const maxEntries = options.maxEntries ?? 256;
  const now = options.now ?? Date.now;
  const cache = new Map<string, DnsCacheEntry>();

  return async (hostname: string): Promise<readonly ResolvedAddress[]> => {
    if (ttlMs <= 0 || maxEntries <= 0) return baseResolver(hostname);
    const key = hostname.toLowerCase().replace(/\.$/u, "");
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now()) {
      setBoundedLru(cache, key, cached, maxEntries);
      return cached.addresses;
    }
    if (cached) cache.delete(key);

    const addresses = await baseResolver(hostname);
    if (addresses.length > 0) {
      setBoundedLru(cache, key, { addresses, expiresAt: now() + ttlMs }, maxEntries);
    }
    return addresses;
  };
}

export function createKeepAliveDial(agentOptions: AgentOptions = {}): HttpDial {
  const agent = new HttpsAgent({
    keepAlive: true,
    maxSockets: 16,
    maxFreeSockets: 4,
    timeout: 30_000,
    ...agentOptions,
  });
  agent.on("free", (socket) => {
    socket.unref();
  });

  return (options, onResponse) => {
    const requestOptions: RequestOptions & { autoSelectFamily: boolean } = {
      autoSelectFamily: false,
      agent,
      protocol: options.protocol,
      hostname: options.hostname,
      port: options.port,
      path: options.path,
      method: options.method,
      servername: options.servername,
      headers: options.headers,
      lookup: (_hostname, _options, callback) => options.lookup(options.hostname, {}, (error, address, family) => {
        if (error || !address || !family) callback(error ?? new Error("Pinned address missing"), "", 0);
        else callback(null, address, family);
      }),
    };
    return httpsRequest(requestOptions, (response) => onResponse({
      statusCode: response.statusCode ?? 0,
      headers: response.headers,
      body: response,
      destroy: () => response.destroy(),
    }));
  };
}

function toCacheableNegativeResult(
  code: NegativeFailureCode,
  options?: Readonly<{ cloudExtractable?: boolean; httpStatus?: number }>,
): CachedNegativeResult | undefined {
  if (code === "denied") {
    return options?.cloudExtractable ? undefined : { kind: "denied", code: "denied" };
  }
  if (code === "unsupported-content-type" || code === "too-large") {
    return { kind: "failed", code };
  }
  if (code === "no-readable-text") {
    return { kind: "empty", code };
  }
  return undefined;
}

export class NegativeUrlCache {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, NegativeCacheEntry>();

  constructor(options: NegativeUrlCacheOptions = {}) {
    this.#ttlMs = options.ttlMs ?? 60_000;
    this.#maxEntries = options.maxEntries ?? 64;
    this.#now = options.now ?? Date.now;
  }

  get(key: string): CachedNegativeResult | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    setBoundedLru(this.#entries, key, entry, this.#maxEntries);
    return entry.result;
  }

  set(
    key: string,
    code: NegativeFailureCode,
    options?: Readonly<{ cloudExtractable?: boolean; httpStatus?: number }>,
  ): void {
    if (this.#ttlMs <= 0 || this.#maxEntries <= 0) return;
    const result = toCacheableNegativeResult(code, options);
    if (!result) return;
    setBoundedLru(this.#entries, key, { result, expiresAt: this.#now() + this.#ttlMs }, this.#maxEntries);
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }
}
