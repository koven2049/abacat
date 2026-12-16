#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
source "$SCRIPT_DIR/bin/node-path.sh"
if ! command -v node >/dev/null 2>&1; then
    printf 'Install Node.js 22.15 or newer and put it on PATH.\n' >&2
    exit 1
fi
exec node "$SCRIPT_DIR/bin/abacat.js" "$@"
