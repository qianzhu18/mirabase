#!/usr/bin/env bash
# Scans what a release is about to publish for secrets, internal data and log samples: the npm tarballs, the wheels and
# sdists, and the engine image layer by layer. Read-only: it unpacks into --out and reads a local image; nothing is
# pushed, and candidate secrets are never sent anywhere (trufflehog always runs with --no-verification).
#
#   scripts/publish/release-scan.sh --out <dir> [--npm x.tgz] [--wheel x.whl] [--sdist x.tar.gz] [--image name:tag]
#                                   [--private-rules <gitleaks.toml>]
#
# --npm, --wheel and --sdist may each be given more than once (the SDK and the integrations).
#
# Rules: gitleaks' defaults plus the project's rules (gitleaks-release.toml), trufflehog's detectors, file names that
# should never ship (.env, logs, databases, credentials, source maps of our own code) and e-mail addresses in our own
# code. --private-rules (or MIRABASE_RELEASE_SCAN_RULES, the file's content) adds deployment-specific values kept out of
# the repository: account ids, operator mailboxes, beta tenant names.
#
# Images are scanned per layer: a file deleted by a later layer is only hidden by a whiteout, its bytes are still in the
# image and anyone with `docker save` gets them.
#
# Exit 0: nothing to look at. 1: findings not in release-scan-allowlist.tsv, or any project or private rule (those are
# never allowlisted). 2: usage.
#
# Two reports. <out>/SUMMARY.md is printed at the end and uploaded by the release workflows, so for a public repository
# anyone can read it: it holds counts per category and the result only, never a matched value, the file of a finding,
# the name of a private rule or an e-mail address. <out>/reports/DETAIL.md has the rest (tool, rule, file, line and the
# first four characters of each finding; the e-mail addresses; the image's environment and labels) and is never
# uploaded: after a failed run in CI, run the scan on the same files locally, with the same private rules, to read it.
# Needs gitleaks (8.30+), trufflehog (3.100+), jq, and docker for --image.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
CONFIG="$HERE/gitleaks-release.toml"
ALLOWLIST="$HERE/release-scan-allowlist.tsv"
OUT="" IMAGE="" PRIVATE=""
NPM=() WHEEL=() SDIST=()
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT=$2; shift 2 ;;
    --npm) NPM+=("$2"); shift 2 ;;
    --wheel) WHEEL+=("$2"); shift 2 ;;
    --sdist) SDIST+=("$2"); shift 2 ;;
    --image) IMAGE=$2; shift 2 ;;
    --private-rules) PRIVATE=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$OUT" ] || { echo "--out is required" >&2; exit 2; }
for tool in gitleaks trufflehog jq; do command -v "$tool" >/dev/null || { echo "$tool is not installed" >&2; exit 2; }; done
mkdir -p "$OUT/unpacked" "$OUT/reports"
OUT=$(cd "$OUT" && pwd)
if [ -z "$PRIVATE" ] && [ -n "${MIRABASE_RELEASE_SCAN_RULES:-}" ]; then
  PRIVATE="$OUT/private-rules.toml"
  printf '%s\n' "$MIRABASE_RELEASE_SCAN_RULES" > "$PRIVATE"
fi
SUMMARY="$OUT/SUMMARY.md" DETAIL="$OUT/reports/DETAIL.md" TALLY=""
: > "$SUMMARY"
: > "$DETAIL"
BLOCKING=0

summary() { printf '%s\n' "$*" >> "$SUMMARY"; }
detail() { printf '%s\n' "$*" >> "$DETAIL"; }
both() { summary "$@"; detail "$@"; }

# allowed <tool> <rule> <relative path>: whether a reviewed line of the allowlist covers this finding.
allowed() {
  local tool=$1 rule=$2 path=$3 a_tool a_rule a_glob _reason
  case "$rule" in mirabase-*|deployment:*) return 1 ;; esac
  while IFS=$'\t' read -r a_tool a_rule a_glob _reason; do
    case "$a_tool" in ''|'#'*) continue ;; esac
    [ "$a_tool" = "$tool" ] || continue
    [ "$a_rule" = "-" ] || [ "$a_rule" = "$rule" ] || continue
    # shellcheck disable=SC2053 # the glob is meant to match
    [[ "$path" == $a_glob ]] && return 0
  done < "$ALLOWLIST"
  return 1
}

# report <tool> <rule> <relative path> <line> <preview>: the finding goes to DETAIL.md; the summary only counts it, by
# tool, and a private rule's finding under `deployment` whatever the rule.
report() {
  local category=$1
  case "$2" in deployment:*) category=deployment ;; esac
  if allowed "$1" "$2" "$3"; then
    detail "  - allowlisted: $1 $2 $3:$4"
    printf '%s allowlisted\n' "$category" >> "$TALLY"
  else
    detail "  - **FINDING** $1 $2 $3:$4 ${5:+\`$5…\`}"
    printf '%s blocking\n' "$category" >> "$TALLY"
    BLOCKING=1
  fi
}

# tally <category> <allowlisted|blocking>: findings of the artifact being scanned.
tally() { grep -cxF "$1 $2" "$TALLY" || true; }

scan_dir() { # <name> <dir>
  local name=$1 dir=$2 gl="$OUT/reports/gitleaks-$1.json" th="$OUT/reports/trufflehog-$1.jsonl" rule path line preview
  TALLY="$OUT/reports/tally-$1.txt"
  : > "$TALLY"
  both "### $name"
  gitleaks dir --no-banner --exit-code 0 -c "$CONFIG" -f json -r "$gl" "$dir" >/dev/null 2>&1
  if [ -n "$PRIVATE" ]; then
    gitleaks dir --no-banner --exit-code 0 -c "$PRIVATE" -f json -r "$gl.private" "$dir" >/dev/null 2>&1
    # Only the rules the private file defines count (it may extend gitleaks' defaults, already run above). They are
    # reported under a `deployment:` prefix: never allowlisted, and named in DETAIL.md only, as the rule names say what
    # was found.
    local ids
    ids=$(grep -oE '^id *= *"[^"]+"' "$PRIVATE" | cut -d'"' -f2 | jq -R . | jq -s . )
    jq -s --argjson ids "$ids" '.[0] + (.[1] | map(select(.RuleID as $rule | $ids | index($rule))) | map(.RuleID = "deployment:" + .RuleID))' \
      "$gl" "$gl.private" > "$gl.all" && mv "$gl.all" "$gl"
  fi
  trufflehog filesystem --no-verification --no-update --json "$dir" > "$th" 2>/dev/null || true
  detail "- gitleaks: $(jq 'length' "$gl"), trufflehog: $(wc -l < "$th" | tr -d ' ')"
  while IFS=$'\t' read -r rule path line preview; do
    [ -n "$rule" ] || continue
    report gitleaks "$rule" "${path#"$dir"/}" "$line" "$preview"
  done < <(jq -r '.[] | [.RuleID, .File, (.StartLine | tostring), (.Secret[0:4] | gsub("[\t\n]"; " "))] | @tsv' "$gl")
  while IFS=$'\t' read -r rule path line; do
    [ -n "$rule" ] || continue
    report trufflehog "$rule" "${path#"$dir"/}" "$line" ""
  done < <(jq -r '[.DetectorName, (.SourceMetadata.Data.Filesystem.file // ""), ((.SourceMetadata.Data.Filesystem.line // 0) | tostring)] | @tsv' "$th" | sort -u)
  # Files that should never ship: environment files, logs, databases, credentials, source maps of our own code.
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    report file - "${path#"$dir"/}" 0 ""
  done < <(find "$dir" -type f \( -name '*.env' -o -name '.env*' -o -name '*.log' -o -name '*.jsonl' -o -name '*.ndjson' \
      -o -name '*.sqlite*' -o -name '*.db' -o -name '.npmrc' -o -name '.pypirc' -o -name '*.pem' -o -name 'id_rsa*' \
      -o -name '.git-credentials' -o -name '*_history' -o -name '*.map' -o -name '.wh.*.log' \) 2>/dev/null \
    | grep -v -E '/etc/ssl/|ca-certificates|node_modules/.*\.map$' || true)
  # E-mail addresses in our own code (operating system directories and node_modules hold upstream authors), listed in
  # DETAIL.md for a person to read: a real customer or beta user must not ship. Not blocking by itself.
  local mails addresses=0
  mails=$(grep -rhoE --exclude-dir=node_modules --exclude-dir=usr --exclude-dir=lib --exclude-dir=etc --exclude-dir=opt \
      --exclude-dir=var --exclude-dir=bin --exclude-dir=sbin '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$dir" 2>/dev/null \
    | grep -v -i -E '@(example\.(com|org|net)|users\.noreply\.github\.com|apache\.org)$' | sort | uniq -c | sort -rn || true)
  if [ -n "$mails" ]; then
    addresses=$(printf '%s\n' "$mails" | wc -l | tr -d ' ')
    detail "- e-mail addresses in our own code (read them):"
    printf '%s\n' "$mails" | sed 's/^/  - /' >> "$DETAIL"
  fi
  summary "- gitleaks: $(tally gitleaks blocking) blocking, $(tally gitleaks allowlisted) allowlisted"
  [ -z "$PRIVATE" ] || summary "- deployment rules: $(tally deployment blocking) blocking"
  summary "- trufflehog: $(tally trufflehog blocking) blocking, $(tally trufflehog allowlisted) allowlisted"
  summary "- files that should never ship: $(tally file blocking) blocking, $(tally file allowlisted) allowlisted"
  summary "- e-mail addresses in our own code: $addresses (not blocking; read them in DETAIL.md)"
}

unpack_and_scan() { # <name> <archive> <command...>
  local name=$1 archive=$2; shift 2
  mkdir -p "$OUT/unpacked/$name"
  "$@" "$archive" "$OUT/unpacked/$name"
  both "## $name $(basename "$archive") sha256 $(shasum -a 256 "$archive" | cut -d' ' -f1)"
  scan_dir "$name" "$OUT/unpacked/$name"
}
# shellcheck disable=SC2329 # called through unpack_and_scan
untar() { tar -xzf "$1" -C "$2"; }
# shellcheck disable=SC2329 # called through unpack_and_scan
unwheel() { (cd "$2" && unzip -q "$1"); }

absolute() { printf '%s/%s\n' "$(cd "$(dirname "$1")" && pwd)" "$(basename "$1")"; }
# One folder and one pair of reports per file, named after it.
for file in ${NPM[@]+"${NPM[@]}"}; do unpack_and_scan "npm-$(basename "$file" .tgz)" "$(absolute "$file")" untar; done
for file in ${WHEEL[@]+"${WHEEL[@]}"}; do unpack_and_scan "wheel-$(basename "$file" .whl)" "$(absolute "$file")" unwheel; done
for file in ${SDIST[@]+"${SDIST[@]}"}; do unpack_and_scan "sdist-$(basename "$file" .tar.gz)" "$(absolute "$file")" untar; done

if [ -n "$IMAGE" ]; then
  raw="$OUT/unpacked/image-raw"
  mkdir -p "$raw"
  docker save "$IMAGE" -o "$raw/image.tar"
  tar -xf "$raw/image.tar" -C "$raw"
  rm -f "$raw/image.tar"
  both "## image $IMAGE $(docker image inspect "$IMAGE" --format '{{.Id}} {{.Architecture}}')"
  # The image's settings are read before it is published, so they stay out of the summary like any other finding.
  detail "- environment: $(docker image inspect "$IMAGE" --format '{{json .Config.Env}}')"
  detail "- labels: $(docker image inspect "$IMAGE" --format '{{json .Config.Labels}}')"
  if docker history --no-trunc --format '{{.CreatedBy}}' "$IMAGE" | grep -i -E 'secret|token|password|api_key|--build-arg' >/dev/null; then
    both "  - **FINDING** build history mentions a secret or a build argument"
    BLOCKING=1
  fi
  index=0
  for layer in $(jq -r '.[0].Layers[]' "$raw/manifest.json"); do
    dir="$OUT/unpacked/image-layers/$index"
    mkdir -p "$dir"
    tar -xf "$raw/$layer" -C "$dir" 2>/dev/null || true
    scan_dir "image-layer-$index" "$dir"
    removed=$(find "$dir" -name '.wh.*' | sed "s|$dir/||" | tr '\n' ' ')
    [ -z "$removed" ] || {
      detail "- removed by this layer (the bytes stay in lower layers): $removed"
      summary "- files removed by this layer (the bytes stay in lower layers): $(find "$dir" -name '.wh.*' | wc -l | tr -d ' ')"
    }
    index=$((index + 1))
  done
  rm -rf "$raw"
fi

both ""
both "Scanned $(date -u +%Y-%m-%dT%H:%M:%SZ) with gitleaks $(gitleaks version) and $(trufflehog --version 2>&1 | head -1)."
if [ "$BLOCKING" = 0 ]; then both "Result: no finding outside the reviewed allowlist."; else both "Result: FINDINGS to resolve (rotate a real secret first; see SECURITY.md)."; fi
summary "Rule, file and line of each finding: reports/DETAIL.md in --out, which is not uploaded (run the scan locally to read it)."
cat "$SUMMARY"
exit "$BLOCKING"
