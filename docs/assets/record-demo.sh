#!/usr/bin/env bash
# Records the README demo: a terminal session that runs the starter quickstart and the core-loop demo. Needs VHS
# (https://github.com/charmbracelet/vhs) and Docker. Writes docs/assets/demo.gif and a still of the finished demo,
# docs/assets/demo.png (for the social preview and pages that do not animate); rerun it for each release. To record a
# locally built image instead of the published one, set MIRABASE_IMAGE.
#
#   docs/assets/record-demo.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
command -v vhs >/dev/null || { echo "VHS is required: https://github.com/charmbracelet/vhs" >&2; exit 1; }
docker compose -f compose.quickstart.yml down -v >/dev/null 2>&1 || true
vhs docs/assets/demo.tape
docker compose -f compose.quickstart.yml down -v >/dev/null 2>&1 || true
echo "wrote docs/assets/demo.gif and docs/assets/demo.png"
