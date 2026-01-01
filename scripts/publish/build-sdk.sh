#!/usr/bin/env bash
# Build the TypeScript and Python SDK packages for a release, reproducibly, into one directory:
#
#   scripts/publish/build-sdk.sh <out-dir>
#
# Output: mirabase-sdk-<version>.tgz, mirabase-<pyversion>-py3-none-any.whl, mirabase-<pyversion>.tar.gz and
# SHA256SUMS. The same commit gives the same bytes on any machine, so the files on npm, PyPI, the GitHub release and
# the website can be checked against each other:
# - Python: setuptools is pinned (scripts/publish/python-build-requirements.txt; the wheel's bytes depend on its
#   version), builds run without isolation and without the network, and SOURCE_DATE_EPOCH is the time of the last
#   commit that touched sdk-python/ (so the checkout needs full history: `fetch-depth: 0`). The sdist is rewritten with
#   sorted entries, fixed times and owners, and a gzip header without a name or time.
# - TypeScript: `npm pack` already writes fixed times and modes; tsc output depends only on the source and the locked
#   compiler.
#
# Needs: pnpm dependencies installed; PYTHON (default python3) with scripts/publish/python-build-requirements.txt and
# twine installed; a full clone (not shallow).
set -euo pipefail
cd "$(dirname "$0")/../.."

out=${1:?usage: build-sdk.sh <out-dir>}
python=${PYTHON:-python3}
mkdir -p "$out"
out=$(cd "$out" && pwd)

version=$(node -p 'require("./sdk/package.json").version')
pyversion=$(sed -n 's/^__version__ = "\(.*\)"$/\1/p' sdk-python/src/mirabase/_version.py)

"$python" - <<'PY'
import importlib.metadata, pathlib, re, sys
want = {}
for line in pathlib.Path("scripts/publish/python-build-requirements.txt").read_text().splitlines():
    match = re.match(r"^([A-Za-z0-9_.-]+)==([^ \\;]+)", line)
    if match:
        want[match.group(1).lower()] = match.group(2)
for name, version in want.items():
    have = importlib.metadata.version(name)
    if have != version:
        sys.exit(f"build-sdk: {name} {have} is installed; the release build needs {version}")
PY

epoch=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct -- sdk-python)}
[ -n "$epoch" ] || { echo "build-sdk: no commit touches sdk-python/ (shallow clone? use fetch-depth: 0)" >&2; exit 1; }
if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
  echo "build-sdk: shallow clone; SOURCE_DATE_EPOCH would depend on the clone depth (use fetch-depth: 0)" >&2
  exit 1
fi
export SOURCE_DATE_EPOCH=$epoch PYTHONDONTWRITEBYTECODE=1

# ---- TypeScript ----
# A clean compile without source maps: the maps point at TypeScript sources the package does not ship.
rm -rf sdk/dist
pnpm -C sdk exec tsc -p tsconfig.build.json --sourceMap false --declarationMap false
rm -f "$out/mirabase-sdk-$version.tgz"
(cd sdk && npm pack --silent --pack-destination "$out" >/dev/null)
tgz="$out/mirabase-sdk-$version.tgz"
[ -f "$tgz" ] || { echo "build-sdk: npm pack did not write $tgz" >&2; exit 1; }
# Nothing but compiled output and the package's own documents.
if tar -tzf "$tgz" | grep -Ev '^package/(dist/.+\.(js|d\.ts)|package\.json|README\.md|CHANGELOG\.md|LICENSE|NOTICE)$'; then
  echo "build-sdk: unexpected files in $tgz (above)" >&2
  exit 1
fi

# ---- Python ----
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
copy_source() {
  # The tracked files of sdk-python/ except the tests, every file and directory time set to the epoch.
  "$python" - "$1" "$epoch" <<'PY'
import os, shutil, subprocess, sys
dest, epoch = sys.argv[1], int(sys.argv[2])
listing = subprocess.run(["git", "ls-files", "-z", "--", "sdk-python"], capture_output=True, check=True).stdout
for path in filter(None, listing.decode().split("\0")):
    relative = os.path.relpath(path, "sdk-python")
    if relative.split(os.sep)[0] == "tests":
        continue
    target = os.path.join(dest, relative)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    shutil.copyfile(path, target)
for root, dirs, files in os.walk(dest):
    for name in dirs + files:
        os.utime(os.path.join(root, name), (epoch, epoch))
os.utime(dest, (epoch, epoch))
PY
}
copy_source "$stage/wheel-src"
"$python" -m pip wheel "$stage/wheel-src" --no-deps --no-build-isolation --no-index -q -w "$stage/wheel"
wheel="$out/mirabase-$pyversion-py3-none-any.whl"
[ -f "$stage/wheel/$(basename "$wheel")" ] || { echo "build-sdk: expected $(basename "$wheel")" >&2; ls "$stage/wheel" >&2; exit 1; }
cp "$stage/wheel/$(basename "$wheel")" "$wheel"

copy_source "$stage/sdist-src"
mkdir "$stage/sdist"
(cd "$stage/sdist-src" && "$python" -c 'import sys, setuptools.build_meta as backend; backend.build_sdist(sys.argv[1])' "$stage/sdist" >/dev/null)
sdist="$out/mirabase-$pyversion.tar.gz"
"$python" - "$stage/sdist/$(basename "$sdist")" "$sdist" "$epoch" <<'PY'
import gzip, sys, tarfile
source, target, epoch = sys.argv[1], sys.argv[2], int(sys.argv[3])
with tarfile.open(source, "r:gz") as old:
    members = sorted(old.getmembers(), key=lambda member: member.name)
    with (
        open(target, "wb") as raw,
        gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as packed,
        tarfile.open(fileobj=packed, mode="w", format=tarfile.PAX_FORMAT) as new,
    ):
        for member in members:
            if not (member.isfile() or member.isdir()):
                raise SystemExit(f"unexpected sdist member {member.name}")
            member.mtime = epoch
            member.uid = member.gid = 0
            member.uname = member.gname = ""
            member.mode = 0o755 if member.isdir() else 0o644
            member.pax_headers = {}
            new.addfile(member, old.extractfile(member) if member.isfile() else None)
PY
"$python" -m twine check --strict "$wheel" "$sdist"

(cd "$out" && shasum -a 256 "$(basename "$tgz")" "$(basename "$wheel")" "$(basename "$sdist")" >SHA256SUMS)
echo "build-sdk: @mirabase/sdk $version and mirabase $pyversion (SOURCE_DATE_EPOCH=$epoch)"
cat "$out/SHA256SUMS"
