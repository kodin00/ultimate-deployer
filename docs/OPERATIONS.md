# Operations

Ultimate Deployer is a single-node control plane. Keep its data volume and master key together in a tested backup set; losing the key makes encrypted credentials unrecoverable.

## First deployment

For the normal server installation, use the one-line installer in the README. It creates `.env`, generates the master key and setup token, pulls the published control-plane and runner images, and starts the stack on port 3737.

For a manual source deployment:

1. Copy `.env.example` to `.env`, generate a 32-byte base64 key at the configured `MASTER_KEY_FILE`, and replace `SETUP_TOKEN` with a long random value.
2. Set `PUBLIC_BASE_URL`, `COOKIE_SECURE`, `HOST_BIND_ADDR`, `PORT`, `DOCKER_GID`, and `ALLOWED_CHECKOUT_ROOTS` for the server.
3. Build all images with `docker compose --env-file .env -f deploy/docker-compose.yml --profile runner-images build`, then start the control plane with `docker compose --env-file .env -f deploy/docker-compose.yml up -d control-plane`.
4. Open the web UI, use the setup token to create the first local admin, and configure GitHub, Cloudflare, and AI credentials under **Settings**. The bootstrap endpoint closes permanently after the first account exists, so the retained setup-token value is inert.

The control plane needs Docker Engine access only to create runner containers. It is privileged. Never mount that socket into a runner, and put compose targets on a dedicated deployment host or behind a restricted socket proxy.

## Health and backup

`/healthz` reports process liveness. `/readyz` reports migrations, database, master-key, and queue readiness. The CLI exposes `migrate`, `migrate:status`, and `health`.

Before backup, use SQLite's online backup mechanism rather than copying a live WAL database. Retain the resulting database, the data-volume `logs` and `workspaces`/`artifacts` required by your retention policy, and the matching master-key secret. Restore by stopping the service, placing the data in an empty volume, mounting the same key, and checking `/readyz` before accepting webhooks.

## Ingress

Webhook routes are public only in the sense that providers can reach them; each endpoint verifies its own signature or token. If Cloudflare Access protects the public host, create a narrow Access exception for `/webhooks/*` while keeping `/` and `/api/*` protected. Do not trust forwarded identity headers unless `AUTH_MODE=identity_proxy` and the exact proxy CIDRs are configured.
