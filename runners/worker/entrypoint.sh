#!/bin/sh
set -eu
RESULT=/workspace/RESULT.json
SOURCE=/workspace/source

git -c credential.helper= -c 'credential.helper=!f() { echo username=x-access-token; echo "password=$UD_GITHUB_TOKEN"; }; f' clone --depth 1 --branch "$UD_BRANCH" "https://github.com/${UD_REPOSITORY}.git" "$SOURCE"
cd "$SOURCE"
pnpm install --frozen-lockfile
sh -c "$UD_BUILD_COMMAND"
sh -c "$UD_DEPLOY_COMMAND"
printf '{"status":"success","workerName":"%s","repository":"%s","revision":"%s"}\n' "$UD_WORKER_NAME" "$UD_REPOSITORY" "$(git rev-parse HEAD)" > "$RESULT"
