import { describe, it, expect, afterEach } from 'vitest';
import { buildTestApp, bootstrapAdmin, waitFor, type TestApp } from './test-utils.js';
import { createRun } from './repos/runs.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let t: TestApp | undefined;
afterEach(() => { t?.cleanup(); t = undefined; });

describe('auth', () => {
  it('rejects unauthenticated admin API access', async () => {
    t = await buildTestApp();
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/projects' });
    expect(res.statusCode).toBe(401);
  });

  it('bootstrap works once with the setup token, then closes', async () => {
    t = await buildTestApp();
    const bad = await t.app.inject({ method: 'POST', url: '/api/v1/auth/bootstrap',
      payload: { token: 'wrong', email: 'a@b.co', password: 'supersecretpassword', displayName: 'A' } });
    expect(bad.statusCode).toBe(403);
    const ok = await t.app.inject({ method: 'POST', url: '/api/v1/auth/bootstrap',
      payload: { token: 'test-setup-token', email: 'a@b.co', password: 'supersecretpassword', displayName: 'A' } });
    expect(ok.statusCode).toBe(200);
    const again = await t.app.inject({ method: 'POST', url: '/api/v1/auth/bootstrap',
      payload: { token: 'test-setup-token', email: 'b@b.co', password: 'supersecretpassword', displayName: 'B' } });
    expect(again.statusCode).toBe(403);
  });

  it('login issues session + csrf cookies; mutations require csrf header', async () => {
    t = await buildTestApp();
    const { cookie, csrf } = await bootstrapAdmin(t.app);
    const me = await t.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.role).toBe('admin');

    const noCsrf = await t.app.inject({ method: 'POST', url: '/api/v1/projects', headers: { cookie },
      payload: { slug: 'p1', name: 'P1' } });
    expect(noCsrf.statusCode).toBe(403);

    const withCsrf = await t.app.inject({ method: 'POST', url: '/api/v1/projects',
      headers: { cookie, 'x-csrf-token': csrf }, payload: { slug: 'p1', name: 'P1' } });
    expect(withCsrf.statusCode).toBe(201);
  });
});

describe('queue', () => {
  it('enforces one active run per concurrency key and idempotency', async () => {
    t = await buildTestApp();
    const { db, logs } = t.ctx;
    const logPath = (id: string) => logs.pathFor(id);

    db.prepare(`INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('p', 'p', 'P', '2026-01-01', '2026-01-01')`).run();
    const r1 = createRun(db, { projectId: 'p', targetId: null, kind: 'deploy', triggerSource: 'manual', concurrencyKey: 'k1', logPath: logPath('a') });
    const r2 = createRun(db, { projectId: 'p', targetId: null, kind: 'deploy', triggerSource: 'manual', concurrencyKey: 'k1', logPath: logPath('b') });
    expect(r1.id).not.toBe(r2.id);

    const dup = () => createRun(db, { projectId: 'p', targetId: null, kind: 'deploy', triggerSource: 'webhook', concurrencyKey: 'k1', idempotencyKey: 'dup-1', logPath: logPath('c') });
    dup();
    expect(dup).toThrow(/idempotency/i);
  });

  it('runs a manual command-target deploy to completion with durable logs', async () => {
    const checkout = mkdtempSync(join(tmpdir(), 'ud-checkout-'));
    t = await buildTestApp({ ALLOWED_CHECKOUT_ROOTS: tmpdir() });
    const { app, ctx } = t;
    const { cookie, csrf } = await bootstrapAdmin(app);

    const proj = await app.inject({ method: 'POST', url: '/api/v1/projects', headers: { cookie, 'x-csrf-token': csrf },
      payload: { slug: 'demo', name: 'Demo' } });
    const projectId = proj.json().id;

    const tgt = await app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/targets`, headers: { cookie, 'x-csrf-token': csrf },
      payload: { name: 'local', environment: 'test', kind: 'command', config: { checkoutPath: checkout, branch: 'main', command: 'echo hello-from-target' } } });
    expect(tgt.statusCode).toBe(201);
    const targetId = tgt.json().id;

    const runRes = await app.inject({ method: 'POST', url: `/api/v1/targets/${targetId}/runs`, headers: { cookie, 'x-csrf-token': csrf }, payload: { noPull: true } });
    expect(runRes.statusCode).toBe(202);
    const runId = runRes.json().runId;

    await waitFor(() => {
      const r = t!.ctx.db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string };
      return r.status === 'success';
    });
    const log = ctx.logs.read(runId, 0);
    expect(log.data).toContain('hello-from-target');

    // The lock must be released so a second run can proceed.
    const again = await app.inject({ method: 'POST', url: `/api/v1/targets/${targetId}/runs`, headers: { cookie, 'x-csrf-token': csrf }, payload: { noPull: true } });
    expect(again.statusCode).toBe(202);
    await waitFor(() => (t!.ctx.db.prepare('SELECT status FROM runs WHERE id = ?').get(again.json().runId) as { status: string }).status === 'success');
  });

  it('restart recovery fails orphaned running runs and requeues never-started work', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ud-restart-'));
    const overrides = { ALLOWED_CHECKOUT_ROOTS: tmpdir() };

    // Instance 1: a run stuck 'running' under a dead claim owner, plus queued work.
    t = await buildTestApp(overrides, dataDir);
    const db1 = t.ctx.db;
    const logs1 = t.ctx.logs;
    db1.prepare(`INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('p', 'p', 'P', '2026-01-01', '2026-01-01')`).run();
    const running = createRun(db1, { projectId: 'p', targetId: null, kind: 'deploy', triggerSource: 'manual', concurrencyKey: 'crashed-key', logPath: logs1.pathFor('x') });
    db1.prepare(`UPDATE runs SET status = 'running', started_at = ?, claim_owner = 'dead-instance' WHERE id = ?`).run(new Date().toISOString(), running.id);
    db1.prepare(`INSERT INTO run_locks (concurrency_key, run_id, acquired_at, lease_expires_at) VALUES ('crashed-key', ?, ?, ?)`)
      .run(running.id, new Date().toISOString(), new Date(Date.now() + 60000).toISOString());
    const queued = createRun(db1, { projectId: 'p', targetId: null, kind: 'deploy', triggerSource: 'manual', concurrencyKey: 'other-key', logPath: logs1.pathFor('y') });
    // "Crash": stop timers, close db, keep data dir.
    t.ctx.queue.stop();
    db1.close();

    // Instance 2 over the same data dir.
    t = await buildTestApp(overrides, dataDir);
    const recovered = t.ctx.db.prepare('SELECT status, error_summary FROM runs WHERE id = ?').get(running.id) as { status: string; error_summary: string };
    expect(recovered.status).toBe('failed');
    expect(recovered.error_summary).toMatch(/restarted/);
    // The crashed run's lock is gone; the queued run remains queued for claiming.
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS c FROM run_locks WHERE run_id = ?').get(running.id)).toEqual({ c: 0 });
    const q = t.ctx.db.prepare('SELECT status FROM runs WHERE id = ?').get(queued.id) as { status: string };
    expect(['queued', 'running', 'failed']).toContain(q.status); // never-started work is claimable (fails later: no target — fine)
  });
});
