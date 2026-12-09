import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import type { RequestOptions } from "node:https";
import { isPublicIp } from "../boundary/urls.ts";
import { extractReadablePage, type PageData } from "./html-extract.ts";
import { SEARCH_BUDGET } from "./search-budget.ts";

export type PublicWebErrorCode =
  | "denied"
  | "dependency-unavailable"
  | "challenge"
  | "http-status"
  | "invalid-response"
  | "network"
  | "timeout"
  | "too-large"
  | "unsupported-content-type";

export class PublicWebError extends Error {
  readonly code: PublicWebErrorCode;
  readonly httpStatus?: number;

  constructor(code: PublicWebErrorCode, message: string, httpStatus?: number) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.name = "PublicWebError";
  }
}

export type ResolvedAddress = Readonly<{ address: string; family: 4 | 6 }>;
export type DnsResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

type WireResponse = Readonly<{
  statusCode: number;
  headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  body: AsyncIterable<Uint8Array>;
  destroy(): void;
}>;
type WireRequest = {
  once(event: "error", listener: (error: Error) => void): void;
  end(body?: Uint8Array): void;
  destroy(error?: Error): void;
};
type DialOptions = Readonly<{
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

type FetcherOptions = Readonly<{ timeoutMs?: number; maxBytes?: number; maxRedirects?: number }>;

export function asNetworkError(error: unknown): PublicWebError {
  return error instanceof PublicWebError
    ? error
    : new PublicWebError("network", error instanceof Error ? error.message : "Network failure");
}

function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

function ensureTime(deadline: number): void {
  if (Date.now() >= deadline) throw new PublicWebError("timeout", "Public request timed out");
}

async function withSignal<T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  ensureTime(deadline);
  if (signal?.aborted) throw new PublicWebError("timeout", "Public request was cancelled");
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
    const cancel = () => { cleanup(); reject(new PublicWebError("timeout", "Public request was cancelled")); };
    const timer = setTimeout(() => { cleanup(); reject(new PublicWebError("timeout", "Public request timed out")); }, remaining(deadline));
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(asNetworkError(error)); });
  });
}

function hostMatchesAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, "");
  return allowlist.some(entry => {
    const suffix = entry.toLowerCase().replace(/^\.+|\.+$/gu, "");
    return host === suffix || host.endsWith(`.${suffix}`);
  });
}

function validateUrl(text: string): URL {
  let url: URL;
  try { url = new URL(text); } catch { throw new PublicWebError("denied", "Invalid public URL"); }
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || (isIP(unbracketed) !== 0 && !isPublicIp(unbracketed))) {
    throw new PublicWebError("denied", "Only public HTTPS URLs are allowed");
  }
  return url;
}

function header(headers: WireResponse["headers"], name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return typeof value === "string" ? value : value?.[0];
}

function contentType(headers: WireResponse["headers"]): string {
  return (header(headers, "content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

function rejectCompression(response: WireResponse): void {
  const encoding = header(response.headers, "content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") {
    response.destroy();
    throw new PublicWebError("invalid-response", "Compressed responses are not accepted");
  }
}

async function readBounded(response: WireResponse, limit: number, deadline: number, signal?: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const iterator = response.body[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await withSignal(iterator.next(), deadline, signal);
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        response.destroy();
        throw new PublicWebError("too-large", "Public response exceeded the byte limit");
      }
      chunks.push(next.value);
    }
  } catch (error) {
    response.destroy();
    throw error;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

const testHookToken = Symbol("PublicHttpFetcher.testHook");

const systemResolver: DnsResolver = (hostname) => new Promise((resolve, reject) => {
  dnsLookup(hostname, { all: true, verbatim: true }, (error, values) => {
    if (error) reject(error);
    else resolve(values.flatMap((value) => value.family === 4 || value.family === 6 ? [{ address: value.address, family: value.family }] : []));
  });
});

const systemDial: HttpDial = (options, onResponse) => {
  const requestOptions: RequestOptions & { autoSelectFamily: boolean } = {
    autoSelectFamily: false,
    agent: false,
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
  const request = httpsRequest(requestOptions, (response) => onResponse({
    statusCode: response.statusCode ?? 0,
    headers: response.headers,
    body: response,
    destroy: () => response.destroy(),
  }));
  return request;
};

export class PublicHttpFetcher {
  readonly #resolver: DnsResolver;
  readonly #dial: HttpDial;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #maxRedirects: number;

  constructor(options: FetcherOptions = {}, internal?: { token: symbol; resolver: DnsResolver; dial: HttpDial }) {
    if (internal && internal.token !== testHookToken) throw new PublicWebError("denied", "Invalid HTTP test hook");
    this.#resolver = internal?.resolver ?? systemResolver;
    this.#dial = internal?.dial ?? systemDial;
    this.#timeoutMs = options.timeoutMs ?? SEARCH_BUDGET.pageTimeoutMs;
    this.#maxBytes = options.maxBytes ?? SEARCH_BUDGET.pageBytes;
    this.#maxRedirects = options.maxRedirects ?? 3;
    if (!Number.isFinite(this.#timeoutMs) || this.#timeoutMs <= 0 || this.#timeoutMs > SEARCH_BUDGET.supplementMs || !Number.isInteger(this.#maxBytes) || this.#maxBytes < 1 || this.#maxBytes > SEARCH_BUDGET.pageBytes || !Number.isInteger(this.#maxRedirects) || this.#maxRedirects < 0 || this.#maxRedirects > 3) {
      throw new PublicWebError("denied", "Invalid public request limits");
    }
  }

  static forTesting(resolver: DnsResolver, dial: HttpDial, options: FetcherOptions = {}): PublicHttpFetcher {
    return new PublicHttpFetcher(options, { token: testHookToken, resolver, dial });
  }

  get timeoutMs(): number {
    return this.#timeoutMs;
  }

  async fetch(url: string): Promise<PageData> {
    return this.fetchByDeadline(url, Date.now() + this.#timeoutMs);
  }

  async fetchByDeadline(url: string, deadline: number, signal?: AbortSignal): Promise<PageData> {
    const response = await this.#send(url, "GET", {}, undefined, deadline, 0, signal);
    const type = contentType(response.headers);
    if (type !== "text/html" && type !== "text/plain") {
      response.destroy();
      throw new PublicWebError("unsupported-content-type", "Public page is not HTML or plain text");
    }
    rejectCompression(response);
    const bytes = await readBounded(response, this.#maxBytes, deadline, signal);
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return extractReadablePage(raw, response.url, type);
  }

  async fetchBinaryByDeadline(
    url: string,
    deadline: number,
    options?: { maxBytes?: number; accept?: string; allowedHosts?: readonly string[] },
    signal?: AbortSignal,
  ): Promise<{ url: string; contentType: string; bytes: Uint8Array }> {
    const limit = options?.maxBytes ?? this.#maxBytes;
    if (!Number.isInteger(limit) || limit < 1 || limit > 4 * 1024 * 1024) {
      throw new PublicWebError("denied", "Invalid binary response limit");
    }
    const response = await this.#send(
      url,
      "GET",
      { accept: options?.accept ?? "image/png,image/jpeg,image/webp,image/gif" },
      undefined,
      deadline,
      0,
      signal,
      options?.allowedHosts,
    );
    rejectCompression(response);
    const bytes = await readBounded(response, limit, deadline, signal);
    return { url: response.url, contentType: contentType(response.headers), bytes };
  }

  async postJson(url: string, headers: Readonly<Record<string, string>>, body: unknown, deadline: number, signal?: AbortSignal): Promise<unknown> {
    const encoded = new TextEncoder().encode(JSON.stringify(body));
    const response = await this.#send(url, "POST", { ...headers, "content-type": "application/json" }, encoded, deadline, 0, signal);
    rejectCompression(response);
    if (contentType(response.headers) !== "application/json") {
      response.destroy();
      throw new PublicWebError("invalid-response", "Search returned a non-JSON response");
    }
    const bytes = await readBounded(response, this.#maxBytes, deadline, signal);
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new PublicWebError("invalid-response", "Search returned invalid JSON");
    }
  }

  async #send(
    urlText: string,
    method: "GET" | "POST",
    headers: Readonly<Record<string, string>>,
    body: Uint8Array | undefined,
    deadline: number,
    redirects: number,
    signal?: AbortSignal,
    allowedHosts?: readonly string[],
  ): Promise<WireResponse & { url: string }> {
    if (signal?.aborted) throw new PublicWebError("timeout", "Public request was cancelled");
    ensureTime(deadline);
    const url = validateUrl(urlText);
    if (allowedHosts && !hostMatchesAllowlist(url.hostname, allowedHosts)) {
      throw new PublicWebError("denied", "Destination host is not in allowlist");
    }
    const addresses = await withSignal(this.#resolver(url.hostname), deadline, signal);
    if (signal?.aborted) throw new PublicWebError("timeout", "Public request was cancelled");
    if (addresses.length === 0 || addresses.some((entry) => entry.family !== isIP(entry.address) || !isPublicIp(entry.address))) {
      throw new PublicWebError("denied", "Destination DNS includes a non-public address");
    }
    const pinned = addresses[0];
    if (!pinned) throw new PublicWebError("denied", "No public destination");
    const response = await new Promise<WireResponse>((resolve, reject) => {
      let request: WireRequest | undefined;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        request?.destroy(error);
        reject(error);
      };
      const cancel = () => fail(new PublicWebError("timeout", "Public request was cancelled"));
      const timer = setTimeout(() => fail(new PublicWebError("timeout", "Public request timed out")), remaining(deadline));
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) {
        cancel();
        return;
      }
      try {
        request = this.#dial({
          protocol: "https:",
          hostname: url.hostname,
          port: 443,
          path: `${url.pathname}${url.search}`,
          method,
          servername: url.hostname,
          headers: { accept: method === "POST" ? "application/json" : "text/html,text/plain", "accept-encoding": "identity", ...headers },
          lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
        }, (value) => {
          if (settled) {
            value.destroy();
            return;
          }
          settled = true;
          cleanup();
          resolve(value);
        });
        request.once("error", (error) => {
          if (!settled) fail(asNetworkError(error));
        });
        request.end(body);
      } catch (error) {
        fail(asNetworkError(error));
      }
    });
    if (header(response.headers, "cf-mitigated")?.trim().toLowerCase() === "challenge") {
      response.destroy();
      throw new PublicWebError("challenge", "Public site requires a browser challenge", response.statusCode);
    }
    if (response.statusCode >= 300 && response.statusCode < 400) {
      response.destroy();
      const location = header(response.headers, "location");
      if (method !== "GET" || !location || redirects >= this.#maxRedirects) {
        throw new PublicWebError("http-status", "Invalid or excessive redirect", response.statusCode);
      }
      return this.#send(new URL(location, url).href, method, headers, body, deadline, redirects + 1, signal, allowedHosts);
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.destroy();
      throw new PublicWebError("http-status", "Public request returned an unsuccessful HTTP status", response.statusCode);
    }
    return Object.assign(response, { url: url.href });
  }
}
