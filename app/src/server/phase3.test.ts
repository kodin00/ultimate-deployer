import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapAdmin, buildTestApp, type TestApp } from './test-utils.js';

let t: TestApp | undefined;
afterEach(() => { t?.cleanup(); t = undefined; });

function storedZip(name: string, body: string): Buffer {
  const filename = Buffer.from(name); const contents = Buffer.from(body); const local = Buffer.alloc(30); const central = Buffer.alloc(46); const end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(contents.length, 18); local.writeUInt32LE(contents.length, 22); local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(contents.length, 20); central.writeUInt32LE(contents.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(0o100644 * 0x10000, 38);
  const directory = Buffer.concat([central, filename]); const localFile = Buffer.concat([local, filename, contents]);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(localFile.length, 16);
  return Buffer.concat([localFile, directory, end]);
}

function multipart(fields: Record<string, string>, zip: Buffer) {
  const boundary = '----ud-test-boundary'; const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="archive"; filename="project.zip"\r\nContent-Type: application/zip\r\n\r\n`), zip, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { boundary, payload: Buffer.concat(chunks) };
}

describe('conversion preflight', () => {
  it('creates a durable draft project/run and accepts a safe Next.js ZIP without exposing the AI key', async () => {
    t = await buildTestApp(); const { app } = t; const { cookie, csrf } = await bootstrapAdmin(app);
    const profile = await app.inject({ method: 'POST', url: '/api/v1/ai-profiles', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'test-ai', baseUrl: 'https://ai.example.test/v1', model: 'test-model', apiKey: 'secret-ai-key-123456' } });
    const github = await app.inject({ method: 'POST', url: '/api/v1/provider-connections', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'test-github', config: { provider: 'github', owner: 'example' } } });
    const cloudflare = await app.inject({ method: 'POST', url: '/api/v1/provider-connections', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'test-cloudflare', config: { provider: 'cloudflare', accountId: 'account' } } });
    expect(profile.statusCode).toBe(201);
    t.ctx.queue.stop();
    const form = multipart({ projectSlug: 'converted-demo', projectName: 'Converted Demo', aiProfileId: profile.json().id, githubConnectionId: github.json().id, cloudflareConnectionId: cloudflare.json().id }, storedZip('package.json', '{"name":"demo"}'));
    const response = await app.inject({ method: 'POST', url: '/api/v1/conversions', headers: { cookie, 'x-csrf-token': csrf, 'content-type': `multipart/form-data; boundary=${form.boundary}` }, payload: form.payload });
    expect(response.statusCode).toBe(202);
    const run = t.ctx.db.prepare('SELECT status, workspace_path, request_json FROM runs WHERE id = ?').get(response.json().runId) as { status: string; workspace_path: string; request_json: string };
    expect(run.status).toBe('queued');
    expect(run.workspace_path).toContain(response.json().runId);
    expect(run.request_json).not.toContain('secret-ai-key-123456');
    expect(t.ctx.db.prepare('SELECT status FROM projects WHERE id = ?').get(response.json().projectId)).toEqual({ status: 'draft' });
  });

  it('rejects a malicious ZIP, retaining a failed diagnostic run rather than queueing it', async () => {
    t = await buildTestApp(); const { app } = t; const { cookie, csrf } = await bootstrapAdmin(app);
    const profile = await app.inject({ method: 'POST', url: '/api/v1/ai-profiles', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'test-ai', baseUrl: 'https://ai.example.test/v1', model: 'test-model', apiKey: 'secret-ai-key-123456' } });
    const github = await app.inject({ method: 'POST', url: '/api/v1/provider-connections', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'test-github', config: { provider: 'github', owner: 'example' } } });
    const cloudflare = await app.inject({ method: 'POST', url: '/api/v1/provider-connections', headers: { cookie, 'x-csrf-token': csrf }, payload: { name: 'test-cloudflare', config: { provider: 'cloudflare', accountId: 'account' } } });
    const form = multipart({ projectSlug: 'malicious-demo', projectName: 'Malicious Demo', aiProfileId: profile.json().id, githubConnectionId: github.json().id, cloudflareConnectionId: cloudflare.json().id }, storedZip('../package.json', '{}'));
    const response = await app.inject({ method: 'POST', url: '/api/v1/conversions', headers: { cookie, 'x-csrf-token': csrf, 'content-type': `multipart/form-data; boundary=${form.boundary}` }, payload: form.payload });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('invalid_archive');
    const run = t.ctx.db.prepare('SELECT status, error_summary FROM runs WHERE id = ?').get(response.json().runId);
    expect(run).toMatchObject({ status: 'failed', error_summary: expect.stringContaining('preflight failed') });
  });
});
