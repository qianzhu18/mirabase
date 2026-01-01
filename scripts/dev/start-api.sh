#!/usr/bin/env bash
# Rebuild the engine and restart only the API process of the local stack, keeping the database, the vector index, the
# object store and the key. Run `pnpm dev:stack` once first.
#
#   ./scripts/dev/start-api.sh [--skip-build]
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
case "${1:-}" in
  -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  --skip-build) export MIRABASE_DEV_SKIP_BUILD=1 ;;
  "") ;;
  *) echo "unknown option: $1" >&2; exit 2 ;;
esac
[ -s "$ROOT/.dev-stack/bootstrap.json" ] || { echo "no local stack yet: run 'pnpm dev:stack' first" >&2; exit 1; }
exec bash "$ROOT/scripts/dev/stack.sh" up
