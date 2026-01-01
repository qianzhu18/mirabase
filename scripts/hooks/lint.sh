#!/usr/bin/env bash
# The checks CI runs for lint, in parallel: Biome, workspace versions and module boundaries (TypeScript and
# JavaScript), gofmt and go vet (CLI), and a Python syntax check (SDK). Run it by hand or from the pre-commit hook.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"

pids=()
names=()
run() { names+=("$1"); shift; ("$@") & pids+=($!); }

run "biome, versions, boundaries" pnpm -s lint
if command -v go >/dev/null 2>&1; then
  run "gofmt" bash -c 'out=$(cd clients/mirabase-cli && gofmt -l .); [ -z "$out" ] || { echo "gofmt: $out"; exit 1; }'
  run "go vet" bash -c 'cd clients/mirabase-cli && go vet ./...'
fi
if command -v python3 >/dev/null 2>&1; then
  run "python compileall" python3 -m compileall -q sdk-python/src sdk-python/tests
fi

status=0
for i in "${!pids[@]}"; do
  if ! wait "${pids[$i]}"; then
    echo "[lint] failed: ${names[$i]}" >&2
    status=1
  fi
done
[ "$status" = 0 ] && echo "[lint] ok"
exit "$status"
