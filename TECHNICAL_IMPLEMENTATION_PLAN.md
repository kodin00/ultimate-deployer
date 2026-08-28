# Ultimate Deployer — Technical Implementation Plan

## 1. Purpose

Ultimate Deployer combines the two existing deployment tools into one self-hosted control plane:

- **Webhookr capabilities:** managed Git repositories, authenticated webhooks, pull-and-deploy commands, Docker Compose presets, live run logs, terminal and browser administration, and optional Cloudflare Tunnel publishing.
- **v0 → Cloudflare Deployer capabilities:** ZIP upload, AI-assisted conversion of v0/Next.js projects to Cloudflare Workers, isolated runner containers, Cloudflare deployment, GitHub push/create flows, and optional Cloudflare Workers Builds wiring for future pushes.

The result is one product that can both **deploy an existing repository when a webhook arrives** and **turn an uploaded frontend into a source-controlled Cloudflare deployment**, while keeping a full operational history for both pathways.

This document specifies the target implementation only. It deliberately creates no project scaffold or runtime code.

## 2. Product Boundaries

### In scope

1. A browser-first administrative control plane, protected by authentication.
2. Projects with one or more deploy targets:
   - host/Docker Compose deployment;
   - Cloudflare Worker deployment;
   - an AI conversion-and-deploy onboarding workflow for uploaded Node/Next.js ZIP files.
3. GitHub and generic authenticated webhook triggers.
4. Manual deploy, pull-and-deploy, and retry actions.
5. Persistent jobs/runs, durable log streaming, cancellation, restart recovery, audit records, and retention.
6. Encrypted-at-rest credentials for GitHub, Cloudflare, webhook secrets, and AI profiles.
7. Cloudflare Tunnel support for a public webhook host, plus clear guidance for Cloudflare Access path exceptions.
8. Optional Workers Builds configuration after a successful Cloudflare deployment.
9. A narrow CLI for service setup, health, and break-glass operations. A full TUI is deferred.

### Explicitly out of scope for v1

- Multi-tenant billing or organization management.
- Arbitrary non-Cloudflare cloud provisioning.
- Automatic rollback of arbitrary Docker Compose deployments.
- An unauthenticated public administration UI.
- Running untrusted build/agent workloads with access to the host Docker socket.

## 3. Decisions and Rationale

| Decision | Choice | Why |
| --- | --- | --- |
| Primary stack | TypeScript, Fastify, React/Vite, SQLite | Retains the deployer’s job/runner model and enables a richer authenticated UI. |
| Runtime packaging | Docker Compose for the control plane; separate executor and runner images | Keeps installation simple and workload isolation explicit. |
| Database | SQLite in WAL mode, migrations managed in-app | Fits a single-VPS product and replaces split JSON/state files with transactional state. |
| Execution isolation | One ephemeral runner container per run, no host Docker socket in runner | The current v0 runner is already isolated; compose deploys need a deliberate, restricted executor boundary. |
| Queueing | Durable global queue plus explicit resource locks | AI/container workloads must be capped, and deployments sharing a checkout or runtime resource must not race. |
| Config model | Versioned database records, not mutable JSON config | Credentials, webhook state, jobs, targets, and audit events need atomic updates and history. |
| UI security | Mandatory local auth or external identity proxy verification | The existing webhookr and v0 deployer UIs are intentionally unauthenticated; that is not acceptable in the combined product. |
| Webhook security | Provider signature verification plus replay protection | Shared-token and HMAC verification stay supported; delivery IDs prevent duplicate deployments. |

This is a **new TypeScript implementation**, not a source-level merge of the Rust and TypeScript applications. Webhookr behavior is ported feature-by-feature behind shared domain and executor interfaces; the original Rust process is not embedded or invoked.

### Capability disposition

| Existing capability | Ultimate Deployer treatment |
| --- | --- |
| Webhookr GitHub HMAC and generic token hooks | Preserved, generalized as webhook endpoint policies. |
| Webhookr clone/fetch/checkout/fast-forward flow | Preserved in the host executor, including private HTTPS credentials. |
| Webhookr Compose build/pull/up and custom commands | Preserved as repeatable target types. |
| Webhookr run history and live file logs | Replaced by the unified durable run/log model. |
| Webhookr Cloudflare Tunnel provisioning | Preserved as system-level ingress configuration. |
| Webhookr web admin | Replaced by the authenticated React control plane. |
| Webhookr CLI/TUI | Essential setup/status/recovery commands remain in v1; the interactive TUI is a post-v1 compatibility feature. |
| v0 ZIP upload and project-root flattening | Preserved with stricter archive safety limits. |
| v0 AI profiles and context-window handling | Preserved under encrypted AI profiles. |
| v0 ephemeral Docker runner and live logs | Preserved and hardened; queue state becomes durable. |
| v0 Cloudflare deploy and GitHub new/existing repository modes | Preserved in the conversion workflow. |
| v0 Workers Builds wiring/retry | Preserved as idempotent, non-fatal target integration state. |
| Both apps’ unauthenticated admin surfaces | Intentionally replaced by mandatory authentication. |

## 4. High-Level Architecture

```text
                         +------------------------+
Browser / CLI ---------->|  Ultimate Deployer API  |<------ Cloudflare Access / OIDC
                         | Fastify + React UI      |
GitHub / generic --------| /webhooks/:publicId     |
webhook sender           +-----------+------------+
                                     |
                 +-------------------+--------------------+
                 |                                        |
        SQLite + encrypted secrets                  Queue coordinator
        logs + artifacts metadata                    (global + resource locks)
                 |                                        |
                 +-------------------+--------------------+
                                     |
       +-----------------------------+-----------------------------+
       |                             |                             |
Host deployment executor       Worker deploy runner          Conversion runner
trusted Docker boundary        wrangler/OpenNext             ZIP -> agent -> deploy/GitHub
       |                             |                             |
Docker Compose / local Git       Cloudflare / GitHub            Cloudflare / GitHub
```

The control plane is the only component that reads or decrypts stored credentials. It creates short-lived execution contexts with only the credentials required for that run. All output is appended to a durable log file and indexed by the database.

V1 supports one active control-plane/scheduler instance on one deployment host. SQLite, local log files, local workspaces, and host checkouts are deliberate single-node choices; leases provide crash recovery, not horizontal high availability. Multiple stateless UI replicas and distributed workers require shared object storage plus a server database and are post-v1 work.

## 5. Repository and Service Layout

The future repository should use this layout:

```text
ultimate-deployer/
  app/
    src/
      server/        # Fastify API, auth, queue, database, webhook handling
      web/           # React application
      shared/        # validated domain types and API contracts
  runners/
    conversion/      # unprivileged AI conversion/deploy runner image
      Dockerfile
      entrypoint.sh
      format-stream.mjs
    worker/          # smaller non-AI Worker build/deploy runner image
      Dockerfile
      entrypoint.sh
  executor/
    Dockerfile       # constrained host/Compose deployment worker
  migrations/        # ordered SQLite migrations
  deploy/
    docker-compose.yml
    systemd/         # optional production unit
  docs/
```

Do not include the control-plane application’s source checkout inside job workspaces. Conversion and Worker build workspaces are unique run directories under the configured data path. Compose targets may instead reference an explicitly allow-listed persistent checkout, matching webhookr’s operating model.

## 6. Domain Model

### Core concepts

- **Project:** a named application/service that can receive webhooks and owns one or more deployment targets.
- **Deploy target:** a concrete repeatable environment/action within a project (for example, `production-compose` or `production-worker`). Conversion itself is onboarding workflow, not a permanent target.
- **Run:** one queued or executed target invocation, regardless of whether it began from webhook, UI, CLI, API, or conversion upload.
- **Artifact:** an uploaded ZIP or retained conversion result associated with a run.
- **Credential:** encrypted secret material scoped to a provider/profile/project; never serialized in normal API responses.
- **Webhook endpoint:** a project-owned incoming endpoint and verification policy.
- **AI profile:** an Anthropic-compatible model endpoint and encrypted API key used only by conversion runs.

An upload starts by creating a project in `draft` state and a target-less conversion run in the same transaction. A successful conversion creates the repeatable `cloudflare_worker` target and activates the project. A failed conversion leaves the draft project and its diagnostic history available for retry or deletion.

### SQLite schema

Use UUIDs or ULIDs for primary identifiers. Store timestamps as UTC ISO-8601 text. Enable `PRAGMA journal_mode=WAL`, `foreign_keys=ON`, and a sensible `busy_timeout`.

```sql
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
```

`config_json` is validated by discriminated TypeScript schemas at every write and before execution. It is not an unvalidated escape hatch.

`provider_connections.config_json` and `system_settings.value_json` contain non-secret identifiers and behavior only—for example Cloudflare account ID/base domain, GitHub owner, tunnel hostnames, limits, and retention. Tokens and API keys always live in `credentials` and are joined through explicit credential references.

Application validation enforces relational invariants SQLite cannot express with these simple foreign keys: a webhook endpoint’s target must belong to its project, a targeted run’s target must belong to its project, and each referenced credential must have the expected scope and kind.

### Target configuration contracts

```ts
type ComposeTargetConfig = {
  checkoutPath: string;          // allow-listed absolute host path
  repositoryUrl?: string;
  branch: string;
  gitCredentialId?: string;
  composeFile: string;           // checkout-relative; no '..'
  profiles: string[];
  pullMode: 'none' | 'pull' | 'build';
};

type CommandTargetConfig = {
  checkoutPath: string;
  repositoryUrl?: string;
  branch: string;
  gitCredentialId?: string;
  command: string;
  approvedCommandHash: string;   // changes require an explicit confirmation
};

type CloudflareWorkerTargetConfig = {
  workerName: string;
  customDomain?: string;
  repository: string;            // owner/name
  branch: string;
  githubConnectionId: string;
  cloudflareConnectionId: string;
  autoDeploy: boolean;
  buildCommand: string;
  deployCommand: string;
};
```

For v1, each target executes exactly one deployment mode. A project can have multiple targets for staging/production or compose/worker migration, but a webhook must explicitly choose the target it triggers. Compose/command targets that resolve to the same canonical checkout receive the same `concurrency_key`; isolated Worker targets use a target-specific key.

At run creation, copy the target’s current `concurrency_key` and a fully validated, secret-free execution-spec snapshot into the run. Later target edits affect future runs only. Credential IDs and prompt/template versions may be referenced by the snapshot, but decrypted secret values are injected only when the run starts. Conversion runs use `conversion:<projectId>` as their resource key.

Projects, targets, webhook endpoints, provider connections, and user accounts use disable/archive semantics once referenced by history. API `DELETE` operations are soft deletes unless the record has never been used and has no dependents. Historical `runs` and `audit_events` are never cascade-deleted through ordinary CRUD.

## 7. Execution Flows

### 7.1 Standard webhook deployment

1. Sender posts to `POST /webhooks/:publicId`. `publicId` is a stable, high-entropy identifier, so renaming a project does not break configured webhooks and sequential IDs cannot be enumerated.
2. API enforces a body limit before reading the body; records remote metadata without trusting forwarded headers unless the proxy is trusted.
3. Endpoint policy verifies the GitHub `X-Hub-Signature-256`, generic HMAC signature, or constant-time token header.
4. For GitHub, inspect event/delivery headers and parse only the minimal payload fields needed for allowed-event and branch filtering.
5. Create a `webhook_deliveries` record. A repeated provider delivery ID returns `202` with the existing run reference and does not enqueue a second deployment. For senders without delivery IDs, deduplicate the endpoint/payload digest only within a configurable short replay window; identical legitimate payloads sent much later must remain triggerable.
6. Create a `runs` record with an idempotency key derived from endpoint, delivery ID (or payload digest), and target; append it to the queue.
7. Return `202 Accepted` immediately. Never make webhook senders wait for a build.
8. Queue coordinator takes the target lock, runs the executor, streams logs, persists the terminal result, and releases the lock.

Webhook deployment failure is visible in the run history; a valid webhook must not receive a false non-2xx response merely because a later deployment failed.

### 7.2 Manual target deployment

1. An authenticated user chooses **Pull & deploy** or **Redeploy current checkout**.
2. API checks target permissions and validates the target’s current config.
3. It creates a run with source `manual`, preserving the selected revision/no-pull option in `request_json`.
4. The queue applies the same per-target lock and logging process as webhooks.

### 7.3 Upload and AI conversion

1. An authenticated user submits a ZIP, project/worker slug, domain, repository choice, AI profile, and auto-deploy preference. The API transaction creates a `draft` project and its target-less conversion run; an existing draft can instead be selected for retry.
2. Stream the ZIP to an isolated workspace; reject oversized archives and archives that exceed configured entry count, extracted-size, path-depth, or compression-ratio limits.
3. Extract safely: reject absolute paths, `..` escapes, symlinks, device files, and multiple ambiguous roots. Flatten one harmless top-level root directory only.
4. Verify expected project markers (`package.json` for the initial Next.js/v0 workflow), calculate artifact digest, write the run’s immutable prompt/context file, and enqueue it.
5. The unprivileged conversion runner receives `/workspace` plus only the selected AI, GitHub, and Cloudflare credentials. It converts, builds, deploys, verifies the URL, commits/pushes the result, and writes `RESULT.json`.
6. On success, the control plane records the resulting Worker target, marks the project `active`, and optionally creates/updates the Workers Builds trigger. CI wiring is a child run or non-fatal post-success step, never a reason to mark the live deployment failed.

### 7.4 Restart recovery

At startup, the API reconciles `queued` and `running` runs:

- re-adopt an existing labeled runner container and replay its output once;
- obtain its terminal result from `RESULT.json` if it finished while the API was unavailable;
- fail an orphaned run with a precise recovery message;
- requeue only work proven never to have started;
- maintain target locks during adoption so a restart cannot create concurrent deploys.

### 7.5 Run state machine and retries

Allowed status transitions are intentionally small:

```text
queued  -> running | cancelled | skipped
running -> success | failed | cancelled
```

Terminal states are immutable. Finalization and cancellation use compare-and-set updates so a late cancel cannot overwrite a recorded success, and two recovery paths cannot both finalize a run. A retry always creates a new run with `parent_run_id`; it never resets or mutates the original run. CI wiring is represented as integration state plus a child `ci_wiring` run when an operator retries it.

## 8. Queue and Concurrency Rules

Use a durable queue derived from `runs`, not an in-memory `string[]` as the sole source of truth.

1. Atomically claim the highest-priority, oldest queued run using a short `BEGIN IMMEDIATE` SQLite transaction, transitioning it to `running`, setting its lease fields, and inserting its `run_locks` row in the same transaction. If the concurrency key is already locked, leave the run queued or apply the webhook busy policy.
2. Enforce a configurable global runner limit (default `1`) for AI conversion/Cloudflare builds.
3. Enforce one active run per `concurrency_key`. A second webhook for a busy key is recorded and, by default, marked `skipped` with `deployment resource already busy`, preserving webhookr’s no-queue-on-overlap behavior. Manual runs remain queued. A future per-endpoint policy may opt into queueing or coalescing webhook deliveries.
4. Heartbeat active runs from the executor. Expired leases are recovered only after container inspection confirms there is no active runner.
5. Cancellation is cooperative first (set `cancel_requested_at`); after a short grace period, stop the runner container. Persist the cancellation cause and preserve logs.
6. Queue order is FIFO per priority class: manual/retry operations may have a higher priority than webhook events, but never bypass the same resource lock.

## 9. Executors

### 9.1 Compose and command executor

The current webhookr model runs `git` and `docker compose` on the host. Retain the feature, but put it behind an explicit executor service rather than granting the web/API container unrestricted host control. This executor is a **trusted, host-privileged boundary**: access to the Docker daemon, or the ability to deploy arbitrary Compose files with host mounts, is effectively root-equivalent. A socket proxy reduces exposed API surface but does not make arbitrary Compose deployments unprivileged.

- Executor receives an immutable one-run specification over a permission-restricted Unix socket. If a private network is used instead, mutually authenticate requests and protect them from replay; a request signature without protected key distribution is insufficient.
- It mounts only configured checkout roots and, when Compose is enabled, the Docker socket or a tested socket proxy. For stronger isolation, operators should run this executor on a dedicated deployment host rather than beside unrelated workloads.
- The API validates that checkout paths are inside administrator-configured allow-listed roots. It must reject `/`, home directories, and traversal escapes.
- Git uses a non-interactive credential helper populated from a temporary environment variable. Never embed tokens in repository URLs, command arguments, or `.git/config`.
- Compose file paths are resolved against the checkout and must remain inside it. Profiles are validated as simple names.
- Commands are stored as reviewed target configuration. Editing one requires an `admin`, an explicit confirmation, and an audited before/after command hash. The server computes `approvedCommandHash`; clients cannot declare arbitrary commands pre-approved.
- Stream stdout/stderr to the run log using append-mode file descriptors; never buffer a complete Compose build in memory.

Supported Compose behaviors remain:

| Pull mode | Command behavior |
| --- | --- |
| `build` | `docker compose -f <file> [profiles] up -d --build --remove-orphans` |
| `pull` | `docker compose ... pull`, then `up -d --remove-orphans` |
| `none` | `docker compose ... up -d --remove-orphans` |

### 9.2 Cloudflare conversion runner

Start from the existing runner’s Node 22, pnpm, GitHub CLI, Wrangler, OpenNext, and Claude Code toolchain, with these changes:

- run as a dedicated non-root UID;
- use read-only root filesystem where practical, writable `/tmp` and workspace only;
- drop Linux capabilities, set `no-new-privileges`, PID/memory/CPU limits, and a run timeout;
- no Docker socket or host checkout mounts;
- egress restricted at the host/firewall level to configured AI endpoint, GitHub, Cloudflare, package registries, and the deployment URL; document that strict egress requires an operator-managed proxy;
- mount workspace at `/workspace`; make uploaded source and generated output retention configurable;
- label containers with `ultimate-deployer.run_id`, `project_id`, and `target_id` for recovery and cleanup;
- pass credentials in environment only at process creation, redact them from runner stream output, and do not write them into prompt files or `RESULT.json`.

Because the conversion agent can read its injected credentials and has network access, the runner is isolation against the host—not a guarantee against credential misuse by malicious uploaded source or dependency scripts. Use least-privilege, revocable provider tokens, short-lived credentials where providers support them, private repositories by default, and prominent operator warnings before running untrusted uploads.

The prompt template is versioned in the control-plane image. Store its version and a SHA-256 digest in each run’s `request_json` so historical results can be understood and reproduced.

### 9.3 Worker deployment target executor

For sources already converted, do not invoke the AI agent for every push. A Cloudflare Worker target should use a smaller build/deploy runner that:

1. checks out the selected repository revision into a fresh workspace;
2. runs a lockfile-respecting install (`pnpm install --frozen-lockfile` where supported);
3. runs the configured OpenNext build command;
4. runs the configured Wrangler deploy command;
5. probes the published URL and reports the deployed revision.

This lets the app support both webhook-triggered Worker deployments and Cloudflare Workers Builds. Prefer one mechanism per target: Workers Builds for direct GitHub continuous deployment, or a webhook runner when custom pre/post behavior is required.

## 10. API Contract

All admin endpoints are under `/api/v1`. Use JSON, schema validation, structured errors (`code`, `message`, optional `details`), and pagination for collections.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/healthz` | Process liveness and version only; no dependency checks or secrets. |
| `GET` | `/readyz` | Database migration, master-key, queue, and executor readiness. |
| `POST` | `/api/v1/auth/bootstrap` | Create the first local admin using the one-time setup token; disabled afterward. |
| `POST/DELETE` | `/api/v1/auth/session` | Local login/logout. |
| `GET` | `/api/v1/auth/me` | Current identity and role. |
| `GET` | `/api/v1/projects` | List projects and latest target status. |
| `POST` | `/api/v1/projects` | Create a project. |
| `GET/PATCH/DELETE` | `/api/v1/projects/:projectId` | Project detail and lifecycle. |
| `POST` | `/api/v1/projects/:projectId/targets` | Create target. |
| `PATCH/DELETE` | `/api/v1/targets/:targetId` | Edit/disable target. |
| `POST` | `/api/v1/targets/:targetId/runs` | Manual deployment or redeploy. |
| `POST` | `/api/v1/conversions` | Multipart ZIP upload; atomically creates a draft project and conversion run. |
| `GET` | `/api/v1/runs` | Filterable run history. |
| `GET` | `/api/v1/runs/:runId` | Run status, result, metadata. |
| `POST` | `/api/v1/runs/:runId/cancel` | Request cancellation. |
| `POST` | `/api/v1/runs/:runId/retry` | New retry run using immutable source metadata. |
| `GET` | `/api/v1/runs/:runId/logs` | Tail/read log with byte offset support. |
| `GET` | `/api/v1/runs/:runId/events` | Authenticated SSE run/log stream. |
| `POST` | `/api/v1/webhooks` | Create endpoint and reveal initial secret once. |
| `POST` | `/api/v1/webhooks/:id/rotate-secret` | Rotate credential and invalidate old secret. |
| `GET/POST` | `/api/v1/provider-connections` | List/create GitHub or Cloudflare connections with masked credential state. |
| `PATCH/DELETE` | `/api/v1/provider-connections/:id` | Edit/disable a provider connection. |
| `PUT` | `/api/v1/provider-connections/:id/credentials/:purpose` | Replace one provider credential; plaintext is write-only. |
| `GET/POST/PATCH/DELETE` | `/api/v1/ai-profiles...` | AI profile management; keys never returned. |
| `GET/PATCH` | `/api/v1/settings` | Non-secret system, tunnel, limit, and retention configuration. |
| `POST` | `/api/v1/targets/:targetId/ci/wire` | Retry or create Workers Builds wiring after success. |
| `POST` | `/webhooks/:publicId` | Public, authenticated inbound webhook; not an admin route. |

For logs, SSE sends an initial snapshot plus append events with byte offsets. Authentication is required, `Access-Control-Allow-Origin: *` is never set, and slow consumers are dropped rather than allowed to exhaust memory.

Log reads are bounded by byte count and resume from a server-issued offset; the API never reloads an unbounded multi-megabyte file for each poll. While a runner is alive but silent, publish a synthetic UI heartbeat after roughly 30 seconds without writing misleading output into the underlying process log.

## 11. UI Plan

The React UI has these routes:

| Route | Contents |
| --- | --- |
| `/` | Dashboard: target status, active/queued work, recent failures, quick deploy. |
| `/projects` | Project list with source, targets, webhook URL copy actions, and filters. |
| `/projects/new` | Project wizard: repository/local source, target type, credentials, review. |
| `/projects/:id` | Project settings, targets, webhook endpoints, latest runs, audited deploy actions. |
| `/targets/:id` | Exact target configuration, previewed deploy command, CI status, runs. |
| `/convert` | ZIP upload, target domain, repository mode, AI profile, preflight validation. |
| `/runs` and `/runs/:id` | Run history/detail with SSE logs, cancellation, retry, artifacts, result links. |
| `/settings/providers` | Cloudflare, GitHub, tunnel, AI profile, and credential status (masked). |
| `/settings/security` | Authentication, trusted-proxy, encryption-key **status**, retention, and executor-root settings. The master key itself is never entered or displayed in the UI. |

Initial UI work should reuse the deployer’s useful dashboard/job detail patterns, but replace polling-only state with SSE where a run is open. Keep a 10–15 second fallback refresh for status summaries.

## 12. Authentication and Authorization

The administration UI/API must not ship unauthenticated.

### v1 authentication modes

1. **Local bootstrap account:** password hashed with Argon2id, secure HttpOnly SameSite cookies, CSRF protection for browser mutations, and a setup token available only on first boot.
2. **Trusted identity proxy mode:** accept a configured, validated Cloudflare Access/OIDC identity header or JWT only from explicit trusted proxy IP ranges. Direct connections must be rejected in this mode.

In proxy mode, validate the signed Access/OIDC JWT (`iss`, `aud`, signature, expiry, and subject) rather than trusting an email header alone. Map external subjects or approved email/domain rules to local `user_accounts`; unknown identities are denied until an admin or explicit bootstrap rule assigns a role.

Roles are `admin` and `operator` initially:

- `admin`: credentials, authentication, executor roots, command target edits, deletion, tunnel configuration.
- `operator`: project/target view, manual deployments, cancel/retry, logs, ordinary webhook management.

Every mutation emits an audit event with actor, affected resource, and non-secret diff metadata.

## 13. Secret Management

1. Require a 32-byte master key on startup, preferably through `ULTIMATE_DEPLOYER_MASTER_KEY_FILE` backed by Docker secrets, systemd credentials, or an operator-managed secret store. A direct environment variable is an explicit development-only fallback and must not be written to the generated `.env` file.
2. Encrypt credential plaintext with AES-256-GCM using the platform crypto library and a versioned envelope (`algorithm`, `key_version`, 96-bit random nonce, authentication tag, and authenticated associated data containing credential ID/kind/scope).
3. Secrets are returned only as `{ set: true, preview: "••••abcd" }`; webhook values can be revealed once at creation and explicitly on a privileged reveal action, both audited.
4. Rotate provider keys and webhook secrets by creating a new credential row and atomically updating its reference. Retain/revoke old material according to a grace policy only where the provider permits it.
5. Redact all configured secret values from API logs, runner logs, error strings, and uploads. Test redaction with deliberately injected sentinel values.
6. Keep separate Cloudflare credentials for deployment and Workers Builds because the latter has distinct token requirements and scope.
7. Support master-key rotation by loading an active key plus older decrypt-only key versions, re-encrypting credentials transactionally in batches, verifying decryption, and retiring the old key only after backup/restore validation.

## 14. Webhook and Tunnel Behavior

### Webhook verification

- GitHub: constant-time HMAC-SHA256 comparison of the raw request body; reject absent/malformed `X-Hub-Signature-256`.
- Generic token: constant-time comparison of a configured header.
- Generic HMAC: explicit algorithm/header/prefix configuration, fixed initially to SHA-256.
- Enforce `POST`, body-size cap, timestamp/nonce requirement where supported, and rate limits by endpoint/IP.
- Validate GitHub event and branch before enqueueing. Default to `push` events only.

### Cloudflare Tunnel

- Tunnel configuration is optional and belongs to system settings, not individual projects.
- Support either a dedicated webhook hostname or a combined administrative hostname.
- Default control-plane bind address is loopback. Cloudflared connects locally; do not bind the administration service to `0.0.0.0` by default.
- When Cloudflare Access covers a combined hostname, document a bypass policy for `/webhooks/*`, because GitHub cannot perform interactive Access login. Webhook signatures remain mandatory on the bypassed path. Unless the configured Cloudflare token can read Access applications/policies, the app must present this as an operator-verified prerequisite rather than claiming it can validate the policy automatically.
- Add a health ingress route and an operator-visible tunnel connector status, but do not treat tunnel unavailability as a deployment failure for manual/local use.

## 15. Workers Builds Integration

Retain the existing useful workflow, but make it explicit and idempotent:

1. After a successful deployment and GitHub push, resolve the repository’s default branch.
2. Create/reuse the Cloudflare GitHub repository connection.
3. Locate the Worker by expected name/tag.
4. Select the configured build token, auto-selecting only if exactly one is available.
5. Reuse a live equivalent trigger; otherwise create one with the pinned project commands:
   - build: `pnpm exec opennextjs-cloudflare build`
   - deploy: `pnpm exec wrangler deploy`
6. Save trigger UUID, repository connection UUID, branch, and result in the target’s CI metadata.

CI wiring failures are shown as a warning with a retry action. They do not convert a successful live deployment into a failed run.

Workers Builds endpoints and permissions are still evolving. Phase 4 begins with an official-documentation/API probe against a non-production account, records the supported API version/response fixtures in tests, and fails gracefully if the feature is unavailable. Core deployments must not depend on this optional integration.

## 16. Data Retention and Backups

- Retain run metadata and audit events indefinitely by default; make retention configurable.
- Retain logs for 90 days and artifacts/workspaces for 7 days by default, with a cleanup worker that only deletes paths resolved underneath the configured data root.
- Store large logs in files, not SQLite blobs. Record checksum/path/byte size in the database.
- Back up the SQLite database using `VACUUM INTO` or SQLite online backup, plus retained log/artifact files. Back up the external master key separately through the operator’s secret-management process; a database backup without the matching key cannot recover credentials. Test restoration on a clean host.
- Do not automatically delete source workspaces before a user can download/debug a failed conversion; cleanup must respect retention and active runs.

## 17. Migration from Existing Apps

Migration is import-only and reversible until an operator commits to cutover.

### 17.1 Webhookr import

1. Read the existing `config.json` in read-only mode.
2. Map each `ProjectConfig` to a `projects` row and a `compose` or `command` deploy target.
3. Map `repository`, `branch`, compose file/profiles, verification mode, and secret to the matching target/endpoint/credential records.
4. Import only run metadata/log references that are safely under webhookr’s state root; otherwise retain a link/notice rather than copying arbitrary paths.
5. Produce a dry-run report of every path, command, and secret reference before any write.

### 17.2 v0 deployer import

1. Create a consistent backup using SQLite’s online backup mechanism (the database uses WAL), then open that snapshot read-only. Do not copy only the live `.db` file while the legacy app is writing.
2. Map AI profiles and provider settings to encrypted credentials plus new profile records.
3. Map prior jobs to historical `runs`, preserving result, status, timestamps, repository, URL, CI status, and log files where available.
4. Map successful deployment jobs to Cloudflare Worker targets only after the operator reviews inferred worker/repository configuration.
5. Do not import old plaintext secrets without first confirming that a master key is configured.

### 17.3 Cutover

1. Perform dry-run imports from copied config/state and a consistent SQLite backup while the legacy apps continue operating.
2. For final import, stop both legacy daemons/containers so their configuration, jobs, logs, and webhook state cannot change during cutover. Neither existing app provides a true read-only mode, so the plan must not depend on one.
3. Import and validate a sample project, secret verification, manual deploy, and log recovery without exposing both receivers on the same public route.
4. Switch webhook sender URLs or Tunnel ingress to Ultimate Deployer, then keep the legacy services stopped.
5. Keep legacy data intact until backups and at least one successful restore test are confirmed.

## 18. Implementation Phases

### Phase 0 — Foundation and threat model

- Create repository layout, Compose deployment, environment schema, database migration framework, master-key loading, and structured logging.
- Define Zod/TypeBox schemas for all database-facing configuration and API payloads.
- Write a threat model for admin access, webhooks, archive uploads, Docker access, agent supply chain, and credential exfiltration.
- Acceptance: app cannot start without encryption key or secure auth configuration; health check reports no secret material.

### Phase 1 — Project, target, run, and log primitives

- Implement schema/migrations, authenticated project/target CRUD, audit events, durable queue claims, run lifecycle, durable log writer, and SSE log stream.
- Implement dashboard, project, target, run list, and run detail screens.
- Acceptance: restart during a mocked run recovers deterministically; a target never has two active runs.

### Phase 2 — Secure webhook deployment

- Implement endpoints, signature verification, delivery deduplication, event/branch filters, generic-token provider, and manual run controls.
- Implement restricted Compose/command executor and Git checkout update flow.
- Acceptance: valid GitHub webhook queues exactly one run; invalid, repeated, mismatched-branch, and concurrent deliveries are correctly recorded/rejected/skipped.

### Phase 3 — Cloudflare conversion pipeline

- Port ZIP upload preflight, safe extraction, workspace/artifact management, AI profiles, runner creation, output redaction, `RESULT.json` protocol, cancellation, and recovery.
- Version and test the conversion prompt.
- Acceptance: a fixture Next.js ZIP converts/deploys in a fake runner integration test; a malicious ZIP cannot escape its workspace.

### Phase 4 — GitHub and Workers Builds

- Implement GitHub repository modes, Worker deployment target, URL verification, CI wiring, idempotent retry, and target UI state.
- Acceptance: successful fake deployment remains successful if CI wiring fails; retry creates/reuses exactly one trigger.

### Phase 5 — Tunnel, migration, operations

- Implement Cloudflare Tunnel configuration/status, legacy import dry runs, data retention, backup/restore docs, CLI operational commands, and production observability.
- Acceptance: imported webhookr project deploys correctly; backup restores complete configuration and history on a new host.

## 19. Test Strategy

| Layer | Coverage |
| --- | --- |
| Unit | Config validation, encryption envelope, redaction, path containment, signatures, ZIP entry checks, command preview generation, context-window selection. |
| Database | Migration up/down compatibility where supported, queue claim race tests, idempotency constraints, target locking, retention selection. |
| API | Auth/CSRF/role matrix, secret masking, webhook responses, multipart limits, SSE authorization and disconnect cleanup. |
| Executor | Fake git/docker/wrangler binaries to assert arguments, no secret in argv, streaming output, cancellation and timeout behavior. |
| Runner | Container labels/security settings, minimal environment injection, `RESULT.json` success/failure parsing, restart adoption. |
| Integration | Signed GitHub fixture → single run → logs → target lock; ZIP fixture → fake AI runner → Worker result → CI wiring. |
| Security | Archive traversal/symlink bombs, HMAC timing-safe behavior, credential redaction sentinels, unauthorized direct/proxied requests, path allow-list bypass attempts. |
| End-to-end | Local Compose deployment and a non-production Cloudflare account/domain smoke test in a gated environment. |

## 20. Operational Requirements

- Docker engine must be available only to the constrained executor/control-plane deployment arrangement; document its privilege implications plainly.
- Health endpoints: `/healthz` for liveness and `/readyz` for database, migrations, master-key, and queue readiness.
- Metrics: queued/running run counts, run duration/outcome by target type, webhook verification failures, runner failures, queue wait time, and log storage size.
- Structured logs include request/run/project IDs but never secrets, raw webhook bodies, or uploaded source content.
- Set configurable limits for uploads, active runners, queue depth, run duration, log size, artifacts, and API rate limits.
- Provide a maintenance mode that refuses new manual/webhook runs while allowing in-flight runs to finish or be cancelled.

### Required runtime configuration

| Setting | Purpose |
| --- | --- |
| `DATA_DIR` | Absolute persistent root for SQLite, logs, workspaces, uploads, and artifacts. |
| `ULTIMATE_DEPLOYER_MASTER_KEY_FILE` | Path to the mounted master-key secret. |
| `AUTH_MODE` | `local` or `identity_proxy`; startup rejects missing mode. |
| `LISTEN_ADDR` / `PORT` | Listener inside the service network (normally `0.0.0.0:3737` inside its container). |
| `HOST_BIND_ADDR` | Host-side published address; production Compose defaults to `127.0.0.1`. |
| `TRUSTED_PROXY_CIDRS` | Exact proxies allowed to supply forwarded identity/client-address data. |
| `EXECUTOR_SOCKET` | Permission-restricted Unix socket for the host deployment executor. |
| `ALLOWED_CHECKOUT_ROOTS` | Explicit host roots allowed for persistent Git checkouts. |
| `CONVERSION_RUNNER_IMAGE` | Pinned conversion runner image by immutable digest in production. |
| `WORKER_RUNNER_IMAGE` | Pinned non-AI Worker runner image by immutable digest in production. |
| `MAX_CONVERSION_RUNNERS` / `MAX_WORKER_RUNNERS` | Global concurrency bounds. |

Provider tokens, AI API keys, webhook secrets, account IDs, domains, and repository owners are configured through application records rather than general process environment variables. Secret values use encrypted credential rows; non-secret identifiers use validated provider/system configuration.

## 21. Definition of Done for the First Production Release

Ultimate Deployer is ready for a first production deployment when all of the following are true:

1. An authenticated operator can create a project with a Compose or command target and receive a signed GitHub webhook that produces a serial, logged deployment.
2. An authenticated operator can upload a supported v0/Next.js ZIP, observe a durable AI conversion job, obtain the live Cloudflare URL and GitHub repository, and optionally enable Workers Builds.
3. Credentials are encrypted at rest, never returned in ordinary responses, redacted from logs, and injected only into the required runner.
4. A restart cannot silently strand runs; recovery/adoption produces an accurate final state.
5. UI mutations enforce authentication, authorization, CSRF/origin checks, and audit logging.
6. ZIP handling, host paths, Compose files, and command execution pass the documented security tests.
7. The application can be backed up and restored, and legacy imports can be simulated with dry-run reports before cutover.
