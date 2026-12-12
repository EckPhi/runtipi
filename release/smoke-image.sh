#!/usr/bin/env bash
set -euo pipefail

export SMOKE_IMAGE="${1:?Usage: bash release/smoke-image.sh IMAGE}"
smoke_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
smoke_project="runtipi-image-smoke-${GITHUB_RUN_ID:-local}-$$"
compose=(docker compose --project-name "$smoke_project" -f "$smoke_dir/smoke-compose.yml")

cleanup() {
  local status=$?
  if (( status != 0 )); then
    "${compose[@]}" logs --no-color --tail 100 runtipi || true
  fi
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

"${compose[@]}" up --detach --wait --wait-timeout 180
"${compose[@]}" exec -T runtipi sh -ec '
  curl --fail --silent http://localhost:3000/api/health
  curl --fail --silent http://localhost:3000/ | grep -q "<html"
'
echo 'Production image serves both health endpoint and frontend'
