#!/usr/bin/env bash
# Creates or updates the repository's labels from .github/labels.yml. Needs the GitHub CLI (`gh`, logged in with
# permission to manage labels) and Node.js. Labels that are not in the file are left alone; pass --prune to list them
# (it never deletes: delete by hand after checking no issue uses them).
#
#   .github/sync-labels.sh [--repo owner/name] [--prune]
set -euo pipefail
cd "$(dirname "$0")/.."
repo=()
prune=0
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo=(--repo "$2"); shift 2 ;;
    --prune) prune=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

# A tiny reader for the flat list in labels.yml (name, color, description per item); no YAML library needed.
labels="$(node -e '
  const lines = require("fs").readFileSync(".github/labels.yml", "utf8").split("\n");
  const out = []; let cur;
  for (const line of lines) {
    const m = line.match(/^(- )?\s*(name|color|description):\s*(.*)$/);
    if (!m) continue;
    if (m[1]) { cur = {}; out.push(cur); }
    cur[m[2]] = m[3].trim();
  }
  for (const l of out) {
    if (!l.name || !/^[0-9a-f]{6}$/.test(l.color ?? "")) { console.error("bad label entry:", JSON.stringify(l)); process.exit(1); }
    console.log([l.name, l.color, l.description ?? ""].join("\t"));
  }
')"

while IFS=$'\t' read -r name color description; do
  gh label create "$name" --color "$color" --description "$description" --force ${repo[@]+"${repo[@]}"} >/dev/null
  echo "ok  $name"
done <<<"$labels"

if [ "$prune" = 1 ]; then
  wanted="$(cut -f1 <<<"$labels")"
  gh label list --limit 200 --json name --jq '.[].name' ${repo[@]+"${repo[@]}"} | while read -r existing; do
    grep -qxF "$existing" <<<"$wanted" || echo "not in labels.yml: $existing"
  done
fi
