#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
DEPLOY_DIR="$ROOT/dashboard/deploy"
SERVICE=aiusage-dashboard
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

usage() {
    cat <<'USAGE'
Usage: ./manage.sh COMMAND

Check a deployment
  status                    Local dashboard path and health
  status USER@HOST          Remote Mac client path, version and schedule

Install or update
  deploy-client USER@HOST   Install or update a Mac client over SSH
  init [--password-stdin]   Install and start the dashboard on this Mac
  stage [--dry-run]         Prepare a dashboard package on this Mac
  deploy-local              Update this Mac's dashboard from the current commit
  deploy-ui [--dry-run]     Update only the dashboard in config/deploy.cfg
  deploy                    Update the dashboard in config/deploy.cfg over SSH

In the dashboard directory: start | stop | restart | logs | changepw
More: ./manage.sh COMMAND -h (-d previews) or docs/dashboard-deploy.md
USAGE
}

init_usage() {
    cat <<'USAGE'
Usage: ./manage.sh init [--password-stdin]

Install and start a managed macOS dashboard from an Abacat Git checkout.
By default, enter the initial password at a private terminal prompt.
Use --password-stdin to read one line from standard input.
USAGE
}

stage_usage() {
    cat <<'USAGE'
Usage: ./manage.sh stage [-d | --dry-run]

Stage the current commit from an Abacat Git checkout.
Use --dry-run to preview files without changing the installation.
USAGE
}

deploy_local_usage() {
    cat <<'USAGE'
Usage: ./manage.sh deploy-local [-d | --dry-run | --recover]

Update an existing managed macOS dashboard from the current commit.
Use --dry-run to preview files or --recover to retry an incomplete rollback.
USAGE
}

deploy_ui_usage() {
    cat <<'USAGE'
Usage: ./manage.sh deploy-ui [-d | --dry-run]

Update only the remote dashboard in config/deploy.cfg over SSH.
Skips shared CLI updates even when install_global = true.
USAGE
}

status_usage() {
    cat <<'USAGE'
Usage: ./manage.sh status [--json | USER@HOST]

  status             Show the local dashboard directory, URL and health.
  status --json      Print the local dashboard status as JSON.
  status USER@HOST   Inspect a Mac set up with deploy-client (read-only SSH).

Example: ./manage.sh status user@host
USAGE
}

log_error() { printf '[ERROR] %s\n' "$*" >&2; }

case "$#:${1:-}" in
    1:-h|1:--help|1:help) usage; exit 0 ;;
esac

case "${1:-}" in
    init|stage)
        case "$#:${2:-}" in
            2:-h|2:--help|2:help) "${1}_usage"; exit 0 ;;
        esac ;;
    deploy-local)
        case "$#:${2:-}" in
            2:-h|2:--help|2:help) deploy_local_usage; exit 0 ;;
        esac ;;
    deploy-ui)
        case "$#:${2:-}" in
            2:-h|2:--help|2:help) deploy_ui_usage; exit 0 ;;
        esac ;;
    deploy-client)
        source "$DEPLOY_DIR/remote.sh"
        source "$DEPLOY_DIR/client.sh"
        shift
        cmd_deploy_client "$@"
        exit ;;
    status)
        case "$#:${2:-}" in
            1:|2:--json) ;;
            2:-h|2:--help|2:help) status_usage; exit 0 ;;
            2:*)
                source "$DEPLOY_DIR/remote.sh"
                source "$DEPLOY_DIR/client.sh"
                cmd_client_status "$2"
                exit ;;
            *) status_usage >&2; exit 2 ;;
        esac ;;
esac

owned_instance_dir() {
    [[ -d "$PRODUCTION_ROOT" && ! -L "$PRODUCTION_ROOT" && -O "$PRODUCTION_ROOT" ]] &&
        [[ "$(cd "$PRODUCTION_ROOT" && pwd -P)" == "$PRODUCTION_ROOT" ]]
}

is_prod_instance() {
    [[ "$ROOT" == "$PRODUCTION_ROOT" && -f "$ROOT/config/env" &&
        ! -L "$ROOT/config" && -O "$ROOT/config" &&
        ! -L "$ROOT/config/env" && -O "$ROOT/config/env" &&
        -d "$ROOT/logs" && ! -L "$ROOT/logs" && -O "$ROOT/logs" ]] && owned_instance_dir &&
        [[ "$(<"$ROOT/config/env")" == production ]]
}

source "$DEPLOY_DIR/instance.sh"
load_instance
# Locate the instance from this checkout, then read its actual settings.
# Only use scripts from the directory where manage.sh was invoked.
if [[ "${1:-}" == status && "$ROOT" != "$PRODUCTION_ROOT" ]]; then
    ROOT="$PRODUCTION_ROOT"
    if is_prod_instance; then
        load_instance
        [[ "$ROOT" == "$PRODUCTION_ROOT" ]] ||
            { log_error "Installed settings point to another dashboard."; exit 1; }
    fi
fi
PLIST="/Library/LaunchDaemons/$LABEL.plist"
URL="${PUBLIC_URL:-http://localhost:$PORT}"
RECOVERY_BACKEND=launchd
RECOVERY_LABELS=("$LABEL")

require_production() {
    is_prod_instance || {
        log_error "Run this command as the owner of the staged package at $PRODUCTION_ROOT."
        return 1
    }
}

check_runtime() {
    command -v node >/dev/null || { log_error 'Install Node.js 22.15 or newer and put it on PATH.'; return 1; }
    node "$ROOT/bin/abacat.js" --runtime-check
}

system_job_matches() {
    local job="$1" file="/Library/LaunchDaemons/$1.plist"
    [[ -f "$file" && ! -L "$file" ]] &&
        [[ "$(/usr/bin/plutil -extract Label raw -o - "$file")" == "$job" ]] &&
        [[ "$(/usr/bin/plutil -extract UserName raw -o - "$file")" == "$(id -un)" ]] &&
        [[ "$(/usr/bin/plutil -extract WorkingDirectory raw -o - "$file")" == "$ROOT" ]]
}

system_managed() {
    is_prod_instance && system_job_matches "$LABEL"
}

system_tunnel() {
    local action="$1" job="$LABEL-tunnel" pid
    [[ -n "$TUNNEL_NAME" ]] || return 0
    system_job_matches "$job" || { log_error 'Missing or foreign tunnel daemon.'; return 1; }
    if [[ "$action" == stop ]]; then
        rc_svc_ctl disable "$job"
    elif ! rc_launchd_loaded "$job"; then
        rc_svc_ctl enable "$job"
    else
        pid="$(rc_launchd_pid "$job")"
        if [[ -z "$pid" || "${UI_TUNNEL_CHANGED:-false}" == true ]]; then
            rc_svc_ctl kickstart "$job"
        fi
    fi
}

recovery_managed() {
    is_prod_instance && { system_managed || ui_user_installed; }
}

require_daemon() {
    recovery_managed || {
        log_error "Run ./manage.sh init to install the dashboard jobs."
        return 1
    }
}

# Older svc-ctl versions miss system overrides stored outside the legacy plist.
system_disable_state() {
    local overrides
    if rc_launchd_loaded "$LABEL"; then
        echo false
    elif overrides="$(/bin/launchctl print-disabled system 2>/dev/null)"; then
        awk -v label="\"$LABEL\"" '
            $1 == label && $2 == "=>" { disabled = ($3 == "disabled" || $3 == "true") }
            END { print disabled ? "true" : "false" }
        ' <<<"$overrides"
    else
        rc_svc_ctl isdisabled "$LABEL"
    fi
}

is_disabled() {
    if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then ui_user_disabled; return; fi
    [[ "$(system_disable_state 2>/dev/null)" == true ]]
}

dashboard_pid() {
    local pid
    if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then
        pid="$(ui_user_pid "$LABEL")" || return 1
    else
        pid="$(rc_launchd_pid "$LABEL")" || return 1
    fi
    [[ -n "$pid" ]] || return 1
    printf '%s\n' "$pid"
}

listener_pid() {
    local pid
    pid="$(dashboard_pid)" || return 1
    /usr/sbin/lsof -nP -a -p "$pid" -iTCP:"$PORT" -sTCP:LISTEN -t
}

check_port() {
    if ! listener_pid >/dev/null && /usr/sbin/lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null; then
        log_error "Port $PORT is already in use by another process."
        return 1
    fi
}

check_health_at() {
    local url="$1" revision="${2:-}"
    curl -fsS --noproxy '*' --max-time 5 "$url" |
        REVISION="$revision" node -e '
            try {
                const health = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
                if (health.ok !== true ||
                    (process.env.REVISION && health.revision !== process.env.REVISION)) process.exit(1);
            } catch { process.exit(1); }
        '
}

check_health() {
    local revision
    [[ -f "$ROOT/REVISION" ]] || return 1
    revision="$(<"$ROOT/REVISION")"
    [[ "$revision" =~ ^[a-f0-9]{40}$ ]] && check_health_at "http://127.0.0.1:$PORT/health" "$revision"
}

tunnel_ready() {
    local pid
    if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then
        pid="$(ui_user_pid "$(ui_user_tunnel_label)")" || return 1
    else
        system_job_matches "$LABEL-tunnel" || return 1
        pid="$(rc_launchd_pid "$LABEL-tunnel")" || return 1
    fi
    [[ "$pid" =~ ^[0-9]+$ ]] &&
        /usr/sbin/lsof -nP -a -p "$pid" -iTCP:"${UI_TUNNEL_METRICS##*:}" -sTCP:LISTEN -t >/dev/null &&
        ui_tunnel_connected
}

wait_for_tunnel() {
    [[ -n "$TUNNEL_NAME" ]] || return 0
    local deadline=$((SECONDS + 30))
    while ! tunnel_ready; do
        if (( SECONDS >= deadline )); then
            log_error "The dashboard tunnel did not connect."
            return 1
        fi
        sleep 1
    done
}

wait_for_health() {
    local previous="${1:-}" current deadline=$((SECONDS + 15))
    while (( SECONDS < deadline )); do
        current="$(listener_pid)" || current=""
        if [[ -n "$current" && "$current" != "$previous" ]] && check_health 2>/dev/null; then
            printf '[OK] Dashboard is healthy (PID %s, release %s).\n' "$current" "$(<"$ROOT/REVISION")"
            return 0
        fi
        sleep 1
    done
    log_error "Dashboard did not report the staged release from a healthy new process."
    return 1
}

cmd_start() {
    require_daemon
    check_port
    ui_tunnel_refresh
    if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then
        ui_user_start
    else
        system_tunnel start
        rc_launchd_start || { log_error "svc-ctl could not start $LABEL."; return 1; }
    fi
    wait_for_health && wait_for_tunnel
}

cmd_stop() {
    require_daemon
    if ! is_disabled; then
        if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then ui_user_stop
        else system_tunnel stop; rc_svc_ctl disable "$LABEL"; fi
        is_disabled || { log_error "$LABEL was not persistently disabled."; return 1; }
    fi
}

cmd_restart() {
    require_daemon
    check_port
    ui_tunnel_refresh
    local old_pids
    old_pids="$(listener_pid)" || old_pids=""
    if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then
        [[ -n "$old_pids" ]] || old_pids="$(ui_user_pid "$LABEL")" || old_pids=""
        ui_user_install
        ui_user_restart
    else
        [[ -n "$old_pids" ]] || old_pids="$(rc_launchd_pid "$LABEL")" || old_pids=""
        system_tunnel start
        rc_launchd_restart || { log_error "svc-ctl could not restart $LABEL."; return 1; }
    fi
    wait_for_health "$old_pids" && wait_for_tunnel
}

jobs_running() {
    if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then ui_user_running
    else rc_launchd_running; fi
}

cmd_status() {
    local lifecycle="not installed" health="not responding" fail=1
    if recovery_managed; then
        if is_disabled; then
            lifecycle="stopped (intentional)"
            fail=0
        elif jobs_running && listener_pid >/dev/null; then
            lifecycle=running
            health=FAILED
            if check_health 2>/dev/null &&
                { [[ -z "$TUNNEL_NAME" ]] ||
                    tunnel_ready 2>/dev/null; }; then
                health=OK; fail=0
            fi
        else
            lifecycle=down
        fi
    fi
    if [[ "${1:-}" == --json ]]; then
        rc_status_json "$lifecycle" "$health" "$URL" "$fail"
    else
        printf 'Host: %s\nDashboard: %s\nData: %s\n' "$(hostname)" "$PRODUCTION_ROOT" "$DATA_DIR"
        local job="$HOME/Library/LaunchAgents/com.personal.aiusage.ledger.plist" ledger
        if [[ -f "$job" && ! -L "$job" && -O "$job" ]] &&
            ledger="$(/usr/bin/plutil -extract ProgramArguments.2 raw -o - "$job" 2>/dev/null)" &&
            [[ "$ledger" == /*/ledger.js ]]; then
            printf 'Collector: %s\n' "${ledger%/ledger.js}"
        fi
        if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then echo 'Startup: login (LaunchAgent)'
        elif system_managed; then echo 'Startup: boot (LaunchDaemon)'; fi
        printf 'Lifecycle: %s\nURL: %s\nHealth: %s\n' "$lifecycle" "$URL" "$health"
        rc_read
        rc_recovery_line
    fi
    return "$fail"
}

cmd_check_release() {
    require_production
    local revision
    revision="$(<"$ROOT/REVISION")"
    [[ "$revision" =~ ^[a-f0-9]{40}$ ]] || { log_error "Invalid release revision."; return 1; }
    check_runtime
    "$ROOT/scripts/usage.sh" ui --help >/dev/null
}

require_dashboard_login() {
    local domain
    domain="$(ui_user_domain)" || return 1
    /bin/launchctl print "$domain" >/dev/null 2>&1 ||
        { log_error "Log in to macOS with the dashboard account before running init."; return 1; }
}

cmd_init() {
    local user_jobs=false
    if [[ "$(uname -s)" != Darwin ]]; then
        log_error "Managed dashboard installation requires macOS."
        printf 'Run node bin/abacat.js start to open the local dashboard.\n' >&2
        return 1
    fi
    if ! is_prod_instance; then
        if [[ -e "$ROOT/.git" && ! -e "$PLIST" && ! -L "$PLIST" ]]; then require_dashboard_login; fi
        stage_release
        exec "$PRODUCTION_ROOT/manage.sh" init "$@"
    fi

    if ! system_managed; then
        user_jobs=true
        if [[ -e "$PLIST" || -L "$PLIST" ]]; then
            log_error "The system job label belongs to another instance."
            return 1
        fi
        require_dashboard_login
    fi
    cmd_check_release
    check_port
    if [[ "${1:-}" == --password-stdin ]]; then
        "$ROOT/scripts/usage.sh" ui init --data-dir "$DATA_DIR" --stdin
    else
        "$ROOT/scripts/usage.sh" ui init --data-dir "$DATA_DIR"
    fi

    if [[ "$user_jobs" == true ]]; then
        if [[ -n "$TUNNEL_NAME" ]]; then ui_tunnel_prepare; fi
        ui_user_install
        select_supervisor
    fi
    # A running job may still be listening on the previously configured port.
    if dashboard_pid >/dev/null &&
        { [[ "${UI_USER_JOBS_CHANGED:-false}" == true || "${UI_TUNNEL_CHANGED:-false}" == true ]] ||
          ! listener_pid >/dev/null || ! check_health; }; then
        cmd_restart
    else
        cmd_start
    fi
    if [[ "$user_jobs" == true && -n "$TUNNEL_NAME" ]]; then ui_tunnel_publish; fi
    printf '[OK] Dashboard URL: %s\n' "$URL"
}

with_installed_manager() (
    ROOT="$PRODUCTION_ROOT"
    load_instance || return 1
    require_production || return 1
    PLIST="/Library/LaunchDaemons/$LABEL.plist"
    RECOVERY_BACKEND=launchd
    RECOVERY_LABELS=("$LABEL")
    source "$DEPLOY_DIR/user-jobs.sh"
    source "$DEPLOY_DIR/user-tunnel.sh"
    select_supervisor && require_daemon && "$@"
)

managed_release_state() {
    local disabled
    if [[ "$RECOVERY_BACKEND" == launchd ]]; then
        disabled="$(system_disable_state)" || return 1
        if [[ "$disabled" == true ]] && ! rc_launchd_loaded "$LABEL"; then
            printf 'stopped\n'
            return 0
        fi
        [[ "$disabled" == false ]] || return 1
    elif ui_user_disabled; then
        printf 'stopped\n'
        return 0
    elif [[ -e "$(ui_user_job_dir)/stopped" ]]; then
        return 1
    fi
    listener_pid >/dev/null && check_health && wait_for_tunnel || return 1
    printf 'running\n'
}

reload_managed_dashboard() {
    local previous state link domain
    check_port || return 1
    previous="$(dashboard_pid)" || previous=""
    if [[ "$RECOVERY_BACKEND" == user_launchd ]]; then
        domain="$(ui_user_domain)"
        link="$(ui_user_link "$LABEL")"
        [[ -L "$link" && "$(readlink "$link")" == "$(ui_user_plist "$LABEL")" ]] || return 1
        ui_user_print "$LABEL" >/dev/null && state=0 || state=$?
        case "$state" in
            0) /bin/launchctl bootout "$domain/$LABEL" || return 1 ;;
            1) ;;
            *) return 1 ;;
        esac
        ui_user_bootstrap "$domain" "$LABEL" "$link" || return 1
    elif rc_launchd_loaded "$LABEL"; then
        rc_svc_ctl kickstart "$LABEL" || return 1
    else
        rc_svc_ctl enable "$LABEL" || return 1
    fi
    wait_for_health "$previous" && wait_for_tunnel
}

stamp_revision() {
    local revision_tmp
    revision_tmp="$(mktemp "$PRODUCTION_ROOT/.REVISION.XXXXXX")" || return 1
    if ! printf '%s\n' "$1" > "$revision_tmp" ||
        ! mv -f -- "$revision_tmp" "$PRODUCTION_ROOT/REVISION"; then
        rm -f -- "$revision_tmp"
        return 1
    fi
}

restore_managed_release() {
    local transaction="$1" revision state
    [[ -d "$transaction/code" && -f "$transaction/ready" ]] || return 1
    revision="$(<"$transaction/revision")"
    state="$(<"$transaction/state")"
    [[ "$revision" =~ ^[a-f0-9]{40}$ && ( "$state" == running || "$state" == stopped ) ]] ||
        return 1
    node "$DEPLOY_DIR/managed-release.js" remove "$PRODUCTION_ROOT" "$transaction/added.json" &&
        rsync -a -0 --checksum --no-implied-dirs --files-from="$transaction/files" \
            --exclude-from="$transaction/.rsync-exclude" "$transaction/code/" "$PRODUCTION_ROOT/" &&
        stamp_revision "$revision" || return 1
    if [[ "$state" == running ]]; then
        with_installed_manager reload_managed_dashboard || return 1
    fi
    printf 'Restored dashboard release %s (%s).\n' "$revision" "$state" >&2
}

report_recovery() {
    log_error "Dashboard recovery is pending. Recovery files are in $1."
    printf 'Retry from the source checkout with ./manage.sh deploy-local --recover.\n' >&2
}

lock_managed_release() {
    local lock="$PRODUCTION_ROOT/config/.dashboard-upgrade.lock" mask
    [[ -x /usr/bin/lockf ]] ||
        { log_error "Managed dashboard upgrades require macOS."; return 1; }
    owned_instance_dir && [[ -d "$PRODUCTION_ROOT/config" && -O "$PRODUCTION_ROOT/config" &&
        ! -L "$PRODUCTION_ROOT/config" ]] ||
        { log_error "Run ./manage.sh init for the first installation."; return 1; }
    if [[ -L "$lock" || ( -e "$lock" && ( ! -f "$lock" || ! -O "$lock" ) ) ]]; then
        log_error "Expected an owned dashboard upgrade lock at $lock."
        return 1
    fi
    mask="$(umask)"
    umask 077
    exec 9>>"$lock"
    umask "$mask"
    /usr/bin/lockf -s -t 0 9 ||
        { log_error "Another dashboard upgrade or recovery is in progress."; return 1; }
}

recover_managed_release() (
    local transaction="$PRODUCTION_ROOT/config/.dashboard-upgrade"
    [[ "$ROOT" != "$PRODUCTION_ROOT" ]] ||
        { log_error "Recover from the source checkout."; return 1; }
    lock_managed_release || return 1
    [[ -d "$transaction" && -O "$transaction" &&
        ! -L "$transaction" && -f "$transaction/ready" ]] ||
        { log_error "No pending dashboard recovery."; return 1; }
    trap 'exit 1' HUP INT TERM
    if ! restore_managed_release "$transaction"; then report_recovery "$transaction"; return 1; fi
    rm -r -- "$transaction"
)

stage_release() (
    local dry_run="${1:-}" managed="${2:-false}"
    local revision source_cfg target_cfg protected keep_supervisor=false
    archive=""
    local fresh=false parent target="$PRODUCTION_ROOT" tool
    [[ -z "$dry_run" || "$dry_run" == -d || "$dry_run" == --dry-run ]] ||
        { usage >&2; return 2; }
    if [[ "$ROOT" == "$PRODUCTION_ROOT" ]] ||
        [[ -f "$ROOT/config/env" && "$(<"$ROOT/config/env")" == production ]]; then
        log_error "Stage from the source checkout."
        return 1
    fi
    if [[ ! -e "$ROOT/.git" ]]; then
        log_error 'Use an Abacat Git checkout for managed installation or deployment.'
        printf 'From a ZIP, run node bin/abacat.js start to open the local dashboard.\n' >&2
        return 1
    fi
    for tool in git tar rsync; do
        command -v "$tool" >/dev/null || { log_error "Install $tool to stage the dashboard."; return 1; }
    done
    [[ -f "$ROOT/.rsync-exclude" && "$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null)" == "$ROOT" ]] || {
        log_error 'Use the root of the Abacat Git checkout with its .rsync-exclude file.'
        return 1
    }
    if [[ ! -e "$PRODUCTION_ROOT" && ! -L "$PRODUCTION_ROOT" ]]; then
        fresh=true
        parent="$(dirname "$PRODUCTION_ROOT")"
        while [[ ! -e "$parent" && ! -L "$parent" ]]; do parent="$(dirname "$parent")"; done
        if [[ ! -d "$parent" || ! -w "$parent" || "$(cd "$parent" && pwd -P)" != "$parent" ]]; then
            log_error "Expected a writable directory without symbolic links at $parent."
            return 1
        fi
    elif ! owned_instance_dir; then
        log_error "Create and own the stage directory at $PRODUCTION_ROOT."
        return 1
    fi
    check_runtime >/dev/null
    for protected in config logs; do
        if [[ -L "$PRODUCTION_ROOT/$protected" ]] ||
            [[ -e "$PRODUCTION_ROOT/$protected" &&
                ( ! -d "$PRODUCTION_ROOT/$protected" || ! -O "$PRODUCTION_ROOT/$protected" ) ]]; then
            log_error "Expected an owned directory at $PRODUCTION_ROOT/$protected."
            return 1
        fi
    done
    for protected in config/env REVISION; do
        if [[ -L "$PRODUCTION_ROOT/$protected" ]] ||
            [[ -e "$PRODUCTION_ROOT/$protected" &&
                ( ! -f "$PRODUCTION_ROOT/$protected" || ! -O "$PRODUCTION_ROOT/$protected" ) ]]; then
            log_error "Expected a regular, owned file at $PRODUCTION_ROOT/$protected."
            return 1
        fi
    done
    if [[ "$fresh" == false ]] && [[ ! -f "$PRODUCTION_ROOT/config/env" ||
        "$(<"$PRODUCTION_ROOT/config/env")" != production ||
        ! -f "$PRODUCTION_ROOT/REVISION" || ! -f "$PRODUCTION_ROOT/dashboard/manage.sh" ]]; then
        archive="$(find "$PRODUCTION_ROOT" -mindepth 1 -maxdepth 1 \
            ! -name config ! -name data ! -name run ! -name logs -print -quit)"
        if [[ -n "$archive" ]]; then
            log_error "Refusing to refresh an unrecognized stage directory: $PRODUCTION_ROOT"
            return 1
        fi
    fi
    source_cfg="$ROOT/config/instance.env"
    target_cfg="$PRODUCTION_ROOT/config/instance.env"
    if [[ -e "$target_cfg" || -L "$target_cfg" ]]; then
        if [[ -L "$target_cfg" || ! -f "$target_cfg" || ! -O "$target_cfg" ]]; then
            log_error "Expected an owned instance configuration at $target_cfg."
            return 1
        fi
        if [[ "$managed" == false ]] && ! cmp -s "$source_cfg" "$target_cfg"; then
            log_error "The stage and checkout need matching config/instance.env files."
            return 1
        fi
    fi
    revision="$(git -C "$ROOT" rev-parse HEAD)"
    archive="$(mktemp -d)"
    transaction=""
    pending=false
    finish_stage() {
        local result="$?"
        trap '' HUP INT TERM
        if [[ -n "$transaction" ]]; then
            if [[ "$pending" == true && "$result" != 0 ]] && ! restore_managed_release "$transaction"; then
                report_recovery "$transaction"
            else
                rm -r -- "$transaction"
            fi
        fi
        rm -r -- "$archive"
        return "$result"
    }
    trap finish_stage EXIT
    trap 'exit 1' HUP INT TERM
    mkdir "$archive/package"
    git -C "$ROOT" archive "$revision" | tar -xf - -C "$archive/package"
    [[ -x "$archive/package/manage.sh" && -x "$archive/package/dashboard/manage.sh" &&
       -f "$archive/package/dashboard/deploy/job.plist.template" &&
       -x "$archive/package/scripts/usage.sh" && -f "$archive/package/bin/abacat.js" &&
       -f "$archive/package/dashboard/cli.js" && -f "$archive/package/.rsync-exclude" ]] ||
        { log_error "Committed release $revision is missing dashboard files."; return 1; }
    "$archive/package/scripts/usage.sh" ui init --help >/dev/null
    node --disable-warning=ExperimentalWarning -e 'require(process.argv[1]).prepareDashboard()' \
        "$archive/package/dashboard/server.js" ||
        { log_error "The dashboard package is incomplete. Check the committed files."; return 1; }

    local options=(-a --delay-updates --exclude-from="$archive/package/.rsync-exclude" --exclude=/REVISION)
    # Older installs ship the tunnel launcher and two fixed plists as a unit.
    # Replacing their supervisor without adopting the tunnel would stop it.
    if [[ -z "$TUNNEL_NAME" && -f "$PRODUCTION_ROOT/dashboard/deploy/$LABEL-tunnel.plist" ]]; then
        if ! ui_user_expected "$LABEL" "$(ui_user_plist "$LABEL")" ||
            ! ui_user_expected "$LABEL-tunnel" "$(ui_user_plist "$LABEL-tunnel")"; then
            log_error "The installed dashboard and tunnel must match the configured label and directory."
            return 1
        fi
        keep_supervisor=true
        options+=(--exclude=/dashboard/manage.sh --exclude=/dashboard/deploy/)
        printf 'Keeping the installed dashboard supervisor and tunnel.\n'
    fi
    if [[ "$managed" == true ]]; then
        local previous state prior="$archive/prior" next="$archive/next" plan="$archive/plan"
        [[ "$fresh" == false && -f "$PRODUCTION_ROOT/REVISION" ]] ||
            { log_error "Run ./manage.sh init for the first installation."; return 1; }
        if [[ -z "$dry_run" ]]; then
            lock_managed_release
            plan="$PRODUCTION_ROOT/config/.dashboard-upgrade"
            if [[ -e "$plan" || -L "$plan" ]]; then
                [[ -d "$plan" && -O "$plan" && ! -L "$plan" ]] ||
                    { log_error "Expected an owned dashboard recovery directory at $plan."; return 1; }
                if [[ -f "$plan/ready" ]]; then
                    report_recovery "$plan"
                    return 1
                fi
                # Code writes only begin after the complete snapshot is marked ready.
                if [[ -f "$plan/preparing" && ! -L "$plan/preparing" ]]; then rm -r -- "$plan"
                else rmdir -- "$plan"; fi
            fi
            (umask 077; mkdir "$plan")
            transaction="$plan"
            touch "$transaction/preparing"
            mkdir "$transaction/code"
            state="$(with_installed_manager managed_release_state)" ||
                { log_error "The installed dashboard must be healthy or intentionally stopped."; return 1; }
        fi
        previous="$(<"$PRODUCTION_ROOT/REVISION")"
        [[ "$previous" =~ ^[a-f0-9]{40}$ ]] &&
            git -C "$ROOT" cat-file -e "$previous^{commit}" 2>/dev/null ||
            { log_error "Fetch the installed revision into this checkout before upgrading."; return 1; }
        mkdir "$archive/previous" "$prior" "$next"
        if [[ -n "$dry_run" ]]; then mkdir "$plan"; fi
        git -C "$ROOT" archive "$previous" | tar -xf - -C "$archive/previous"
        if [[ -f "$archive/previous/.rsync-exclude" ]]; then
            options+=(--exclude-from="$archive/previous/.rsync-exclude")
        fi
        rsync "${options[@]}" "$archive/previous/" "$prior/"
        rsync "${options[@]}" "$archive/package/" "$next/"
        node "$DEPLOY_DIR/managed-release.js" plan "$PRODUCTION_ROOT" "$prior" "$next" "$plan"
        local transfer=(-a -0 --checksum --no-implied-dirs --delay-updates
            --files-from="$plan/incoming" --exclude-from="$archive/package/.rsync-exclude")
        if [[ -n "$dry_run" ]]; then
            printf 'Dashboard release: %s -> %s\n' "$revision" "$PRODUCTION_ROOT"
            rsync "${transfer[@]}" --dry-run --itemize-changes "$next/" "$PRODUCTION_ROOT/"
            node "$DEPLOY_DIR/managed-release.js" remove "$PRODUCTION_ROOT" "$plan/removed.json" preview
            return
        fi
        cp "$archive/package/.rsync-exclude" "$transaction/.rsync-exclude"
        rsync -a -0 --no-implied-dirs --files-from="$transaction/files" \
            --exclude-from="$transaction/.rsync-exclude" "$PRODUCTION_ROOT/" "$transaction/code/"
        printf '%s\n' "$previous" > "$transaction/revision"
        printf '%s\n' "$state" > "$transaction/state"
        [[ "$(<"$PRODUCTION_ROOT/REVISION")" == "$previous" ]] ||
            { log_error "The installed revision changed during upgrade preparation."; return 1; }
        touch "$transaction/ready"
        pending=true
        rsync "${transfer[@]}" "$next/" "$PRODUCTION_ROOT/"
        node "$DEPLOY_DIR/managed-release.js" remove "$PRODUCTION_ROOT" "$transaction/removed.json"
        stamp_revision "$revision"
        "$PRODUCTION_ROOT/manage.sh" check-release
        if [[ "$state" == running ]]; then with_installed_manager reload_managed_dashboard; fi
        pending=false
        printf '[OK] Dashboard release %s installed (%s).\n' "$revision" "$state"
        return
    fi
    options+=(--delete-after)
    if [[ -n "$dry_run" ]]; then
        printf 'Dashboard release: %s -> %s\n' "$revision" "$PRODUCTION_ROOT"
        if [[ "$fresh" == true ]]; then target="$archive/empty"; mkdir "$target"; fi
        rsync "${options[@]}" --dry-run --itemize-changes "$archive/package/" "$target/"
    else
        if [[ "$fresh" == true ]]; then
            mkdir -p "$(dirname "$PRODUCTION_ROOT")"
            mkdir "$PRODUCTION_ROOT"
            owned_instance_dir || { log_error "Unsafe stage directory: $PRODUCTION_ROOT"; return 1; }
        fi
        rsync "${options[@]}" "$archive/package/" "$PRODUCTION_ROOT/"
        (umask 077; mkdir -p "$PRODUCTION_ROOT/config" "$PRODUCTION_ROOT/logs")
        chmod 700 "$PRODUCTION_ROOT/logs"
        if [[ "$keep_supervisor" == false && -f "$source_cfg" && ! -e "$target_cfg" ]]; then
            (umask 077; set -o noclobber; cat "$source_cfg" > "$target_cfg")
        fi
        local revision_tmp env_tmp
        revision_tmp="$(mktemp "$PRODUCTION_ROOT/.REVISION.XXXXXX")"
        env_tmp="$(mktemp "$PRODUCTION_ROOT/config/.env.XXXXXX")"
        printf '%s\n' "$revision" > "$revision_tmp"
        printf 'production\n' > "$env_tmp"
        mv -f "$revision_tmp" "$PRODUCTION_ROOT/REVISION"
        mv -f "$env_tmp" "$PRODUCTION_ROOT/config/env"
        "$PRODUCTION_ROOT/manage.sh" check-release
        printf '[OK] Staged dashboard release %s in %s.\n' "$revision" "$PRODUCTION_ROOT"
    fi
)

cmd_deploy_local() {
    if [[ "${1:-}" == --recover ]]; then recover_managed_release
    else stage_release "${1:-}" true; fi
}

# >>> manage-sh recovery core v1 >>>
# Source: manage-sh skill assets/recovery/core.sh (bash 3.2+). Paste verbatim into
# manage.sh together with exactly one backend block (systemd / launchd /
# podman / none); refresh by re-pasting, do not edit in place.
#
# Run intent (start / stop) and exit recovery (recovery enable / disable)
# are independent. manage.sh sets RECOVERY_BACKEND=systemd|launchd|podman|none
# (choose at runtime when one repo deploys to several managers; paste each
# backend block it needs). Backend <b> defines:
#   rc_<b>_read           fill R_* from the real manager (never guess)
#   rc_<b>_write on|off   persist the policy, apply it when the manager can
# and sets R_MANAGER, R_SUPPORTED, R_ONLINE, R_TARGET, R_COMPONENTS
# ("name|configured|effective|policy"), R_ERROR, R_NOTE.
# Optional hook: recovery_managed returns non-zero when this checkout is not
# the hosted instance (Test checkout, nohup); recovery is then unsupported.
R_MANAGER=""; R_TARGET=""; R_SUPPORTED=false; R_ONLINE=false
R_ERROR=""; R_NOTE=""; R_COMPONENTS=()

rc_reset() {
  R_MANAGER=""; R_TARGET=""; R_SUPPORTED=false; R_ONLINE=false
  R_ERROR=""; R_NOTE=""; R_COMPONENTS=()
}
rc_read() {
  rc_reset
  if declare -F recovery_managed >/dev/null && ! recovery_managed; then
    R_MANAGER=none
    R_NOTE="this checkout is not hosted by a service manager"
    return 0
  fi
  if ! declare -F "rc_${RECOVERY_BACKEND:-}_read" >/dev/null; then
    R_ERROR="recovery backend '${RECOVERY_BACKEND:-}' is not pasted"; return 0
  fi
  "rc_${RECOVERY_BACKEND}_read"
}
rc_json_str() {
  local s="${1-}"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/\\n}"
  s="${s//$'\t'/\\t}"; s="${s//$'\r'/}"
  printf '"%s"' "$s"
}
rc_json_opt() { if [[ -n "${1-}" ]]; then rc_json_str "$1"; else printf 'null'; fi; }

# Aggregate the components: configured / effective are on, off, mixed or "".
# Components whose configured policies disagree (a half-on mix made by hand)
# report state=error with rc_error_text; recovery enable|disable still writes
# and heals them because R_ERROR stays empty.
rc_aggregate() {
  local entry name conf eff pol c="" e="" first=true
  for entry in ${R_COMPONENTS[@]+"${R_COMPONENTS[@]}"}; do
    IFS='|' read -r name conf eff pol <<<"$entry"
    if [[ "$first" == true ]]; then c="$conf"; e="$eff"; first=false; continue; fi
    [[ "$conf" == "$c" ]] || c=mixed
    [[ "$eff" == "$e" ]] || e=mixed
  done
  RC_CONFIGURED="$c"; RC_EFFECTIVE="$e"
}

# state: on | off | pending | unsupported | error
rc_state() {
  rc_aggregate
  if [[ -n "$R_ERROR" ]]; then echo error
  elif [[ "$R_SUPPORTED" != true ]]; then echo unsupported
  elif [[ -z "$RC_CONFIGURED" || "$RC_CONFIGURED" == mixed ]]; then echo error
  elif [[ -n "$RC_EFFECTIVE" && "$RC_EFFECTIVE" != "$RC_CONFIGURED" ]]; then echo pending
  else echo "$RC_CONFIGURED"
  fi
}

# Reason shown with state=error.
rc_error_text() {
  rc_aggregate
  if [[ -n "$R_ERROR" ]]; then printf '%s' "$R_ERROR"
  elif [[ "$RC_CONFIGURED" == mixed ]]; then
    printf 'components disagree; run recovery enable or disable'
  elif [[ -z "$RC_CONFIGURED" && "$R_SUPPORTED" == true ]]; then
    printf 'policy unreadable'
  fi
}

rc_recovery_json() {
  local state entry name conf eff pol sep=""
  state="$(rc_state)"
  rc_aggregate
  printf '{"state":%s,"configured":%s,"effective":%s,' \
    "$(rc_json_str "$state")" "$(rc_json_opt "$RC_CONFIGURED")" "$(rc_json_opt "$RC_EFFECTIVE")"
  printf '"manager":%s,"target":%s,"supported":%s,"online":%s,' \
    "$(rc_json_opt "$R_MANAGER")" "$(rc_json_opt "$R_TARGET")" "$R_SUPPORTED" "$R_ONLINE"
  printf '"apply":%s,"components":[' "$(rc_json_str "$([[ "$R_ONLINE" == true ]] && echo immediate || echo restart)")"
  for entry in ${R_COMPONENTS[@]+"${R_COMPONENTS[@]}"}; do
    IFS='|' read -r name conf eff pol <<<"$entry"
    printf '%s{"name":%s,"configured":%s,"effective":%s,"policy":%s}' "$sep" \
      "$(rc_json_str "$name")" "$(rc_json_opt "$conf")" "$(rc_json_opt "$eff")" "$(rc_json_opt "$pol")"
    sep=","
  done
  printf '],"note":%s,"error":%s}' "$(rc_json_opt "$R_NOTE")" "$(rc_json_opt "$([[ "$state" == error ]] && rc_error_text)")"
}

# One human line for status: "Recovery: on" / "Recovery: pending (off after restart)".
rc_recovery_line() {
  local state; state="$(rc_state)"; rc_aggregate
  case "$state" in
    pending) printf 'Recovery: pending (%s after restart)\n' "$RC_CONFIGURED" ;;
    error) printf 'Recovery: error (%s)\n' "$(rc_error_text)" ;;
    unsupported) printf 'Recovery: unsupported (%s)\n' "${R_NOTE:-no exit-recovery manager}" ;;
    *) printf 'Recovery: %s (%s)\n' "$state" "$R_MANAGER" ;;
  esac
}

# Full machine status for the ledger. Args: lifecycle health url exit_code.
# lifecycle text values map to tokens: running, stopped (manual stop),
# down, not-installed.
rc_status_json() {
  local lifecycle="$1" health="$2" url="$3" code="$4" token
  case "$lifecycle" in
    running*) token=running ;;
    "stopped (intentional)"|stopped) token=stopped ;;
    down*) token=down ;;
    *) token=not-installed ;;
  esac
  rc_read
  printf '{"schema":"manage-sh.status/1","service":%s,"root":%s,"host":%s,' \
    "$(rc_json_str "$SERVICE")" "$(rc_json_str "${ROOT:-${SCRIPT_DIR:-$PWD}}")" "$(rc_json_str "$(hostname -s 2>/dev/null || hostname)")"
  printf '"lifecycle":%s,"health":%s,"url":%s,"exit":%s,"recovery":' \
    "$(rc_json_str "$token")" "$(rc_json_opt "$health")" "$(rc_json_opt "$url")" "$code"
  rc_recovery_json
  printf '}\n'
}

recovery_usage() {
  cat <<'EOF'
Usage: ./manage.sh recovery [status|enable|disable] [--json]

Show or change exit recovery for the registered business components of this
instance. Run state is untouched: a running service keeps running and a
manually stopped one stays stopped until the next explicit start.

  status    Show the policy read back from the manager (default).
  enable    Restart the components after an abnormal exit.
  disable   Leave the components down after an abnormal exit.
  --json    Print the manage-sh.recovery/1 document.

Exit codes: 0 done (state on, off or pending), 1 failure, 2 usage,
3 unsupported by this instance.
EOF
}

cmd_recovery() {
  local action=status json=false arg want=""
  for arg in "$@"; do
    case "$arg" in
      --json) json=true ;;
      -h|--help) recovery_usage; return 0 ;;
      status|enable|disable) action="$arg" ;;
      *) recovery_usage >&2; return 2 ;;
    esac
  done
  rc_read
  if [[ "$action" != status ]]; then
    want=on; [[ "$action" == disable ]] && want=off
    if [[ -z "$R_ERROR" && "$R_SUPPORTED" == true ]]; then
      local werr=""
      "rc_${RECOVERY_BACKEND}_write" "$want" || werr="${R_ERROR:-failed to write the recovery policy}"
      rc_read
      [[ -z "$werr" || -n "$R_ERROR" ]] || R_ERROR="$werr"
    fi
  fi
  local state; state="$(rc_state)"
  if [[ "$json" == true ]]; then
    printf '{"schema":"manage-sh.recovery/1","service":%s,"action":%s,"recovery":' \
      "$(rc_json_str "$SERVICE")" "$(rc_json_str "$action")"
    rc_recovery_json; printf '}\n'
  else
    rc_recovery_line
    local entry name conf eff pol
    for entry in ${R_COMPONENTS[@]+"${R_COMPONENTS[@]}"}; do
      IFS='|' read -r name conf eff pol <<<"$entry"
      printf '  %s: configured=%s effective=%s %s\n' "$name" "${conf:-?}" "${eff:-n/a}" "$pol"
    done
    [[ -z "$R_NOTE" ]] || printf '  note: %s\n' "$R_NOTE"
  fi
  case "$state" in
    error) return 1 ;;
    unsupported) return 3 ;;
  esac
  rc_aggregate
  [[ -z "$want" || "$RC_CONFIGURED" == "$want" ]] || return 1
  return 0
}
# <<< manage-sh recovery core v1 <<<
# >>> manage-sh recovery launchd v1 >>>
# Source: manage-sh skill assets/recovery/launchd.sh. Requires the core block
# and svc-ctl v3 (recovery-status / recovery-on / recovery-off).
# manage.sh sets before this block (with RECOVERY_BACKEND=launchd):
#   RECOVERY_LABELS=(org.aiusage.dashboard)   business daemons only (no tunnels, timers)
#   SVC_CTL=/usr/local/bin/svc-ctl
# Policy = KeepAlive in /Library/LaunchDaemons/<label>.plist. A loaded job
# keeps the policy it was loaded with, so a change made while it runs is
# pending until the next restart (reload) or start; status reports it.
rc_svc_ctl() { sudo -n "$SVC_CTL" "$@"; }

rc_launchd_read() {
  R_MANAGER=launchd; R_ONLINE=false; R_TARGET="${RECOVERY_LABELS[*]}"
  local label out conf eff loaded lit
  for label in "${RECOVERY_LABELS[@]}"; do
    if [[ ! -f "/Library/LaunchDaemons/$label.plist" ]]; then
      R_NOTE="$label is not installed as a system LaunchDaemon"; return 0
    fi
    if ! out="$(rc_svc_ctl recovery-status "$label" 2>&1)"; then
      R_ERROR="svc-ctl v3 unavailable: ${out//$'\n'/ }"; return 0
    fi
    conf="$(sed -n 's/^configured=//p' <<<"$out")"
    lit="$(sed -n 's/^literal=//p' <<<"$out")"
    loaded="$(sed -n 's/^loaded=//p' <<<"$out")"
    eff="$(sed -n 's/^effective=//p' <<<"$out")"
    [[ -n "$conf" ]] || { R_ERROR="svc-ctl returned no policy for $label"; return 0; }
    [[ "$loaded" == true ]] || eff=""
    R_COMPONENTS+=("$label|$conf|$eff|KeepAlive=$lit")
  done
  R_SUPPORTED=true
}

rc_launchd_write() {
  local label verb=recovery-on
  [[ "$1" == off ]] && verb=recovery-off
  for label in "${RECOVERY_LABELS[@]}"; do
    rc_svc_ctl "$verb" "$label" >/dev/null 2>&1 || { R_ERROR="svc-ctl $verb $label failed"; return 1; }
  done
}

# Job state as launchd sees it. A loaded job whose process exited is not
# running: with KeepAlive off launchd leaves it loaded and idle.
rc_launchd_loaded() { /bin/launchctl print "system/$1" &>/dev/null; }
rc_launchd_pid() {
  /bin/launchctl print "system/$1" 2>/dev/null | awk '/^\tpid = /{print $3; exit}'
}
# 0 when every label is loaded with a live process (manage.sh status uses it
# for lifecycle=running; loaded without a process is lifecycle=down).
rc_launchd_running() {
  local label
  for label in "${RECOVERY_LABELS[@]}"; do
    [[ -n "$(rc_launchd_pid "$label")" ]] || return 1
  done
}

# Start helper for manage.sh start on the hosted instance (idempotent):
# load a job that manual stop unloaded, kickstart a loaded job whose process
# exited, leave a running job alone.
rc_launchd_start() {
  local label
  for label in "${RECOVERY_LABELS[@]}"; do
    if ! rc_launchd_loaded "$label"; then
      rc_svc_ctl enable "$label" >/dev/null 2>&1 || return 1
    elif [[ -z "$(rc_launchd_pid "$label")" ]]; then
      rc_svc_ctl kickstart "$label" >/dev/null 2>&1 || return 1
    fi
  done
}

# Restart helper for manage.sh restart: load an unloaded job, reload when
# the policy is pending, otherwise kickstart -k. Works with exit recovery
# on or off and when the process has already exited.
rc_launchd_restart() {
  local label state
  rc_read; state="$(rc_state)"
  for label in "${RECOVERY_LABELS[@]}"; do
    if ! rc_launchd_loaded "$label"; then
      rc_svc_ctl enable "$label" >/dev/null 2>&1 || return 1
    elif [[ "$state" == pending ]]; then
      rc_svc_ctl disable "$label" >/dev/null 2>&1 || return 1
      rc_svc_ctl enable "$label" >/dev/null 2>&1 || return 1
    else
      rc_svc_ctl kickstart "$label" >/dev/null 2>&1 || return 1
    fi
  done
}
# <<< manage-sh recovery launchd v1 <<<

source "$DEPLOY_DIR/user-jobs.sh"
source "$DEPLOY_DIR/user-tunnel.sh"

select_supervisor() {
    if is_prod_instance && [[ -e "$PLIST" || -L "$PLIST" ]] && ! system_managed; then
        log_error 'The system job label belongs to another instance.'
        return 1
    fi
    if is_prod_instance && ! system_managed && ui_user_installed; then
        RECOVERY_BACKEND=user_launchd
    fi
}

select_supervisor

case "${1:-}" in
    recovery) shift; cmd_recovery "$@"; exit ;;
esac

case "$#:${1:-}:${2:-}" in
    1:stage:|2:stage:*) stage_release "${2:-}" ;;
    1:deploy:|2:deploy:*)
        source "$DEPLOY_DIR/remote.sh"
        cmd_deploy "${2:-}"
        ;;
    1:deploy-ui:|2:deploy-ui:*)
        source "$DEPLOY_DIR/remote.sh"
        cmd_deploy_ui "${2:-}"
        ;;
    1:deploy-local:|2:deploy-local:*) cmd_deploy_local "${2:-}" ;;
    1:init:|2:init:--password-stdin) shift; cmd_init "$@" ;;
    1:check-release:) cmd_check_release ;;
    1:install-daemon:|2:install-daemon:--rollback)
        source "$DEPLOY_DIR/system-jobs.sh"
        cmd_install_daemon "${2:-}"
        ;;
    1:changepw:|2:changepw:--stdin)
        require_production
        shift
        exec "$ROOT/scripts/usage.sh" ui changepw --data-dir "$DATA_DIR" "$@"
        ;;
    1:start:) cmd_start ;;
    1:stop:) cmd_stop ;;
    1:restart:) cmd_restart ;;
    1:status:|2:status:--json) cmd_status "${2:-}" ;;
    1:logs:)
        require_production
        exec tail -n 50 "$ROOT/logs/dashboard.stdout.log" "$ROOT/logs/dashboard.stderr.log"
        ;;
    *) usage >&2; exit 2 ;;
esac
