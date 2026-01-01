#!/usr/bin/env bash
# One command for a local `/v2` developer API on your machine.
#
#   pnpm dev:stack          # = scripts/dev/stack.sh up
#   pnpm dev:stack:down     # = scripts/dev/stack.sh down   (stops the engine, deletes the containers and their data)
#   scripts/dev/stack.sh status | env
#
# `up` does, in order: check the tools; install and build if needed; generate a self-signed certificate (`.devcerts/`);
# start PostgreSQL, the vector index and an S3-compatible object store (docker-compose.dev.yml); create the bucket and a
# runtime database role; migrate; open a tenant with a root API key (first run only); start the engine in developer mode
# on the host; call `/v2/whoami` with the key; print the key and a curl you can paste.
#
# State lives in `.dev-stack/` (gitignored): engine.env (0600, the engine's whole environment), bootstrap.json (0600, the
# key in plain text, printed only once by the engine), engine.log, engine.pid. Running `up` again reuses the data, the
# secrets and the key, and restarts the engine.
#
# Models are optional. Without any, embeddings use the documented offline `hash` mode (MIRABASE_EMBEDDING=hash: writes,
# indexing and search work, ranking is lexical-quality), `POST /v2/retrieval/answer` returns 503 `answer_not_configured`,
# and memory distillation from conversations is skipped. To use real models, put their variables in `.env.dev` at the
# repository root (see docs/configuration.md, "Models"); the engine sees nothing else from your shell.
#
# The setup follows clients/mirabase-cli/test/acceptance/real/start-engine.sh (the CLI acceptance harness), with real
# containers instead of the in-memory S3 stub and with state that survives a restart.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
ENGINE="$ROOT/apps/mirabase-engine"
STATE="$ROOT/.dev-stack"
COMPOSE_FILE="$ROOT/docker-compose.dev.yml"
PROJECT=${MIRABASE_DEV_PROJECT:-mirabase-dev}
PG_PORT=${MIRABASE_DEV_PG_PORT:-54379}
QDRANT_PORT=${MIRABASE_DEV_QDRANT_PORT:-63379}
S3_PORT=${MIRABASE_DEV_S3_PORT:-9379}
PORT=${MIRABASE_DEV_ENGINE_PORT:-4379}
TENANT=${MIRABASE_DEV_TENANT:-local}
BUCKET=mirabase-dev
S3_ACCESS_KEY=mirabase-dev
S3_SECRET_KEY=mirabase-dev-password
RUNTIME_ROLE=mirabase_dev_runtime
RUNTIME_PASSWORD=mirabase_dev_runtime
# Migrations and the tenant bootstrap run as this owner: no superuser, no BYPASSRLS, as in production. A stack made
# before it existed keeps migrating as the container's superuser (`mirabase`); `pnpm dev:stack:down` starts afresh.
OWNER_ROLE=mirabase_dev_owner
OWNER_PASSWORD=mirabase_dev_owner
DB=mirabase_dev
export MIRABASE_DEV_PG_PORT=$PG_PORT MIRABASE_DEV_QDRANT_PORT=$QDRANT_PORT MIRABASE_DEV_S3_PORT=$S3_PORT

say() { printf '\033[1m[dev-stack]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[dev-stack]\033[0m %s\n' "$*" >&2; exit 1; }
compose() { docker compose -f "$COMPOSE_FILE" -p "$PROJECT" "$@"; }
psql_admin() { compose exec -T postgres psql -q -v ON_ERROR_STOP=1 -U mirabase -d "$DB" "$@"; }

# Every variable the engine needs to serve `/v2` with an object store and the vector index. Checked all at once before
# the engine starts, because the engine itself reports them one at a time.
REQUIRED_ENV=(
  MIRABASE_DATABASE_URL MIRABASE_MIGRATION_DATABASE_URL MIRABASE_JOB_NOTIFY_DATABASE_URL
  MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL MIRABASE_DEVELOPER_API MIRABASE_API_KEY MIRABASE_ACCOUNT_MEMORY_KEY_SECRET
  MIRABASE_EMBEDDING
  MIRABASE_SEARCH_PROJECTION_STORE MIRABASE_QDRANT_URL MIRABASE_QDRANT_COLLECTION MIRABASE_QDRANT_CENTROID_COLLECTION
  MIRABASE_CAPTURE_ORIGIN_STORE MIRABASE_OBJECT_STORE_DRIVER MIRABASE_OBJECT_STORE_ENDPOINT MIRABASE_OBJECT_STORE_REGION
  MIRABASE_OBJECT_STORE_BUCKET MIRABASE_OBJECT_STORE_ACCESS_KEY_ID MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY
  MIRABASE_OBJECT_STORE_KEY_SECRET MIRABASE_OBJECT_STORE_FORCE_PATH_STYLE NODE_EXTRA_CA_CERTS
  MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE
  MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE MIRABASE_STORAGE_ROOT MIRABASE_HOST MIRABASE_PORT
)

# Runs a command with exactly engine.env (plus PATH and HOME), so nothing from the caller's shell, such as a provider key
# or a production database URL, reaches the engine by accident.
run_engine_env() {
  env -i PATH="$PATH" HOME="$HOME" bash -c 'set -a; . "$0"; set +a; cd "$1"; shift; exec "$@"' \
    "$STATE/engine.env" "$ENGINE" "$@"
}

engine_running() { [ -f "$STATE/engine.pid" ] && kill -0 "$(cat "$STATE/engine.pid")" 2>/dev/null; }

stop_engine() {
  if engine_running; then
    local pid; pid=$(cat "$STATE/engine.pid")
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
    kill -9 "$pid" 2>/dev/null || true
    say "engine stopped (pid $pid)"
  fi
  rm -f "$STATE/engine.pid"
}

preflight_tools() {
  local missing=()
  for tool in docker node pnpm openssl curl; do command -v "$tool" >/dev/null 2>&1 || missing+=("$tool"); done
  if [ ${#missing[@]} -gt 0 ]; then
    die "missing tools: ${missing[*]}. Node 24 and pnpm: see CONTRIBUTING.md, \"Getting started\"."
  fi
  docker info >/dev/null 2>&1 || die "Docker is installed but not running."
  docker compose version >/dev/null 2>&1 || die "docker compose (v2) is required."
  local major; major=$(node -p 'process.versions.node.split(".")[0]')
  [ "$major" = 24 ] || say "warning: Node $(node -v) is running; the repository is built and tested on Node 24 (.nvmrc)."
}

check_port_free() {
  local port=$1 what=$2
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    die "port $port ($what) is already in use. Stop whatever holds it or set the matching MIRABASE_DEV_*_PORT."
  fi
}

build() {
  if [ "${MIRABASE_DEV_SKIP_BUILD:-}" = 1 ] && [ -f "$ENGINE/dist/developer-server.js" ]; then return; fi
  if [ ! -d "$ROOT/node_modules" ]; then
    say "installing dependencies (pnpm install --frozen-lockfile)"
    (cd "$ROOT" && pnpm install --frozen-lockfile >/dev/null)
  fi
  say "building the engine and its packages"
  # tsc prints its errors on stdout: keep it, and show the end of it when the build fails.
  mkdir -p "$STATE"
  (cd "$ROOT" && pnpm --filter "@mirabase/engine..." build >"$STATE/build.log" 2>&1) \
    || { tail -30 "$STATE/build.log" >&2; die "the build failed; full log in .dev-stack/build.log"; }
}

write_env() {
  mkdir -p "$STATE/storage"
  chmod 700 "$STATE"
  umask 077
  # Generated once and kept: the object-store key secret derives object names, so a new one would orphan stored files;
  # the memory key secret fingerprints forgotten memories, so a new one would let them come back.
  if [ ! -f "$STATE/secrets.env" ]; then
    {
      echo "MIRABASE_API_KEY=$(openssl rand -hex 24)"
      echo "MIRABASE_OBJECT_STORE_KEY_SECRET=$(openssl rand -hex 32)"
    } >"$STATE/secrets.env"
  fi
  # Forgetting and correcting memories need it (503 without). Added to stacks made before it was generated here.
  if ! grep -q '^MIRABASE_ACCOUNT_MEMORY_KEY_SECRET=' "$STATE/secrets.env"; then
    echo "MIRABASE_ACCOUNT_MEMORY_KEY_SECRET=$(openssl rand -hex 32)" >>"$STATE/secrets.env"
  fi
  local runtime_url="postgres://$RUNTIME_ROLE:$RUNTIME_PASSWORD@127.0.0.1:$PG_PORT/$DB"
  local owner_url="postgres://$MIGRATION_ROLE:$MIGRATION_PASSWORD@127.0.0.1:$PG_PORT/$DB"
  {
    echo "# Written by scripts/dev/stack.sh. Edit .env.dev instead: this file is rewritten on every 'up'."
    cat "$STATE/secrets.env"
    cat <<ENV
MIRABASE_DATABASE_URL=$runtime_url
MIRABASE_MIGRATION_DATABASE_URL=$owner_url
MIRABASE_JOB_NOTIFY_DATABASE_URL=$runtime_url
MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL=$owner_url
MIRABASE_DEVELOPER_API=on
MIRABASE_EMBEDDING=hash
MIRABASE_SEARCH_PROJECTION_STORE=qdrant
MIRABASE_QDRANT_URL=http://127.0.0.1:$QDRANT_PORT
MIRABASE_QDRANT_COLLECTION=mirabase_dev
MIRABASE_QDRANT_CENTROID_COLLECTION=mirabase_dev_centroid
MIRABASE_CAPTURE_ORIGIN_STORE=object
MIRABASE_OBJECT_STORE_DRIVER=s3
MIRABASE_OBJECT_STORE_ENDPOINT=https://127.0.0.1:$S3_PORT
MIRABASE_OBJECT_STORE_REGION=us-east-1
MIRABASE_OBJECT_STORE_BUCKET=$BUCKET
MIRABASE_OBJECT_STORE_ACCESS_KEY_ID=$S3_ACCESS_KEY
MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY=$S3_SECRET_KEY
MIRABASE_OBJECT_STORE_FORCE_PATH_STYLE=true
NODE_EXTRA_CA_CERTS=$ROOT/.devcerts/public.crt
MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS=3600
MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE=100
MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE=100
MIRABASE_STORAGE_ROOT=$STATE/storage
MIRABASE_HOST=127.0.0.1
MIRABASE_PORT=$PORT
MIRABASE_WORKERS=2
MIRABASE_DB_POOL_SIZE=16
# As on the hosted developer API: the summary and memory distillation start 10 and 30 s after a write (the engine's
# own defaults, 90 and 120 s, suit an editor that saves every few seconds).
MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS=10
MIRABASE_AUTO_DISTILL_DELAY_SECONDS=30
ENV
    if [ -f "$ROOT/.env.dev" ]; then
      echo "# --- from .env.dev ---"
      cat "$ROOT/.env.dev"
    fi
  } >"$STATE/engine.env"
  umask 022

  # One report for everything that is missing or empty, instead of one engine restart per variable.
  local missing
  missing=$(env -i bash -c 'set -a; . "$0"; set +a; shift; for name in "$@"; do [ -n "${!name:-}" ] || echo "$name"; done' \
    "$STATE/engine.env" "${REQUIRED_ENV[@]}")
  if [ -n "$missing" ]; then
    die "these variables are missing or empty in .dev-stack/engine.env (check .env.dev): $(echo "$missing" | tr '\n' ' ')"
  fi
  # Only this machine: `.env.dev` comes last and could point the stack at a remote database or bucket.
  # The override is read from the caller's shell, never from .env.dev.
  local remote
  remote=$(env -i PATH="$PATH" MIRABASE_DEV_STACK_ALLOW_REMOTE="${MIRABASE_DEV_STACK_ALLOW_REMOTE:-}" \
    bash -c 'set -a; . "$0"; set +a; MIRABASE_DEV_STACK_ALLOW_REMOTE="$2"; exec node "$1"' \
    "$STATE/engine.env" "$ROOT/scripts/dev/local-targets.mjs" "${MIRABASE_DEV_STACK_ALLOW_REMOTE:-}" 2>&1) || die "$remote"
  [ -z "$remote" ] || say "$remote"
}

create_bucket() {
  local status
  status=$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$ROOT/.devcerts/public.crt" \
    --aws-sigv4 "aws:amz:us-east-1:s3" --user "$S3_ACCESS_KEY:$S3_SECRET_KEY" \
    -X PUT "https://127.0.0.1:$S3_PORT/$BUCKET")
  case "$status" in
    200|409) ;;
    *) die "creating bucket $BUCKET returned HTTP $status" ;;
  esac
}

create_roles() {
  # As in production: an owner runs migrations and the tenant bootstrap, a runtime role serves. Neither is a superuser
  # or bypasses row-level security (the engine refuses to serve as one that does); migrations grant the runtime role
  # what it needs. The owner owns the `public` schema, whose owner on PostgreSQL 15+ is otherwise pg_database_owner.
  # pg_trgm is created here, by the superuser, in a schema of its own: created by the owner, a trusted extension's
  # routines would belong to the superuser and migrations would refuse the schema (foreign_object_owner).
  local legacy
  legacy=$(psql_admin -tA -c "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'mirabase_schema_migrations'")
  if [ "$legacy" = mirabase ]; then
    MIGRATION_ROLE=mirabase MIGRATION_PASSWORD=mirabase
    say "this stack was migrated as the superuser 'mirabase' and keeps doing so; 'pnpm dev:stack:down' for one with an owner role"
  else
    MIGRATION_ROLE=$OWNER_ROLE MIGRATION_PASSWORD=$OWNER_PASSWORD
  fi
  psql_admin <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$RUNTIME_ROLE') THEN
    CREATE ROLE $RUNTIME_ROLE LOGIN PASSWORD '$RUNTIME_PASSWORD' NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$OWNER_ROLE') THEN
    CREATE ROLE $OWNER_ROLE LOGIN PASSWORD '$OWNER_PASSWORD' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END \$\$;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO $OWNER_ROLE, $RUNTIME_ROLE;
ALTER ROLE $OWNER_ROLE SET search_path = public, extensions;
ALTER ROLE $RUNTIME_ROLE SET search_path = public, extensions;
GRANT CONNECT ON DATABASE $DB TO $OWNER_ROLE, $RUNTIME_ROLE;
ALTER SCHEMA public OWNER TO $MIGRATION_ROLE;
SQL
}

# What the engine will use for models, from engine.env (the same file it reads): two lines for the banner.
describe_models() {
  env -i bash -c 'set -a; . "$0"; set +a
    embed="embeddings: ${MIRABASE_EMBEDDING:-hash}"
    [ "${MIRABASE_EMBEDDING:-hash}" = hash ] && embed="embeddings: offline hash mode"
    llm="${LLM_ANSWER_BASE_URL:-${LLM_BASE_URL:-}}"
    if [ -n "$llm" ]; then
      chat="answers and memory distillation: ${LLM_ANSWER_MODEL:-${LLM_MODEL:-default model}} at $llm"
      echo "  Models     $embed; $chat"
      wait=${MIRABASE_AUTO_DISTILL_DELAY_SECONDS:-120}
      if [ "$wait" = 0 ]; then
        echo "             distillation starts as soon as a conversation is searchable"
      else
        echo "             distillation starts about $wait s after a conversation is stored (MIRABASE_AUTO_DISTILL_DELAY_SECONDS)"
      fi
    else
      echo "  Models     $embed; answers and memory distillation: not configured"
      echo "             (add model variables to .env.dev and run pnpm dev:stack again; see docs/configuration.md)"
    fi' "$STATE/engine.env"
}

bootstrap_tenant() {
  if [ -s "$STATE/bootstrap.json" ]; then return; fi
  say "opening tenant '$TENANT' with a root key"
  local out
  out=$(run_engine_env node dist/ops/developer-bootstrap-cli.js --tenant "$TENANT" --key-name local-dev) \
    || die "developer-bootstrap failed. If the tenant already exists without .dev-stack/bootstrap.json, run 'pnpm dev:stack:down' and start again."
  (umask 077 && printf '%s\n' "$out" >"$STATE/bootstrap.json")
}

key_from_bootstrap() { node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).key.token)' "$STATE/bootstrap.json"; }

start_engine() {
  stop_engine
  say "starting the engine on http://127.0.0.1:$PORT (log: .dev-stack/engine.log)"
  : >"$STATE/engine.log"
  nohup env -i PATH="$PATH" HOME="$HOME" bash -c 'set -a; . "$0"; set +a; cd "$1"; exec node dist/developer-server.js' \
    "$STATE/engine.env" "$ENGINE" </dev/null >>"$STATE/engine.log" 2>&1 &
  echo $! >"$STATE/engine.pid"
  for _ in $(seq 120); do
    if curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then return; fi
    engine_running || break
    sleep 0.5
  done
  tail -30 "$STATE/engine.log" >&2
  die "the engine did not become healthy; full log in .dev-stack/engine.log"
}

up() {
  local started=$SECONDS
  preflight_tools
  engine_running || check_port_free "$PORT" "engine"
  if [ -z "$(compose ps -q 2>/dev/null)" ]; then
    check_port_free "$PG_PORT" "PostgreSQL"
    check_port_free "$QDRANT_PORT" "vector index"
    check_port_free "$S3_PORT" "object store"
  fi
  build
  sh "$ROOT/scripts/dev-certs.sh" >/dev/null
  say "starting PostgreSQL :$PG_PORT, vector index :$QDRANT_PORT, object store (HTTPS) :$S3_PORT"
  compose up -d --wait --quiet-pull >/dev/null 2>&1 || { compose ps; compose logs --tail 30; die "containers did not become healthy"; }
  create_bucket
  create_roles
  write_env
  say "migrating"
  run_engine_env node dist/migrate.js >"$STATE/migrate.log" 2>&1 || { tail -20 "$STATE/migrate.log" >&2; die "migration failed"; }
  bootstrap_tenant
  start_engine

  local key status models
  key=$(key_from_bootstrap)
  models=$(describe_models)
  status=$(curl -s -o "$STATE/whoami.json" -w '%{http_code}' -H "Authorization: Bearer $key" "http://127.0.0.1:$PORT/v2/whoami")
  [ "$status" = 200 ] || { cat "$STATE/whoami.json" >&2; die "GET /v2/whoami returned $status"; }

  cat <<OUT

Local developer API is up in $((SECONDS - started)) s.

  Base URL   http://127.0.0.1:$PORT
  API key    $key
  Tenant     $TENANT (key and ids in .dev-stack/bootstrap.json)
$models

Try it:

  export MIRABASE_API_URL=http://127.0.0.1:$PORT MIRABASE_API_KEY=$key
  curl -s \$MIRABASE_API_URL/v2/whoami -H "Authorization: Bearer \$MIRABASE_API_KEY"
  curl -s -X PUT "\$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/hello.md" \\
    -H "Authorization: Bearer \$MIRABASE_API_KEY" -H "Content-Type: text/markdown" \\
    --data-binary "Mirabase keeps files, knowledge and memory in one place."
  curl -s -X POST \$MIRABASE_API_URL/v2/retrieval/search -H "Authorization: Bearer \$MIRABASE_API_KEY" \\
    -H "Content-Type: application/json" -d '{"query": "where do files and memory live"}'

Stop and delete everything: pnpm dev:stack:down
OUT
}

down() {
  stop_engine
  if docker info >/dev/null 2>&1; then
    compose down --volumes --remove-orphans >/dev/null 2>&1 || true
    say "containers and volumes of project '$PROJECT' removed"
  fi
  rm -rf "$STATE"
  say "removed .dev-stack/ (the certificate in .devcerts/ is kept; other local stacks use it too)"
}

status() {
  if engine_running; then say "engine running, pid $(cat "$STATE/engine.pid"), http://127.0.0.1:$PORT"; else say "engine not running"; fi
  compose ps
}

print_env() {
  [ -s "$STATE/bootstrap.json" ] || die "no local stack; run 'pnpm dev:stack' first"
  echo "export MIRABASE_API_URL=http://127.0.0.1:$PORT"
  echo "export MIRABASE_API_KEY=$(key_from_bootstrap)"
}

case "${1:-up}" in
  up) up ;;
  down) down ;;
  status) status ;;
  env) print_env ;;
  *) die "usage: scripts/dev/stack.sh [up|down|status|env]" ;;
esac
