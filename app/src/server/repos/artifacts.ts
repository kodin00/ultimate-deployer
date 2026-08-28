import type { Db } from '../db/index.js';
import { newId, nowIso } from '../ids.js';

export type ArtifactKind = 'upload_zip' | 'converted_source' | 'result_json';

export function addArtifact(db: Db, input: { runId: string; kind: ArtifactKind; path: string; sha256: string; byteSize: number; expiresAt?: string | null }): string {
  const id = newId();
  db.prepare(`INSERT INTO artifacts (id, run_id, kind, path, sha256, byte_size, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, input.runId, input.kind, input.path, input.sha256, input.byteSize, nowIso(), input.expiresAt ?? null);
  return id;
}
