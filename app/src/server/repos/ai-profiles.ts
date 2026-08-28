import type { Db } from '../db/index.js';
import { newId, nowIso } from '../ids.js';

export type AiProfileRow = { id: string; name: string; base_url: string; model: string; context_tokens: number | null; credential_id: string; is_default: number; created_at: string; updated_at: string };

export function getAiProfile(db: Db, id: string): AiProfileRow | undefined {
  return db.prepare('SELECT * FROM ai_profiles WHERE id = ?').get(id) as AiProfileRow | undefined;
}

export function listAiProfiles(db: Db): AiProfileRow[] {
  return db.prepare('SELECT * FROM ai_profiles ORDER BY is_default DESC, name').all() as AiProfileRow[];
}

export function createAiProfile(db: Db, input: { id?: string; name: string; baseUrl: string; model: string; contextTokens?: number; credentialId: string; isDefault: boolean }): AiProfileRow {
  const id = input.id ?? newId(); const now = nowIso();
  const write = db.transaction(() => {
    if (input.isDefault) db.prepare('UPDATE ai_profiles SET is_default = 0, updated_at = ? WHERE is_default = 1').run(now);
    db.prepare(`INSERT INTO ai_profiles (id, name, base_url, model, context_tokens, credential_id, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.name, input.baseUrl, input.model, input.contextTokens ?? null, input.credentialId, input.isDefault ? 1 : 0, now, now);
  });
  write();
  return getAiProfile(db, id)!;
}
