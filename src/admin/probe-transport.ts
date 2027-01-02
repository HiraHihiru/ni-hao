import type { LookupAddress, LookupOneOptions } from 'node:dns';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { pipeline, Readable, Transform } from 'node:stream';
import {
  constants as zlibConstants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
} from 'node:zlib';
import type { ResolvedProbeAddress } from './workspace-store-helpers.ts';

const DEFAULT_MAX_PROBE_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CONTENT_ENCODING_LAYERS = 2;

interface PinnedProbeIncomingResponse extends Readable {
  readonly statusCode?: number;
  readonly statusMessage?: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

interface PinnedProbeClientRequest {
  once(event: 'error', listener: (error: Error) => void): unknown;
  end(body?: Buffer): unknown;
  destroy(error?: Error): unknown;
}

type PinnedHttpsRequester = (
  options: RequestOptions,
  callback: (res: PinnedProbeIncomingResponse) => void,
) => PinnedProbeClientRequest;

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

function normalizePinnedHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  const withoutTrailingDot = lower.endsWith('.') ? lower.slice(0, -1) : lower;
  return withoutTrailingDot.startsWith('[') && withoutTrailingDot.endsWith(']')
    ? withoutTrailingDot.slice(1, -1)
    : withoutTrailingDot;
}

function createLookupError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function requestedFamily(options: number | LookupOneOptions | undefined): 4 | 6 | undefined {
  if (options === 4 || options === 6) return options;
  if (typeof options === 'object' && options !== null && (options.family === 4 || options.family === 6)) {
    return options.family;
  }
  return undefined;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

type PinnedLookupFunction = LookupFunction & {
  (hostname: string, callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void): void;
};

export function createPinnedLookup(
  expectedHostname: string,
  addresses: readonly ResolvedProbeAddress[],
): PinnedLookupFunction {
  const expected = normalizePinnedHost(expectedHostname);
  const pinned = [
    ...addresses.filter(entry => entry.family === 4),
    ...addresses.filter(entry => entry.family === 6),
  ].map(entry => ({ address: entry.address, family: entry.family }));

  return ((
    hostname: string,
    optionsOrCallback: number | LookupOneOptions | LookupCallback | undefined,
    maybeCallback?: LookupCallback,
  ) => {
    const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    if (!callback) return;

    const wantsAll = typeof options === 'object' && options !== null && Boolean(options.all);
    if (normalizePinnedHost(hostname) !== expected) {
      callback(createLookupError('ENOTFOUND', 'Unexpected DNS lookup for unvalidated hostname'), wantsAll ? [] : '', 4);
      return;
    }
    const family = requestedFamily(options);
    const matched = family ? pinned.filter(entry => entry.family === family) : pinned;
    if (matched.length === 0) {
      callback(createLookupError('ENOTFOUND', 'No pinned IP address available for requested address family'), wantsAll ? [] : '', 4);
      return;
    }
    if (wantsAll) {
      callback(null, matched.map(entry => ({ address: entry.address, family: entry.family })));
      return;
    }
    const first = matched[0]!;
    callback(null, first.address, first.family);
  }) as PinnedLookupFunction;
}

async function encodeFetchBody(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  throw new TypeError('Unsupported request body for pinned HTTPS probe');
}

function toNodeHeaders(source: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (source) {
    new Headers(source).forEach((value, key) => {
      out[key] = value;
    });
  }
  if (!('accept-encoding' in out)) {
    out['accept-encoding'] = 'identity';
  }
  return out;
}

function toWebHeaders(rawHeaders: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === 'string') {
      headers.append(key, value);
    }
  }
  return headers;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function parseContentEncodings(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const joined = Array.isArray(raw) ? raw.join(',') : raw;
  const layers = joined
    .split(',')
    .map(token => token.trim().toLowerCase())
    .filter(token => token.length > 0 && token !== 'identity');
  if (layers.length > MAX_CONTENT_ENCODING_LAYERS) {
    throw new TypeError('Too many content-encoding layers');
  }
  return layers;
}

function createDecompressor(encoding: string): Transform {
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return createGunzip({ flush: zlibConstants.Z_SYNC_FLUSH });
  }
  if (encoding === 'deflate') {
    return createInflate({ flush: zlibConstants.Z_SYNC_FLUSH });
  }
  if (encoding === 'br') {
    return createBrotliDecompress({ flush: zlibConstants.BROTLI_OPERATION_FLUSH });
  }
  if (encoding === 'zstd') {
    return createZstdDecompress();
  }
  throw new TypeError(`Unsupported content-encoding: ${encoding}`);
}

function createBoundedTransform(maxBytes: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        callback(new TypeError('Pinned HTTPS probe response exceeded byte limit'));
        return;
      }
      callback(null, chunk);
    },
  });
}

function buildResponseStream(
  res: PinnedProbeIncomingResponse,
  encodings: readonly string[],
  maxBytes: number,
): { output: Transform; webBody: ReadableStream<Uint8Array> } {
  const transforms = [
    ...encodings.slice().reverse().map(createDecompressor),
    createBoundedTransform(maxBytes),
  ];
  const output = transforms[transforms.length - 1]!;
  // Attach Readable.toWeb before pipeline so stream errors reject the consumer instead of firing unhandled.
  const webBody = Readable.toWeb(output) as ReadableStream<Uint8Array>;
  pipeline([res, ...transforms], () => {});
  return { output, webBody };
}

function toAbortErrorInstance(signal: AbortSignal | undefined): Error {
  const reason = signal ? abortError(signal) : new DOMException('The operation was aborted', 'AbortError');
  return reason instanceof Error ? reason : new Error(String(reason));
}

function createResponseFromIncoming(
  res: PinnedProbeIncomingResponse,
  status: number,
  maxResponseBytes: number,
  signal: AbortSignal | undefined,
): Response {
  const isNullBody = status === 101 || status === 204 || status === 205 || status === 304;
  if (isNullBody) {
    res.resume();
    return new Response(null, {
      status,
      statusText: res.statusMessage ?? '',
      headers: toWebHeaders(res.headers),
    });
  }

  const encodings = parseContentEncodings(res.headers['content-encoding']);
  const { output, webBody } = buildResponseStream(res, encodings, maxResponseBytes);

  if (signal) {
    const onStreamAbort = () => {
      const error = toAbortErrorInstance(signal);
      output.destroy(error);
      res.destroy(error);
    };
    const cleanup = () => signal.removeEventListener('abort', onStreamAbort);
    signal.addEventListener('abort', onStreamAbort, { once: true });
    output.once('close', cleanup);
    res.once('close', cleanup);
  }

  const responseHeaders = toWebHeaders(res.headers);
  if (encodings.length > 0) {
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
  }
  return new Response(webBody, {
    status,
    statusText: res.statusMessage ?? '',
    headers: responseHeaders,
  });
}

export function createPinnedHttpsFetch(
  expectedHostname: string,
  addresses: readonly ResolvedProbeAddress[],
  options?: {
    readonly maxResponseBytes?: number;
    readonly request?: PinnedHttpsRequester;
  },
): typeof fetch {
  const expected = normalizePinnedHost(expectedHostname);
  const pinnedLookup = createPinnedLookup(expectedHostname, addresses);
  const dial: PinnedHttpsRequester = options?.request ?? httpsRequest;
  const maxResponseBytes = options?.maxResponseBytes ?? DEFAULT_MAX_PROBE_RESPONSE_BYTES;
  const servername = isIP(expected) === 0 ? expected : undefined;

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' || normalizePinnedHost(url.hostname) !== expected) {
      throw new TypeError('Pinned HTTPS probe target mismatch');
    }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) throw abortError(signal);

    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = toNodeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = init?.body !== undefined
      ? await encodeFetchBody(init.body)
      : (input instanceof Request && input.body ? Buffer.from(await input.arrayBuffer()) : undefined);
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');

    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const requestOptions: RequestOptions = {
        agent: false,
        protocol: 'https:',
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        ...(servername !== undefined ? { servername } : {}),
        lookup: pinnedLookup,
      };

      const onPreHeaderAbort = () => {
        if (settled) return;
        settled = true;
        const reason = signal ? abortError(signal) : new DOMException('The operation was aborted', 'AbortError');
        req.destroy(toAbortErrorInstance(signal));
        reject(reason);
      };

      const req = dial(requestOptions, res => {
        if (settled) {
          res.destroy();
          return;
        }
        const status = res.statusCode ?? 500;
        if (redirectMode !== 'manual' && isRedirectStatus(status) && Boolean(res.headers.location)) {
          settled = true;
          signal?.removeEventListener('abort', onPreHeaderAbort);
          res.destroy();
          reject(new TypeError('Unexpected redirect'));
          return;
        }
        settled = true;
        signal?.removeEventListener('abort', onPreHeaderAbort);
        try {
          resolve(createResponseFromIncoming(res, status, maxResponseBytes, signal));
        } catch (error) {
          res.destroy();
          reject(error);
        }
      });

      signal?.addEventListener('abort', onPreHeaderAbort, { once: true });
      req.once('error', error => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onPreHeaderAbort);
        reject(error);
      });

      req.end(body);
    });
  }) as typeof fetch;
}
