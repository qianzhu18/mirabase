#!/usr/bin/env bash
# Build the integration packages for a release, reproducibly, into one directory:
#
#   scripts/publish/build-integrations.sh <sdk-tarball> <out-dir>
#
# <sdk-tarball> is the @mirabase/sdk tarball that build-sdk.sh wrote for the same release: the TypeScript integrations
# are built and tested against exactly the bytes that go to npm. Output: one npm tarball for each package of
# integrations/js/*, integrations/mcp and integrations/migrate, a wheel and an sdist for each project of
# integrations/python/* (folders starting with `_` hold shared code and are not packages), and SHA256SUMS.
# - TypeScript: a frozen install of integrations/ (a pnpm workspace of its own), the shared sources checked, every
#   package built, type-checked and tested, then packed by `npm pack` (fixed times and modes) from a copy of the files
#   the package lists, whose package.json leaves out devDependencies (they link the SDK in this checkout) and scripts
#   (they build and test this checkout).
# - Python: hatchling and its dependencies are pinned (scripts/publish/integrations-build-requirements.txt), builds run
#   without isolation and without the network, and SOURCE_DATE_EPOCH is the time of the last commit that touched
#   integrations/python/ (so the checkout needs full history: `fetch-depth: 0`). Hatchling writes sorted archives with
#   that time, owner 0 and fixed modes.
#
# Only pinned code runs here. Installing the files the way users will (scripts/publish/check-integrations.sh, which also
# runs `twine check`) pulls unpinned packages from PyPI and npm, so it is a separate step, in a job of its own.
#
# Needs: the root and integrations pnpm dependencies installable (`pnpm install --frozen-lockfile` at the root first);
# PYTHON (default python3) with scripts/publish/integrations-build-requirements.txt installed; a full clone.
# It replaces integrations/.sdk with the release's SDK: run `node integrations/scripts/sdk.mjs` afterwards to develop
# against this checkout's SDK again.
set -euo pipefail
cd "$(dirname "$0")/../.."

sdk_tgz=${1:?usage: build-integrations.sh <sdk-tarball> <out-dir>}
out=${2:?usage: build-integrations.sh <sdk-tarball> <out-dir>}
python=${PYTHON:-python3}
[ -f "$sdk_tgz" ] || { echo "build-integrations: no SDK tarball at $sdk_tgz" >&2; exit 1; }
sdk_tgz=$(cd "$(dirname "$sdk_tgz")" && pwd)/$(basename "$sdk_tgz")
mkdir -p "$out"
out=$(cd "$out" && pwd)
# SHA256SUMS lists everything in it, so it must hold nothing from an earlier build.
[ -z "$(ls -A "$out")" ] || { echo "build-integrations: $out is not empty" >&2; exit 1; }

version=$(node -p 'require("./sdk/package.json").version')
sdk_version=$(tar -xzOf "$sdk_tgz" package/package.json | node -e 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>console.log(JSON.parse(s).version))')
[ "$sdk_version" = "$version" ] || { echo "build-integrations: $sdk_tgz is @mirabase/sdk $sdk_version, the release is $version" >&2; exit 1; }

"$python" - <<'PY'
import importlib.metadata, pathlib, re, sys
for line in pathlib.Path("scripts/publish/integrations-build-requirements.txt").read_text().splitlines():
    match = re.match(r"^([A-Za-z0-9_.-]+)==([^ \\;]+)", line)
    if match and importlib.metadata.version(match.group(1)) != match.group(2):
        sys.exit(f"build-integrations: {match.group(1)} {importlib.metadata.version(match.group(1))} is installed; the release build needs {match.group(2)}")
PY

if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
  echo "build-integrations: shallow clone; SOURCE_DATE_EPOCH would depend on the clone depth (use fetch-depth: 0)" >&2
  exit 1
fi
epoch=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct -- integrations/python)}
[ -n "$epoch" ] || { echo "build-integrations: no commit touches integrations/python/" >&2; exit 1; }
export SOURCE_DATE_EPOCH=$epoch PYTHONDONTWRITEBYTECODE=1

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

# ---- TypeScript ----
# The integrations link the SDK from integrations/.sdk/developer (integrations/scripts/sdk.mjs packs it from sdk/ for
# development); here it is the release's own tarball, unpacked.
rm -rf integrations/.sdk
mkdir -p integrations/.sdk/developer
cp "$sdk_tgz" integrations/.sdk/
tar -xzf "$sdk_tgz" -C integrations/.sdk/developer --strip-components=1
pnpm -C integrations install --frozen-lockfile
node integrations/scripts/sync-shared.mjs --check
pnpm -C integrations -r build
pnpm -C integrations -r typecheck
pnpm -C integrations -r test

packages=()
for manifest in integrations/js/*/package.json integrations/mcp/package.json integrations/migrate/package.json; do
  folder=$(dirname "$manifest")
  case "$(basename "$folder")" in _*) continue ;; esac
  [ "$(node -p "require('./$manifest').private === true")" = "true" ] && continue
  packages+=("$folder")
done
for folder in "${packages[@]}"; do
  copy="$stage/npm/$(basename "$folder")"
  node - "$folder" "$copy" "$version" <<'JS'
const { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [folder, copy, version] = process.argv.slice(2);
const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
if (pkg.version !== version) throw new Error(`${folder}: version ${pkg.version}, the release is ${version}`);
mkdirSync(copy, { recursive: true });
for (const entry of pkg.files ?? []) {
  if (entry.startsWith("!")) continue;
  if (!existsSync(join(folder, entry))) throw new Error(`${folder}: "files" lists ${entry}, which is not there (build first?)`);
  cpSync(join(folder, entry), join(copy, entry), { recursive: true });
}
const { devDependencies: _dev, scripts: _scripts, ...published } = pkg;
writeFileSync(join(copy, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
JS
  tgz=$(cd "$copy" && npm pack --silent --pack-destination "$out")
  # Nothing but compiled output, the MCP package's host configs and the package's own documents. Listed first, so a
  # tarball that cannot be read stops here instead of passing the check.
  listing=$(tar -tzf "$out/$tgz")
  if grep -Ev '^package/(dist/.+\.(js|d\.ts)|hosts/.+|package\.json|README\.md|LICENSE|NOTICE)$' <<<"$listing"; then
    echo "build-integrations: unexpected files in $tgz (above)" >&2
    exit 1
  fi
done

# ---- Python ----
pyversion=$("$python" -c 'import re, sys; v = sys.argv[1]; print(re.sub(r"-rc\.(\d+)$", r"rc\1", v))' "$version")
for project in integrations/python/*/; do
  project=${project%/}
  case "$(basename "$project")" in _*) continue ;; esac
  src="$stage/python/$(basename "$project")"
  # The tracked files of the project except its tests, every file and directory time set to the epoch. PyPI shows the
  # README without the repository around it, so its relative links (the examples, the integrations README) become
  # links to the release tag on the repository; the README in the checkout keeps them relative.
  "$python" - "$project" "$src" "$epoch" "$version" <<'PY'
import os, posixpath, re, shutil, subprocess, sys, tomllib
project, dest, epoch, version = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
listing = subprocess.run(["git", "ls-files", "-z", "--", project], capture_output=True, check=True).stdout
for path in filter(None, listing.decode().split("\0")):
    relative = os.path.relpath(path, project)
    if relative.split(os.sep)[0] == "tests":
        continue
    target = os.path.join(dest, relative)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    shutil.copyfile(path, target)
with open(os.path.join(project, "pyproject.toml"), "rb") as handle:
    repository = tomllib.load(handle)["project"].get("urls", {}).get("Repository", "").rstrip("/")
if not repository.startswith("https://"):
    sys.exit(f"build-integrations: {project}/pyproject.toml has no https Repository under [project.urls]")
def absolute(match):
    link, fragment = match.group(2).partition("#")[::2]
    path = posixpath.normpath(posixpath.join(project, link))
    if not os.path.exists(path):
        sys.exit(f"build-integrations: {project}/README.md links to {link}, which is not there")
    return f"{match.group(1)}({repository}/blob/v{version}/{path}{'#' + fragment if fragment else ''})"
readme = os.path.join(dest, "README.md")
with open(readme, encoding="utf-8") as handle:
    text = handle.read()
with open(readme, "w", encoding="utf-8") as handle:
    handle.write(re.sub(r"(\])\((?![a-z][a-z0-9+.-]*:|#)([^)\s]+)\)", absolute, text))
for root, dirs, files in os.walk(dest):
    for name in dirs + files:
        os.utime(os.path.join(root, name), (epoch, epoch))
os.utime(dest, (epoch, epoch))
PY
  have=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$src/pyproject.toml")
  [ "$have" = "$pyversion" ] || { echo "build-integrations: $project is $have, the release is $pyversion" >&2; exit 1; }
  "$python" -m pip wheel "$src" --no-deps --no-build-isolation --no-index -q -w "$out"
  (cd "$src" && "$python" -c 'import sys, hatchling.build as backend; backend.build_sdist(sys.argv[1])' "$out" >/dev/null)
done

(cd "$out" && shasum -a 256 -- *.tgz *.whl *.tar.gz >SHA256SUMS)
echo "build-integrations: ${#packages[@]} npm packages and their Python projects at $version (SOURCE_DATE_EPOCH=$epoch)"
cat "$out/SHA256SUMS"
