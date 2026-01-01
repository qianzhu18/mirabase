#!/bin/sh
# Installs the Mirabase starter on this machine: downloads the latest release of github.com/mirabase/mirabase into
# ./mirabase, starts it with Docker Compose (compose.quickstart.yml) and prints the commands that load the API URL and
# key and run the demo. Read it before you run it:
#
#   curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh -o install.sh
#   less install.sh && sh install.sh
#
# or in one line: curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh
#
# It needs Docker with Compose 2.24 or later, curl and tar. It does not use sudo, does not install Docker and changes
# nothing outside its directory and Docker's own images and volumes. Run it again in the same place to start an
# install that is already there, or with MIRABASE_VERSION set to a newer release to upgrade it: it backs the data up
# first, keeps `.env` and moves the previous files aside (docs/self-hosting.md, "Upgrading").
#
# Settings, from the environment:
#   MIRABASE_DIR      where to put it (default: ./mirabase)
#   MIRABASE_VERSION  a release such as 0.11.0 (default: the latest release; on an existing install, the one to upgrade to)
#   MIRABASE_SOURCE   a .tar.gz of the repository to use instead of the release download: a path or a URL
#
# The starter is for trying Mirabase on 127.0.0.1, not for real data; docs/self-hosting.md has the one-machine stack.
#
# Everything runs from main(), called on the last line: piped into `sh`, the script is read in full before any of it
# runs, and no command reads the rest of the script as its input.
set -eu

REPO=mirabase/mirabase
COMPOSE_FILE=compose.quickstart.yml

say() { printf '%s\n' "$*"; }
die() {
  printf 'mirabase install: %s\n' "$*" >&2
  exit 1
}

check_prerequisites() {
  case "$(uname -s)" in
    MINGW* | MSYS* | CYGWIN*) die "run this inside WSL 2 (with Docker Desktop's WSL integration), not in a Windows shell" ;;
  esac
  for tool in docker curl tar; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed (README.md, Quickstart, lists what the starter needs)"
  done
  docker info >/dev/null 2>&1 </dev/null \
    || die "Docker is installed but not running, or this user may not use it: start Docker Desktop, OrbStack, Colima or the docker service"
  compose=$(docker compose version --short 2>/dev/null </dev/null) \
    || die "Docker Compose v2 is not installed (on Linux: the docker-compose-plugin package)"
  compose=${compose#v}
  major=${compose%%.*}
  rest=${compose#*.}
  minor=${rest%%.*}
  case "$major.$minor" in
    *[!0-9.]* | .* | *.) die "cannot read the Docker Compose version from '$compose'" ;;
  esac
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 24 ]; }; then
    die "Docker Compose $compose is too old: the starter needs 2.24 or later"
  fi
  memory=$(docker info --format '{{.MemTotal}}' 2>/dev/null </dev/null || true)
  case "$memory" in
    '' | *[!0-9]*) ;;
    *)
      if [ "$memory" -lt 6000000000 ]; then
        say "warning: Docker has $((memory / 1073741824)) GiB of memory; the starter needs about 6 GiB (Docker Desktop: Settings, Resources)"
      fi
      ;;
  esac
}

latest_version() {
  # GitHub redirects /releases/latest to /releases/tag/v<version>, or elsewhere when there is no release.
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" 2>/dev/null) || return 1
  case "$url" in
    */releases/tag/v*) printf '%s\n' "${url##*/releases/tag/v}" ;;
    *) return 1 ;;
  esac
}

fetch_source() {
  # fetch_source DESTINATION: the repository's files at the chosen release, unpacked into DESTINATION.
  destination=$1
  archive="$destination.tar.gz"
  if [ -n "${MIRABASE_SOURCE:-}" ]; then
    if [ -f "$MIRABASE_SOURCE" ]; then
      cp "$MIRABASE_SOURCE" "$archive"
    else
      curl -fsSL --retry 3 -o "$archive" "$MIRABASE_SOURCE" || die "cannot download $MIRABASE_SOURCE"
    fi
  else
    say "Downloading Mirabase $version from github.com/$REPO"
    curl -fsSL --retry 3 -o "$archive" "https://github.com/$REPO/archive/refs/tags/v$version.tar.gz" \
      || die "cannot download release $version from github.com/$REPO"
  fi
  mkdir "$destination"
  tar -xzf "$archive" --strip-components=1 -C "$destination" || die "the download is not a readable .tar.gz"
  rm -f "$archive"
  [ -f "$destination/$COMPOSE_FILE" ] || die "the download has no $COMPOSE_FILE; is it the Mirabase repository?"
}

use_published_image() {
  # A release's own Compose file builds the engine image (`mirabase-engine:local`): the digest of the published image
  # is pinned on main only after the release (scripts/publish/pin-image.sh). When that image is out, pull it and give it
  # the local name the Compose file uses, so the first start builds nothing. Without it, the start builds the image from
  # the download: Compose alone would reuse a `mirabase-engine:local` left by an earlier install and run the old engine.
  grep -q 'mirabase-engine:local' "$dir/$COMPOSE_FILE" || return 0
  image="ghcr.io/$REPO-engine:$version"
  if [ -n "$version" ] && docker pull "$image" </dev/null >/dev/null 2>&1 && docker tag "$image" mirabase-engine:local </dev/null; then
    say "Using the published engine image $image"
  else
    say "No published engine image for ${version:-this download}; the first start builds it from the download"
    build=--build
  fi
}

unpack_release() {
  # The chosen release in "$dir.partial.<pid>", ready to be moved into place; removed if anything fails before that.
  staging="$dir.partial.$$"
  trap 'rm -rf "$staging" "$staging.tar.gz"' EXIT
  trap 'exit 1' HUP INT TERM
  fetch_source "$staging"
  if [ -n "$version" ]; then printf '%s\n' "$version" >"$staging/.mirabase-version"; fi
}

upgrade() {
  # Same place, newer release: back the data up with the installed release's own script, keep `.env`, move the old files
  # aside and start the new release on the same volumes (the starter's Compose project name is fixed). Its engine
  # migrates on start; going back means restoring the backup (docs/self-hosting.md, "Upgrading").
  say "Upgrading Mirabase in $dir from ${current:-an earlier version} to $version"
  command -v bash >/dev/null 2>&1 || die "the backup before an upgrade needs bash"
  say "Backing up the starter first (scripts/self-host.sh backup --starter); this stops it for a moment"
  (cd "$dir" && bash scripts/self-host.sh backup --starter </dev/null) || die "the backup failed; nothing was upgraded"
  unpack_release
  if [ -f "$dir/.env" ]; then cp "$dir/.env" "$staging/.env"; fi
  previous="$dir.previous-${current:-unknown}"
  if [ -e "$previous" ]; then previous="$previous.$$"; fi
  mv "$dir" "$previous"
  mv "$staging" "$dir"
  trap - EXIT HUP INT TERM
  use_published_image
  say "The previous files, with the backup in their backup/ directory, are in $previous; the data stays in Docker's volumes"
}

main() {
  check_prerequisites
  dir=${MIRABASE_DIR:-mirabase}
  version=${MIRABASE_VERSION:-}
  build=
  if [ -n "$version" ]; then
    printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$' \
      || die "MIRABASE_VERSION must look like 0.11.0, not '$version'"
  fi

  if [ -f "$dir/$COMPOSE_FILE" ]; then
    current=$(cat "$dir/.mirabase-version" 2>/dev/null || true)
    if [ -z "$version" ] || [ "$version" = "$current" ]; then
      say "Mirabase ${current:+$current }is already in $dir; starting it"
    else
      upgrade
    fi
  else
    if [ -e "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
      die "$dir exists and is not a Mirabase install; set MIRABASE_DIR to another directory"
    fi
    if [ -z "$version" ] && [ -z "${MIRABASE_SOURCE:-}" ]; then
      version=$(latest_version) \
        || die "github.com/$REPO has no release yet. Until 0.11.0, clone it and start the starter from the clone (README.md, Quickstart)"
    fi
    unpack_release
    rmdir "$dir" 2>/dev/null || true
    mv "$staging" "$dir"
    trap - EXIT HUP INT TERM
    use_published_image
  fi

  say "Starting the starter. The first start downloads the embedding model (610 MiB) once, and takes 10 to 15 minutes"
  say "when it has to build the engine image. Later starts take seconds."
  if ! (cd "$dir" && docker compose -f "$COMPOSE_FILE" up -d --wait ${build:+"$build"} </dev/null); then
    say "" >&2
    say "The starter did not become healthy. See why with:" >&2
    say "  cd $dir && docker compose -f $COMPOSE_FILE logs engine embed-model" >&2
    say "docs/troubleshooting.md in that directory lists the usual causes." >&2
    exit 1
  fi

  say ""
  say "Mirabase is running on 127.0.0.1 (the starter: keep it on this machine; not for real data)."
  say "Next, in this shell:"
  say ""
  say "  cd $dir"
  say "  eval \"\$(docker compose -f $COMPOSE_FILE exec -T engine node dist/starter/main.js env)\""
  say "  docker compose -f $COMPOSE_FILE exec engine node dist/starter/main.js demo"
  say ""
  say "The eval line loads MIRABASE_API_URL and the root key into your shell; the last line writes, edits and searches"
  say "a file. README.md there shows how to connect an agent (give it its own key), use the SDKs and add a real model."
}

main "$@"
