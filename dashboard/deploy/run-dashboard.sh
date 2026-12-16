#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
    -h|--help) echo "Usage: run-dashboard.sh"; echo "Run the staged dashboard in the foreground."; exit 0 ;;
esac
if (( $# )); then echo 'Usage: run-dashboard.sh' >&2; exit 2; fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
log_error() { printf '[ERROR] %s\n' "$*" >&2; }
source "$ROOT/dashboard/deploy/instance.sh"
load_instance
[[ "$ROOT" == "$PRODUCTION_ROOT" && -O "$ROOT" && -f "$ROOT/config/env" &&
   "$(<"$ROOT/config/env")" == production ]] || { log_error 'Expected a staged instance.'; exit 1; }
dashboard_args
exec "${args[@]}"
