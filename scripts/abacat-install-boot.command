#!/bin/bash
set -euo pipefail

usage() {
    echo 'Usage: abacat-install-boot.command [--check]'
    echo 'Use config/deploy.cfg to migrate the remote dashboard to startup at boot.'
    echo 'Run with --check to validate the plan without installing system jobs.'
}
case "$#:${1:-}" in
    1:--help|1:-h) usage; exit 0 ;;
    1:--check) mode=--check; terminal=-T ;;
    0:) mode=--install; terminal=-t ;;
    *) usage >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
log_error() { printf '[ERROR] %s\n' "$*" >&2; }
source "$ROOT/dashboard/deploy/remote.sh"
load_deploy_target
printf 'SSH → %s\n' "$ssh_target"
exec ssh "$terminal" -o BatchMode=yes -o ConnectTimeout=12 "$ssh_target" \
    "cd $remote_path && exec /bin/bash dashboard/deploy/boot-remote.sh $mode"
