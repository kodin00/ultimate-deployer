import type { Db } from '../db/index.js';
import { newId, nowIso, sha256Hex } from '../ids.js';
import { targetConfigSchema, type TargetConfig, type TargetKind } from '../../shared/domain.js';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export type ProjectRow = {
  id: string; slug: string; name: string; description: string;
  repository_url: string | null; default_branch: string | null;
  status: 'draft' | 'active' | 'archived'; enabled: number;
  created_at: string; updated_at: string;
};

export type TargetRow = {
  id: string; project_id: string; name: string; environment: string;
  kind: TargetKind; enabled: number; config_json: string; concurrency_key: string;
  created_at: string; updated_at: string;
};

export class ValidationError extends Error {
  details?: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
  }
}

/** Compute the concurrency key (plan §6): shared per canonical checkout for host targets, per-target for workers. */
export function computeConcurrencyKey(kind: TargetKind, config: TargetConfig, targetId: string): string {
  if (kind === 'cloudflare_worker') return `target:${targetId}`;
  const cfg = config as { checkoutPath: string };
  const canonical = resolve(cfg.checkoutPath);
  return `checkout:${createHash('sha256').update(canonical).digest('hex').slice(0, 24)}`;
}

/** Server-computed approval hash for command targets (clients cannot self-approve). */
export function commandHash(command: string): string {
  return sha256Hex(`command:v1:${command}`);
}

export function validateTargetConfig(kind: TargetKind, raw: unknown): TargetConfig {
  const parsed = targetConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError('Invalid target configuration', parsed.error.issues);
  }
  if (parsed.data.kind !== kind) {
    throw new ValidationError(`Config kind "${parsed.data.kind}" does not match target kind "${kind}"`);
  }
  // Compose file must stay inside the checkout.
  if (parsed.data.kind === 'compose') {
    const f = parsed.data.composeFile;
    if (f.startsWith('/') || f.split('/').includes('..')) {
      throw new ValidationError('composeFile must be a relative path without ".." segments');
    }
  }
  return parsed.data;
}

export function validateCheckoutPath(path: string, allowedRoots: string[]): string {
  const canonical = resolve(path);
  if (allowedRoots.length === 0) {
    throw new ValidationError('No checkout roots configured; set ALLOWED_CHECKOUT_ROOTS');
  }
  const ok = allowedRoots.some((root) => {
    const r = resolve(root);
    return canonical === r || canonical.startsWith(r + '/');
  });
  if (!ok) {
    throw new ValidationError(`checkoutPath ${canonical} is not inside an allowed checkout root`);
  }
  // Explicit rejections per plan §9.1.
  if (canonical === '/' || /^\/(Users|home)\/[^/]+\/?$/.test(canonical)) {
    throw new ValidationError('checkoutPath may not be the filesystem root or a home directory');
  }
  return canonical;
}

// ---------- Projects ----------

export function createProject(db: Db, input: { slug: string; name: string; description?: string | undefined; repositoryUrl?: string | undefined; defaultBranch?: string | undefined; status?: 'draft' | 'active' | undefined }): ProjectRow {
  const id = newId();
  const now = nowIso();
  db.prepare(
    `INSERT INTO projects (id, slug, name, description, repository_url, default_branch, status, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, input.slug, input.name, input.description ?? '', input.repositoryUrl ?? null, input.defaultBranch ?? null, input.status ?? 'active', now, now);
  return getProject(db, id)!;
}

export function getProject(db: Db, id: string): ProjectRow | undefined {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
}

export function listProjects(db: Db): ProjectRow[] {
  return db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as ProjectRow[];
}

export function updateProject(db: Db, id: string, patch: Partial<Pick<ProjectRow, 'name' | 'description' | 'repository_url' | 'default_branch' | 'status' | 'enabled'>>): void {
  const fields: string[] = [];
  const values: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    fields.push(`${k} = ?`);
    values.push(v);
  }
  if (fields.length === 0) return;
  fields.push('updated_at = ?');
  values.push(nowIso(), id);
  db.prepare(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

// ---------- Targets ----------

export function createTarget(
  db: Db,
  input: { projectId: string; name: string; environment: string; kind: TargetKind; config: TargetConfig },
): TargetRow {
  const id = newId();
  const now = nowIso();
  const concurrencyKey = computeConcurrencyKey(input.kind, input.config, id);
  db.prepare(
    `INSERT INTO deploy_targets (id, project_id, name, environment, kind, enabled, config_json, concurrency_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  ).run(id, input.projectId, input.name, input.environment, input.kind, JSON.stringify(input.config), concurrencyKey, now, now);
  return getTarget(db, id)!;
}

export function getTarget(db: Db, id: string): TargetRow | undefined {
  return db.prepare('SELECT * FROM deploy_targets WHERE id = ?').get(id) as TargetRow | undefined;
}

export function listTargetsForProject(db: Db, projectId: string): TargetRow[] {
  return db.prepare('SELECT * FROM deploy_targets WHERE project_id = ? ORDER BY name').all(projectId) as TargetRow[];
}

export function updateTarget(db: Db, id: string, patch: { name?: string; environment?: string; enabled?: number; config?: TargetConfig }): void {
  const existing = getTarget(db, id);
  if (!existing) throw new ValidationError('target not found');
  const fields: string[] = [];
  const values: unknown[] = [];
  if (patch.name !== undefined) { fields.push('name = ?'); values.push(patch.name); }
  if (patch.environment !== undefined) { fields.push('environment = ?'); values.push(patch.environment); }
  if (patch.enabled !== undefined) { fields.push('enabled = ?'); values.push(patch.enabled); }
  if (patch.config !== undefined) {
    fields.push('config_json = ?');
    values.push(JSON.stringify(patch.config));
    fields.push('concurrency_key = ?');
    values.push(computeConcurrencyKey(existing.kind, patch.config, id));
  }
  if (fields.length === 0) return;
  fields.push('updated_at = ?');
  values.push(nowIso(), id);
  db.prepare(`UPDATE deploy_targets SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

export function parseTargetConfig(row: TargetRow): TargetConfig {
  return validateTargetConfig(row.kind, JSON.parse(row.config_json));
}
