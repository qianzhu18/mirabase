#!/bin/sh
# Generates the self-signed TLS certificate used on your machine, in `.devcerts/` (gitignored).
#
# Two things use it: the object store of the local stack (docker-compose.dev.yml) and the engine tests that talk to a
# real S3-compatible store. The engine's S3 driver only accepts HTTPS endpoints, because S3 signing sends credentials;
# the local answer is to give the object store a certificate, not to let the driver speak plain HTTP.
#
# Idempotent: when the certificate exists, nothing happens. To make a new one, delete `.devcerts/` first.
set -eu

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
CERT_DIR="$ROOT_DIR/.devcerts"
CERT_FILE="$CERT_DIR/public.crt"
KEY_FILE="$CERT_DIR/private.key"

if [ -f "$CERT_FILE" ] && [ -f "$KEY_FILE" ]; then
  echo "dev-certs: $CERT_FILE exists, nothing to do (delete .devcerts/ to regenerate)"
  exit 0
fi

command -v openssl >/dev/null 2>&1 || { echo "dev-certs: openssl is required and was not found" >&2; exit 1; }

mkdir -p "$CERT_DIR"

# The names cover the object store reached from the host (127.0.0.1, localhost) and from another container (minio).
openssl req -x509 -nodes -newkey rsa:2048 \
  -keyout "$KEY_FILE" \
  -out "$CERT_FILE" \
  -days 3650 \
  -subj "/CN=mirabase-dev" \
  -addext "subjectAltName=DNS:localhost,DNS:minio,IP:127.0.0.1" \
  2>/dev/null

chmod 600 "$KEY_FILE"

echo "dev-certs: wrote $CERT_FILE and $KEY_FILE"
