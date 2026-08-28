import type { Db } from '../db/index.js';
import { newId, nowIso } from '../ids.js';
import { encryptSecret, decryptSecret, maskSecret, type EncryptedEnvelope, type CredentialAad } from '../crypto.js';
import type { Keyring } from '../master-key.js';

export { maskSecret };

export type CredentialScopeType = 'system' | 'project' | 'target' | 'webhook' | 'ai_profile' | 'provider_connection';

export type CredentialRow = {
  id: string; scope_type: CredentialScopeType; scope_id: string; kind: string;
  algorithm: string; ciphertext: Buffer; nonce: Buffer; auth_tag: Buffer; key_version: number;
  created_at: string; updated_at: string; rotated_at: string | null;
};

export function storeCredential(
  db: Db,
  keyring: Keyring,
  input: { scopeType: CredentialScopeType; scopeId: string; kind: string; plaintext: string },
): string {
  const id = newId();
  const aad: CredentialAad = { credentialId: id, kind: input.kind, scopeType: input.scopeType, scopeId: input.scopeId };
  const env = encryptSecret(input.plaintext, aad, keyring);
  const now = nowIso();
  db.prepare(
    `INSERT INTO credentials (id, scope_type, scope_id, kind, algorithm, ciphertext, nonce, auth_tag, key_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.scopeType, input.scopeId, input.kind, env.algorithm, env.ciphertext, env.nonce, env.authTag, env.keyVersion, now, now);
  return id;
}

export function getCredential(db: Db, id: string): CredentialRow | undefined {
  return db.prepare('SELECT * FROM credentials WHERE id = ?').get(id) as CredentialRow | undefined;
}

export function revealCredential(db: Db, keyring: Keyring, id: string): string {
  const row = getCredential(db, id);
  if (!row) throw new Error(`credential ${id} not found`);
  const aad: CredentialAad = { credentialId: row.id, kind: row.kind, scopeType: row.scope_type, scopeId: row.scope_id };
  const env: EncryptedEnvelope = {
    algorithm: 'aes-256-gcm',
    keyVersion: row.key_version,
    nonce: row.nonce,
    ciphertext: row.ciphertext,
    authTag: row.auth_tag,
  };
  return decryptSecret(env, aad, keyring);
}

/**
 * Rotate (plan §13.4): create a new credential row for the same scope/kind
 * and return its id; callers atomically update their reference, then delete
 * the old row once nothing references it.
 */
export function rotateCredential(db: Db, keyring: Keyring, oldId: string, newPlaintext: string): string {
  const old = getCredential(db, oldId);
  if (!old) throw new Error(`credential ${oldId} not found`);
  const newCredId = storeCredential(db, keyring, { scopeType: old.scope_type, scopeId: old.scope_id, kind: old.kind, plaintext: newPlaintext });
  db.prepare('UPDATE credentials SET rotated_at = ? WHERE id = ?').run(nowIso(), oldId);
  return newCredId;
}
