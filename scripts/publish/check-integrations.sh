#!/usr/bin/env bash
# Installs the built integration packages the way their users will, before they are published:
#
#   scripts/publish/check-integrations.sh <sdk-dir> <integrations-dir>
#
# <sdk-dir> holds what build-sdk.sh wrote, <integrations-dir> what build-integrations.sh wrote; both SHA256SUMS are
# checked first.
# - Python: `twine check --strict` on every wheel and sdist; then each wheel, the SDK's wheel and their other
#   dependencies (from PyPI) are installed into a new virtual environment, and the package is imported and its
#   __version__ compared with the release. Each package gets an environment of its own.
# - TypeScript: each tarball is installed into an empty project of its own, with the SDK's tarball and the frameworks
#   it names as peers (from npm); every entry point in its "exports" is imported and every command in its "bin" run
#   with --help.
#
# It downloads from PyPI and npm and runs what it installs, none of it pinned, so the release workflow runs it in a job
# of its own that hands nothing on: nothing it installs runs where the published files are built. Needs PYTHON
# (default python3, 3.11 to 3.13) and Node.js with npm.
# shellcheck disable=SC2016 # the single-quoted programs are JavaScript; their ${...} is for node, not the shell
set -euo pipefail

sdk=${1:?usage: check-integrations.sh <sdk-dir> <integrations-dir>}
dir=${2:?usage: check-integrations.sh <sdk-dir> <integrations-dir>}
python=${PYTHON:-python3}
sdk=$(cd "$sdk" && pwd)
dir=$(cd "$dir" && pwd)
(cd "$sdk" && shasum -a 256 -c SHA256SUMS >/dev/null)
(cd "$dir" && shasum -a 256 -c SHA256SUMS >/dev/null)

sdk_tgz=$(find "$sdk" -maxdepth 1 -name 'mirabase-sdk-*.tgz')
sdk_whl=$(find "$sdk" -maxdepth 1 -name 'mirabase-*-py3-none-any.whl')
[ -n "$sdk_tgz" ] && [ -n "$sdk_whl" ] || { echo "check-integrations: no SDK tarball or wheel in $sdk" >&2; exit 1; }
pyversion=$(basename "$sdk_whl" | cut -d- -f2)

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# ---- Python ----
wheels=("$dir"/*.whl)
"$python" -m venv "$work/twine"
"$work/twine/bin/python" -m pip install --quiet --disable-pip-version-check twine==6.2.0
"$work/twine/bin/python" -m twine check --strict "${wheels[@]}" "$dir"/*.tar.gz
for wheel in "${wheels[@]}"; do
  # One environment each: a user installs one of them, and not all the frameworks can be installed together (pip finds
  # no versions of CrewAI and the OpenAI Agents SDK that fit one environment).
  module=$(basename "$wheel" | cut -d- -f1)
  "$python" -m venv "$work/python/$module"
  "$work/python/$module/bin/python" -m pip install --quiet --disable-pip-version-check "$sdk_whl" "$wheel"
  "$work/python/$module/bin/python" -I -c '
import importlib, sys
module = importlib.import_module(sys.argv[1])
if module.__version__ != sys.argv[2]:
    sys.exit(f"check-integrations: {sys.argv[1]}.__version__ is {module.__version__}, the release is {sys.argv[2]}")
' "$module" "$pyversion"
  echo "check-integrations: $module $pyversion installs and imports"
done

# ---- TypeScript ----
for tgz in "$dir"/*.tgz; do
  project="$work/npm/$(basename "$tgz" .tgz)"
  mkdir -p "$project"
  printf '{"name":"check","private":true,"type":"module"}\n' >"$project/package.json"
  # name, then the peers other than the SDK as name@range, one per line.
  manifest=$(tar -xzOf "$tgz" package/package.json)
  spec=()
  while IFS= read -r line; do spec+=("$line"); done < <(node -e '
const p = JSON.parse(process.argv[1]);
console.log(p.name);
for (const [name, range] of Object.entries(p.peerDependencies ?? {})) if (name !== "@mirabase/sdk") console.log(`${name}@${range}`);
' "$manifest")
  (cd "$project" && npm install --no-audit --no-fund --loglevel=error "$sdk_tgz" "$tgz" "${spec[@]:1}")
  (cd "$project" && node --input-type=module -e '
const [name, manifest] = process.argv.slice(1);
const p = JSON.parse(manifest);
const entries = typeof p.exports === "string" || p.exports?.import || p.exports?.default
  ? ["."]
  : Object.keys(p.exports ?? { ".": null }).filter((key) => key.startsWith(".") && !key.includes("*") && key !== "./package.json");
for (const entry of entries) await import(entry === "." ? name : `${name}${entry.slice(1)}`);
console.log(`check-integrations: ${p.name} ${p.version} installs and imports (${entries.join(", ")})`);
' "${spec[0]}" "$manifest")
  while IFS= read -r command; do
    [ -n "$command" ] || continue
    (cd "$project" && "./node_modules/.bin/$command" --help >/dev/null)
    echo "check-integrations: $command --help runs"
  done < <(node -e 'const b = JSON.parse(process.argv[1]).bin; for (const name of Object.keys(typeof b === "string" ? { [JSON.parse(process.argv[1]).name.split("/").pop()]: b } : b ?? {})) console.log(name)' "$manifest")
done
echo "check-integrations: every package installs and imports"
