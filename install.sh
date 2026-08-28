#!/usr/bin/env bash
set -Eeuo pipefail

REPOSITORY="kodin00/ultimate-deployer"
VERSION="${ULTIMATE_DEPLOYER_VERSION:-master}"
INSTALL_DIR="${ULTIMATE_DEPLOYER_DIR:-${PWD}/ultimate-deployer}"
WEB_PORT="${PORT:-3737}"
BIND_ADDRESS="${HOST_BIND_ADDR:-0.0.0.0}"
START_APP=1

usage() {
  printf '%s\n' \
    'Install Ultimate Deployer with Docker Compose.' \
    '' \
    'Usage: install.sh [options]' \
    '' \
    '  --dir PATH       Install directory (default: ./ultimate-deployer)' \
    '  --port PORT      Published web port (default: 3737)' \
    '  --bind ADDRESS   Published address (default: 0.0.0.0)' \
    '  --version REF    Image/repository tag (default: master)' \
    '  --no-start       Write configuration without pulling or starting images' \
    '  -h, --help       Show this help'
}

while (($#)); do
  case "$1" in
    --dir) INSTALL_DIR="${2:?--dir requires a path}"; shift 2 ;;
    --port) WEB_PORT="${2:?--port requires a value}"; shift 2 ;;
    --bind) BIND_ADDRESS="${2:?--bind requires a value}"; shift 2 ;;
    --version) VERSION="${2:?--version requires a ref}"; shift 2 ;;
    --no-start) START_APP=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$WEB_PORT" in
  ''|*[!0-9]*) printf 'Port must be a number: %s\n' "$WEB_PORT" >&2; exit 2 ;;
esac
if ((WEB_PORT < 1 || WEB_PORT > 65535)); then
  printf 'Port must be between 1 and 65535.\n' >&2
  exit 2
fi

command -v curl >/dev/null 2>&1 || { printf 'curl is required.\n' >&2; exit 1; }
if ((START_APP)); then
  command -v docker >/dev/null 2>&1 || { printf 'Docker is required: https://docs.docker.com/engine/install/\n' >&2; exit 1; }
  docker compose version >/dev/null 2>&1 || { printf 'Docker Compose v2 is required.\n' >&2; exit 1; }
fi

umask 077
mkdir -p "$INSTALL_DIR/secrets"

compose_url="${ULTIMATE_DEPLOYER_COMPOSE_URL:-https://raw.githubusercontent.com/${REPOSITORY}/${VERSION}/deploy/docker-compose.release.yml}"
compose_tmp="$(mktemp "${INSTALL_DIR}/.compose.XXXXXX")"
trap 'rm -f "$compose_tmp"' EXIT
curl -fsSL "$compose_url" -o "$compose_tmp"
mv "$compose_tmp" "$INSTALL_DIR/docker-compose.yml"

master_key_file="$INSTALL_DIR/secrets/master_key"
if [[ ! -s "$master_key_file" ]]; then
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 32 > "$master_key_file"
  else
    head -c 32 /dev/urandom | base64 > "$master_key_file"
  fi
  chmod 600 "$master_key_file"
fi

docker_gid=0
if [[ -S /var/run/docker.sock ]]; then
  docker_gid="$(stat -c '%g' /var/run/docker.sock 2>/dev/null || stat -f '%g' /var/run/docker.sock 2>/dev/null || printf '0')"
fi

server_address="127.0.0.1"
if [[ "$BIND_ADDRESS" != "127.0.0.1" && "$BIND_ADDRESS" != "localhost" ]]; then
  server_address="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  server_address="${server_address:-SERVER_IP}"
fi

env_file="$INSTALL_DIR/.env"
if [[ ! -f "$env_file" ]]; then
  if command -v openssl >/dev/null 2>&1; then
    setup_token="$(openssl rand -hex 24)"
  else
    setup_token="$(head -c 24 /dev/urandom | base64 | tr -d '=+/\n' | cut -c1-48)"
  fi
  cat > "$env_file" <<EOF
CONTROL_PLANE_IMAGE=ghcr.io/${REPOSITORY}:${VERSION}
CONVERSION_RUNNER_IMAGE=ghcr.io/${REPOSITORY}-conversion-runner:${VERSION}
WORKER_RUNNER_IMAGE=ghcr.io/${REPOSITORY}-worker-runner:${VERSION}
HOST_BIND_ADDR=${BIND_ADDRESS}
PORT=${WEB_PORT}
PUBLIC_BASE_URL=http://${server_address}:${WEB_PORT}
COOKIE_SECURE=false
AUTH_MODE=local
SETUP_TOKEN=${setup_token}
MASTER_KEY_FILE=./secrets/master_key
DOCKER_GID=${docker_gid}
ALLOWED_CHECKOUT_ROOTS=/srv/apps
TRUSTED_PROXY_CIDRS=
MAX_CONVERSION_RUNNERS=1
MAX_WORKER_RUNNERS=2
LOG_LEVEL=info
EOF
  chmod 600 "$env_file"
  created_env=1
else
  created_env=0
fi

if ((!START_APP)); then
  printf '\nConfiguration written to %s\n' "$INSTALL_DIR"
  printf 'Edit %s, then run:\n' "$env_file"
  printf '  cd %q && docker compose pull && docker compose up -d\n' "$INSTALL_DIR"
  exit 0
fi

cd "$INSTALL_DIR"
control_image="$(awk -F= '$1=="CONTROL_PLANE_IMAGE"{print substr($0,index($0,"=")+1)}' .env)"
conversion_image="$(awk -F= '$1=="CONVERSION_RUNNER_IMAGE"{print substr($0,index($0,"=")+1)}' .env)"
worker_image="$(awk -F= '$1=="WORKER_RUNNER_IMAGE"{print substr($0,index($0,"=")+1)}' .env)"

printf 'Pulling release images…\n'
docker pull "$control_image"
docker pull "$conversion_image"
docker pull "$worker_image"
docker compose --env-file .env up -d

if command -v curl >/dev/null 2>&1; then
  ready=0
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${WEB_PORT}/healthz" >/dev/null 2>&1; then ready=1; break; fi
    sleep 2
  done
  if ((!ready)); then
    printf 'The containers started, but the health check is not ready yet. Run: docker compose logs -f\n' >&2
  fi
fi

setup_token="$(awk -F= '$1=="SETUP_TOKEN"{print substr($0,index($0,"=")+1)}' .env)"
public_url="$(awk -F= '$1=="PUBLIC_BASE_URL"{print substr($0,index($0,"=")+1)}' .env)"
printf '\nUltimate Deployer is running.\n'
printf '  Web UI:      %s\n' "$public_url"
printf '  Port:        %s/tcp\n' "$WEB_PORT"
if ((created_env)); then
  printf '  Setup token: %s\n' "$setup_token"
else
  printf '  Setup token: unchanged in %s\n' "$env_file"
fi
printf '\nOpen the Web UI, create the first admin, then add GitHub, Cloudflare, and AI credentials under Settings.\n'
printf 'Configuration: %s\n' "$env_file"
