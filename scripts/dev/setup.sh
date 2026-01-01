#!/usr/bin/env bash
# One-shot, idempotent setup of a development environment. Safe to re-run.
#
#   ./scripts/dev/setup.sh [--skip-build] [--skip-python] [--skip-go] [--skip-hooks] [--force]
#
# It checks the toolchains (Node 24 with pnpm, Python 3.11+, Go, Docker), creates .env from .env.example, configures
# the git hooks, installs the workspace dependencies, and builds the engine, the TypeScript SDK and the CLI.
# It never installs system packages for you: when a tool is missing it says what to install and stops.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SKIP_BUILD=0 SKIP_PYTHON=0 SKIP_GO=0 SKIP_HOOKS=0 FORCE=0

usage() {
  cat <<'USAGE'
Usage: ./scripts/dev/setup.sh [options]

Options:
  --skip-build    install dependencies only; do not build
  --skip-python   do not check Python or set up the Python SDK
  --skip-go       do not check Go or build the CLI
  --skip-hooks    do not configure git hooks
  --force         rebuild everything and overwrite .env from .env.example
  -h, --help      show this help

Docker is needed only to run the local stack (pnpm dev:stack) and the integration tests.
USAGE
}

for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    --skip-python) SKIP_PYTHON=1 ;;
    --skip-go) SKIP_GO=1 ;;
    --skip-hooks) SKIP_HOOKS=1 ;;
    --force) FORCE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

say() { printf '\033[1m[setup]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[setup]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[setup]\033[0m %s\n' "$*" >&2; exit 1; }

cd "$ROOT"

# Node 24 and pnpm (pinned in package.json "packageManager").
command -v node >/dev/null 2>&1 || die "Node.js 24 is required (see .nvmrc). Install it with nvm, fnm, mise or your package manager."
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" = 24 ] || die "Node.js 24 is required, found $(node -v). With nvm: nvm install && nvm use."
if ! command -v pnpm >/dev/null 2>&1; then
  if command -v corepack >/dev/null 2>&1; then
    say "enabling pnpm through Corepack"
    corepack enable pnpm
  else
    die "pnpm is required. Run: npm install -g corepack && corepack enable pnpm"
  fi
fi
say "node $(node -v), pnpm $(pnpm -v)"

if [ "$SKIP_PYTHON" = 0 ]; then
  command -v python3 >/dev/null 2>&1 || die "Python 3.11+ is required for the Python SDK (or pass --skip-python)."
  python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' || die "Python 3.11+ is required, found $(python3 -V)."
  say "$(python3 -V)"
fi
if [ "$SKIP_GO" = 0 ]; then
  command -v go >/dev/null 2>&1 || die "Go is required for the CLI (see clients/mirabase-cli/go.mod), or pass --skip-go."
  say "$(go version)"
fi
command -v docker >/dev/null 2>&1 || warn "Docker not found: you can build and run the unit tests, but not the local stack."

# .env
if [ ! -f .env ] || [ "$FORCE" = 1 ]; then
  cp .env.example .env
  say "created .env from .env.example (the local stack does not need it; see docs/configuration.md)"
else
  say ".env exists; leaving it alone (use --force to overwrite)"
fi

if [ "$SKIP_HOOKS" = 0 ] && [ -d .git ]; then
  bash scripts/setup-hooks.sh
fi

say "installing workspace dependencies"
pnpm install --frozen-lockfile

if [ "$SKIP_BUILD" = 0 ]; then
  if [ "$FORCE" = 1 ] || [ ! -f apps/mirabase-engine/dist/developer-server.js ] || [ ! -f sdk/dist/index.js ]; then
    say "building packages, the engine and the TypeScript SDK"
    pnpm build
  else
    say "build output present; skipping (use --force to rebuild)"
  fi
  if [ "$SKIP_GO" = 0 ]; then
    if [ "$FORCE" = 1 ] || [ ! -x clients/mirabase-cli/bin/mirabase ]; then
      say "building the CLI (clients/mirabase-cli/bin/mirabase)"
      (cd clients/mirabase-cli && go build -o bin/mirabase ./cmd/mirabase)
    fi
  fi
fi

cat <<'DONE'

Setup complete. Next:

  pnpm test:unit                  # engine tests that need no database (about a minute)
  pnpm dev:stack                  # local API on http://127.0.0.1:4379 with a key (needs Docker)
  ./scripts/dev/start-api.sh      # restart only the API after a code change

DONE
