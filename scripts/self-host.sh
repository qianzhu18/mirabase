#!/usr/bin/env bash
# Runs the one-machine stack (docker-compose.yml) and keeps what it reads in `.self-host/` (gitignored, mode 0700):
#
#   ./scripts/self-host.sh up            # all of it: init, start the stack, create the first tenant and save its root key
#   ./scripts/self-host.sh models        # choose an answer model and the other models, write them, check them live
#   ./scripts/self-host.sh doctor        # what is installed, running, configured and reachable
#   ./scripts/self-host.sh backup        # database, originals, vector index and .self-host/ into backup/<name>
#   ./scripts/self-host.sh restore DIR   # put a backup back (on this machine or a new one)
#   ./scripts/self-host.sh init          # only write .self-host/: secrets, certificates, database roles (idempotent)
#   ./scripts/self-host.sh rotate-certs  # a new certificate for the object store and the vector index
#   ./scripts/self-host.sh env           # print the files and the variables they set (values hidden)
#   eval "$(./scripts/self-host.sh client-env)"   # load MIRABASE_API_URL and the root key into this shell
#
# `doctor`, `backup` and `restore` take `--starter` to act on the starter (compose.quickstart.yml) instead.
#
# `init` never overwrites an existing file: the secrets must stay the same for the life of the data. In particular
# MIRABASE_OBJECT_STORE_KEY_SECRET derives object names, so a new one would orphan every stored file. Model settings
# are at the end of `.self-host/engine.env`; `models` writes them, and docs/configuration.md explains each.
# The one file rewritten on every run is `.self-host/embed.env`: a copy of engine.env's two embedding settings.
#
# Settings read from `.env` at the repository root (Compose reads that file on every command, and so does this script):
# MIRABASE_PORT (the API, 4010) and MIRABASE_OBJECTS_PORT (the object store, 8333; before the first `init`);
# MIRABASE_DOMAIN and MIRABASE_OBJECTS_DOMAIN to serve both through the TLS proxy (before the first `init`).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR="$ROOT/.self-host"

say() { printf '\033[1m[self-host]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[self-host]\033[0m %s\n' "$*" >&2; exit 1; }

secret() {
  # secret [bytes]: hex from openssl, checked: a failing `openssl rand` must not leave an empty secret in a file.
  local bytes=${1:-24} value
  value=$(openssl rand -hex "$bytes") || die "openssl rand failed; no secret was written"
  [ "${#value}" -eq $((bytes * 2)) ] || die "openssl rand returned ${#value} characters instead of $((bytes * 2)); no secret was written"
  printf '%s' "$value"
}

from_dotenv() {
  # from_dotenv <name>: takes the variable from `.env` at the repository root, as Compose does, unless it is set already.
  local name=$1 value
  [ -z "${!name:-}" ] && [ -f "$ROOT/.env" ] || return 0
  value=$(sed -n "s/^[[:space:]]*${name}[[:space:]]*=[[:space:]]*//p" "$ROOT/.env" | tail -n 1)
  value=${value%\"}; value=${value#\"}; value=${value%\'}; value=${value#\'}
  [ -z "$value" ] || export "$name=$value"
}
for name in MIRABASE_PORT MIRABASE_OBJECTS_PORT MIRABASE_TENANT MIRABASE_IMAGE COMPOSE_PROJECT_NAME MIRABASE_DOMAIN \
  MIRABASE_OBJECTS_DOMAIN MIRABASE_EMBEDDING; do from_dotenv "$name"; done
API_PORT=${MIRABASE_PORT:-4010}
OBJECTS_PORT=${MIRABASE_OBJECTS_PORT:-8333}
if [ -n "${MIRABASE_DOMAIN:-}" ]; then
  # The second name serves uploads and downloads of large files: signed URLs carry the host name in the signature.
  export MIRABASE_OBJECTS_DOMAIN="${MIRABASE_OBJECTS_DOMAIN:-objects.$MIRABASE_DOMAIN}"
fi

STACK=self-host
compose() {
  if [ "$STACK" = starter ]; then (cd "$ROOT" && docker compose -f compose.quickstart.yml "$@")
  elif [ -n "${MIRABASE_DOMAIN:-}" ]; then (cd "$ROOT" && docker compose --profile tls "$@")
  else (cd "$ROOT" && docker compose "$@"); fi
}

write_once() {
  # write_once <file>: writes standard input to the file unless it exists.
  local file=$1
  if [ -e "$file" ]; then cat >/dev/null; return; fi
  (umask 077 && cat >"$file")
  say "wrote ${file#"$ROOT"/}"
}

# ---- certificates -----------------------------------------------------------------------------------------------------
#
# The object store and the vector index serve TLS inside the Compose network, and the object store also on loopback for
# signed URLs. `.self-host/ca/` holds a private authority that can sign only the names below (name constraints) and is
# never mounted into a container; `.self-host/certs/` holds what containers read: the authority's certificate
# (`ca.crt`, what the engine and clients trust) and one server certificate with its key.
CERT_NAMES="DNS:objects,DNS:qdrant,DNS:localhost,IP:127.0.0.1"
CA_DAYS=1825
LEAF_DAYS=825

openssl_checked() {
  # Runs openssl and shows its error output when it fails (`set -e` alone would end the script without a word).
  local log
  log=$(mktemp)
  if ! openssl "$@" >"$log" 2>&1; then
    cat "$log" >&2; rm -f "$log"
    die "openssl $1 failed (above). This script needs OpenSSL 1.1.1 or later, or LibreSSL 3.1 or later ('openssl version')"
  fi
  rm -f "$log"
}

make_ca() {
  mkdir -p "$DIR/ca" "$DIR/certs"
  chmod 700 "$DIR/ca"
  cat >"$DIR/ca/ca.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no
[dn]
CN = mirabase-self-host-ca
[v3_ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical,permitted;DNS:objects,permitted;DNS:qdrant,permitted;DNS:localhost,permitted;IP:127.0.0.1/255.255.255.255
CNF
  (umask 077 && openssl_checked req -x509 -nodes -newkey rsa:2048 -days "$CA_DAYS" -config "$DIR/ca/ca.cnf" \
    -keyout "$DIR/ca/ca.key" -out "$DIR/certs/ca.crt")
  chmod 600 "$DIR/ca/ca.key"
  chmod 644 "$DIR/certs/ca.crt"
  say "wrote .self-host/ca/ (a private authority limited to this stack's names; its key stays on this machine) and .self-host/certs/ca.crt"
}

make_leaf() {
  cat >"$DIR/ca/leaf.cnf" <<CNF
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = $CERT_NAMES
CNF
  (umask 077 && openssl_checked req -nodes -newkey rsa:2048 -subj "/CN=mirabase-self-host" \
    -keyout "$DIR/certs/private.key" -out "$DIR/ca/leaf.csr")
  openssl_checked x509 -req -in "$DIR/ca/leaf.csr" -CA "$DIR/certs/ca.crt" -CAkey "$DIR/ca/ca.key" -CAcreateserial \
    -days "$LEAF_DAYS" -sha256 -extfile "$DIR/ca/leaf.cnf" -out "$DIR/certs/public.crt"
  rm -f "$DIR/ca/leaf.csr"
  # The object store and the vector index run as root in their containers and read the server key through the mount;
  # nobody else on this machine needs it. The authority's key they never see.
  chmod 600 "$DIR/certs/private.key"
  chmod 644 "$DIR/certs/public.crt"
  say "wrote .self-host/certs/public.crt (server certificate, $LEAF_DAYS days; 'up' renews it in its last 30 days)"
}

certs() {
  if [ -f "$DIR/certs/public.crt" ] && [ ! -f "$DIR/certs/ca.crt" ]; then
    die ".self-host/certs/ is from an earlier version of this script (one self-signed certificate whose key the \
containers hold). Run './scripts/self-host.sh rotate-certs --authority' once: it replaces it with a private authority \
and a server certificate, and points the engine at the new file"
  fi
  if ! [ -f "$DIR/certs/ca.crt" ] || ! [ -f "$DIR/ca/ca.key" ]; then
    make_ca
    AUTHORITY_RENEWED=yes
  elif ! authority_valid_for 30; then
    # Not replaced here: every client that trusts ca.crt has to be given the new one.
    say "WARNING: the private authority (.self-host/certs/ca.crt) expires within 30 days, and its certificates with it. \
Run './scripts/self-host.sh rotate-certs --authority' and give clients the new ca.crt"
  fi
  if [ ! -f "$DIR/certs/public.crt" ] || ! openssl x509 -checkend $((30 * 86400)) -noout -in "$DIR/certs/public.crt" >/dev/null 2>&1; then
    make_leaf
    CERT_RENEWED=yes
  fi
}

authority_valid_for() {
  # authority_valid_for <days>: a server certificate is only as good as the authority that signed it.
  openssl x509 -checkend $(($1 * 86400)) -noout -in "$DIR/certs/ca.crt" >/dev/null 2>&1
}

cert_readers() {
  # cert_readers <authority renewed: yes|no>: the services to recreate. The object store and the vector index serve
  # the server certificate; the engine (NODE_EXTRA_CA_CERTS, read when the process starts) and the TLS proxy hold the
  # authority's certificate, and a container keeps the file it was started with.
  local services="objects qdrant"
  if [ "$1" = yes ]; then
    services="$services engine"
    [ -z "${MIRABASE_DOMAIN:-}" ] || services="$services proxy"
  fi
  echo "$services"
}

rotate_certs() {
  command -v openssl >/dev/null 2>&1 || die "openssl is required"
  [ -d "$DIR" ] || die "no .self-host/ yet; run './scripts/self-host.sh init' first"
  local authority=no
  if [ "${1:-}" = --authority ]; then
    authority=yes
    rm -f "$DIR/certs/public.crt" "$DIR/certs/private.key" "$DIR/certs/ca.crt" "$DIR/ca/ca.key" "$DIR/ca/ca.srl"
    make_ca
    # Engines configured by an earlier version of this script trusted the server certificate itself.
    if [ -f "$DIR/engine.env" ] && grep -q '^NODE_EXTRA_CA_CERTS=/certs/public.crt$' "$DIR/engine.env"; then
      sed -i.bak 's|^NODE_EXTRA_CA_CERTS=/certs/public.crt$|NODE_EXTRA_CA_CERTS=/certs/ca.crt|' "$DIR/engine.env" && rm -f "$DIR/engine.env.bak"
    fi
    say "clients that trusted the old certificate must now trust .self-host/certs/ca.crt"
  else
    [ -f "$DIR/ca/ca.key" ] || die "no authority key in .self-host/ca/; run 'rotate-certs --authority'"
    authority_valid_for 30 || die "the private authority expires within 30 days, so a new server certificate would \
not help. Run 'rotate-certs --authority' (clients must then trust the new .self-host/certs/ca.crt)"
  fi
  make_leaf
  local profile=""
  [ -z "${MIRABASE_DOMAIN:-}" ] || profile=" --profile tls"
  say "restart the services that read it: docker compose$profile up -d --force-recreate $(cert_readers "$authority") && docker compose$profile up -d --wait"
}

# ---- init -------------------------------------------------------------------------------------------------------------

init() {
  command -v openssl >/dev/null 2>&1 || die "openssl is required"
  mkdir -p "$DIR/certs" "$DIR/initdb"
  chmod 700 "$DIR"
  certs
  # Also for files written by an earlier version of this script.
  chmod 600 "$DIR/certs/private.key"

  # Generated together, so the files agree with each other; kept in one place and reused on later runs.
  if [ ! -f "$DIR/secrets.env" ]; then
    local owner runtime s3 qdrant operator objects memory admin
    owner=$(secret); runtime=$(secret); s3=$(secret); qdrant=$(secret); operator=$(secret)
    objects=$(secret 32); memory=$(secret 32); admin=$(secret)
    (umask 077 && cat >"$DIR/secrets.env" <<ENV
OWNER_PASSWORD=$owner
RUNTIME_PASSWORD=$runtime
S3_ACCESS_KEY=mirabase
S3_SECRET_KEY=$s3
QDRANT_API_KEY=$qdrant
OPERATOR_KEY=$operator
OBJECT_KEY_SECRET=$objects
MEMORY_KEY_SECRET=$memory
ADMIN_PASSWORD=$admin
ENV
    )
    say "wrote .self-host/secrets.env"
  fi
  if ! grep -q '^ADMIN_PASSWORD=' "$DIR/secrets.env"; then
    local admin_password
    admin_password=$(secret)
    echo "ADMIN_PASSWORD=$admin_password" >>"$DIR/secrets.env"
  fi
  set -a; . "$DIR/secrets.env"; set +a
  local name value
  for name in OWNER_PASSWORD RUNTIME_PASSWORD S3_SECRET_KEY QDRANT_API_KEY OPERATOR_KEY OBJECT_KEY_SECRET MEMORY_KEY_SECRET ADMIN_PASSWORD; do
    value=${!name:-}
    [ "${#value}" -ge 32 ] || die ".self-host/secrets.env has no usable $name (an interrupted first run?). If no data \
was written yet, delete .self-host/ and run this again"
  done

  # The container's superuser is for administration only. Migrations and the tenant bootstrap run as mirabase_owner,
  # which owns the public schema but is no superuser, as a managed database would have it. The two role passwords are
  # in this file (0600, read by Compose on the host), not in the init script the container reads.
  write_once "$DIR/postgres.env" <<ENV
POSTGRES_USER=postgres
POSTGRES_PASSWORD=$ADMIN_PASSWORD
POSTGRES_DB=mirabase
MIRABASE_OWNER_PASSWORD=$OWNER_PASSWORD
MIRABASE_RUNTIME_PASSWORD=$RUNTIME_PASSWORD
ENV

  # Runs once, on an empty data directory, as the superuser. The engine refuses to serve as a superuser or a role
  # that bypasses row-level security; migrations run as the owner and grant the runtime role what it needs. pg_trgm is
  # created here in a schema of its own: created by the owner, its routines would belong to the superuser, and
  # migrations refuse a schema holding objects of another owner. No secret in it: the passwords come from postgres.env.
  if [ -e "$DIR/initdb/01-roles.sql" ]; then
    say "kept .self-host/initdb/01-roles.sql from an earlier init (it holds the role passwords: keep it private)"
  else
    write_once "$DIR/initdb/01-roles.sh" <<'SH'
#!/usr/bin/env bash
# Written by scripts/self-host.sh. Creates the owner and runtime roles; the passwords come from the environment.
set -euo pipefail
# psql reads them itself (\getenv): on its command line they would show in the container's process list.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv owner_password MIRABASE_OWNER_PASSWORD
\getenv runtime_password MIRABASE_RUNTIME_PASSWORD
CREATE ROLE mirabase_owner LOGIN PASSWORD :'owner_password' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE mirabase_runtime LOGIN PASSWORD :'runtime_password' NOSUPERUSER NOBYPASSRLS;
CREATE SCHEMA extensions;
CREATE EXTENSION pg_trgm SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO mirabase_owner, mirabase_runtime;
ALTER ROLE mirabase_owner SET search_path = public, extensions;
ALTER ROLE mirabase_runtime SET search_path = public, extensions;
GRANT CONNECT ON DATABASE mirabase TO mirabase_owner, mirabase_runtime;
ALTER SCHEMA public OWNER TO mirabase_owner;
SQL
SH
    # The container runs it as its own user: readable and executable, and it holds nothing secret.
    chmod 755 "$DIR/initdb/01-roles.sh"
  fi

  write_once "$DIR/qdrant.env" <<ENV
QDRANT__SERVICE__API_KEY=$QDRANT_API_KEY
ENV

  write_once "$DIR/s3.json" <<JSON
{
  "identities": [
    {
      "name": "mirabase",
      "credentials": [{ "accessKey": "$S3_ACCESS_KEY", "secretKey": "$S3_SECRET_KEY" }],
      "actions": ["Admin", "Read", "Write", "List", "Tagging"]
    }
  ]
}
JSON
  # Read by the object store, which runs as root in its container.
  chmod 600 "$DIR/s3.json"

  write_once "$DIR/bucket.env" <<ENV
S3_ACCESS_KEY=$S3_ACCESS_KEY
S3_SECRET_KEY=$S3_SECRET_KEY
S3_BUCKET=mirabase
ENV

  # The engine wants `sslmode` spelled out for a database that is not on loopback. Here PostgreSQL is reachable only on
  # the Compose network of this machine, so the connection is plain; for a database elsewhere use `sslmode=verify-full`.
  # Owner credentials: read only by the migrate and bootstrap commands, never by the long-running engine.
  write_once "$DIR/admin.env" <<ENV
MIRABASE_MIGRATION_DATABASE_URL=postgres://mirabase_owner:$OWNER_PASSWORD@postgres:5432/mirabase?sslmode=disable
MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL=postgres://mirabase_owner:$OWNER_PASSWORD@postgres:5432/mirabase?sslmode=disable
ENV

  # Where clients reach the API and the object store. With MIRABASE_DOMAIN both go through the TLS proxy; without it
  # the object store's port on this machine's loopback, with the authority in .self-host/certs/ca.crt.
  local public_lines="MIRABASE_OBJECT_STORE_PUBLIC_ENDPOINT=https://localhost:$OBJECTS_PORT"
  if [ -n "${MIRABASE_DOMAIN:-}" ]; then
    public_lines="MIRABASE_PUBLIC_BASE_URL=https://$MIRABASE_DOMAIN
MIRABASE_OBJECT_STORE_PUBLIC_ENDPOINT=https://$MIRABASE_OBJECTS_DOMAIN"
  fi
  local embedding_lines
  if [ "${MIRABASE_EMBEDDING:-local}" = hash ]; then
    embedding_lines="MIRABASE_EMBEDDING=hash"
  else
    embedding_lines="MIRABASE_EMBEDDING=local
MIRABASE_EMBED_URL=http://embeddings:8080/v1
MIRABASE_EMBED_MODEL=qwen3-embedding-0.6b
MIRABASE_EMBED_BATCH_LIMIT=8
MIRABASE_EMBED_MAX_INFLIGHT=2"
  fi

  write_once "$DIR/engine.env" <<ENV
# Written once by scripts/self-host.sh; yours to edit afterwards. Reference: docs/configuration.md
MIRABASE_DEVELOPER_API=on
# The operator secret that protects /metrics. NOT a client API key: /v2 and /mcp refuse it. Clients use the tenant's
# root key (.self-host/root-key.json; \`./scripts/self-host.sh client-env\`), which has the same variable name on their side.
MIRABASE_API_KEY=$OPERATOR_KEY
MIRABASE_DATABASE_URL=postgres://mirabase_runtime:$RUNTIME_PASSWORD@postgres:5432/mirabase?sslmode=disable
MIRABASE_JOB_NOTIFY_DATABASE_URL=postgres://mirabase_runtime:$RUNTIME_PASSWORD@postgres:5432/mirabase?sslmode=disable
MIRABASE_ACCOUNT_MEMORY_KEY_SECRET=$MEMORY_KEY_SECRET
MIRABASE_OBJECT_STORE_DRIVER=s3
MIRABASE_OBJECT_STORE_ENDPOINT=https://objects:8333
# Clients get upload and download URLs signed for the address below (and, with a domain, reach the API at
# MIRABASE_PUBLIC_BASE_URL). See docs/self-hosting.md, "Large files and signed URLs".
$public_lines
MIRABASE_OBJECT_STORE_REGION=us-east-1
MIRABASE_OBJECT_STORE_BUCKET=mirabase
MIRABASE_OBJECT_STORE_ACCESS_KEY_ID=$S3_ACCESS_KEY
MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY=$S3_SECRET_KEY
MIRABASE_OBJECT_STORE_FORCE_PATH_STYLE=true
MIRABASE_OBJECT_STORE_KEY_SECRET=$OBJECT_KEY_SECRET
MIRABASE_CAPTURE_ORIGIN_STORE=object
MIRABASE_SEARCH_PROJECTION_STORE=qdrant
MIRABASE_QDRANT_URL=https://qdrant:6333
MIRABASE_QDRANT_API_KEY=$QDRANT_API_KEY
MIRABASE_QDRANT_COLLECTION=mirabase
MIRABASE_QDRANT_CENTROID_COLLECTION=mirabase_centroid
MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS=3600
MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE=100
MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE=100
MIRABASE_WORKERS=2
MIRABASE_DB_POOL_SIZE=16
# No storage or monthly-write quota on your own deployment; set a positive number to add one (docs/configuration.md).
MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES=0
MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES=0
MIRABASE_DEVELOPER_TENANT_WRITES_PER_MONTH=0
MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH=0
NODE_EXTRA_CA_CERTS=/certs/ca.crt
# The summary and memory distillation start this many seconds after a write (see docs/configuration.md, "Models");
# a conversation's memories appear about half a minute after it is stored.
MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS=10
MIRABASE_AUTO_DISTILL_DELAY_SECONDS=30

# Models. \`./scripts/self-host.sh models\` writes this part and checks it live; docs/configuration.md explains it.
#
# Embeddings: the bundled model (the \`embeddings\` service: Qwen3-Embedding-0.6B on the CPU, 1024 dimensions), so
# search ranks by meaning with no key. MIRABASE_EMBEDDING=hash is the offline choice (ranks by shared words).
# Changing the embedder re-embeds everything in the background. A model of another size than 1024 also needs
# MIRABASE_EMBED_DIM and NEW vector collections: change MIRABASE_QDRANT_COLLECTION and
# MIRABASE_QDRANT_CENTROID_COLLECTION above to new names, or the engine refuses to start on the existing ones.
$embedding_lines
# No answer model yet: answers return 503 answer_not_configured, and no memories or summaries are made, until
# LLM_BASE_URL, LLM_MODEL and LLM_API_KEY are set here (then: docker compose up -d --wait).
ENV

  # The one-shot that fetches the bundled model runs as root with a route to the internet, so it gets a file of its
  # own with the two settings it reads, not engine.env with every secret. Rewritten from engine.env on every run.
  (umask 077 && { grep -E '^(MIRABASE_EMBEDDING|MIRABASE_EMBED_URL)=' "$DIR/engine.env" || true; } >"$DIR/embed.env")

  [ "${1:-}" = quiet ] && return
  cat <<OUT

Ready. Next:

  docker compose up -d --wait                                           # builds the image from this checkout the first time
  docker compose run --rm bootstrap --tenant my-org --key-name admin    # prints a root API key once
  curl -s http://127.0.0.1:$API_PORT/ready
OUT
}

# ---- prerequisites ----------------------------------------------------------------------------------------------------

# Compose 2.24 reads an optional env_file (the starter's `.env`); Docker Engine 20.10 knows `host-gateway`.
MIN_COMPOSE="2.24.0"
MIN_ENGINE="20.10.0"

version_at_least() {
  # version_at_least <have> <need>: compares dotted numbers; anything after the third number is ignored.
  local have=${1#v} need=$2 i h n
  for i in 1 2 3; do
    h=$(printf '%s' "$have" | cut -d. -f"$i" | sed 's/[^0-9].*//'); n=$(printf '%s' "$need" | cut -d. -f"$i")
    h=${h:-0}; n=${n:-0}
    [ "$h" -gt "$n" ] && return 0
    [ "$h" -lt "$n" ] && return 1
  done
  return 0
}

preflight() {
  command -v docker >/dev/null 2>&1 || die "docker is required: Docker Desktop on macOS and Windows, Docker Engine $MIN_ENGINE or later on Linux"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required ('docker compose version' failed)"
  docker info >/dev/null 2>&1 || die "cannot reach the Docker daemon: start Docker Desktop (or the docker service) and run this again"
  local compose_version
  compose_version=$(docker compose version --short 2>/dev/null || echo 0)
  version_at_least "$compose_version" "$MIN_COMPOSE" || die "Docker Compose $MIN_COMPOSE or later is required (found $compose_version): update Docker Desktop, or the docker-compose-plugin package"
  command -v curl >/dev/null 2>&1 || die "curl is required"
}

port_free_or_ours() {
  # port_free_or_ours <port> <service> <variable>: fails when something other than this stack's <service> listens on
  # 127.0.0.1:<port>, before Compose stops halfway with "port is already allocated".
  local port=$1 service=$2 variable=$3 rc=0
  [ -z "$(compose ps -q "$service" 2>/dev/null)" ] || return 0
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$port/" || rc=$?
  [ "$rc" -eq 7 ] && return 0   # 7: nothing listens there
  local who="" hint="put $variable=<free port> in .env at the repository root and run 'up' again"
  [ "$variable" = MIRABASE_PORT ] && who=" (the starter? 'docker compose -f compose.quickstart.yml down' stops it)"
  [ "$variable" = MIRABASE_OBJECTS_PORT ] && [ -f "$DIR/engine.env" ] && hint="$hint; also change the port in \
MIRABASE_OBJECT_STORE_PUBLIC_ENDPOINT in .self-host/engine.env"
  die "port $port on 127.0.0.1 is already in use$who. Stop what uses it, or $hint"
}

root_token() {
  sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

api_status() {
  # api_status <path> <token>: the HTTP status of a GET with the key. The key goes to curl on standard input, not on
  # its command line, where other users of the machine could read it.
  printf 'header = "Authorization: Bearer %s"\n' "$2" \
    | curl -s -o /dev/null -w '%{http_code}' --max-time 10 --config - "http://127.0.0.1:$API_PORT$1" || true
}

models_table() {
  # The engine checks its own models, from its own network: one embedding call and one short chat call. Only its
  # table is passed on (it exits non-zero when a model fails); when the command itself could not run, one line says
  # so instead of an error text that would read like a result.
  local table
  table=$(compose exec -T engine node dist/ops/models-check-cli.js 2>/dev/null) || true
  if [ -n "$table" ]; then echo "$table"; else printf '%-14s%-9s%s\n' check failed "the model check did not run: 'docker compose exec engine node dist/ops/models-check-cli.js' shows why"; fi
}

# ---- up ---------------------------------------------------------------------------------------------------------------

up() {
  preflight
  cd "$ROOT"
  # Before `init`, which writes the object store's port into .self-host/engine.env.
  port_free_or_ours "$API_PORT" engine MIRABASE_PORT
  port_free_or_ours "$OBJECTS_PORT" objects MIRABASE_OBJECTS_PORT
  CERT_RENEWED=no AUTHORITY_RENEWED=no
  init quiet
  if docker image inspect "${MIRABASE_IMAGE:-mirabase-engine:local}" >/dev/null 2>&1; then
    say "starting the stack"
  else
    say "starting the stack; first it builds the engine image from this checkout (10 to 15 minutes, once; needs about 12 GB of free disk)"
  fi
  if grep -q '^MIRABASE_EMBED_URL=http://embeddings:8080' "$DIR/engine.env" && [ -z "$(compose ps -q embeddings 2>/dev/null)" ]; then
    say "the first start also downloads the embedding model (610 MiB, once): 'docker compose logs -f embed-model' shows the progress"
  fi
  # A renewed certificate is read only when the services that hold it start.
  # shellcheck disable=SC2046  # a list of service names
  [ "$CERT_RENEWED" = no ] || [ -z "$(compose ps -q objects 2>/dev/null)" ] || compose up -d --force-recreate $(cert_readers "$AUTHORITY_RENEWED")
  compose up -d --wait || die "the stack did not start. Read the lines above first (a build error, or a port \
that is already allocated); if the engine started but never became ready, 'docker compose logs migrate engine' says \
why, and './scripts/self-host.sh doctor' checks the rest"
  local keyfile="$DIR/root-key.json" tenant=${MIRABASE_TENANT:-my-org}
  if [ ! -s "$keyfile" ]; then
    say "creating tenant '$tenant' and its root API key"
    if ! (umask 077 && compose run --rm -T bootstrap --tenant "$tenant" --key-name admin >"$keyfile.tmp"); then
      rm -f "$keyfile.tmp"
      die "bootstrap failed. If the tenant was created earlier, use the root key printed then; it cannot be shown again"
    fi
    mv "$keyfile.tmp" "$keyfile"
    say "saved the root API key in .self-host/root-key.json (only you can read it; keep it with your backups)"
  fi
  # A key file left from a stack whose volumes were deleted (`down -v`) names a key the new database never issued.
  local status
  status=$(api_status /v2/whoami "$(root_token "$keyfile")")
  [ "$status" != "401" ] || die "the key in .self-host/root-key.json is not known to this database (were the volumes \
deleted with 'down -v'?). Move .self-host/root-key.json aside and run 'up' again to create a new tenant and key"
  write_client_env "$keyfile"
  local address="http://127.0.0.1:$API_PORT"
  [ -z "${MIRABASE_DOMAIN:-}" ] || address="$address, and at https://$MIRABASE_DOMAIN once DNS for it and for $MIRABASE_OBJECTS_DOMAIN points here"
  cat <<OUT

Mirabase is running at $address. Models:

$(models_table | sed 's/^/  /')

  off or failed? ./scripts/self-host.sh models   finds the provider keys in your shell or a local Ollama, writes the
  settings to .self-host/engine.env and checks them. By hand: add LLM_BASE_URL, LLM_MODEL and LLM_API_KEY there
  (docs/configuration.md, "Models"), then: docker compose up -d --wait

Load the address and the root key into your shell:

  eval "\$(./scripts/self-host.sh client-env)"

Every shell, service and agent that talks to this deployment needs MIRABASE_API_URL. Without it the SDKs and the CLI
send requests, and the key, to Mirabase Cloud (https://api.mirabase.io), which refuses the key with 401.

Give each agent its own, narrower key: docs/mcp.md, "Give the agent its own key".
OUT
}

write_client_env() {
  # write_client_env <root key file>: .self-host/client.env holds the address and the root key for clients on this
  # machine; `client-env` prints it as export lines. Rewritten on every `up`, so a changed MIRABASE_PORT or a key saved
  # into root-key.json after a rotation is picked up.
  local token
  token=$(root_token "$1")
  [ -n "$token" ] || die "no key token in ${1#"$ROOT"/}"
  (umask 077 && printf 'MIRABASE_API_URL=http://127.0.0.1:%s\nMIRABASE_API_KEY=%s\n' "$API_PORT" "$token" >"$DIR/client.env")
}

client_env() {
  [ -s "$DIR/client.env" ] || die "no .self-host/client.env yet; run './scripts/self-host.sh up' first"
  sed -e '/^$/d' -e "s/^\([A-Z_]*\)=\(.*\)$/export \1='\2'/" "$DIR/client.env"
}

print_env() {
  [ -d "$DIR" ] || die "no .self-host/ yet; run './scripts/self-host.sh init' first"
  for file in postgres.env qdrant.env bucket.env admin.env engine.env; do
    [ -f "$DIR/$file" ] || continue
    echo "# .self-host/$file"
    sed -E -e '/^#/d' -e '/^$/d' -e 's/=.*$/=…/' "$DIR/$file"
  done
}

# ---- doctor -----------------------------------------------------------------------------------------------------------

DOCTOR_FAILED=0
ok() { printf '  \033[32mok\033[0m    %s\n' "$*"; }
warn() { printf '  \033[33mwarn\033[0m  %s\n' "$*"; }
bad() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; DOCTOR_FAILED=1; }

# GNU stat first: given BSD's `-f` it prints a description of the file system and then fails, which would leave two
# answers. BSD stat (macOS) refuses `-c` without printing anything.
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null; }

private_file() {
  # private_file <path under .self-host>: must not be readable by group or others.
  local file="$DIR/$1" mode
  [ -e "$file" ] || return 0
  mode=$(mode_of "$file")
  case "$mode" in *00) ok ".self-host/$1 is private (mode $mode)" ;; *) bad ".self-host/$1 has mode $mode: chmod go-rwx .self-host/$1" ;; esac
}

doctor() {
  local running=no version free_kb mem_bytes service state health token status
  echo "Prerequisites"
  if ! command -v docker >/dev/null 2>&1; then bad "docker is not installed (Docker Desktop, or Docker Engine $MIN_ENGINE or later)"; return 1; fi
  if ! docker info >/dev/null 2>&1; then bad "the Docker daemon does not answer: start Docker Desktop or the docker service"; return 1; fi
  version=$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo 0)
  if version_at_least "$version" "$MIN_ENGINE"; then ok "Docker Engine $version"; else bad "Docker Engine $version is older than $MIN_ENGINE (host.docker.internal needs it)"; fi
  version=$(docker compose version --short 2>/dev/null || echo 0)
  if version_at_least "$version" "$MIN_COMPOSE"; then ok "Docker Compose $version"; else bad "Docker Compose $version is older than $MIN_COMPOSE (optional env files, --wait)"; fi
  ok "$(uname -s) $(uname -m)$(case "$(uname -m)" in x86_64|amd64|arm64|aarch64) ;; *) echo ' (not tested: the images are built for amd64 and arm64)' ;; esac)"
  for tool in curl $([ "$STACK" = starter ] || echo openssl); do
    if command -v "$tool" >/dev/null 2>&1; then ok "$tool is installed"; else bad "$tool is not installed"; fi
  done
  if command -v jq >/dev/null 2>&1; then ok "jq is installed (the documentation's examples use it; the scripts do not)"; else warn "jq is not installed: the scripts work without it, the examples in the documentation print JSON with it"; fi
  mem_bytes=$(docker info --format '{{.MemTotal}}' 2>/dev/null || echo 0)
  # The documentation asks for 6 GiB (Docker reports a little less than what it was given); 4 GiB is enough without
  # the bundled embedding model.
  if [ "$mem_bytes" -ge 5800000000 ]; then ok "Docker has $((mem_bytes / 1073741824)) GiB of memory"
  elif [ "$mem_bytes" -ge 3800000000 ]; then warn "Docker has $((mem_bytes / 1048576)) MiB of memory: enough with MIRABASE_EMBEDDING=hash or a hosted embedder; with the bundled embedding model give it 6 GiB (8 GiB when you upload Office files and PDFs in bulk)"
  else warn "Docker has $((mem_bytes / 1048576)) MiB of memory; 4 GiB is the minimum, 6 GiB with the bundled embedding model"; fi
  free_kb=$(df -Pk "$ROOT" | awk 'NR==2 {print $4}')
  if docker image inspect "${MIRABASE_IMAGE:-mirabase-engine:local}" >/dev/null 2>&1; then
    ok "the engine image is built; $((free_kb / 1048576)) GB of disk free here"
  elif [ "$free_kb" -ge 12582912 ]; then ok "$((free_kb / 1048576)) GB of disk free for the first build (needs about 12 GB)"
  else warn "$((free_kb / 1048576)) GB of disk free here; the first build needs about 12 GB where Docker keeps its data"; fi

  if [ "$STACK" = self-host ]; then
    echo "Files"
    if [ ! -d "$DIR" ]; then warn "no .self-host/ yet: run './scripts/self-host.sh up'"; else
      case "$(mode_of "$DIR")" in 700) ok ".self-host/ is private" ;; *) bad ".self-host/ has mode $(mode_of "$DIR"): chmod 700 .self-host" ;; esac
      for file in root-key.json client.env secrets.env engine.env admin.env postgres.env bucket.env qdrant.env s3.json ca/ca.key certs/private.key; do private_file "$file"; done
      if [ -f "$DIR/certs/public.crt" ] && command -v openssl >/dev/null 2>&1; then
        if [ ! -f "$DIR/certs/ca.crt" ]; then bad "the certificate is from an earlier version of this script: ./scripts/self-host.sh rotate-certs --authority"
        elif ! authority_valid_for 30; then bad "the private authority expires within 30 days: ./scripts/self-host.sh rotate-certs --authority, then give clients the new .self-host/certs/ca.crt"
        elif openssl x509 -checkend $((30 * 86400)) -noout -in "$DIR/certs/public.crt" >/dev/null 2>&1; then ok "the server certificate is valid for more than 30 days"
        else warn "the server certificate expires within 30 days: './scripts/self-host.sh up' renews it"; fi
      fi
    fi
  fi

  echo "Services"
  if [ "$STACK" = self-host ] && [ ! -f "$DIR/engine.env" ]; then
    warn "the stack is not set up yet"
  else
    while read -r service state health; do
      [ -n "$service" ] || continue
      running=yes
      case "$state/$health" in
        running/healthy|running/) ok "$service is running${health:+ and healthy}" ;;
        exited/*) case "$service" in bucket|migrate|embed-model|bootstrap) ok "$service finished" ;; *) bad "$service has exited: docker compose logs $service" ;; esac ;;
        *) bad "$service is $state ${health}: docker compose logs $service" ;;
      esac
    done < <(compose ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null)
    [ "$running" = yes ] || warn "nothing is running: start it with $([ "$STACK" = starter ] && echo "'docker compose -f compose.quickstart.yml up -d --wait'" || echo "'./scripts/self-host.sh up'")"
  fi
  if [ "$running" = no ]; then
    for service in "$API_PORT:the API (MIRABASE_PORT)" "$OBJECTS_PORT:the object store (MIRABASE_OBJECTS_PORT)"; do
      [ "$STACK" = self-host ] || [ "${service%%:*}" = "$API_PORT" ] || continue
      status=0; curl -s -o /dev/null --max-time 2 "http://127.0.0.1:${service%%:*}/" || status=$?
      if [ "$status" -eq 7 ]; then ok "port ${service%%:*} is free for ${service#*:}"; else bad "port ${service%%:*} is in use; ${service#*:} needs it"; fi
    done
  else
    status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$API_PORT/ready" || true)
    if [ "$status" = 200 ]; then ok "http://127.0.0.1:$API_PORT/ready answers 200"; else bad "http://127.0.0.1:$API_PORT/ready answers ${status:-nothing}: docker compose logs engine"; fi
    token=""
    if [ "$STACK" = starter ]; then
      token=$(compose exec -T engine node dist/starter/main.js env 2>/dev/null | sed -n "s/^export MIRABASE_API_KEY='\(.*\)'$/\1/p")
    elif [ -s "$DIR/root-key.json" ]; then token=$(root_token "$DIR/root-key.json"); fi
    if [ -n "$token" ]; then
      status=$(api_status /v2/whoami "$token")
      if [ "$status" = 200 ]; then ok "the root key is accepted (GET /v2/whoami)"; else bad "GET /v2/whoami with the root key answers $status"; fi
    else warn "no root key found to check with"; fi
    echo "Models (checked from the engine: one embedding call, one short chat call)"
    while IFS= read -r line; do
      # The second column is the status (ops/models-check.ts); a line that is no row of that table is not a pass.
      case "$(echo "$line" | awk '{print $2}')" in
        ok|on|standin|offline) ok "$line" ;;
        off) warn "$line" ;;
        "") ;;
        *) bad "$line" ;;
      esac
    done < <(models_table)
  fi
  echo
  if [ "$DOCTOR_FAILED" -eq 0 ]; then echo "No failures."; else echo "Fix the lines marked FAIL."; return 1; fi
}

# ---- backup and restore -----------------------------------------------------------------------------------------------
#
# The volumes are copied while the stack is stopped, so the database, the originals and the vector index are from the
# same moment. The embedding model's volume is left out: it is downloaded again.

project() { if [ "$STACK" = starter ]; then echo "${COMPOSE_PROJECT_NAME:-mirabase-quickstart}"; else echo "${COMPOSE_PROJECT_NAME:-mirabase}"; fi; }
volumes() { if [ "$STACK" = starter ]; then echo "pgdata storage"; else echo "pgdata objects qdrant storage"; fi; }
# Mounts every data volume, so it is pinned by digest like the images of the stack.
HELPER_IMAGE=${MIRABASE_HELPER_IMAGE:-alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2}

backup() {
  preflight
  local name v dest
  name=$(project)
  for v in $(volumes); do docker volume inspect "${name}_$v" >/dev/null 2>&1 || die "volume ${name}_$v does not exist: nothing to back up"; done
  dest="$ROOT/backup/$name-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$dest" && chmod 700 "$ROOT/backup" "$dest"
  say "stopping the stack while the volumes are copied"
  compose stop
  # Started again also when a copy fails.
  trap 'compose up -d --wait' EXIT
  for v in $(volumes); do
    docker run --rm -v "${name}_$v":/data:ro -v "$dest":/backup "$HELPER_IMAGE" tar czf "/backup/$v.tgz" -C /data .
    say "copied $v"
  done
  [ "$STACK" = starter ] || cp -a "$DIR" "$dest/self-host"
  touch "$dest/COMPLETE"
  say "backup complete: ${dest#"$ROOT"/} (it holds your secrets$([ "$STACK" = starter ] || echo " and the root key"): keep it private)"
}

# What a restore replaces is first copied, whole, into volumes named <volume>-before-restore. The empty volume
# <project>_before-restore-complete is created after the last copy: only with it are the copies known to be whole, and
# only then is anything in the live volumes deleted.
restore_marker() { echo "$(project)_before-restore-complete"; }

drop_restore_copies() {
  local name v
  name=$(project)
  docker volume rm "$(restore_marker)" >/dev/null 2>&1 || true
  for v in $(volumes); do docker volume rm "${name}_$v-before-restore" >/dev/null 2>&1 || true; done
}

restore() {
  preflight
  local src=${1:-} name v existing=no leftover=no
  [ -n "$src" ] || die "usage: scripts/self-host.sh restore <backup directory> | --discard-previous | --undo"
  name=$(project)
  if [ "$src" = --discard-previous ]; then
    drop_restore_copies
    say "removed the copies kept by the last restore"; return
  fi
  if [ "$src" = --undo ]; then
    docker volume inspect "$(restore_marker)" >/dev/null 2>&1 || die "no complete copy from a restore to go back to \
(a restore that stopped while it was still copying changed nothing: the data is as it was)"
    compose down
    for v in $(volumes); do
      docker run --rm -v "${name}_$v":/data -v "${name}_$v-before-restore":/from:ro "$HELPER_IMAGE" sh -c "find /data -mindepth 1 -delete && cp -a /from/. /data/" \
        || die "putting $v back failed (above); the copies are untouched: free some disk and run 'restore --undo' again"
    done
    compose up -d --wait
    say "the data from before the restore is back ('restore --discard-previous' removes the copies)"; return
  fi
  [ -f "$src/COMPLETE" ] || die "$src is not a complete backup (no COMPLETE file)"
  src=$(cd "$src" && pwd)
  for v in $(volumes); do
    tar -tzf "$src/$v.tgz" >/dev/null || die "$src/$v.tgz cannot be read to the end"
    if docker volume inspect "${name}_$v" >/dev/null 2>&1; then existing=yes; fi
    if docker volume inspect "${name}_$v-before-restore" >/dev/null 2>&1; then leftover=yes; fi
  done
  if docker volume inspect "$(restore_marker)" >/dev/null 2>&1; then
    die "the copies kept by an earlier restore (<volume>-before-restore) still exist. If that restore finished and you \
checked its result, 'restore --discard-previous' removes them; then run this again. If it failed or you want the data \
from before it, 'restore --undo' puts that data back first"
  elif [ "$leftover" = yes ]; then
    say "removing incomplete copies left by a restore that stopped before it changed anything"
    drop_restore_copies
  fi
  if [ "$STACK" = self-host ]; then
    if [ ! -e "$DIR" ]; then
      cp -a "$src/self-host" "$DIR"
      say "restored .self-host/ from the backup"
    elif ! cmp -s "$DIR/secrets.env" "$src/self-host/secrets.env"; then
      die ".self-host/ here has other secrets than the backup, so it could not read the restored data. Move it aside \
(mv .self-host .self-host.aside) and run this again: the backup's copy is restored with the data"
    elif ! cmp -s "$DIR/root-key.json" "$src/self-host/root-key.json" 2>/dev/null; then
      say "note: .self-host/root-key.json differs from the backup's; the restored database knows the keys it had then ($src/self-host/root-key.json)"
    fi
  fi
  if [ "$existing" = yes ]; then
    say "stopping the stack; the current data is kept in <volume>-before-restore until you run 'restore --discard-previous'"
    compose down
    # Every copy before the first deletion: a restore that fails halfway can then be undone as a whole.
    for v in $(volumes); do
      docker volume create "${name}_$v-before-restore" >/dev/null
      if ! docker run --rm -v "${name}_$v":/from:ro -v "${name}_$v-before-restore":/to "$HELPER_IMAGE" cp -a /from/. /to/; then
        drop_restore_copies
        die "copying $v aside failed (above; is the disk full?). Nothing was changed: the data is as it was. Start it again with: $([ "$STACK" = starter ] && echo "docker compose -f compose.quickstart.yml up -d --wait" || echo "./scripts/self-host.sh up")"
      fi
    done
    docker volume create "$(restore_marker)" >/dev/null
  else
    compose create >/dev/null   # creates the empty volumes without starting anything
  fi
  for v in $(volumes); do
    docker run --rm -v "${name}_$v":/data -v "$src":/backup:ro "$HELPER_IMAGE" sh -c "find /data -mindepth 1 -delete && tar xzf /backup/$v.tgz -C /data" \
      || die "restoring $v failed (above), so the volumes now hold a mix of old and new data. $([ "$existing" = yes ] \
        && echo "The data from before is whole in the kept copies: 'restore --undo' puts it back; do not run 'restore --discard-previous' before that" \
        || echo "There was no data here before: free some disk and run the restore again")"
    say "restored $v"
  done
  compose up -d --wait
  say "restored and started. Check it with 'doctor' and a file you know; then 'restore --discard-previous' removes the \
kept copies, and 'restore --undo' puts the previous data back"
}

# ---- commands ---------------------------------------------------------------------------------------------------------

COMMAND=${1:-}
[ $# -eq 0 ] || shift
ARGS=()
for arg in "$@"; do
  if [ "$arg" = --starter ]; then STACK=starter; else ARGS+=("$arg"); fi
done

case "$COMMAND" in
  up) up ;;
  init) init ;;
  models) exec "$ROOT/scripts/setup-models.sh" --stack "$STACK" ${ARGS[@]+"${ARGS[@]}"} ;;
  doctor) doctor ;;
  backup) backup ;;
  restore) restore ${ARGS[@]+"${ARGS[@]}"} ;;
  rotate-certs) rotate_certs ${ARGS[@]+"${ARGS[@]}"} ;;
  env) print_env ;;
  client-env) client_env ;;
  -h|--help|"") sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) die "usage: scripts/self-host.sh [up|models|doctor|backup|restore|init|rotate-certs|env|client-env]" ;;
esac
