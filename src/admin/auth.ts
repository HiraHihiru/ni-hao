import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { HttpError, parseCookies, readJsonBody, sendOk } from './http-utils.ts';

const COOKIE_NAME = 'qqbot_admin_session';
const SESSION_TAG = 'qqbot-admin-session-v1';
const SESSION_MAX_AGE_SECONDS = 43_200;

const loginSchema = z.object({
  token: z.string().min(1),
}).strict();

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function timingSafeEqualText(left: string, right: string): boolean {
  return timingSafeEqual(sha256Digest(left), sha256Digest(right));
}

export interface AdminAuthGuard {
  readonly authRequired: boolean;
  isAuthenticated(req: IncomingMessage): boolean;
  assertOriginSafe(req: IncomingMessage): void;
  requireAuthenticated(req: IncomingMessage): void;
  handleSessionGet(req: IncomingMessage, res: ServerResponse): void;
  handleLoginPost(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleLogoutPost(res: ServerResponse): void;
}

export function createAdminAuthGuard(configuredToken: string | undefined): AdminAuthGuard {
  const authRequired = Boolean(configuredToken);
  const hmacSecret = createHmac('sha256', randomBytes(32))
    .update(configuredToken ?? '')
    .digest();
  const expectedCookieValue = createHmac('sha256', hmacSecret)
    .update(SESSION_TAG, 'utf8')
    .digest('hex');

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
      return timingSafeEqualText(cookieVal, expectedCookieValue);
    }
    return false;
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
    const hostHeader = req.headers.host;
    if (!hostHeader || parsed.host !== hostHeader) {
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
    const cookie = `${COOKIE_NAME}=${expectedCookieValue}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
    sendOk(res, { authenticated: true }, 200, { 'Set-Cookie': cookie });
  }

  function handleLogoutPost(res: ServerResponse): void {
    const cookie = `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
    sendOk(res, { authenticated: false }, 200, { 'Set-Cookie': cookie });
  }

  return {
    authRequired,
    isAuthenticated,
    assertOriginSafe,
    requireAuthenticated,
    handleSessionGet,
    handleLoginPost,
    handleLogoutPost,
  };
}
