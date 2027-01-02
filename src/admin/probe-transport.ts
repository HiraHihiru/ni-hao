import type { LookupAddress, LookupOneOptions } from 'node:dns';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import type { ResolvedProbeAddress } from './workspace-store-helpers.ts';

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

export function createPinnedLookup(
  expectedHostname: string,
  addresses: readonly ResolvedProbeAddress[],
): LookupFunction {
  const expected = normalizePinnedHost(expectedHostname);
  const pinned = addresses.map(entry => ({ address: entry.address, family: entry.family }));

  return ((
    hostname: string,
    options: number | LookupOneOptions | undefined,
    callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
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
  }) as LookupFunction;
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
  if (!source) return out;
  new Headers(source).forEach((value, key) => {
    out[key] = value;
  });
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

export function createPinnedHttpsFetch(
  expectedHostname: string,
  addresses: readonly ResolvedProbeAddress[],
): typeof fetch {
  const expected = normalizePinnedHost(expectedHostname);
  const pinnedLookup = createPinnedLookup(expectedHostname, addresses);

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
        servername: expected,
        lookup: pinnedLookup,
      };

      const req = httpsRequest(requestOptions, res => {
        if (settled) {
          res.destroy();
          return;
        }
        const status = res.statusCode ?? 500;
        if (redirectMode === 'error' && status >= 300 && status < 400 && res.headers.location) {
          settled = true;
          signal?.removeEventListener('abort', onPreHeaderAbort);
          res.destroy();
          reject(new TypeError('Unexpected redirect'));
          return;
        }
        settled = true;
        signal?.removeEventListener('abort', onPreHeaderAbort);

        const onStreamAbort = () => {
          const reason = signal ? abortError(signal) : new DOMException('The operation was aborted', 'AbortError');
          res.destroy(reason instanceof Error ? reason : new Error(String(reason)));
        };
        if (signal) {
          signal.addEventListener('abort', onStreamAbort, { once: true });
          res.once('close', () => signal.removeEventListener('abort', onStreamAbort));
        }

        const isNullBody = status === 101 || status === 204 || status === 205 || status === 304;
        if (isNullBody) res.resume();
        const webBody = isNullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        resolve(new Response(webBody, {
          status,
          statusText: res.statusMessage ?? '',
          headers: toWebHeaders(res.headers),
        }));
      });

      const onPreHeaderAbort = () => {
        if (settled) return;
        settled = true;
        const reason = signal ? abortError(signal) : new DOMException('The operation was aborted', 'AbortError');
        req.destroy(reason instanceof Error ? reason : new Error(String(reason)));
        reject(reason);
      };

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
