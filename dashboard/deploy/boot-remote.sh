#!/bin/bash
set -euo pipefail

usage() {
    echo 'Usage: boot-remote.sh --check | --install'
    echo 'Check the local dashboard or apply its administrator boot migration.'
    echo 'Run from a source checkout. The instance settings select the live copy.'
}
case "$#:${1:-}" in
    1:--help|1:-h) usage; exit 0 ;;
    1:--check|1:--install) mode="$1" ;;
    *) usage >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
log_error() { printf '[ERROR] %s\n' "$*" >&2; }
source "$ROOT/dashboard/deploy/instance.sh"
load_instance
cd -- "$PRODUCTION_ROOT"
machine="$(hostname)"
status="$(./manage.sh status)" || { echo "$status" >&2; exit 1; }
echo "$status"
if grep -Fq 'Startup: boot (LaunchDaemon)' <<<"$status"; then
    echo "$machine 已配置开机启动。"
    exit 0
fi
grep -Fq 'Startup: login (LaunchAgent)' <<<"$status"
plan="$(./manage.sh install-daemon)"
/bin/bash -n <<<"$plan"
if [[ "$mode" == --check ]]; then
    echo "$machine 预检通过，未安装系统服务。"
    exit 0
fi
[[ -t 0 ]] || { log_error 'Run the installer from an interactive terminal.'; exit 1; }
echo "将为 $machine 安装开机启动，看板会短暂重启。"
echo "如出现 sudo 提示，请输入 $machine 上 $(id -un) 的管理员密码。"
/bin/bash -c "$plan"
status="$(./manage.sh status)"
grep -Fq 'Startup: boot (LaunchDaemon)' <<<"$status"
grep -Fq 'Health: OK' <<<"$status"
echo "$machine 已启用开机启动，看板健康检查通过。"
