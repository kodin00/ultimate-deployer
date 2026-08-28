import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import type { AppContext } from '../app.js';
import type { RunExecutor, RunIo } from '../queue.js';
import type { RunRow } from '../repos/runs.js';
import { getAiProfile } from '../repos/ai-profiles.js';
import { revealCredential } from '../repos/credentials.js';
import { getProviderConnection, getProviderCredentialId } from '../repos/providers.js';
import { createTarget, getTarget, parseTargetConfig, updateProject } from '../repos/projects.js';

type DockerResponse = { status: number; body: Buffer };

function dockerRequest(socketPath: string, method: string, path: string, body?: unknown): Promise<DockerResponse> {
  return new Promise((resolvePromise, reject) => {
    const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = http.request({ socketPath, method, path, headers: encoded ? { 'content-type': 'application/json', 'content-length': encoded.length } : undefined }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolvePromise({ status: response.statusCode ?? 500, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    if (encoded) request.write(encoded);
    request.end();
  });
}

async function dockerJson<T>(socketPath: string, method: string, path: string, body?: unknown): Promise<T> {
  const response = await dockerRequest(socketPath, method, path, body);
  if (response.status < 200 || response.status >= 300) throw new Error(`Docker API ${method} ${path} failed (${response.status}): ${response.body.toString('utf8').slice(0, 500)}`);
  return response.body.length ? JSON.parse(response.body.toString('utf8')) as T : {} as T;
}

/** Follow Docker's framed stdout/stderr stream without buffering a full run log. */
function followLogs(socketPath: string, containerId: string, io: RunIo): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const request = http.request({ socketPath, method: 'GET', path: `/v1.45/containers/${encodeURIComponent(containerId)}/logs?follow=1&stdout=1&stderr=1` }, (response) => {
      if ((response.statusCode ?? 500) >= 300) { reject(new Error(`Docker log attachment failed (${response.statusCode})`)); return; }
      let pending = Buffer.alloc(0);
      response.on('data', (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 8) {
          const size = pending.readUInt32BE(4);
          if (pending.length < 8 + size) break;
          const text = pending.subarray(8, 8 + size).toString('utf8');
          for (const line of text.split(/\r?\n/)) if (line) io.log(line);
          pending = pending.subarray(8 + size);
        }
      });
      response.on('end', () => resolvePromise());
    });
    request.on('error', reject); request.end();
  });
}

function parseResult(workspace: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(`${workspace}/RESULT.json`, 'utf8')) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('RESULT.json must be an object');
    return value as Record<string, unknown>;
  } catch (err) {
    throw new Error(`runner did not produce a valid RESULT.json: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function runContainer(ctx: AppContext, run: RunRow, io: RunIo, input: { image: string; env: string[]; labels: Record<string, string> }): Promise<{ result: Record<string, unknown>; id: string }> {
  const workspace = run.workspace_path ?? join(ctx.env.DATA_DIR, 'workspaces', run.id);
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  if (!run.workspace_path) ctx.db.prepare('UPDATE runs SET workspace_path = ? WHERE id = ?').run(workspace, run.id);
  const name = `ultimate-deployer-${run.id}`.replace(/[^a-zA-Z0-9_.-]/g, '-');
  const create = await dockerJson<{ Id: string }>(ctx.env.RUNNER_DOCKER_SOCKET, 'POST', `/v1.45/containers/create?name=${encodeURIComponent(name)}`, {
    Image: input.image,
    WorkingDir: '/workspace',
    User: '10001:10001',
    Env: input.env,
    Labels: { ...input.labels, 'ultimate-deployer.run_id': run.id, 'ultimate-deployer.project_id': run.project_id, ...(run.target_id ? { 'ultimate-deployer.target_id': run.target_id } : {}) },
    HostConfig: {
      Binds: [`${workspace}:/workspace:rw`],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },
      CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], PidsLimit: 256,
      Memory: 2 * 1024 * 1024 * 1024, NanoCpus: 2_000_000_000,
    },
  });
  io.setRunnerContainerId(create.Id);
  await dockerJson(ctx.env.RUNNER_DOCKER_SOCKET, 'POST', `/v1.45/containers/${encodeURIComponent(create.Id)}/start`);
  let stopRequested = false;
  const cancellation = setInterval(() => {
    if (!stopRequested && io.isCancelRequested()) {
      stopRequested = true;
      void dockerRequest(ctx.env.RUNNER_DOCKER_SOCKET, 'POST', `/v1.45/containers/${encodeURIComponent(create.Id)}/stop?t=10`);
    }
  }, 1000);
  cancellation.unref();
  try {
    await followLogs(ctx.env.RUNNER_DOCKER_SOCKET, create.Id, io);
  } finally { clearInterval(cancellation); }
  const inspected = await dockerJson<{ State?: { ExitCode?: number } }>(ctx.env.RUNNER_DOCKER_SOCKET, 'GET', `/v1.45/containers/${encodeURIComponent(create.Id)}/json`);
  if (io.isCancelRequested()) throw new Error('runner cancelled by operator');
  if (inspected.State?.ExitCode !== 0) throw new Error(`runner exited with status ${inspected.State?.ExitCode ?? 'unknown'}`);
  return { result: parseResult(workspace), id: create.Id };
}

/** Isolated conversion runner executor (plan §9.2). */
export function createConversionExecutor(ctx: AppContext): RunExecutor {
  return async (run, io) => {
    const request = JSON.parse(run.request_json) as { aiProfileId?: string; workerSlug?: string; customDomain?: string | null; repositoryMode?: string; autoDeploy?: boolean; promptVersion?: string; sourceSubpath?: string };
    if (!request.aiProfileId) return { status: 'failed', error: 'conversion run has no AI profile snapshot' };
    const profile = getAiProfile(ctx.db, request.aiProfileId);
    if (!profile) return { status: 'failed', error: 'selected AI profile no longer exists' };
    const apiKey = revealCredential(ctx.db, ctx.keyring, profile.credential_id);
    io.redactor.register(apiKey, 'ai-api-key');
    try {
      const { result, id } = await runContainer(ctx, run, io, {
        image: ctx.env.CONVERSION_RUNNER_IMAGE,
        env: [
          `UD_RUN_ID=${run.id}`, `UD_AI_BASE_URL=${profile.base_url}`, `UD_AI_MODEL=${profile.model}`,
          `UD_AI_API_KEY=${apiKey}`, `UD_WORKER_SLUG=${request.workerSlug ?? ''}`,
          `UD_CUSTOM_DOMAIN=${request.customDomain ?? ''}`, `UD_REPOSITORY_MODE=${request.repositoryMode ?? 'new'}`,
          `UD_AUTO_DEPLOY=${request.autoDeploy ? 'true' : 'false'}`, `UD_PROMPT_VERSION=${request.promptVersion ?? 'v1'}`,
          `UD_SOURCE_SUBPATH=${request.sourceSubpath ?? 'source'}`,
        ], labels: { 'ultimate-deployer.kind': 'conversion' },
      });
      if (result.status !== 'success' || typeof result.repository !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(result.repository)) {
        return { status: 'failed', error: `conversion runner returned an incomplete result: ${typeof result.error === 'string' ? result.error : 'expected status=success and repository owner/name'}`, runnerContainerId: id };
      }
      const requestConnections = request as typeof request & { githubConnectionId?: string; cloudflareConnectionId?: string };
      if (!requestConnections.githubConnectionId || !requestConnections.cloudflareConnectionId) return { status: 'failed', error: 'conversion run is missing provider connection snapshot', runnerContainerId: id };
      const workerName = typeof result.workerName === 'string' && result.workerName ? result.workerName : request.workerSlug ?? run.project_id;
      const branch = typeof result.branch === 'string' && result.branch ? result.branch : 'main';
      try {
        const target = createTarget(ctx.db, {
          projectId: run.project_id, name: 'production-worker', environment: 'production', kind: 'cloudflare_worker',
          config: { kind: 'cloudflare_worker', workerName, ...(request.customDomain ? { customDomain: request.customDomain } : {}), repository: result.repository, branch, githubConnectionId: requestConnections.githubConnectionId, cloudflareConnectionId: requestConnections.cloudflareConnectionId, autoDeploy: !!request.autoDeploy, buildCommand: 'pnpm exec opennextjs-cloudflare build', deployCommand: 'pnpm exec wrangler deploy' },
        });
        updateProject(ctx.db, run.project_id, { status: 'active' });
        return { status: 'success', result: { ...result, targetId: target.id }, runnerContainerId: id };
      } catch (err) { return { status: 'failed', error: `conversion deployed but target activation failed: ${err instanceof Error ? err.message : String(err)}`, runnerContainerId: id }; }
    } catch (err) {
      return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
    }
  };
}

/** Fresh-workspace Worker build/deploy executor (plan §9.3). */
export function createWorkerDeployExecutor(ctx: AppContext): RunExecutor {
  return async (run, io) => {
    if (!run.target_id) return { status: 'failed', error: 'worker deploy run has no target' };
    const target = getTarget(ctx.db, run.target_id);
    if (!target) return { status: 'failed', error: 'target no longer exists' };
    const config = parseTargetConfig(target);
    if (config.kind !== 'cloudflare_worker') return { status: 'failed', error: 'worker executor received non-worker target' };
    const github = getProviderConnection(ctx.db, config.githubConnectionId);
    const cloudflare = getProviderConnection(ctx.db, config.cloudflareConnectionId);
    if (!github || !github.enabled || github.provider !== 'github') return { status: 'failed', error: 'configured GitHub connection is unavailable' };
    if (!cloudflare || !cloudflare.enabled || cloudflare.provider !== 'cloudflare') return { status: 'failed', error: 'configured Cloudflare connection is unavailable' };
    const gitCredential = getProviderCredentialId(ctx.db, github.id, 'repo_token');
    const cloudflareCredential = getProviderCredentialId(ctx.db, cloudflare.id, 'deploy_token');
    if (!gitCredential || !cloudflareCredential) return { status: 'failed', error: 'required GitHub or Cloudflare deploy credential is not configured' };
    const gitToken = revealCredential(ctx.db, ctx.keyring, gitCredential); const cloudflareToken = revealCredential(ctx.db, ctx.keyring, cloudflareCredential);
    io.redactor.register(gitToken, 'github-token'); io.redactor.register(cloudflareToken, 'cloudflare-token');
    try {
      const { result, id } = await runContainer(ctx, run, io, {
        image: ctx.env.WORKER_RUNNER_IMAGE,
        env: [
          `UD_RUN_ID=${run.id}`, `UD_REPOSITORY=${config.repository}`, `UD_BRANCH=${config.branch}`,
          `UD_BUILD_COMMAND=${config.buildCommand}`, `UD_DEPLOY_COMMAND=${config.deployCommand}`,
          `UD_WORKER_NAME=${config.workerName}`, `UD_GITHUB_TOKEN=${gitToken}`,
          `CLOUDFLARE_API_TOKEN=${cloudflareToken}`,
        ], labels: { 'ultimate-deployer.kind': 'cloudflare_worker' },
      });
      return { status: 'success', result, runnerContainerId: id };
    } catch (err) { return { status: 'failed', error: err instanceof Error ? err.message : String(err) }; }
  };
}
