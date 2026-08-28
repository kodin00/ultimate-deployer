import type { FastifyRequest } from 'fastify';
import type { AppContext } from './app.js';
import type { SessionUser } from './auth.js';
import { newId, nowIso } from './ids.js';
import { createHash } from 'node:crypto';

/**
 * Trusted identity proxy mode (plan §12.2): only reached when the request
 * already passed the TRUSTED_PROXY_CIDRS gate. Validates a signed Cloudflare
 * Access JWT (Cf-Access-Jwt-Assertion): signature against the team's JWKS,
 * plus iss/aud/expiry. The token's subject is mapped to user_accounts via
 * external_subject; unknown identities are denied.
 *
 * Required system settings (configured via /api/v1/settings, non-secret):
 *   auth.proxy.teamDomain   e.g. "https://example.cloudflareaccess.com"
 *   auth.proxy.aud          Access application AUD tag
 */

const jwksCache = new Map<string, { keys: JsonWebKey[]; fetchedAt: number }>();
const JWKS_TTL_MS = 10 * 60 * 1000;

type JsonWebKey = { kty: string; kid?: string; n?: string; e?: string; alg?: string };

async function fetchJwks(teamDomain: string): Promise<JsonWebKey[]> {
  const cached = jwksCache.get(teamDomain);
  if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) return cached.keys;
  const res = await fetch(`${teamDomain.replace(/\/$/, '')}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys: JsonWebKey[] };
  jwksCache.set(teamDomain, { keys: body.keys, fetchedAt: Date.now() });
  return body.keys;
}

function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown>; signingInput: string; signature: Buffer } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')),
      payload: JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')),
      signingInput: `${parts[0]}.${parts[1]}`,
      signature: Buffer.from(parts[2]!, 'base64url'),
    };
  } catch {
    return null;
  }
}

export async function resolveProxyIdentity(ctx: AppContext, req: FastifyRequest): Promise<SessionUser | null> {
  const assertion = req.headers['cf-access-jwt-assertion'];
  if (typeof assertion !== 'string' || !assertion) return null;

  const teamDomain = getSetting(ctx, 'auth.proxy.teamDomain');
  const aud = getSetting(ctx, 'auth.proxy.aud');
  if (!teamDomain || !aud) return null; // proxy mode not configured: deny

  const jwt = decodeJwt(assertion);
  if (!jwt) return null;
  const { header, payload } = jwt;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < nowSec) return null;
  if (payload.iss !== teamDomain.replace(/\/$/, '')) return null;
  const audOk = Array.isArray(payload.aud) ? payload.aud.includes(aud) : payload.aud === aud;
  if (!audOk) return null;

  try {
    const keys = await fetchJwks(teamDomain);
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const { createVerify, createPublicKey } = await import('node:crypto');
    const key = createPublicKey({ key: jwk as never, format: 'jwk' });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(jwt.signingInput);
    if (!verifier.verify(key, jwt.signature)) return null;
  } catch {
    return null;
  }

  const sub = typeof payload.sub === 'string' ? payload.sub : null;
  const email = typeof payload.email === 'string' ? payload.email : null;
  if (!sub && !email) return null;

  const externalSubject = sub ?? `email:${email}`;
  const existing = ctx.db
    .prepare('SELECT id, email, display_name, role FROM user_accounts WHERE external_subject = ? AND enabled = 1')
    .get(externalSubject) as { id: string; email: string; display_name: string; role: 'admin' | 'operator' } | undefined;
  if (existing) {
    return { id: existing.id, email: existing.email, displayName: existing.display_name, role: existing.role };
  }

  // Bootstrap rule: if no users exist at all, the first validated identity becomes admin.
  const userCount = (ctx.db.prepare('SELECT COUNT(*) AS c FROM user_accounts').get() as { c: number }).c;
  if (userCount === 0 && email) {
    const id = newId();
    ctx.db
      .prepare(
        `INSERT INTO user_accounts (id, email, display_name, role, external_subject, enabled, created_at, updated_at)
         VALUES (?, ?, ?, 'admin', ?, 1, ?, ?)`,
      )
      .run(id, email, email, externalSubject, nowIso(), nowIso());
    ctx.log.warn({ email, subjectHash: createHash('sha256').update(externalSubject).digest('hex').slice(0, 12) }, 'identity_proxy: bootstrapped first admin from proxy identity');
    return { id, email, displayName: email, role: 'admin' };
  }
  return null; // unknown identity denied until an admin assigns a role
}

function getSetting(ctx: AppContext, key: string): string | null {
  const row = ctx.db.prepare('SELECT value_json FROM system_settings WHERE key = ?').get(key) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const v = JSON.parse(row.value_json);
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}
