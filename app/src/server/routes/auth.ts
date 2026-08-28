import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import { hashPassword, verifyPassword, createSession, destroySession, setSessionCookie, clearSessionCookie, requireAuth, authenticate } from '../auth.js';
import { audit } from '../audit.js';
import { newId, nowIso } from '../ids.js';

const credentialsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(10).max(200),
});

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** One-time bootstrap of the first local admin (plan §12.1). */
  app.post('/api/v1/auth/bootstrap', async (req, reply) => {
    if (ctx.env.AUTH_MODE !== 'local') {
      return reply.code(400).send({ code: 'wrong_mode', message: 'Bootstrap is only available in local auth mode' });
    }
    const count = (ctx.db.prepare('SELECT COUNT(*) AS c FROM user_accounts').get() as { c: number }).c;
    if (count > 0) {
      return reply.code(403).send({ code: 'bootstrap_closed', message: 'An admin account already exists' });
    }
    const body = credentialsSchema.extend({ token: z.string(), displayName: z.string().min(1).max(100) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid request', details: body.error.issues });
    if (!ctx.env.SETUP_TOKEN || body.data.token !== ctx.env.SETUP_TOKEN) {
      return reply.code(403).send({ code: 'bad_setup_token', message: 'Invalid setup token' });
    }
    const id = newId();
    const now = nowIso();
    ctx.db
      .prepare(
        `INSERT INTO user_accounts (id, email, display_name, role, password_hash, enabled, created_at, updated_at)
         VALUES (?, ?, ?, 'admin', ?, 1, ?, ?)`,
      )
      .run(id, body.data.email.toLowerCase(), body.data.displayName, await hashPassword(body.data.password), now, now);
    audit(ctx.db, 'system', null, 'auth.bootstrap', 'user_account', id, { email: body.data.email.toLowerCase() });
    return { ok: true };
  });

  app.post('/api/v1/auth/session', async (req, reply) => {
    if (ctx.env.AUTH_MODE !== 'local') {
      return reply.code(400).send({ code: 'wrong_mode', message: 'Local login disabled in identity_proxy mode' });
    }
    const body = credentialsSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid request' });
    const user = ctx.db
      .prepare('SELECT id, email, display_name, role, password_hash FROM user_accounts WHERE email = ? AND enabled = 1')
      .get(body.data.email.toLowerCase()) as { id: string; email: string; display_name: string; role: string; password_hash: string | null } | undefined;
    if (!user?.password_hash || !(await verifyPassword(user.password_hash, body.data.password))) {
      return reply.code(401).send({ code: 'bad_credentials', message: 'Invalid email or password' });
    }
    const session = createSession(ctx, user.id);
    setSessionCookie(reply, session.token, ctx.env.cookieSecure);
    // Double-submit CSRF cookie (readable by JS; verified against the
    // session's stored hash on every mutation).
    reply.setCookie('ud_csrf', session.csrfToken, {
      path: '/',
      httpOnly: false,
      sameSite: 'strict',
      secure: ctx.env.cookieSecure,
      maxAge: 14 * 24 * 3600,
    });
    audit(ctx.db, 'user', user.id, 'auth.login', 'user_account', user.id);
    return {
      ok: true,
      expiresAt: session.expiresAt,
      user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role },
    };
  });

  app.delete('/api/v1/auth/session', async (req, reply) => {
    const token = req.cookies['ud_session'];
    if (token) destroySession(ctx, token);
    clearSessionCookie(reply);
    reply.clearCookie('ud_csrf', { path: '/' });
    return { ok: true };
  });

  app.get('/api/v1/auth/me', async (req, reply) => {
    const user = await authenticate(ctx, req);
    if (!user) return reply.code(401).send({ code: 'unauthenticated', message: 'Not signed in' });
    return { user, authMode: ctx.env.AUTH_MODE };
  });

  /** Bootstrap status is safe to expose: whether setup is still open. */
  app.get('/api/v1/auth/status', async () => {
    const count = (ctx.db.prepare('SELECT COUNT(*) AS c FROM user_accounts').get() as { c: number }).c;
    return { authMode: ctx.env.AUTH_MODE, needsBootstrap: ctx.env.AUTH_MODE === 'local' && count === 0 };
  });
}
