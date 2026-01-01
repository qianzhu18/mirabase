#!/usr/bin/env bash
# Opens the issues in docs/community/good-first-issues.json on GitHub, one per entry, with their labels. Needs the
# GitHub CLI (`gh`, logged in) and jq. Create the labels first with .github/sync-labels.sh. An issue whose title is
# already on GitHub, open or closed, is skipped, so the script can be run again after a failure.
#
#   docs/community/open-issues.sh [--repo owner/name] [--dry-run]
set -euo pipefail
cd "$(dirname "$0")/../.."
repo=()
dry=0
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo=(--repo "$2"); shift 2 ;;
    --dry-run) dry=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

existing="$(gh issue list --state all --limit 500 --json title --jq '.[].title' ${repo[@]+"${repo[@]}"})"
while read -r issue; do
  title="$(jq -r .title <<<"$issue")"
  if grep -qxF -- "$title" <<<"$existing"; then
    echo "skip (already on GitHub): $title"
    continue
  fi
  args=()
  while read -r label; do args+=(--label "$label"); done < <(jq -r '.labels[]' <<<"$issue")
  if [ "$dry" = 1 ]; then
    echo "would open: $title  [$(jq -r '.labels | join(", ")' <<<"$issue")]"
  else
    gh issue create --title "$title" --body "$(jq -r .body <<<"$issue")" "${args[@]}" ${repo[@]+"${repo[@]}"}
  fi
done < <(jq -c '.[]' docs/community/good-first-issues.json)
