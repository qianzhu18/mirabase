#!/usr/bin/env bash
# Creates the owner and runtime roles of the starter deployment (compose.quickstart.yml). Runs once, as the superuser,
# on an empty data directory. The engine refuses to serve as a superuser or a role that bypasses row-level security;
# migrations run as the owner and grant the runtime role what it needs. The passwords come from the environment.
set -euo pipefail
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_password="$MIRABASE_OWNER_PASSWORD" -v runtime_password="$MIRABASE_RUNTIME_PASSWORD" <<'SQL'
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
