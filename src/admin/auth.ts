import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { isLoopbackHostname } from './config.ts';
import { HttpError, parseCookies, readJsonBody, sendOk } from './http-utils.ts';

const COOKIE_NAME = 'qqbot_admin_session';
const SESSION_MAX_AGE_SECONDS = 43_200;
const SESSION_TTL_MS = SESSION_MAX_AGE_SECONDS * 1000;
const MAX_ACTIVE_SESSIONS = 256;

const loginSchema = z.object({
  token: z.string().min(1),
}).strict();

interface ParsedHostHeader {
  readonly hostname: string;
  readonly port?: string;
}

function isValidPort(port: string): boolean {
  if (port.length === 0 || port.length > 5 || port.startsWith('0')) return false;
  for (let i = 0; i < port.length; i++) {
    const code = port.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  const num = Number(port);
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

function parseHostHeader(rawHost: string | undefined): ParsedHostHeader | undefined {
  if (typeof rawHost !== 'string' || rawHost.length === 0 || rawHost.length > 255) {
    return undefined;
  }
  for (let i = 0; i < rawHost.length; i++) {
    const code = rawHost.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) return undefined;
    const ch = rawHost.charAt(i);
    if (ch === '@' || ch === '/' || ch === '\\' || ch === '?' || ch === '#' || ch === ',') {
      return undefined;
    }
  }

  if (rawHost.startsWith('[')) {
    const closeIdx = rawHost.indexOf(']');
    if (closeIdx <= 1) return undefined;
    const rawBracketed = rawHost.slice(0, closeIdx + 1);
    let canonicalHostname: string;
    try {
      canonicalHostname = new URL(`http://${rawBracketed}`).hostname.toLowerCase();
    } catch {
      return undefined;
    }
    const rest = rawHost.slice(closeIdx + 1);
    if (rest.length === 0) return { hostname: canonicalHostname };
    if (!rest.startsWith(':')) return undefined;
    const port = rest.slice(1);
    if (!isValidPort(port)) return undefined;
    return { hostname: canonicalHostname, port };
  }

  if (rawHost.includes('[') || rawHost.includes(']')) return undefined;
  const firstColon = rawHost.indexOf(':');
  const lastColon = rawHost.lastIndexOf(':');
  if (firstColon !== lastColon) return undefined;
  if (firstColon !== -1) {
    const hostname = rawHost.slice(0, firstColon).toLowerCase();
    const port = rawHost.slice(firstColon + 1);
    if (!hostname || !isValidPort(port)) return undefined;
    return { hostname, port };
  }
  return { hostname: rawHost.toLowerCase() };
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function timingSafeEqualText(left: string, right: string): boolean {
  return timingSafeEqual(sha256Digest(left), sha256Digest(right));
}

interface SessionStore {
  issue(): string;
  isValid(sessionId: string): boolean;
  revoke(sessionId: string): void;
}

function createSessionStore(
  maxSessions: number,
  ttlMs: number,
  now: () => number,
): SessionStore {
  const sessions = new Map<string, number>();

  function pruneExpired(currentTime: number): void {
    for (const [id, expiresAt] of sessions) {
      if (expiresAt <= currentTime) {
        sessions.delete(id);
      }
    }
  }

  return {
    issue(): string {
      const currentTime = now();
      pruneExpired(currentTime);
      while (sessions.size >= maxSessions) {
        const oldestKey = sessions.keys().next().value;
        if (oldestKey === undefined) break;
        sessions.delete(oldestKey);
      }
      const sessionId = randomBytes(32).toString('hex');
      sessions.set(sessionId, currentTime + ttlMs);
      return sessionId;
    },
    isValid(sessionId: string): boolean {
      const currentTime = now();
      pruneExpired(currentTime);
      const expiresAt = sessions.get(sessionId);
      if (expiresAt === undefined) return false;
      if (expiresAt <= currentTime) {
        sessions.delete(sessionId);
        return false;
      }
      return true;
    },
    revoke(sessionId: string): void {
      sessions.delete(sessionId);
    },
  };
}

export interface AdminAuthGuard {
  readonly authRequired: boolean;
  isAuthenticated(req: IncomingMessage): boolean;
  assertHostAllowed(req: IncomingMessage): void;
  assertOriginSafe(req: IncomingMessage): void;
  requireAuthenticated(req: IncomingMessage): void;
  handleSessionGet(req: IncomingMessage, res: ServerResponse): void;
  handleLoginPost(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleLogoutPost(req: IncomingMessage, res: ServerResponse): void;
}

export function createAdminAuthGuard(
  configuredToken: string | undefined,
  boundHost = '127.0.0.1',
  now: () => number = Date.now,
): AdminAuthGuard {
  const authRequired = Boolean(configuredToken);
  const loopbackBound = isLoopbackHostname(boundHost);
  const sessionStore = createSessionStore(MAX_ACTIVE_SESSIONS, SESSION_TTL_MS, now);

  function verifyToken(candidate: string): boolean {
    if (!configuredToken) return true;
    return timingSafeEqualText(candidate, configuredToken);
  }

  function isAuthenticated(req: IncomingMessage): boolean {
    if (!configuredToken) return true;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.slice(0, 7).toLowerCase() === 'bearer ') {
      const bearer = authHeader.slice(7).trim();
      if (bearer && verifyToken(bearer)) return true;
    }
    const cookies = parseCookies(req);
    const cookieVal = cookies[COOKIE_NAME];
    if (typeof cookieVal === 'string' && cookieVal.length > 0) {
      return sessionStore.isValid(cookieVal);
    }
    return false;
  }

  function assertHostAllowed(req: IncomingMessage): void {
    if (!loopbackBound) return;
    const parsedHost = parseHostHeader(req.headers.host);
    if (!parsedHost) {
      throw new HttpError(403, 'INVALID_HOST', 'Invalid Host header');
    }
    if (!isLoopbackHostname(parsedHost.hostname)) {
      throw new HttpError(403, 'HOST_NOT_ALLOWED', 'Non-loopback Host header rejected');
    }
  }

  function assertOriginSafe(req: IncomingMessage): void {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') return;
    const originHeader = req.headers.origin;
    if (originHeader === undefined) return;
    let parsed: URL;
    try {
      parsed = new URL(originHeader);
    } catch {
      throw new HttpError(403, 'ORIGIN_MISMATCH', 'Invalid Origin header');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new HttpError(403, 'ORIGIN_MISMATCH', 'Invalid Origin header');
    }
    const parsedHost = parseHostHeader(req.headers.host);
    if (!parsedHost) {
      throw new HttpError(403, 'ORIGIN_MISMATCH', 'Cross-origin request rejected');
    }
    const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
    const originPort = parsed.port || defaultPort;
    const hostPort = parsedHost.port ?? defaultPort;
    if (parsed.hostname.toLowerCase() !== parsedHost.hostname || originPort !== hostPort) {
      throw new HttpError(403, 'ORIGIN_MISMATCH', 'Cross-origin request rejected');
    }
  }

  function requireAuthenticated(req: IncomingMessage): void {
    if (!isAuthenticated(req)) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }
  }

  function handleSessionGet(req: IncomingMessage, res: ServerResponse): void {
    sendOk(res, {
      authenticated: isAuthenticated(req),
      authRequired,
    });
  }

  async function handleLoginPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!configuredToken) {
      sendOk(res, { authenticated: true });
      return;
    }
    const body = loginSchema.parse(await readJsonBody(req, 16_384));
    if (!verifyToken(body.token)) {
      throw new HttpError(401, 'INVALID_TOKEN', 'Invalid admin token');
    }
    const sessionId = sessionStore.issue();
    const cookie = `${COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
    sendOk(res, { authenticated: true }, 200, { 'Set-Cookie': cookie });
  }

  function handleLogoutPost(req: IncomingMessage, res: ServerResponse): void {
    const cookies = parseCookies(req);
    const cookieVal = cookies[COOKIE_NAME];
    if (typeof cookieVal === 'string' && cookieVal.length > 0) {
      sessionStore.revoke(cookieVal);
    }
    const cookie = `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
    sendOk(res, { authenticated: false }, 200, { 'Set-Cookie': cookie });
  }

  return {
    authRequired,
    isAuthenticated,
    assertHostAllowed,
    assertOriginSafe,
    requireAuthenticated,
    handleSessionGet,
    handleLoginPost,
    handleLogoutPost,
  };
}
