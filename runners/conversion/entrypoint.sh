#!/bin/sh
set -eu

# The control plane injects the selected credentials only into this process.
# This image deliberately does not contain Docker tooling or a Docker socket.
SOURCE="/workspace/${UD_SOURCE_SUBPATH:-source}"
RESULT=/workspace/RESULT.json

if [ ! -f "$SOURCE/package.json" ]; then
  printf '{"status":"failed","error":"source package.json is missing"}\n' > "$RESULT"
  exit 2
fi

cd "$SOURCE"
pnpm install --frozen-lockfile 2>&1

# A production prompt/agent adapter is supplied by the operator image. The
# base image fails closed instead of silently deploying arbitrary source.
if ! command -v ultimate-deployer-agent >/dev/null 2>&1; then
  printf '{"status":"failed","error":"conversion agent is not installed in this runner image"}\n' > "$RESULT"
  exit 3
fi

ultimate-deployer-agent
