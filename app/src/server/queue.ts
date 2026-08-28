import type { Db } from './db/index.js';
import { nowIso, newId } from './ids.js';
import type { LogStore } from './logstore.js';
import { Redactor } from './crypto.js';
import { finalizeRun, requestCancel, getRun, type RunRow } from './repos/runs.js';
import type { Logger } from './logger.js';

/**
 * Durable queue coordinator (plan §8). The `runs` table is the queue;
 * claiming is an atomic BEGIN IMMEDIATE transaction that also inserts the
 * run_locks row. Leases provide crash recovery, not HA.
 */

export type RunIo = {
  log: (line: string) => void;
  redactor: Redactor;
  isCancelRequested: () => boolean;
  setRunnerContainerId: (id: string) => void;
  heartbeat: () => void;
};

export type RunOutcome = {
  status: 'success' | 'failed';
  result?: Record<string, unknown>;
  error?: string;
  revision?: string;
  runnerContainerId?: string;
};

export type RunExecutor = (run: RunRow, io: RunIo) => Promise<RunOutcome>;

export type Executors = {
  deploy: RunExecutor;
  conversion?: RunExecutor;
  ci_wiring?: RunExecutor;
};

const LEASE_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const CANCEL_GRACE_MS = 10_000;
const PUMP_INTERVAL_MS = 500;

export class QueueCoordinator {
  private db: Db;
  private logs: LogStore;
  private log: Logger;
  private executors: Executors;
  private instanceId = newId();
  private timer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private cancelTimer: NodeJS.Timeout | null = null;
  private activeRuns = new Map<string, { cancel: () => void; startedAt: number }>();
  private maxConversion: number;
  private maxWorker: number;
  private pumping = false;
  private stopped = false;

  constructor(opts: { db: Db; logs: LogStore; log: Logger; executors: Executors; maxConversionRunners: number; maxWorkerRunners: number }) {
    this.db = opts.db;
    this.logs = opts.logs;
    this.log = opts.log;
    this.executors = opts.executors;
    this.maxConversion = opts.maxConversionRunners;
    this.maxWorker = opts.maxWorkerRunners;
  }

  start(): void {
    this.stopped = false;
    this.timer = setInterval(() => void this.pump(), PUMP_INTERVAL_MS);
    this.heartbeatTimer = setInterval(() => this.heartbeatActive(), HEARTBEAT_MS);
    this.cancelTimer = setInterval(() => this.processCancellations(), 1000);
    void this.pump();
  }

  stop(): void {
    this.stopped = true;
    for (const t of [this.timer, this.heartbeatTimer, this.cancelTimer]) if (t) clearInterval(t);
  }

  notify(): void {
    void this.pump();
  }

  /** Global runner caps by run class (plan §8.2). */
  private runningCount(pred: (r: RunRow) => boolean): number {
    const rows = this.db.prepare(`SELECT * FROM runs WHERE status = 'running'`).all() as RunRow[];
    return rows.filter(pred).length;
  }

  private capFor(run: RunRow): boolean {
    if (run.kind === 'conversion') return this.runningCount((r) => r.kind === 'conversion') < this.maxConversion;
    if (run.kind === 'deploy') {
      // Worker-kind deploys are containerized; host deploys run in the executor.
      const isWorker = run.target_id
        ? (this.db.prepare('SELECT kind FROM deploy_targets WHERE id = ?').get(run.target_id) as { kind: string } | undefined)?.kind === 'cloudflare_worker'
        : false;
      if (isWorker) return this.runningCount((r) => r.kind === 'deploy') < this.maxWorker;
    }
    return true;
  }

  /** Atomically claim one run. Returns the claimed row or null. */
  claimNext(): RunRow | null {
    const claim = this.db.transaction((): RunRow | null => {
      const candidates = this.db
        .prepare(`SELECT * FROM runs WHERE status = 'queued' ORDER BY priority ASC, queued_at ASC LIMIT 20`)
        .all() as RunRow[];
      for (const run of candidates) {
        if (!this.capFor(run)) continue;
        const lock = this.db.prepare('SELECT * FROM run_locks WHERE concurrency_key = ?').get(run.concurrency_key) as
          | { run_id: string; lease_expires_at: string }
          | undefined;
        if (lock) {
          if (lock.lease_expires_at > nowIso()) continue; // still held
          // Expired lease: the reconciler is responsible for inspecting the
          // container before clearing; here we only clear locks whose run is
          // already terminal (crash between finalize and unlock).
          const lockRun = getRun(this.db, lock.run_id);
          if (lockRun && (lockRun.status === 'running' || lockRun.status === 'queued')) continue;
          this.db.prepare('DELETE FROM run_locks WHERE concurrency_key = ?').run(run.concurrency_key);
        }
        const lease = new Date(Date.now() + LEASE_MS).toISOString();
        const res = this.db
          .prepare(
            `UPDATE runs SET status = 'running', started_at = ?, claim_owner = ?, lease_expires_at = ?, heartbeat_at = ?, attempt = attempt + 1
             WHERE id = ? AND status = 'queued'`,
          )
          .run(nowIso(), this.instanceId, lease, nowIso(), run.id);
        if (res.changes !== 1) continue;
        this.db
          .prepare('INSERT INTO run_locks (concurrency_key, run_id, acquired_at, lease_expires_at) VALUES (?, ?, ?, ?)')
          .run(run.concurrency_key, run.id, nowIso(), lease);
        return { ...run, status: 'running' as const };
      }
      return null;
    });
    return claim.immediate();
  }

  async pump(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      for (;;) {
        const run = this.claimNext();
        if (!run) return;
        this.execute(run).catch((err) => {
          this.log.error({ runId: run.id, err: String(err) }, 'executor crashed');
        });
      }
    } finally {
      this.pumping = false;
    }
  }

  private executorFor(run: RunRow): RunExecutor | null {
    const ex = this.executors[run.kind as keyof Executors];
    return ex ?? null;
  }

  private async execute(run: RunRow): Promise<void> {
    const redactor = new Redactor();
    let cancelRequested = false;
    const io: RunIo = {
      log: (line) => this.logs.appendLine(run.id, line, redactor),
      redactor,
      isCancelRequested: () => {
        if (cancelRequested) return true;
        const cur = getRun(this.db, run.id);
        return !!cur?.cancel_requested_at;
      },
      setRunnerContainerId: (id) => {
        this.db.prepare('UPDATE runs SET runner_container_id = ? WHERE id = ?').run(id, run.id);
      },
      heartbeat: () => {
        const lease = new Date(Date.now() + LEASE_MS).toISOString();
        this.db.prepare('UPDATE runs SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ?').run(nowIso(), lease, run.id);
        this.db.prepare('UPDATE run_locks SET lease_expires_at = ? WHERE run_id = ?').run(lease, run.id);
      },
    };

    const executor = this.executorFor(run);
    let outcome: RunOutcome;
    if (!executor) {
      outcome = { status: 'failed', error: `No executor available for run kind "${run.kind}"` };
    } else {
      this.logs.appendLine(run.id, `# ultimate-deployer run ${run.id} (${run.kind}) started ${nowIso()}`);
      this.activeRuns.set(run.id, {
        startedAt: Date.now(),
        cancel: () => {
          cancelRequested = true;
        },
      });
      try {
        outcome = await executor(run, io);
      } catch (err) {
        outcome = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
      } finally {
        this.activeRuns.delete(run.id);
      }
      this.logs.appendLine(run.id, `# ultimate-deployer run ${run.id} finished (${outcome.status}) ${nowIso()}`);
    }

    // CAS finalize: cancel may have raced us.
    const cur = getRun(this.db, run.id);
    if (cur?.cancel_requested_at && outcome.status !== 'success') {
      finalizeRun(this.db, run.id, ['running'], 'cancelled', { errorSummary: outcome.error ?? 'cancelled by operator' });
    } else {
      finalizeRun(this.db, run.id, ['running'], outcome.status, {
        resultJson: outcome.result ? JSON.stringify(outcome.result) : undefined,
        errorSummary: outcome.status === 'failed' ? (outcome.error ?? 'run failed') : null,
        runnerContainerId: outcome.runnerContainerId,
      });
    }
    if (outcome.revision) {
      this.db.prepare('UPDATE runs SET revision = ? WHERE id = ?').run(outcome.revision, run.id);
    }
    this.db.prepare('DELETE FROM run_locks WHERE run_id = ?').run(run.id);
    this.logs.finish(run.id);
    void this.pump();
  }

  private heartbeatActive(): void {
    const rows = this.db.prepare(`SELECT id FROM runs WHERE status = 'running' AND claim_owner = ?`).all(this.instanceId) as Array<{ id: string }>;
    const lease = new Date(Date.now() + LEASE_MS).toISOString();
    for (const { id } of rows) {
      this.db.prepare('UPDATE runs SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ?').run(nowIso(), lease, id);
      this.db.prepare('UPDATE run_locks SET lease_expires_at = ? WHERE run_id = ?').run(lease, id);
    }
  }

  /** Cooperative cancel first; executors poll isCancelRequested / get killed. */
  private processCancellations(): void {
    const rows = this.db
      .prepare(`SELECT * FROM runs WHERE cancel_requested_at IS NOT NULL AND status IN ('queued','running')`)
      .all() as RunRow[];
    for (const run of rows) {
      if (run.status === 'queued') {
        if (finalizeRun(this.db, run.id, ['queued'], 'cancelled', { errorSummary: 'cancelled before start' })) {
          this.logs.appendLine(run.id, `# cancelled before start ${nowIso()}`);
          this.logs.finish(run.id);
        }
        continue;
      }
      // running: signal cooperative cancel; the executor's own timeout/kill
      // path (container stop after grace) is handled by the runner manager.
      const active = this.activeRuns.get(run.id);
      if (active) {
        active.cancel();
        if (Date.now() - Date.parse(run.cancel_requested_at!) > CANCEL_GRACE_MS + LEASE_MS) {
          // Executor refused to stop; leave for the reconciler.
          this.log.warn({ runId: run.id }, 'run ignoring cancellation');
        }
      }
    }
  }

  /**
   * Restart recovery (plan §7.4). Called once at startup BEFORE the pump
   * starts. Runs claimed by dead instances: requeue provably-never-started
   * work; fail orphans with a precise message. Container adoption is layered
   * on top by the runner manager (Phase 3) via `adoptHandler`.
   */
  reconcile(adopt?: (run: RunRow) => Promise<'adopted' | 'finished' | 'orphan'>): Promise<void> {
    return (async () => {
      const stale = this.db.prepare(`SELECT * FROM runs WHERE status = 'running'`).all() as RunRow[];
      for (const run of stale) {
        if (adopt) {
          const verdict = await adopt(run);
          if (verdict === 'adopted') {
            // Re-claim under this instance; keep the lock.
            const lease = new Date(Date.now() + LEASE_MS).toISOString();
            this.db.prepare('UPDATE runs SET claim_owner = ?, lease_expires_at = ?, heartbeat_at = ? WHERE id = ?').run(this.instanceId, lease, nowIso(), run.id);
            this.db.prepare('UPDATE run_locks SET lease_expires_at = ? WHERE run_id = ?').run(lease, run.id);
            continue;
          }
          if (verdict === 'finished') continue; // adopt handler finalized it
        }
        finalizeRun(this.db, run.id, ['running'], 'failed', {
          errorSummary: 'control plane restarted while this run was executing; outcome unknown (recovery)',
        });
        this.logs.appendLine(run.id, `# control plane restarted; run marked failed by recovery ${nowIso()}`);
        this.db.prepare('DELETE FROM run_locks WHERE run_id = ?').run(run.id);
        this.logs.finish(run.id);
      }
      // Queued runs with a stale lock row but no claim: locks are released with
      // their runs; orphaned locks whose run is terminal are cleared by claim.
      this.db
        .prepare(`DELETE FROM run_locks WHERE run_id IN (SELECT id FROM runs WHERE status NOT IN ('queued','running'))`)
        .run();
    })();
  }

  /** Busy check for the webhook no-queue policy (plan §8.3). */
  isBusy(concurrencyKey: string): boolean {
    const lock = this.db.prepare('SELECT 1 AS x FROM run_locks WHERE concurrency_key = ?').get(concurrencyKey);
    if (lock) return true;
    const active = this.db
      .prepare(`SELECT 1 AS x FROM runs WHERE concurrency_key = ? AND status IN ('queued','running') LIMIT 1`)
      .get(concurrencyKey);
    return !!active;
  }
}

export function requestRunCancellation(db: Db, runId: string): boolean {
  return requestCancel(db, runId);
}
