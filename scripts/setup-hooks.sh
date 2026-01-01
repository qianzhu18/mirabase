#!/usr/bin/env bash
# Use the hooks in .githooks/ for this clone. Every executable in scripts/hooks/ runs before each commit.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
git -C "$ROOT" config core.hooksPath .githooks
chmod +x "$ROOT"/.githooks/* "$ROOT"/scripts/hooks/*.sh
echo "[hooks] git hooks enabled (.githooks/pre-commit runs scripts/hooks/*.sh)"
