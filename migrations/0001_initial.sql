-- 0001_initial.sql — Ultimate Deployer core schema (plan §6)
-- All timestamps are UTC ISO-8601 text. IDs are UUIDs.

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  repository_url TEXT,
  default_branch TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('draft', 'active', 'archived')),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE deploy_targets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  environment TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('compose', 'command', 'cloudflare_worker')),
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  concurrency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK(scope_type IN ('system', 'project', 'target', 'webhook', 'ai_profile', 'provider_connection')),
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  algorithm TEXT NOT NULL DEFAULT 'aes-256-gcm',
  ciphertext BLOB NOT NULL,
  nonce BLOB NOT NULL,
  auth_tag BLOB NOT NULL,
  key_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rotated_at TEXT
);

CREATE TABLE provider_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK(provider IN ('github', 'cloudflare')),
  config_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE provider_credentials (
  connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  credential_id TEXT NOT NULL REFERENCES credentials(id) ON DELETE RESTRICT,
  PRIMARY KEY(connection_id, purpose)
);

CREATE TABLE system_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE user_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin', 'operator')),
  password_hash TEXT,
  external_subject TEXT UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(password_hash IS NOT NULL OR external_subject IS NOT NULL)
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
  csrf_secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE webhook_endpoints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES deploy_targets(id) ON DELETE RESTRICT,
  public_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK(provider IN ('github', 'generic_token', 'generic_hmac_sha256')),
  secret_credential_id TEXT NOT NULL REFERENCES credentials(id),
  branch_filter TEXT,
  event_filter_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  target_id TEXT REFERENCES deploy_targets(id),
  parent_run_id TEXT REFERENCES runs(id),
  kind TEXT NOT NULL CHECK(kind IN ('deploy', 'conversion', 'ci_wiring')),
  trigger_source TEXT NOT NULL CHECK(trigger_source IN ('webhook', 'manual', 'cli', 'api', 'retry', 'recovery')),
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'success', 'failed', 'cancelled', 'skipped')),
  idempotency_key TEXT,
  concurrency_key TEXT NOT NULL,
  revision TEXT,
  request_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error_summary TEXT,
  queued_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  runner_container_id TEXT,
  log_path TEXT NOT NULL,
  workspace_path TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  claim_owner TEXT,
  lease_expires_at TEXT,
  heartbeat_at TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  cancel_requested_at TEXT
);

CREATE INDEX runs_project_created_idx ON runs(project_id, queued_at DESC);
CREATE INDEX runs_target_status_idx ON runs(target_id, status, queued_at);
CREATE UNIQUE INDEX runs_idempotency_idx ON runs(idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE ai_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  context_tokens INTEGER,
  credential_id TEXT NOT NULL REFERENCES credentials(id),
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX ai_profiles_one_default_idx ON ai_profiles(is_default) WHERE is_default = 1;

CREATE TABLE run_locks (
  concurrency_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
  acquired_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL
);

CREATE TABLE target_integrations (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('cloudflare_workers_builds')),
  desired_config_json TEXT NOT NULL,
  observed_state_json TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending', 'connected', 'failed', 'disabled')),
  last_error TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(target_id, kind)
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('upload_zip', 'converted_source', 'result_json')),
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  provider_delivery_id TEXT,
  payload_sha256 TEXT NOT NULL,
  received_at TEXT NOT NULL,
  accepted INTEGER NOT NULL,
  rejection_reason TEXT,
  run_id TEXT REFERENCES runs(id),
  UNIQUE(endpoint_id, provider_delivery_id)
);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('user', 'webhook', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
