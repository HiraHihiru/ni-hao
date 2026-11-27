import { lookup as dnsLookup } from "node:dns";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import type { RequestOptions } from "node:https";
import { load } from "cheerio";
import { SEARCH_BUDGET } from "./search-budget.ts";

export type PageSection = Readonly<{ title: string; offset: number }>;
export type PageData = Readonly<{ title: string; url: string; text: string; sections?: readonly PageSection[] }>;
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

const queryValues = new WeakMap<SafePublicQuery, string>();
const queryGuard = Symbol("SafePublicQuery");

export function hasPrivateCredential(value: string): boolean {
  // boundary-ok(security-dlp): credential and secret leak detection regex | owner: qqbot
  return /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|\b(?:tvly|sk|key)[-_][A-Za-z0-9_-]{8,}\b|\b(?:api[_ -]?key|access[_ -]?token|token|password|secret|credential)\s*(?:is\s+|[:=]\s*)\S+|\b(?:token|password|secret|credential)\s+(?=[A-Za-z0-9_-]{8,}\b)(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+|\bbearer\s+(?!token\b)[A-Za-z0-9._~+/-]{8,}|(?:密码|验证码|密钥|口令|令牌)(?:\s*(?:是|为|[:：=])\s*|\s+)\S+/iu.test(value);
}

const OVERLAP_STOPWORDS = new Set(["the", "and", "for", "with", "how", "what", "why", "who", "when", "where", "are", "is"]);

function proposalTokens(value: string): string[] {
  return value
    .toLocaleLowerCase()
    .split(/[\s./\-_,，。！？；：、()（）[\]【】「」《》"'`]+/u)
    .filter(Boolean);
}

function hasQuestionOverlap(tokens: readonly string[], normalizedQuestion: string): boolean {
  const questionAscii = normalizedQuestion.match(/[a-z0-9]{2,}/gu) ?? [];
  const asciiMatches = (token: string): boolean => {
    if (OVERLAP_STOPWORDS.has(token)) return false;
    if (normalizedQuestion.includes(token)) return true;
    return token.length >= 4 && questionAscii.some(q => q.length >= 4 && (token.startsWith(q) || q.startsWith(token)));
  };
  for (const token of tokens) {
    if (token.length < 2) continue;
    if (/^[a-z0-9]+$/u.test(token)) {
      if (asciiMatches(token)) return true;
      continue;
    }
    for (const run of token.match(/\p{Script=Han}{2,}/gu) ?? []) {
      if (normalizedQuestion.includes(run)) return true;
      for (let i = 0; i <= run.length - 2; i++) {
        if (normalizedQuestion.includes(run.slice(i, i + 2))) return true;
      }
    }
    for (const ascii of token.match(/[a-z0-9]{2,}/gu) ?? []) {
      if (asciiMatches(ascii)) return true;
    }
  }
  return false;
}

function boundQuestionPrefix(value: string, max = 160): string {
  if (value.length <= max) return value;
  const slice = value.slice(0, max);
  const half = Math.floor(max / 2);
  let cut = -1;
  for (let i = slice.length - 1; i >= half; i--) {
    if (/[\s，。！？；：、,.;!?]/u.test(slice[i]!)) {
      cut = i;
      break;
    }
  }
  if (cut >= half) return slice.slice(0, cut).trim();
  if (/[A-Za-z0-9]/u.test(value[max] ?? "") && /[A-Za-z0-9]$/u.test(slice)) {
    const trimmed = slice.replace(/[A-Za-z0-9]+$/u, "").trim();
    if (trimmed.length >= half) return trimmed;
  }
  return slice.trim();
}

export class SafePublicQuery {
  value(): string { return queryValues.get(this)!; }

  private constructor(value: string, guard: symbol) {
    if (guard !== queryGuard || !isSafeQuery(value)) {
      throw new PublicWebError("denied", "SafePublicQuery must be created by the public query planner");
    }
    queryValues.set(this, value);
    Object.freeze(this);
  }

  static fromQuestion(question: string): SafePublicQuery | undefined {
    return this.fromProposal(question, question);
  }

  static fromProposal(
    question: string,
    proposal: string,
    publicContext?: readonly string[],
    privateContext?: readonly string[],
  ): SafePublicQuery | undefined {
    if (typeof question !== "string" || typeof proposal !== "string") return undefined;
    if (hasPrivateCredential(question) || /\b\d{5,}\b/u.test(question)) return undefined;
    const query = proposal.replace(/\s+/gu, " ").trim();
    if (!query.length || hasPrivateCredential(query) || /https?:\/\/|[A-Za-z]:[\\/]|\\\\|(?:\b\d{5,}\b)/iu.test(query)) return undefined;
    const normalizedQuestionText = question.replace(/\s+/gu, " ").trim();
    const normalizedQuestion = normalizedQuestionText.toLocaleLowerCase();
    const tokens = proposalTokens(query);
    if (!tokens.length) return undefined;

    let hasLeak = false;
    for (const canary of query.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/gu) ?? []) {
      if (!normalizedQuestionText.includes(canary)) {
        hasLeak = true;
        break;
      }
    }

    const privateOnlyAscii = new Set<string>();
    let publicAllowLower = "";
    let privateJoined = "";
    if (privateContext?.length) {
      publicAllowLower = [normalizedQuestionText, ...(publicContext ?? [])].join("\n").toLocaleLowerCase();
      privateJoined = privateContext.join("\n").toLocaleLowerCase();
      for (const token of privateJoined.match(/[a-z0-9][a-z0-9_-]{2,}/giu) ?? []) {
        if (!OVERLAP_STOPWORDS.has(token) && !publicAllowLower.includes(token)) privateOnlyAscii.add(token);
      }
      if (!hasLeak) {
        const queryAscii = query.toLocaleLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/giu) ?? [];
        if (queryAscii.some(token => privateOnlyAscii.has(token))) hasLeak = true;
      }
      if (!hasLeak) {
        for (const han of query.match(/\p{Script=Han}{2,}/gu) ?? []) {
          if (!publicAllowLower.includes(han) && privateJoined.includes(han)) {
            hasLeak = true;
            break;
          }
          if (han.length >= 4) {
            for (let i = 0; i <= han.length - 3; i++) {
              const tri = han.slice(i, i + 3);
              if (!publicAllowLower.includes(tri) && privateJoined.includes(tri)) {
                hasLeak = true;
                break;
              }
            }
            if (hasLeak) break;
          }
        }
      }
    }

    const overlapsQuestion = hasQuestionOverlap(tokens, normalizedQuestion);
    if (hasLeak) {
      if (!overlapsQuestion) return undefined;
      if (isSafeQuery(normalizedQuestionText)) return new SafePublicQuery(normalizedQuestionText, queryGuard);
      const boundedQuestion = boundQuestionPrefix(normalizedQuestionText);
      if (boundedQuestion && isSafeQuery(boundedQuestion)) return new SafePublicQuery(boundedQuestion, queryGuard);
      const cleanParts = query.split(/\s+/u).filter(part => {
        if (!isSafeQuery(part)) return false;
        const canaries = part.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/gu) ?? [];
        if (canaries.some(canary => !normalizedQuestionText.includes(canary))) return false;
        if (privateOnlyAscii.size && (part.toLocaleLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/giu) ?? []).some(t => privateOnlyAscii.has(t))) return false;
        if (privateJoined && (part.match(/\p{Script=Han}{2,}/gu) ?? []).some(h => !publicAllowLower.includes(h) && privateJoined.includes(h))) return false;
        return hasQuestionOverlap(proposalTokens(part), normalizedQuestion);
      });
      if (!cleanParts.length) return undefined;
      const filtered = boundQuestionPrefix(cleanParts.join(" "));
      return filtered && isSafeQuery(filtered) ? new SafePublicQuery(filtered, queryGuard) : undefined;
    }

    if (publicContext?.length && !overlapsQuestion) return undefined;
    const questionHasAsciiTerms = (normalizedQuestion.match(/[a-z0-9]{2,}/gu) ?? []).some(token => !OVERLAP_STOPWORDS.has(token));
    const isCrossLingual = !questionHasAsciiTerms
      && /\p{Script=Han}/u.test(normalizedQuestion)
      && /^[a-z0-9\s.,:+/#@&()"'-]+$/iu.test(query)
      && /[a-z]{2,}/iu.test(query);
    if (!overlapsQuestion && !isCrossLingual) return undefined;

    if (isSafeQuery(query)) return new SafePublicQuery(query, queryGuard);
    const boundedProposal = boundQuestionPrefix(query);
    if (boundedProposal && isSafeQuery(boundedProposal)) return new SafePublicQuery(boundedProposal, queryGuard);
    const boundedQuestion = boundQuestionPrefix(normalizedQuestionText);
    return boundedQuestion && isSafeQuery(boundedQuestion) ? new SafePublicQuery(boundedQuestion, queryGuard) : undefined;
  }
}

function isSafeQuery(value: string): boolean {
  return value.length > 0 && value.length <= 160 && !hasPrivateCredential(value) && !/https?:\/\/|[A-Za-z]:[\\/]|\\\\|(?:\b\d{5,}\b)/iu.test(value);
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
    if (!Number.isFinite(this.#timeoutMs) || this.#timeoutMs <= 0 || this.#timeoutMs > SEARCH_BUDGET.supplementMs || !Number.isInteger(this.#maxBytes) || this.#maxBytes < 1 || this.#maxBytes > SEARCH_BUDGET.pageBytes || !Number.isInteger(this.#maxRedirects) || this.#maxRedirects < 0 || this.#maxRedirects > 3) throw new PublicWebError("denied", "Invalid public request limits");
  }

  static forTesting(resolver: DnsResolver, dial: HttpDial, options: FetcherOptions = {}): PublicHttpFetcher {
    return new PublicHttpFetcher(options, { token: testHookToken, resolver, dial });
  }

  get timeoutMs(): number { return this.#timeoutMs; }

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
    if (type === "text/plain") return { title: new URL(response.url).hostname, url: response.url, text: readableText(raw) };
    const parsed = parseHtml(raw);
    return { title: parsed.title || new URL(response.url).hostname, url: response.url, text: parsed.text, ...(parsed.sections.length ? { sections: parsed.sections } : {}) };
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

  async #send(urlText: string, method: "GET" | "POST", headers: Readonly<Record<string, string>>, body: Uint8Array | undefined, deadline: number, redirects: number, signal?: AbortSignal): Promise<WireResponse & { url: string }> {
    if (signal?.aborted) throw new PublicWebError("timeout", "Public request was cancelled");
    ensureTime(deadline);
    const url = validateUrl(urlText);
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
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
      const fail = (error: Error) => { if (settled) return; settled = true; cleanup(); request?.destroy(error); reject(error); };
      const cancel = () => fail(new PublicWebError("timeout", "Public request was cancelled"));
      const timer = setTimeout(() => fail(new PublicWebError("timeout", "Public request timed out")), remaining(deadline));
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) { cancel(); return; }
      try {
      request = this.#dial({
        protocol: "https:", hostname: url.hostname, port: 443,
        path: `${url.pathname}${url.search}`, method, servername: url.hostname,
        headers: { accept: method === "POST" ? "application/json" : "text/html,text/plain", "accept-encoding": "identity", ...headers },
        lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
      }, (value) => { if (settled) { value.destroy(); return; } settled = true; cleanup(); resolve(value); });
      request.once("error", (error) => { if (!settled) fail(asNetworkError(error)); });
      request.end(body);
      } catch (error) { fail(asNetworkError(error)); }
    });
    if (header(response.headers, "cf-mitigated")?.trim().toLowerCase() === "challenge") {
      response.destroy();
      throw new PublicWebError("challenge", "Public site requires a browser challenge", response.statusCode);
    }
    if (response.statusCode >= 300 && response.statusCode < 400) {
      response.destroy();
      const location = header(response.headers, "location");
      if (method !== "GET" || !location || redirects >= this.#maxRedirects) throw new PublicWebError("http-status", "Invalid or excessive redirect", response.statusCode);
      return this.#send(new URL(location, url).href, method, headers, body, deadline, redirects + 1, signal);
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.destroy();
      throw new PublicWebError("http-status", "Public request returned an unsuccessful HTTP status", response.statusCode);
    }
    return Object.assign(response, { url: url.href });
  }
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
    autoSelectFamily: false, agent: false,
    protocol: options.protocol, hostname: options.hostname, port: options.port, path: options.path,
    method: options.method, servername: options.servername, headers: options.headers,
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

export function isPublicIp(address: string): boolean {
  if (isIP(address) === 4) {
    const bytes = address.split(".").map(Number);
    const blocked: ReadonlyArray<readonly [readonly number[], number]> = [
      [[0], 8], [[10], 8], [[100, 64], 10], [[127], 8], [[169, 254], 16],
      [[172, 16], 12], [[192, 0, 0], 24], [[192, 0, 2], 24], [[192, 31, 196], 24],
      [[192, 52, 193], 24], [[192, 88, 99], 24], [[192, 168], 16], [[192, 175, 48], 24],
      [[198, 18], 15], [[198, 51, 100], 24], [[203, 0, 113], 24], [[224], 3],
    ];
    return !blocked.some(([prefix, bits]) => cidrMatch(bytes, prefix, bits));
  }
  if (isIP(address) !== 6) return false;
  const bytes = ipv6Bytes(address);
  if (!bytes || !cidrMatch(bytes, [0x20], 3)) return false;
  return !cidrMatch(bytes, [0x20, 0x01, 0x00], 23) &&
    !cidrMatch(bytes, [0x20, 0x01, 0x0d, 0xb8], 32) &&
    !cidrMatch(bytes, [0x20, 0x02], 16) &&
    !cidrMatch(bytes, [0x3f, 0xfe], 16) && !cidrMatch(bytes, [0x3f, 0xff, 0x00], 20);
}

function cidrMatch(value: readonly number[], prefix: readonly number[], bits: number): boolean {
  for (let bit = 0; bit < bits; bit++) {
    if (((value[Math.floor(bit / 8)] ?? 0) >> (7 - bit % 8) & 1) !== ((prefix[Math.floor(bit / 8)] ?? 0) >> (7 - bit % 8) & 1)) return false;
  }
  return true;
}

function ipv6Bytes(address: string): number[] | undefined {
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const expand = (part: string): string[] => {
    if (!part.includes(".")) return [part];
    const octets = part.split(".").map(Number);
    return [((octets[0]! << 8) | octets[1]!).toString(16), ((octets[2]! << 8) | octets[3]!).toString(16)];
  };
  const groups = [...left.flatMap(expand), ...Array(Math.max(0, 8 - left.flatMap(expand).length - right.flatMap(expand).length)).fill("0"), ...right.flatMap(expand)];
  if (groups.length !== 8) return undefined;
  return groups.flatMap((group) => { const value = Number.parseInt(group, 16); return [value >> 8, value & 255]; });
}

function header(headers: WireResponse["headers"], name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return typeof value === "string" ? value : value?.[0];
}
function contentType(headers: WireResponse["headers"]): string { return (header(headers, "content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase(); }
function rejectCompression(response: WireResponse): void {
  const encoding = header(response.headers, "content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") { response.destroy(); throw new PublicWebError("invalid-response", "Compressed responses are not accepted"); }
}
async function readBounded(response: WireResponse, limit: number, deadline: number, signal?: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []; let total = 0;
  const iterator = response.body[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await withSignal(iterator.next(), deadline, signal);
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) { response.destroy(); throw new PublicWebError("too-large", "Public response exceeded the byte limit"); }
      chunks.push(next.value);
    }
  } catch (error) { response.destroy(); throw error; }
  const output = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}
function parseHtml(html: string): { title: string; text: string; sections: PageSection[] } {
  const document = load(html);
  const title = normalize(document("title").first().text());
  document("script,style,noscript,template").remove();
  document("nav,aside,header,footer,form,[role=navigation]").remove();
  const mains = document("main,[role=main]").filter((_, element) => document(element).parents("main,[role=main]").length === 0);
  const articles = document("article").filter((_, element) => document(element).parents("article").length === 0);
  const root = mains.length ? mains : articles.length ? articles : document("body");
  const headings = root.find("h1,h2,h3,h4,h5,h6").filter((_, element) => normalize(document(element).text()).length > 0).slice(0, 100);
  const titles = headings.map((_, element) => normalize(document(element).text()).slice(0, 100)).get();
  const marker = `\uFDD0${randomUUID()}\uFDD1`;
  headings.prepend(marker);
  root.find("br").replaceWith("\n");
  root.find("p,li,h1,h2,h3,h4,h5,h6,pre,blockquote,tr,dd,dt,div,section,article,main,ul,ol,table").each((_, element) => { document(element).append("\n"); });
  root.each((_, element) => { document(element).append("\n"); });
  const lines: string[] = [];
  const sections: PageSection[] = [];
  let length = 0;
  let headingIndex = 0;
  let pending: string[] = [];
  for (const line of root.text().split(/\n+/u)) {
    const parts = line.split(marker);
    const value = normalize(parts.join(""));
    if (value && pending.length) {
      sections.push(...pending.map(title => ({ title, offset: length })));
      pending = [];
    }
    let prefix = parts[0]!;
    for (const part of parts.slice(1)) {
      const title = titles[headingIndex++]!;
      if (normalize(part)) {
        const preceding = normalize(prefix);
        const gap = preceding.length > 0 && (/\s$/u.test(prefix) || /^\s/u.test(part)) ? 1 : 0;
        sections.push({ title, offset: length + preceding.length + gap });
      } else pending.push(title);
      prefix += part;
    }
    if (value) {
      lines.push(value);
      length += value.length + 1;
    }
  }
  return { title, text: lines.join("\n"), sections };
}

const WINDOW_TARGET = 650;
const WINDOW_MAX = 900;
const WINDOW_SEPARATOR = "\n\n";
type TextWindow = Readonly<{ text: string }>;

function passageWindows(text: string): readonly TextWindow[] {
  const windows: TextWindow[] = [];
  const breaks = /(?:[。！？](?:["'”’)\]]+)?|[.!?](?:["'”’)\]]+)?(?=\s|$))|\n+/u;
  let start = 0;
  while (start < text.length) {
    while (start < text.length && /\s/u.test(text[start]!)) start++;
    if (start >= text.length) break;
    let end = Math.min(text.length, start + WINDOW_TARGET);
    if (end < text.length) {
      const searchFrom = start + Math.floor(WINDOW_TARGET * 0.55);
      const searchTo = Math.min(text.length, start + WINDOW_MAX);
      const match = breaks.exec(text.slice(searchFrom, searchTo));
      if (match) end = searchFrom + match.index + match[0].length;
      else {
        const space = text.lastIndexOf(" ", searchTo);
        end = space > searchFrom ? space + 1 : searchTo;
      }
    }
    const value = text.slice(start, end).trim();
    if (value) windows.push({ text: value });
    start = Math.max(end, start + 1);
  }
  return windows;
}

function evenlySpaced(total: number, count: number): readonly number[] {
  if (total <= 0) return [];
  if (count >= total) return Array.from({ length: total }, (_, index) => index);
  if (count <= 1) return [total - 1];
  return Array.from({ length: count }, (_, index) => Math.round(index * (total - 1) / (count - 1)));
}

function selectedLength(windows: readonly TextWindow[], selected: ReadonlySet<number>): number {
  let total = 0;
  for (const index of selected) total += windows[index]!.text.length;
  return total + Math.max(0, selected.size - 1) * WINDOW_SEPARATOR.length;
}

function assemble(windows: readonly TextWindow[], selected: ReadonlySet<number>, limit: number): string {
  let output = "";
  for (const index of [...selected].sort((left, right) => left - right)) {
    const separator = output ? WINDOW_SEPARATOR : "";
    const room = limit - output.length - separator.length;
    if (room <= 0) break;
    const text = windows[index]!.text.slice(0, room).trimEnd();
    if (text) output += separator + text;
  }
  return output;
}

export function selectPublicExcerpt(page: PageData, _question: string, maxChars = SEARCH_BUDGET.excerptChars): string {
  const text = page.text.trim();
  if (text.length <= maxChars) return text;
  const windows = passageWindows(text);
  if (windows.length === 0) return "";
  const coverageCount = Math.max(1, Math.ceil(maxChars / 3 / WINDOW_TARGET));
  const selected = new Set(evenlySpaced(windows.length, coverageCount));
  const fits = (index: number): boolean => selectedLength(windows, selected) + WINDOW_SEPARATOR.length + windows[index]!.text.length <= maxChars;
  const distributed = evenlySpaced(windows.length, Math.max(coverageCount, Math.ceil(maxChars / WINDOW_TARGET)));
  for (const index of distributed) {
    if (!selected.has(index) && fits(index)) selected.add(index);
  }
  return assemble(windows, selected, maxChars);
}

function readableText(value: string): string {
  return value.split(/\n+/u).map(normalize).filter(Boolean).join("\n");
}
function normalize(value: string): string { return value.replace(/\s+/gu, " ").trim(); }
function remaining(deadline: number): number { return Math.max(1, deadline - Date.now()); }
function ensureTime(deadline: number): void { if (Date.now() >= deadline) throw new PublicWebError("timeout", "Public request timed out"); }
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
function asNetworkError(error: unknown): PublicWebError { return error instanceof PublicWebError ? error : new PublicWebError("network", error instanceof Error ? error.message : "Network failure"); }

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

// boundary-ok(format-syntax): HTML challenge and anti-bot stub detector | owner: qqbot
const BLOCKING_PAGE = /\b(?:access denied|attention required|checking your browser|verify (?:that )?you are human|just a moment|enable javascript and cookies|403 forbidden|request (?:was )?blocked|cloudflare ray id|sorry, you have been blocked|complete the captcha)\b|访问被拒绝|请完成人机验证/iu;
// boundary-ok(format-syntax): HTML browser-gate stub detector | owner: qqbot
const UNSUPPORTED_BROWSER_PAGE = /\b(?:update your browser|unsupported browser|browser that isn['’]t supported)\b|请升级浏览器|不支持当前浏览器/iu;
// boundary-ok(format-syntax): HTML loading-stub detector | owner: qqbot
const LOADING_STUB_PAGE = /^(?:please wait|loading|redirecting|just a second|请稍候|正在跳转|加载中)[\s.。…!！]*$/iu;

export function isUnusableWebPage(title: string, text: string, url?: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || !/\p{L}/u.test(trimmed)) return true;
  const combined = `${title}\n${trimmed}`;
  if (trimmed.length <= 1200 && BLOCKING_PAGE.test(combined)) return true;
  if (url && /\/unsupportedbrowser(?:[/?#]|$)/iu.test(url)) return true;
  if (trimmed.length <= 600 && UNSUPPORTED_BROWSER_PAGE.test(combined)) return true;
  if (trimmed.length <= 80 && LOADING_STUB_PAGE.test(trimmed)) return true;
  if (/^-\s*YouTube$/iu.test(title.trim()) && trimmed.length < 300 && /About\s*Press\s*Copyright/iu.test(trimmed)) return true;
  return false;
}

function searchExcerpt(candidate: SearchCandidate, error?: PublicWebError): SearchPage | undefined {
  if (!candidate.content || (error && !["challenge", "http-status", "too-large", "unsupported-content-type", "invalid-response"].includes(error.code))) return undefined;
  const { title, url } = candidate;
  const text = readableText(candidate.content);
  if (isUnusableWebPage(title ?? "", text, url) ||
      hasPrivateCredential(text) || hasPrivateCredential(title ?? "")) return undefined;
  const source = new URL(url);
  if ([...source.searchParams].some(([name, value]) => hasPrivateCredential(`${name}=${value}`))) return undefined;
  return { title: title || source.hostname, url, text, source: "search-excerpt" };
}

export class TavilySearch {
  readonly #apiKey: string | undefined;
  readonly #fetcher: PublicHttpFetcher;
  readonly #maxResults: number;
  readonly #timeoutMs: number;

  constructor(config: Readonly<{ apiKey?: string; maxResults?: number; timeoutMs?: number }>, fetcher = new PublicHttpFetcher()) {
    if (!Number.isFinite(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch) || !Number.isFinite(config.timeoutMs ?? SEARCH_BUDGET.supplementMs) || (config.timeoutMs ?? SEARCH_BUDGET.supplementMs) <= 0) throw new PublicWebError("denied", "Invalid search limits");
    this.#apiKey = config.apiKey?.trim() || undefined;
    this.#maxResults = Math.max(1, Math.min(SEARCH_BUDGET.pagesPerSearch, Math.trunc(config.maxResults ?? SEARCH_BUDGET.pagesPerSearch)));
    this.#timeoutMs = Math.min(SEARCH_BUDGET.supplementMs, config.timeoutMs ?? SEARCH_BUDGET.supplementMs);
    this.#fetcher = fetcher;
  }

  async search(query: SafePublicQuery, deadline = Date.now() + this.#timeoutMs, signal?: AbortSignal): Promise<readonly string[]> {
    return (await this.#searchCandidates(query, deadline, signal)).map(candidate => candidate.url);
  }

  async #searchCandidates(query: SafePublicQuery, deadline: number, signal?: AbortSignal): Promise<readonly SearchCandidate[]> {
    if (!(query instanceof SafePublicQuery) || !queryValues.has(query)) throw new PublicWebError("denied", "A planned public query is required");
    if (!this.#apiKey) throw new PublicWebError("dependency-unavailable", "Tavily search is not configured");
    const raw = await this.#fetcher.postJson("https://api.tavily.com/search", { authorization: `Bearer ${this.#apiKey}` }, {
      query: queryValues.get(query), search_depth: "basic", max_results: this.#maxResults,
      include_answer: false, include_raw_content: false,
    }, deadline, signal);
    if (!raw || typeof raw !== "object" || !Array.isArray(Reflect.get(raw, "results"))) throw new PublicWebError("invalid-response", "Tavily response has an invalid shape");
    const candidates: SearchCandidate[] = [];
    for (const item of Reflect.get(raw, "results")) {
      if (!item || typeof item !== "object") throw new PublicWebError("invalid-response", "Tavily result has an invalid shape");
      const url = Reflect.get(item, "url");
      if (typeof url !== "string") throw new PublicWebError("invalid-response", "Tavily result URL is invalid");
      try { if (new URL(url).protocol !== "https:") continue; } catch { continue; }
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

  async supplement(question: string, proposedQuery = question, signal?: AbortSignal, seenCandidates = new Set<string>(), publicContext?: readonly string[], privateContext?: readonly string[]): Promise<SupplementResult> {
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
    const excerpts: SearchPage[] = [];
    const pageFailures: PageReadFailure[] = [];
    for (const [index, result] of settled.entries()) {
      const candidate = attempted[index]!;
      if (result.status === "fulfilled" && !isUnusableWebPage(result.value.title, result.value.text, result.value.url)) {
        pages.push(result.value);
        continue;
      }
      const error = result.status === "rejected" ? asNetworkError(result.reason) : undefined;
      const httpStatus = error?.httpStatus;
      pageFailures.push({ candidate: candidate.candidate, code: error?.code ?? "no-readable-text", ...(httpStatus === undefined ? {} : { httpStatus }) });
      if (!signal?.aborted) {
        const excerpt = searchExcerpt(candidate, error);
        if (excerpt) excerpts.push(excerpt);
      }
    }
    const diagnostics = pageFailures.length ? { pageFailures } : {};
    if (pages.length || excerpts.length) return { status: "evidence", pages: pages.length ? pages : excerpts, ...diagnostics };
    const first = pageFailures.find(failure => failure.code !== "no-readable-text");
    if (first && first.code !== "no-readable-text") {
      const { code, httpStatus } = first;
      return { status: "temporary-failure", phase: "page", reason: code, ...(httpStatus === undefined ? {} : { httpStatus }), ...diagnostics };
    }
    return { status: "no-evidence", ...diagnostics };
  }
}
