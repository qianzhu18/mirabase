#!/usr/bin/env bash
# Installs the two scanners release-scan.sh needs, gitleaks and trufflehog, at the versions pinned here: the release
# archive of each for this machine (Linux, amd64 or arm64), checked against the SHA-256 recorded below. No action, no
# install script, and no Go toolchain: `go install` cannot build trufflehog (its go.mod has replace directives, and
# it asks for a newer Go than the workflows carried).
#
#   scripts/publish/install-scanners.sh <dir>     # writes <dir>/gitleaks and <dir>/trufflehog
#
# To move a pin: change the version and both checksums, taken from the checksums file of that release
# (gitleaks_<v>_checksums.txt, trufflehog_<v>_checksums.txt).
set -euo pipefail

GITLEAKS_VERSION=8.30.1
TRUFFLEHOG_VERSION=3.100.1

[ $# -eq 1 ] || { echo "usage: scripts/publish/install-scanners.sh <dir>" >&2; exit 2; }
DIR=$1

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    gitleaks_asset=gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz
    gitleaks_sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
    trufflehog_asset=trufflehog_${TRUFFLEHOG_VERSION}_linux_amd64.tar.gz
    trufflehog_sha256=b2460688116f29ce33f1afe16d14fef3fa3db928e74ba55a6c9fed392c60ad69
    ;;
  Linux-aarch64 | Linux-arm64)
    gitleaks_asset=gitleaks_${GITLEAKS_VERSION}_linux_arm64.tar.gz
    gitleaks_sha256=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
    trufflehog_asset=trufflehog_${TRUFFLEHOG_VERSION}_linux_arm64.tar.gz
    trufflehog_sha256=017b4f2124199c164579caff85c07839be1c79f6e5908b0f1dd3bccc775c6452
    ;;
  *)
    echo "no pinned scanner archive for $(uname -s) $(uname -m): install gitleaks $GITLEAKS_VERSION and trufflehog $TRUFFLEHOG_VERSION yourself" >&2
    exit 1
    ;;
esac

mkdir -p "$DIR"

fetch() { # <binary> <url> <sha256>
  curl -fsSL --retry 3 -o "$DIR/$1.tar.gz" "$2"
  echo "$3  $DIR/$1.tar.gz" | sha256sum --check --strict
  tar -xzf "$DIR/$1.tar.gz" -C "$DIR" "$1"
  rm -f "$DIR/$1.tar.gz"
}

fetch gitleaks "https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS_VERSION/$gitleaks_asset" "$gitleaks_sha256"
fetch trufflehog "https://github.com/trufflesecurity/trufflehog/releases/download/v$TRUFFLEHOG_VERSION/$trufflehog_asset" "$trufflehog_sha256"

"$DIR/gitleaks" version
"$DIR/trufflehog" --version
