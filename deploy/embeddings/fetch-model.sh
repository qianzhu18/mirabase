#!/bin/sh
# Runs once before the `embeddings` service of compose.quickstart.yml and docker-compose.yml, in the curl image:
# downloads the bundled embedding model into the `models` volume and checks its SHA-256. A file that is already there
# and matches is kept, so later starts need no network; an interrupted download continues where it stopped.
#
# The bundled model is used only when the engine is configured for it (MIRABASE_EMBEDDING=local with
# MIRABASE_EMBED_URL on the `embeddings` service). With any other embedding setting nothing is downloaded and the
# `embeddings` container idles (`/models/.unused` tells it so).
#
# Sources: the pinned copies in MODEL_SOURCES, tried in order (Hugging Face, then ModelScope). A source that fails, or
# that stays under 100 KiB/s for a minute while another is left to try, hands over to the next one, and the partial
# file carries over: every source serves the same bytes, and the checksum decides. MIRABASE_EMBED_MODEL_URL (MODEL_URL
# here) replaces the list with one address of your own, a mirror for example; the checksum is still enforced. Or copy
# the file into the volume yourself.
set -eu

dir=/models
file="$dir/$MODEL_FILE"

case "${MIRABASE_EMBEDDING:-}|${MIRABASE_EMBED_URL:-}" in
  "local|http://embeddings:8080"*) rm -f "$dir/.unused" ;;
  *)
    : >"$dir/.unused"
    echo "the bundled embedding model is not used (MIRABASE_EMBEDDING=${MIRABASE_EMBEDDING:-unset}): nothing to download"
    exit 0
    ;;
esac

matches() { echo "$MODEL_SHA256  $1" | sha256sum -c - >/dev/null 2>&1; }

if [ -f "$file" ] && matches "$file"; then
  echo "embedding model $MODEL_FILE is in the volume"
  exit 0
fi
if [ -f "$file.part" ] && matches "$file.part"; then
  mv "$file.part" "$file"
  exit 0
fi

download() {
  # download URL RETRIES [curl option...]: fetches into $file.part. Sets `rc` to curl's exit code; the last HTTP status
  # is left in $dir/.status.
  from=$1
  tries=$2
  shift 2
  curl -fL -sS --connect-timeout 20 --retry "$tries" --retry-delay 5 --retry-all-errors "$@" \
    -o "$file.part" -w '%{http_code}' "$from" >"$dir/.status" &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    sleep 10
    [ -f "$file.part" ] && echo "  $(($(stat -c %s "$file.part") / 1048576)) of $((MODEL_BYTES / 1048576)) MiB"
  done
  rc=0
  wait "$pid" || rc=$?
}

fetch() {
  # fetch URL RETRIES [curl option...]: one source, continuing a partial file. Succeeds when $file.part is the model.
  from=$1
  tries=$2
  shift 2
  echo "downloading the embedding model $MODEL_FILE ($((MODEL_BYTES / 1048576)) MiB, once) from ${from%%\?*}"
  resumed=no
  [ -f "$file.part" ] && resumed=yes
  download "$from" "$tries" -C - "$@"
  # A partial file that cannot be continued would fail the same way on every start: the server has no byte ranges
  # (curl exits 33), or the file here is not shorter than the one there (HTTP 416, which curl takes for "complete") and
  # is not the model. Start once more from nothing.
  if [ "$resumed" = yes ] && [ -f "$file.part" ] && ! matches "$file.part" \
    && { [ "$rc" -eq 0 ] || [ "$rc" -eq 33 ] || [ "$(cat "$dir/.status" 2>/dev/null)" = 416 ]; }; then
    echo "the partial download cannot be continued; starting again from the beginning"
    rm -f "$file.part"
    download "$from" "$tries" "$@"
  fi
  rm -f "$dir/.status"
  [ "$rc" -eq 0 ] || return 1
  if ! matches "$file.part"; then
    rm -f "$file.part"
    echo "the file from ${from%%\?*} does not have SHA-256 $MODEL_SHA256; it was removed" >&2
    return 1
  fi
}

# Addresses never contain spaces; `set -f` keeps a `?` or `*` in one from matching file names.
set -f
# shellcheck disable=SC2086 # split on purpose: one address per word
set -- ${MODEL_URL:-${MODEL_SOURCES:-}}
set +f
if [ "$#" -eq 0 ]; then
  echo "no source for the embedding model: MODEL_SOURCES is empty" >&2
  exit 1
fi
while [ "$#" -gt 0 ]; do
  url=$1
  shift
  if [ "$#" -gt 0 ]; then
    fetch "$url" 2 --speed-limit 102400 --speed-time 60 && break
    echo "that source failed or was too slow; trying the next one"
  else
    fetch "$url" 5 && break
    echo "the download failed; run 'up' again to continue it. Without access to these addresses, set MIRABASE_EMBED_MODEL_URL to a mirror, or MIRABASE_EMBEDDING=hash for the offline word-based ranking (docs/configuration.md, Models)" >&2
    exit 1
  fi
done
mv "$file.part" "$file"
echo "embedding model ready"
