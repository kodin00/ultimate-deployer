import argon2 from 'argon2';
import { randomBytes, createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from './app.js';
import { newId, nowIso } from './ids.js';

/**
 * Authentication (plan §12).
 *
 * v1 mode `local`: Argon2id passwords, secure HttpOnly SameSite=Strict
 * session cookie, CSRF token for browser mutations.
 *
 * Mode `identity_proxy`: only requests arriving from TRUSTED_PROXY_CIDRS may
 * carry identity; a validated Cloudflare Access JWT maps to user_accounts by
 * external_subject. (JWT validation is enforced by verifyAccessJwt; requests
 * from non-trusted addresses are rejected outright.)
 */

export type Role = 'admin' | 'operator';

export type SessionUser = {
  id: string;
  email: string;
  displayName: string;
  role: Role;
};

const SESSION_COOKIE = 'ud_session';
const SESSION_TTL_MS = 14 * 24 * 3600 * 1000;
const IDLE_TOUCH_MS = 5 * 60 * 1000;

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

export function createSession(ctx: AppContext, userId: string): { token: string; csrfToken: string; expiresAt: string } {
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(32).toString('base64url');
  const now = Date.now();
  ctx.db
    .prepare(
      `INSERT INTO sessions (id_hash, user_id, csrf_secret_hash, created_at, expires_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(hashToken(token), userId, hashToken(csrfToken), new Date(now).toISOString(), new Date(now + SESSION_TTL_MS).toISOString(), new Date(now).toISOString());
  return { token, csrfToken, expiresAt: new Date(now + SESSION_TTL_MS).toISOString() };
}

export function destroySession(ctx: AppContext, token: string): void {
  ctx.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hashToken(token));
}

type SessionRow = { user_id: string; csrf_secret_hash: string; expires_at: string; last_seen_at: string };

export function resolveSession(ctx: AppContext, token: string): { user: SessionUser; csrfHash: string } | null {
  const row = ctx.db.prepare('SELECT user_id, csrf_secret_hash, expires_at, last_seen_at FROM sessions WHERE id_hash = ?').get(hashToken(token)) as SessionRow | undefined;
  if (!row) return null;
  if (row.expires_at <= nowIso()) {
    ctx.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hashToken(token));
    return null;
  }
  const user = ctx.db
    .prepare('SELECT id, email, display_name, role FROM user_accounts WHERE id = ? AND enabled = 1')
    .get(row.user_id) as { id: string; email: string; display_name: string; role: Role } | undefined;
  if (!user) return null;
  if (Date.now() - Date.parse(row.last_seen_at) > IDLE_TOUCH_MS) {
    ctx.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?').run(nowIso(), hashToken(token));
  }
  return {
    user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role },
    csrfHash: row.csrf_secret_hash,
  };
}

export function setSessionCookie(reply: FastifyReply, token: string, secure: boolean): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure,
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

function clientIsTrustedProxy(ctx: AppContext, req: FastifyRequest): boolean {
  const cidrs = ctx.env.trustedProxyCidrs;
  if (cidrs.length === 0) return false;
  const ip = req.ip;
  return cidrs.some((c) => cidrContains(c, ip));
}

/** Minimal IPv4/IPv6 CIDR containment (exact prefixes, no partial octets). */
export function cidrContains(cidr: string, ip: string): boolean {
  const [range, bitsRaw] = cidr.split('/');
  if (!range) return false;
  if (!bitsRaw) return range === ip;
  const bits = Number(bitsRaw);
  const norm = (s: string) => (s.includes(':') ? s : s); // v6 handled by byte compare below
  const rb = ipToBytes(norm(range));
  const ib = ipToBytes(norm(ip));
  if (!rb || !ib || rb.length !== ib.length) return false;
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  for (let i = 0; i < fullBytes; i++) if (rb[i] !== ib[i]) return false;
  if (remBits === 0) return true;
  const mask = 0xff << (8 - remBits);
  return (rb[fullBytes]! & mask) === (ib[fullBytes]! & mask);
}

function ipToBytes(ip: string): number[] | null {
  if (ip.includes(':')) {
    // basic v6: expand :: and parse hextets
    const parts = ip.split('::');
    let groups: string[];
    if (parts.length === 2) {
      const left = parts[0]!.split(':').filter(Boolean);
      const right = parts[1]!.split(':').filter(Boolean);
      const missing = 8 - left.length - right.length;
      if (missing < 0) return null;
      groups = [...left, ...Array(missing).fill('0'), ...right];
    } else {
      groups = ip.split(':');
    }
    if (groups.length !== 8) return null;
    const bytes: number[] = [];
    for (const g of groups) {
      const v = parseInt(g, 16);
      if (Number.isNaN(v) || v < 0 || v > 0xffff) return null;
      bytes.push(v >> 8, v & 0xff);
    }
    return bytes;
  }
  const octs = ip.split('.').map(Number);
  if (octs.length !== 4 || octs.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return null;
  return octs;
}

/**
 * Resolve the request's authenticated user, or null.
 * - local mode: session cookie.
 * - identity_proxy mode: trusted-proxy CIDR gate + Access JWT (validated by
 *   the proxy module); non-trusted clients get nothing.
 */
export async function authenticate(ctx: AppContext, req: FastifyRequest): Promise<SessionUser | null> {
  if (ctx.env.AUTH_MODE === 'identity_proxy') {
    if (!clientIsTrustedProxy(ctx, req)) return null;
    const { resolveProxyIdentity } = await import('./auth-proxy.js');
    return resolveProxyIdentity(ctx, req);
  }
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return null;
  const s = resolveSession(ctx, token);
  return s?.user ?? null;
}

export function verifyCsrf(ctx: AppContext, req: FastifyRequest): boolean {
  const token = req.cookies[SESSION_COOKIE];
  const header = req.headers['x-csrf-token'];
  if (!token || typeof header !== 'string' || !header) return false;
  const s = resolveSession(ctx, token);
  if (!s) return false;
  return createHash('sha256').update(header, 'utf8').digest('hex') === s.csrfHash;
}

/** preHandler: require any authenticated user. */
export function requireAuth(ctx: AppContext) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await authenticate(ctx, req);
    if (!user) {
      return reply.code(401).send({ code: 'unauthenticated', message: 'Authentication required' });
    }
    req.user = user;
  };
}

/** preHandler: require a specific role. */
export function requireRole(ctx: AppContext, role: Role) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await authenticate(ctx, req);
    if (!user) {
      return reply.code(401).send({ code: 'unauthenticated', message: 'Authentication required' });
    }
    if (role === 'admin' && user.role !== 'admin') {
      return reply.code(403).send({ code: 'forbidden', message: 'Admin role required' });
    }
    req.user = user;
  };
}

/**
 * preHandler for browser mutations: session-authenticated requests must carry
 * a matching CSRF token and a same-origin fetch metadata header.
 */
export function requireCsrf(ctx: AppContext) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (ctx.env.AUTH_MODE === 'identity_proxy') return; // no cookie sessions
    const sfs = req.headers['sec-fetch-site'];
    if (sfs && !['same-origin', 'none'].includes(String(sfs))) {
      return reply.code(403).send({ code: 'csrf', message: 'Cross-site request rejected' });
    }
    if (!verifyCsrf(ctx, req)) {
      return reply.code(403).send({ code: 'csrf', message: 'Missing or invalid CSRF token' });
    }
  };
}

export { SESSION_COOKIE, newId };
