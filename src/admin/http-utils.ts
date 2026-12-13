import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { safeErrorMessage } from '../mcp/shared.ts';

export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendOk(
  res: ServerResponse,
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string | string[]>,
): void {
  sendJson(res, status, { ok: true, data }, extraHeaders);
}

export function sendError(res: ServerResponse, error: unknown, defaultStatus = 500): void {
  if (error instanceof HttpError) {
    sendJson(res, error.status, {
      ok: false,
      error: safeErrorMessage(error),
      ...(error.code ? { code: error.code } : {}),
    });
    return;
  }
  if (error instanceof z.ZodError) {
    const first = error.issues[0];
    const detail = first ? safeErrorMessage(new Error(first.message)) : 'Invalid request payload';
    sendJson(res, 400, {
      ok: false,
      error: detail,
      code: 'VALIDATION_ERROR',
    });
    return;
  }
  sendJson(res, defaultStatus, {
    ok: false,
    error: safeErrorMessage(error),
  });
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Invalid JSON request body');
  }
}

export function parseQueryUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? '/', 'http://127.0.0.1');
}

export function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'INVALID_PARAM', 'Invalid URL parameter encoding');
  }
}

export function parseOptionalIntParam(raw: string | null, label: string): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `Invalid integer query parameter: ${label}`);
  }
  return num;
}
