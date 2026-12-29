#!/usr/bin/env bash
# Installs one commit of main on the server. Runs as the forced command of the deploy SSH key,
# so the key cannot do anything else. Output is visible in public GitHub logs: print no app logs here.
set -euo pipefail

ROOT=${TELEGA_ROOT:-/opt/telega}
REPO=${TELEGA_REPO:-https://github.com/Zhanb6/Musica-telegram-bot.git}
WAIT=${TELEGA_WAIT:-30}
IMAGE=telega-bot
SHA=${SSH_ORIGINAL_COMMAND:-${1:-}}

fail() { echo "ERROR: $*" >&2; exit 1; }
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || fail "expected a full commit hash"
cd "$ROOT"

exec 9>"$ROOT/.deploy.lock"
flock -w 900 9 || fail "another deployment is still running"

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
git clone -q --bare --single-branch --branch main "$REPO" "$STAGE/git"
# GitHub also serves commits of forks, so accept only commits that are in main.
git --git-dir="$STAGE/git" merge-base --is-ancestor "$SHA" main 2>/dev/null || fail "commit is not in main"
mkdir "$STAGE/app"
git --git-dir="$STAGE/git" archive "$SHA" | tar x -C "$STAGE/app"
cmp -s "$STAGE/app/compose.yaml" compose.yaml || echo "WARNING: compose.yaml differs from the repository, update it by hand"

echo "Building $SHA"
docker build -q -t "$IMAGE:next" "$STAGE/app" >"$ROOT/.deploy-build.log" 2>&1 || fail "build failed, see .deploy-build.log on the server"

echo "Backing up the database"
docker run --rm --network none -v "$ROOT/data:/data" "$IMAGE:next" python -c "
import os, sqlite3
if os.path.exists('/data/downloads.sqlite3'):
    copy = sqlite3.connect('/data/before-deploy.sqlite3')
    sqlite3.connect('/data/downloads.sqlite3').backup(copy)
    assert copy.execute('PRAGMA quick_check').fetchone()[0] == 'ok'
"

# Recreating resets the restart counter that healthy() reads.
start() { docker compose --profile player up -d --no-build --force-recreate >/dev/null 2>&1; }
healthy() {
  local name
  sleep "$WAIT"
  curl -fsS -m 10 --retry 5 --retry-delay 3 --retry-all-errors http://127.0.0.1:8091/health >/dev/null || return 1
  for name in telega-bot telega-player; do
    [[ $(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$name") == "true 0" ]] || return 1
  done
}

old=$(docker image inspect -f '{{.Id}}' "$IMAGE:previous" 2>/dev/null || true)
docker tag "$IMAGE:local" "$IMAGE:previous"
docker tag "$IMAGE:next" "$IMAGE:local"
if ! start || ! healthy; then
  echo "New version is not healthy, restoring the previous one"
  docker tag "$IMAGE:previous" "$IMAGE:local"
  start || fail "rollback failed, check the server"
  healthy || fail "rolled back, but the previous version is not healthy either"
  fail "rolled back to the previous version"
fi

# Keep the files next to compose.yaml equal to the running version.
rm -rf player
cp -R "$STAGE/app/player" player
cp "$STAGE/app/bot.py" "$STAGE/app/requirements.txt" "$STAGE/app/Dockerfile" "$STAGE/app/.dockerignore" .
echo "$SHA" >.deployed
docker image rm "$IMAGE:next" >/dev/null 2>&1 || true
[[ -z $old ]] || docker image rm "$old" >/dev/null 2>&1 || true
echo "Deployed $SHA"
