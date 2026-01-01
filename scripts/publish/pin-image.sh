#!/usr/bin/env bash
# Points the two Compose files at a published engine image, pinned by digest. Run it after the release workflow has
# published the image (docs/releasing.md, "After the image is out"), never before: until the digest exists, `main`
# must keep building the image locally, or a fresh clone cannot start.
#
#   scripts/publish/pin-image.sh 0.11.0 sha256:<digest from the release notes>
#
# It replaces the default of MIRABASE_IMAGE with ghcr.io/mirabase/mirabase-engine:<version>@<digest> and removes
# `pull_policy: never`, so `docker compose up` pulls the image; `--build` still builds from the checkout. Before it
# changes anything it asks the registry, without credentials, for the digest and checks that the version tag points at it.
# --no-verify skips that check (for a dry run without network).
set -euo pipefail
cd "$(dirname "$0")/../.."

VERIFY=1
if [ "${1:-}" = "--no-verify" ]; then VERIFY=0; shift; fi
VERSION=${1:-}
DIGEST=${2:-}
REPOSITORY=${MIRABASE_IMAGE_REPOSITORY:-ghcr.io/mirabase/mirabase-engine}
FILES=(compose.quickstart.yml docker-compose.yml)

if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$' \
  || ! printf '%s' "$DIGEST" | grep -Eq '^sha256:[0-9a-f]{64}$'; then
  echo "usage: scripts/publish/pin-image.sh [--no-verify] <X.Y.Z> <sha256:digest>" >&2
  exit 2
fi

if [ "$VERIFY" = 1 ]; then
  # Asked without credentials, with a token anyone can get: this is what a fresh clone can pull.
  case "$REPOSITORY" in ghcr.io/*) ;; *) echo "only ghcr.io images can be checked; use --no-verify for $REPOSITORY" >&2; exit 2 ;; esac
  name=${REPOSITORY#ghcr.io/}
  token=$(curl -fsS "https://ghcr.io/token?service=ghcr.io&scope=repository:$name:pull" | sed -n 's/.*"token": *"\([^"]*\)".*/\1/p') || true
  digest_of() { # <tag or digest>: the digest the registry serves for it
    curl -fsSI "https://ghcr.io/v2/$name/manifests/$1" -H "Authorization: Bearer $token" \
      -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" \
      | tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: *//p'
  }
  have=$(digest_of "$DIGEST") || true
  if [ "$have" != "$DIGEST" ]; then
    echo "$REPOSITORY@$DIGEST cannot be pulled anonymously; is the image published and the package public?" >&2
    exit 1
  fi
  have=$(digest_of "$VERSION") || true
  if [ "$have" != "$DIGEST" ]; then
    echo "$REPOSITORY:$VERSION points at ${have:-nothing}, not at $DIGEST" >&2
    exit 1
  fi
fi

IMAGE="$REPOSITORY:$VERSION@$DIGEST"
for file in "${FILES[@]}"; do
  grep -q '^  image: \${MIRABASE_IMAGE:-[^}]*}$' "$file" || { echo "$file: no engine image line of the form 'image: \${MIRABASE_IMAGE:-…}'" >&2; exit 1; }
  next=$(mktemp)
  sed -e "s|^  image: \${MIRABASE_IMAGE:-[^}]*}\$|  image: \${MIRABASE_IMAGE:-$IMAGE}|" -e '/^  pull_policy: never$/d' "$file" >"$next"
  cat "$next" >"$file"
  rm -f "$next"
  echo "$file: engine image is $IMAGE"
done

echo
echo "Still to edit by hand, in the same commit (first release only): the comment above each image line, and every"
echo "sentence that says the image is built locally, that nothing is published yet, or what changes at $VERSION. In"
echo "the README files that is the same sentences in all seven languages. Lines that may need it:"
version_re=$(printf '%s' "${VERSION%%-*}" | sed 's/\./\\./g')
# English, then the phrases the translated README files use for "the first release" and "no image is published yet".
grep -n -i -E "builds? (the|it) (engine )?image|until the first release|first start builds|mirabase-engine:local|pull_policy|$version_re|first release|pre-release|not published|primera versión|todavía no hay una imagen|最初のリリース|まだ公開されていない|첫 릴리스|아직 배포된|ersten Release|noch kein Engine-Image|première version publiée|aucune image|首个正式版本|尚未发布" \
  "${FILES[@]}" README*.md AGENTS.md CONTRIBUTING.md SECURITY.md docs/*.md scripts/install.sh \
  sdk/README.md sdk-python/README.md integrations/README.md integrations/*/README.md integrations/python/*/README.md \
  2>/dev/null || true
