import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapAdmin, buildTestApp, type TestApp } from './test-utils.js';

let t: TestApp | undefined;
afterEach(() => { t?.cleanup(); t = undefined; });

describe('provider connections', () => {
  it('stores provider credentials write-only and rejects invalid credential purposes', async () => {
    t = await buildTestApp(); const { app } = t; const { cookie, csrf } = await bootstrapAdmin(app);
    const created = await app.inject({ method: 'POST', url: '/api/v1/provider-connections', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'GitHub production', config: { provider: 'github', owner: 'acme' } } });
    expect(created.statusCode).toBe(201); const id = created.json().id;
    const secret = await app.inject({ method: 'PUT', url: `/api/v1/provider-connections/${id}/credentials/repo_token`, headers: { cookie, 'x-csrf-token': csrf }, payload: { value: 'ghp_test_secret_1234567890' } });
    expect(secret.statusCode).toBe(200);
    expect(secret.body).not.toContain('ghp_test_secret_1234567890');
    const listed = await app.inject({ method: 'GET', url: '/api/v1/provider-connections', headers: { cookie } });
    expect(listed.body).not.toContain('ghp_test_secret_1234567890');
    expect(listed.json().connections[0].credentialPurposes).toEqual(['repo_token']);
    const invalid = await app.inject({ method: 'PUT', url: `/api/v1/provider-connections/${id}/credentials/deploy_token`, headers: { cookie, 'x-csrf-token': csrf }, payload: { value: 'nope' } });
    expect(invalid.statusCode).toBe(400);
  });
});
