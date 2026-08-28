import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapAdmin, buildTestApp, type TestApp } from './test-utils.js';

let t: TestApp | undefined;
afterEach(() => { t?.cleanup(); t = undefined; });

async function endpointFixture() {
  t = await buildTestApp();
  const { app } = t;
  const { cookie, csrf } = await bootstrapAdmin(app);
  const github = await app.inject({ method: 'POST', url: '/api/v1/provider-connections', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'test-github', config: { provider: 'github', owner: 'example' } } });
  const cloudflare = await app.inject({ method: 'POST', url: '/api/v1/provider-connections', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'test-cloudflare', config: { provider: 'cloudflare', accountId: 'account' } } });
  const project = await app.inject({
    method: 'POST', url: '/api/v1/projects', headers: { cookie, 'x-csrf-token': csrf },
    payload: { slug: 'hook-demo', name: 'Hook Demo' },
  });
  const target = await app.inject({
    method: 'POST', url: `/api/v1/projects/${project.json().id}/targets`, headers: { cookie, 'x-csrf-token': csrf },
    payload: {
      name: 'worker', environment: 'test', kind: 'cloudflare_worker',
      config: {
        workerName: 'hook-demo', repository: 'example/hook-demo', branch: 'main',
        githubConnectionId: github.json().id, cloudflareConnectionId: cloudflare.json().id, autoDeploy: false,
        buildCommand: 'pnpm build', deployCommand: 'pnpm exec wrangler deploy',
      },
    },
  });
  const endpoint = await app.inject({
    method: 'POST', url: '/api/v1/webhooks', headers: { cookie, 'x-csrf-token': csrf },
    payload: { projectId: project.json().id, targetId: target.json().id, provider: 'github', branchFilter: 'main' },
  });
  expect(endpoint.statusCode).toBe(201);
  return { app, endpoint: endpoint.json() as { url: string; secret: string } };
}

function signedHeaders(secret: string, body: string, delivery = 'delivery-1') {
  return {
    'content-type': 'application/json',
    'x-github-event': 'push',
    'x-github-delivery': delivery,
    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
  };
}

describe('secure webhook deployment', () => {
  it('accepts one valid GitHub delivery and deduplicates its replay', async () => {
    const { app, endpoint } = await endpointFixture();
    const body = JSON.stringify({ ref: 'refs/heads/main', after: 'abc123' });
    const first = await app.inject({ method: 'POST', url: endpoint.url, headers: signedHeaders(endpoint.secret, body), payload: body });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ accepted: true, duplicate: false, skipped: false });

    const replay = await app.inject({ method: 'POST', url: endpoint.url, headers: signedHeaders(endpoint.secret, body), payload: body });
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toMatchObject({ accepted: true, duplicate: true, runId: first.json().runId });
    expect(t!.ctx.db.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 1 });
  });

  it('records invalid signatures and branch-filtered events without enqueuing', async () => {
    const { app, endpoint } = await endpointFixture();
    const body = JSON.stringify({ ref: 'refs/heads/feature/x', after: 'abc123' });
    const invalid = await app.inject({ method: 'POST', url: endpoint.url, headers: { 'content-type': 'application/json' }, payload: body });
    expect(invalid.statusCode).toBe(401);

    const filtered = await app.inject({ method: 'POST', url: endpoint.url, headers: signedHeaders(endpoint.secret, body, 'delivery-2'), payload: body });
    expect(filtered.statusCode).toBe(202);
    expect(filtered.json()).toMatchObject({ accepted: false, reason: 'branch_filtered' });
    expect(t!.ctx.db.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 0 });
    expect(t!.ctx.db.prepare('SELECT COUNT(*) AS count FROM webhook_deliveries').get()).toEqual({ count: 2 });
  });

  it('records a concurrent valid webhook as skipped rather than queueing it', async () => {
    const { app, endpoint } = await endpointFixture();
    // Keep the first delivery queued long enough to exercise the webhook
    // busy policy rather than allowing its intentionally unavailable worker
    // executor to finish before the second delivery arrives.
    t!.ctx.queue.stop();
    const body = JSON.stringify({ ref: 'refs/heads/main', after: 'abc123' });
    const first = await app.inject({ method: 'POST', url: endpoint.url, headers: signedHeaders(endpoint.secret, body, 'delivery-1'), payload: body });
    const second = await app.inject({ method: 'POST', url: endpoint.url, headers: signedHeaders(endpoint.secret, body, 'delivery-2'), payload: body });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(second.json()).toMatchObject({ accepted: true, skipped: true });
    const skipped = t!.ctx.db.prepare("SELECT status, error_summary FROM runs WHERE id = ?").get(second.json().runId);
    expect(skipped).toEqual({ status: 'skipped', error_summary: 'deployment resource already busy' });
  });
});
