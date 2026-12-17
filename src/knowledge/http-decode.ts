import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";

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
  readonly cloudExtractable?: boolean;
  readonly retryAfterMs?: number;
  constructor(
    code: PublicWebErrorCode,
    message: string,
    httpStatus?: number,
    options?: Readonly<{ cloudExtractable?: boolean; retryAfterMs?: number }>,
  ) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    if (options?.cloudExtractable === true) this.cloudExtractable = true;
    if (options?.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    this.name = "PublicWebError";
  }
}

export function parseRetryAfterMs(headerValue: string | undefined, nowMs = Date.now()): number | undefined {
  const value = headerValue?.trim();
  if (!value) return undefined;
  let ms: number;
  if (/^\d+$/u.test(value)) ms = Number(value) * 1000;
  else {
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return undefined;
    ms = at - nowMs;
  }
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(3_600_000, Math.max(1_000, Math.trunc(ms)));
}

const CHARSET_MAP = new Map<string, string>([
  ["gb2312", "gb18030"], ["gbk", "gb18030"], ["gb18030", "gb18030"], ["x-gbk", "gb18030"],
  ["big5", "big5"], ["utf8", "utf-8"], ["utf-8", "utf-8"],
  ["latin1", "windows-1252"], ["iso-8859-1", "windows-1252"], ["iso8859-1", "windows-1252"], ["windows-1252", "windows-1252"],
  ["shift_jis", "shift-jis"], ["shift-jis", "shift-jis"], ["sjis", "shift-jis"],
  ["euc-jp", "euc-jp"], ["euc-kr", "euc-kr"], ["utf-16le", "utf-16le"], ["utf-16be", "utf-16be"],
]);

const isTooLarge = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "ERR_BUFFER_TOO_LARGE";
const isSpace = (ch: string | undefined): boolean => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";

function decompressLayer(current: Uint8Array, encoding: string, maxOutputBytes: number): Uint8Array {
  const opts = { maxOutputLength: maxOutputBytes };
  try {
    let out: Uint8Array;
    if (encoding === "gzip" || encoding === "x-gzip") out = gunzipSync(current, opts);
    else if (encoding === "br") out = brotliDecompressSync(current, opts);
    else if (encoding === "deflate") {
      try { out = inflateSync(current, opts); } catch (err) {
        if (isTooLarge(err)) throw err;
        out = inflateRawSync(current, opts);
      }
    } else throw new PublicWebError("invalid-response", "Unsupported content-encoding");
    if (out.byteLength > maxOutputBytes) throw new PublicWebError("too-large", "Decompressed response exceeded the byte limit");
    return out;
  } catch (err) {
    if (err instanceof PublicWebError) throw err;
    if (isTooLarge(err)) throw new PublicWebError("too-large", "Decompressed response exceeded the byte limit");
    throw new PublicWebError("invalid-response", "Failed to decompress response body");
  }
}

export function decompressBounded(bytes: Uint8Array, encodingHeader: string | undefined, maxOutputBytes: number): Uint8Array {
  if (!encodingHeader) return bytes;
  const layers = encodingHeader.split(",").map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0 && t !== "identity");
  if (layers.length > 2) throw new PublicWebError("invalid-response", "Too many content-encoding layers");
  let current = bytes;
  for (let i = layers.length - 1; i >= 0; i--) current = decompressLayer(current, layers[i]!, maxOutputBytes);
  return current;
}

function parseHeaderCharset(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const parts = header.split(";");
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!.trim();
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim().toLowerCase() !== "charset") continue;
    let val = part.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1).trim();
    if (val) return val.toLowerCase();
  }
  return undefined;
}

function parseMetaCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 4096))).toLowerCase();
  let pos = 0;
  while ((pos = head.indexOf("<meta", pos)) !== -1) {
    const end = head.indexOf(">", pos + 5);
    if (end === -1) break;
    const tag = head.slice(pos, end + 1);
    pos = end + 1;
    let idx = tag.indexOf("charset");
    if (idx === -1) continue;
    idx += 7;
    while (idx < tag.length && isSpace(tag[idx])) idx++;
    if (tag[idx] !== "=") continue;
    idx++;
    while (idx < tag.length && isSpace(tag[idx])) idx++;
    const quote = tag[idx] === '"' || tag[idx] === "'" ? tag[idx] : "";
    if (quote) idx++;
    const start = idx;
    while (idx < tag.length) {
      const ch = tag[idx]!;
      if (quote ? (ch === quote || ch === ";" || ch === ">") : (isSpace(ch) || ch === ";" || ch === ">" || ch === "/")) break;
      idx++;
    }
    const token = tag.slice(start, idx).trim();
    if (token) return token;
  }
  return undefined;
}

export function decodeTextBytes(bytes: Uint8Array, contentTypeHeader: string | undefined, isHtml: boolean): string {
  let payload = bytes;
  let rawCharset: string | undefined;
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    payload = bytes.subarray(3);
    rawCharset = "utf-8";
  } else if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    payload = bytes.subarray(2);
    rawCharset = "utf-16le";
  } else if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    payload = bytes.subarray(2);
    rawCharset = "utf-16be";
  } else {
    rawCharset = parseHeaderCharset(contentTypeHeader) ?? (isHtml ? parseMetaCharset(bytes) : undefined);
  }
  const label = rawCharset ? (CHARSET_MAP.get(rawCharset) ?? rawCharset) : "utf-8";
  try {
    return new TextDecoder(label, { fatal: false }).decode(payload);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(payload);
  }
}
