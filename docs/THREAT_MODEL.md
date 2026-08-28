# Ultimate Deployer — Threat Model (Phase 0)

Scope: the control plane (Fastify API + React UI), webhook ingress, host
deployment executor, conversion/worker runner containers, and stored state
(SQLite, logs, workspaces, artifacts).

## Assets

- Encrypted credentials (GitHub PATs, Cloudflare tokens, AI API keys, webhook secrets) and the master key.
- Integrity of deployments (what code runs on the host and on Cloudflare).
- Host checkouts and the Docker daemon (root-equivalent).
- Run history, logs, audit trail.

## Trust boundaries

1. **Internet → webhook ingress** (`POST /webhooks/:publicId`). Unauthenticated network callers; authenticity comes solely from provider signatures (GitHub HMAC-SHA256, generic token/HMAC) plus replay protection.
2. **Internet/proxy → admin API/UI.** Mandatory auth (local Argon2id sessions or validated Cloudflare Access JWT from trusted proxy CIDRs only). Direct connections in proxy mode are rejected.
3. **Control plane → host executor.** The executor is a trusted, host-privileged boundary. It receives immutable one-run specs over a permission-restricted Unix socket. Checkout paths are confined to allow-listed roots.
4. **Control plane → runner containers.** Ephemeral, non-root, no Docker socket, resource-limited, labeled containers. They receive only the credentials needed for that one run, injected via environment at process creation.
5. **Uploaded ZIP → workspace.** Untrusted input. Strict archive limits and safe extraction (no absolute paths, `..`, symlinks, device files; entry-count/extracted-size/depth/compression-ratio caps).

## Threats and mitigations

| Threat | Mitigation |
| --- | --- |
| Webhook forgery | Constant-time HMAC/token verification; body-size cap before parsing; absent/malformed signatures rejected. |
| Webhook replay | Provider delivery-ID dedup (unique constraint); short-window payload-digest dedup for ID-less senders. |
| Credential exfiltration from DB | AES-256-GCM envelope with AAD binding to credential id/kind/scope; master key via mounted file; API returns masked previews only. |
| Secret leakage into logs | Per-run redactor replaces known secret values in log streams, error strings, and API logs; sentinel-tested. |
| Malicious uploaded source / dependency scripts | Runner is isolation for the *host*, not a guarantee against credential misuse inside the run. Least-privilege revocable tokens, private repos by default, operator warnings, egress restricted at host level. |
| Zip slip / zip bombs | Entry validation (reject `..`, absolute paths, symlinks, devices), extracted-size and compression-ratio caps, single-root flattening. |
| Docker socket abuse | No host socket in runners. Compose executor treated as root-equivalent; operators advised to use a dedicated deployment host or socket proxy. |
| Command injection via target config | Commands are reviewed configuration; edits require admin + explicit confirmation; server computes `approvedCommandHash`; git args validated against leading-dash injection; compose files confined to the checkout. |
| CSRF on admin mutations | SameSite cookies + CSRF token tied to session; `Sec-Fetch-Site` checks; strict JSON content types. |
| Session theft | HttpOnly SameSite=Strict cookies, hashed session IDs at rest, expiry + idle last-seen. |
| Identity-header spoofing (proxy mode) | Trust headers only from configured CIDRs; validate signed Access JWT (iss/aud/signature/expiry/subject). |
| Runner escape / resource exhaustion | Non-root UID, dropped capabilities, no-new-privileges, PID/memory/CPU limits, run timeout, read-only root where practical. |
| Restart stranding runs | Durable queue; lease + heartbeat; startup reconciliation adopts labeled containers, reads RESULT.json, fails orphans precisely, requeues only never-started work. |
| Concurrent deploy corruption | One active run per `concurrency_key` enforced atomically in SQLite (`run_locks` + claim transaction). |
| Rollback/audit gaps | Immutable terminal run states; CAS finalization; every mutation writes an audit event; history never cascade-deleted. |

## Known residual risks (accepted for v1)

- The compose executor is effectively root-equivalent on its host by design.
- Runner egress restriction depends on operator-managed firewall/proxy; documented, not enforced by the app.
- Single control-plane instance; leases give crash recovery, not HA.
- The conversion agent can read its injected credentials; mitigated by token scoping and revocation guidance.
