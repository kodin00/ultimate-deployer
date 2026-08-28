import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { RunExecutor, RunIo } from '../queue.js';
import { parseTargetConfig, getTarget, validateCheckoutPath, validateTargetConfig } from '../repos/projects.js';
import type { ComposeTargetConfig, CommandTargetConfig } from '../../shared/domain.js';
import { revealCredential } from '../repos/credentials.js';
import type { AppContext } from '../app.js';

/**
 * Host deployment executor (plan §9.1), porting webhookr's trusted git +
 * docker compose model. In development this runs in-process; in production it
 * runs as the constrained executor service reached over EXECUTOR_SOCKET with
 * the same one-run spec (see executor/).
 */

const STEP_TIMEOUT_MS = 30 * 60 * 1000;

function runProcess(
  io: RunIo,
  argv: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; label: string; cancelCheck?: () => boolean },
): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    io.log(`--- ${opts.label} ---`);
    io.log(`$ ${argv.map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}`);
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        io.log(`! step timed out after ${STEP_TIMEOUT_MS / 60000}m; killing`);
        child.kill('SIGKILL');
      }
    }, STEP_TIMEOUT_MS);
    const cancelTimer = setInterval(() => {
      if (!settled && opts.cancelCheck?.()) {
        io.log('! cancellation requested; terminating step');
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      }
    }, 1000);

    const pump = (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.length) io.log(line);
      }
    };
    child.stdout.on('data', pump);
    child.stderr.on('data', pump);
    child.on('error', (err) => {
      clearTimeout(timer);
      clearInterval(cancelTimer);
      settled = true;
      rejectPromise(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearInterval(cancelTimer);
      settled = true;
      io.log(`--- ${opts.label} exited ${code ?? 'signal'} ---`);
      resolvePromise(code ?? 1);
    });
  });
}

/**
 * Git command with a non-interactive credential helper fed by an environment
 * variable (webhookr pattern): the token never appears in argv, URLs, or
 * .git/config.
 */
async function git(
  io: RunIo,
  args: string[],
  cwd: string,
  token: string | null,
): Promise<number> {
  const argv = ['git'];
  const env: NodeJS.ProcessEnv = {};
  if (token) {
    io.redactor.register(token, 'git-token');
    argv.push('-c', 'credential.helper=');
    argv.push('-c', 'credential.helper=!f() { echo username=x-access-token; echo "password=$UD_GIT_TOKEN"; }; f');
    env.UD_GIT_TOKEN = token;
  }
  argv.push(...args);
  return runProcess(io, argv, { cwd, env, label: `git ${args[0]}`, cancelCheck: io.isCancelRequested });
}

async function syncCheckout(io: RunIo, cfg: { checkoutPath: string; repositoryUrl?: string | undefined; branch: string }, token: string | null): Promise<boolean> {
  const path = cfg.checkoutPath;
  if (!existsSync(path)) {
    if (!cfg.repositoryUrl) {
      io.log(`! checkout ${path} does not exist and no repositoryUrl is configured`);
      return false;
    }
    mkdirSync(dirname(path), { recursive: true });
    const code = await git(io, ['clone', '--branch', cfg.branch, '--single-branch', cfg.repositoryUrl, path], dirname(path), token);
    if (code !== 0) return false;
  } else {
    if (!existsSync(resolve(path, '.git'))) {
      io.log(`! ${path} exists but is not a Git checkout`);
      return false;
    }
    for (const args of [
      ['fetch', 'origin', cfg.branch],
      ['checkout', cfg.branch],
      ['pull', '--ff-only', 'origin', cfg.branch],
    ]) {
      const code = await git(io, args, path, token);
      if (code !== 0) {
        io.log(`! git ${args[0]} failed; aborting before deploy (fast-forward only policy)`);
        return false;
      }
    }
  }
  return true;
}

async function currentRevision(io: RunIo, path: string): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    const child = spawn('git', ['rev-parse', 'HEAD'], { cwd: path, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.on('close', (code) => resolvePromise(code === 0 ? out.trim() : undefined));
    child.on('error', () => resolvePromise(undefined));
  });
}

async function deployCompose(io: RunIo, cfg: ComposeTargetConfig): Promise<boolean> {
  const composePath = resolve(cfg.checkoutPath, cfg.composeFile);
  if (!composePath.startsWith(resolve(cfg.checkoutPath) + '/')) {
    io.log('! composeFile escapes the checkout; refusing');
    return false;
  }
  if (!existsSync(composePath)) {
    io.log(`! compose file ${cfg.composeFile} not found in checkout`);
    return false;
  }
  const base = ['compose', '-f', cfg.composeFile];
  for (const p of cfg.profiles) base.push('--profile', p);

  if (cfg.pullMode === 'pull') {
    const code = await runProcess(io, ['docker', ...base, 'pull'], {
      cwd: cfg.checkoutPath, label: 'docker compose pull', cancelCheck: io.isCancelRequested,
    });
    if (code !== 0) {
      io.log('! pull failed; aborting before up');
      return false;
    }
  }
  const up = [...base, 'up', '-d'];
  if (cfg.pullMode === 'build') up.push('--build');
  up.push('--remove-orphans');
  const code = await runProcess(io, ['docker', ...up], {
    cwd: cfg.checkoutPath, label: 'docker compose up', cancelCheck: io.isCancelRequested,
  });
  return code === 0;
}

export function createHostDeployExecutor(ctx: AppContext): RunExecutor {
  return async (run, io) => {
    if (!run.target_id) return { status: 'failed', error: 'deploy run has no target' };
    const target = getTarget(ctx.db, run.target_id);
    if (!target) return { status: 'failed', error: 'target no longer exists' };
    if (!target.enabled) return { status: 'failed', error: 'target is disabled' };

    let cfg;
    try {
      const snapshot = (JSON.parse(run.request_json) as { executionSpec?: { kind?: string; config?: unknown } }).executionSpec;
      cfg = snapshot?.kind && snapshot.config
        ? validateTargetConfig(snapshot.kind as 'compose' | 'command' | 'cloudflare_worker', snapshot.config)
        : parseTargetConfig(target);
    } catch (err) {
      return { status: 'failed', error: `invalid target config: ${err instanceof Error ? err.message : err}` };
    }
    if (cfg.kind === 'cloudflare_worker') {
      return { status: 'failed', error: 'cloudflare_worker targets use the worker runner executor (Phase 4)' };
    }

    const request = JSON.parse(run.request_json) as { noPull?: boolean };
    let checkoutPath: string;
    try {
      checkoutPath = validateCheckoutPath(cfg.checkoutPath, ctx.env.allowedCheckoutRoots);
    } catch (err) {
      return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
    }

    // Resolve git credential, if referenced.
    let token: string | null = null;
    if (cfg.gitCredentialId) {
      try {
        token = revealCredential(ctx.db, ctx.keyring, cfg.gitCredentialId);
      } catch (err) {
        return { status: 'failed', error: `git credential unavailable: ${err instanceof Error ? err.message : err}` };
      }
    }

    io.log(`# deploy ${target.name} (${cfg.kind}) for project ${run.project_id}`);
    io.heartbeat();

    if (!request.noPull && cfg.repositoryUrl) {
      const ok = await syncCheckout(io, { checkoutPath, repositoryUrl: cfg.repositoryUrl, branch: cfg.branch }, token);
      if (!ok) return { status: 'failed', error: 'git checkout update failed' };
    } else if (request.noPull) {
      io.log('# redeploy current checkout (no pull)');
    }

    let ok: boolean;
    if (cfg.kind === 'compose') {
      ok = await deployCompose(io, { ...cfg, checkoutPath });
    } else {
      const c = cfg as CommandTargetConfig;
      // The stored hash must match the command; a mismatch means the config
      // was edited out-of-band and the command is no longer approved.
      const { commandHash } = await import('../repos/projects.js');
      if (c.approvedCommandHash !== commandHash(c.command)) {
        return { status: 'failed', error: 'command is not approved (hash mismatch); re-save the target to approve it' };
      }
      ok =
        (await runProcess(io, ['sh', '-c', c.command], {
          cwd: checkoutPath, label: 'command', cancelCheck: io.isCancelRequested,
        })) === 0;
    }

    const revision = existsSync(resolve(checkoutPath, '.git')) ? await currentRevision(io, checkoutPath) : undefined;
    if (!ok) return { status: 'failed', error: `${cfg.kind} deploy failed`, ...(revision ? { revision } : {}) };
    return { status: 'success', result: { target: target.name, kind: cfg.kind }, ...(revision ? { revision } : {}) };
  };
}
