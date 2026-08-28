# Ultimate Deployer

Ultimate Deployer is a self-hosted deployment control plane that combines authenticated webhook-driven Git/Compose deployments with AI-assisted v0/Next.js conversion to Cloudflare Workers.

## Run it on a server

Requirements: a Linux server with Docker Engine, Docker Compose v2, and `curl`.

```bash
curl -fsSL https://raw.githubusercontent.com/kodin00/ultimate-deployer/master/install.sh | bash
```

The installer downloads the release Compose file, generates `.env`, creates the encryption master key and first-run setup token, pulls the compiled multi-architecture images, and starts the app.

Open `http://<SERVER_IP>:3737`. The default port is **3737/tcp**. Use the setup token printed at the end of installation to create the first admin in the browser, then open **Settings** to enter:

- GitHub owner and repository token;
- Cloudflare account ID, base domain, deployment token, and optional Workers Builds token;
- Anthropic-compatible AI endpoint, model, context window, and API key.

The admin UI is authenticated, but port 3737 is exposed on all interfaces by the quick installer. Restrict it with your firewall or put HTTPS/Cloudflare Access in front of it before treating the server as production infrastructure.

### Custom port or private binding

```bash
curl -fsSL https://raw.githubusercontent.com/kodin00/ultimate-deployer/master/install.sh | bash -s -- --port 8080
```

Bind only to loopback for a reverse proxy:

```bash
curl -fsSL https://raw.githubusercontent.com/kodin00/ultimate-deployer/master/install.sh | bash -s -- --bind 127.0.0.1
```

The default installation directory is `./ultimate-deployer`. Override it with `--dir /opt/ultimate-deployer`. Run with `--no-start` to generate configuration without pulling or starting containers.

## Configure with `.env`

Server/runtime configuration lives in the generated `ultimate-deployer/.env`. Provider secrets are configured from the encrypted web Settings screen.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST_BIND_ADDR` | `0.0.0.0` | Host interface that publishes the UI. |
| `PORT` | `3737` | Host web port. The container continues listening on 3737 internally. |
| `PUBLIC_BASE_URL` | detected server URL | URL shown when constructing webhook links. Use `https://...` behind TLS. |
| `COOKIE_SECURE` | `false` | Set `true` when `PUBLIC_BASE_URL` uses HTTPS. |
| `AUTH_MODE` | `local` | Local login or `identity_proxy`. |
| `SETUP_TOKEN` | generated | One-time first-admin token. It becomes unusable after an account exists. |
| `MASTER_KEY_FILE` | `./secrets/master_key` | Encryption key file. Back it up separately from the database volume. |
| `ALLOWED_CHECKOUT_ROOTS` | `/srv/apps` | Comma-separated host paths allowed for Compose/command targets. |
| `MAX_CONVERSION_RUNNERS` | `1` | Concurrent AI conversion runners. |
| `MAX_WORKER_RUNNERS` | `2` | Concurrent non-AI Worker build runners. |

A complete template is available in [`.env.example`](.env.example). After changing `.env`:

```bash
cd ultimate-deployer
docker compose up -d
```

## Update or inspect

Re-run the one-line installer from the same parent directory to update the Compose file, pull current `master` images, and restart without replacing `.env`, the master key, or the Docker data volume.

```bash
cd ultimate-deployer
docker compose logs -f
docker compose ps
curl -fsS http://127.0.0.1:3737/readyz
```

Version tags publish immutable versioned images and a deployment bundle. Install a specific version with:

```bash
curl -fsSL https://raw.githubusercontent.com/kodin00/ultimate-deployer/master/install.sh | bash -s -- --version v0.1.0
```

## Build from source

```bash
npm ci
npm test
npm run build
docker compose --env-file .env.example -f deploy/docker-compose.yml --profile runner-images build
```

For architecture, security boundaries, migrations, and implementation details, see [TECHNICAL_IMPLEMENTATION_PLAN.md](TECHNICAL_IMPLEMENTATION_PLAN.md), [Operations](docs/OPERATIONS.md), and the [Threat model](docs/THREAT_MODEL.md).

## Releases

Every push to `master` runs type checks/tests and publishes multi-architecture `linux/amd64` and `linux/arm64` images to GitHub Container Registry. Pushing a `v*` tag also publishes versioned images and creates a GitHub Release containing the installer and deployment bundle.
