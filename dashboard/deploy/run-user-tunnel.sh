#!/usr/bin/env bash
set -euo pipefail

usage() { printf 'Usage: run-user-tunnel.sh\nRun the staged dashboard Cloudflare Tunnel.\n'; }
case "${1:-}" in
    -h|--help) usage; exit 0 ;;
esac
if (( $# > 0 )); then
    usage >&2
    exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
log_error() { printf '[ERROR] %s\n' "$*" >&2; }
source "$ROOT/dashboard/deploy/instance.sh"
load_instance
if [[ "$ROOT" != "$PRODUCTION_ROOT" || ! -O "$ROOT" || -z "$TUNNEL_NAME" ]]; then
    log_error 'Run from the owned, staged instance with a dedicated tunnel configured.'
    exit 1
fi
source "$ROOT/dashboard/deploy/user-tunnel.sh"
ui_tunnel_run
