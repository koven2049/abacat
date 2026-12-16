# Sourced only when an operator requests a migration plan. Generating a plan
# never stops a job, runs an installation, or changes the launchd domains.
prepare_system_job() {
    local job="$1" kind="$2" keepalive="$3" candidate
    local file="$ROOT/config/$job.plist" target="/Library/LaunchDaemons/$job.plist"
    if [[ -e "$target" || -L "$target" ]] || rc_launchd_loaded "$job"; then
        log_error "Refusing to replace a system job: $job"
        return 1
    fi
    if [[ -e "$file" || -L "$file" ]]; then
        ui_user_expected "$job" "$file" || { log_error "Unexpected plist at $file."; return 1; }
    fi
    candidate="$(mktemp "$ROOT/config/.daemon.XXXXXX")"
    if ! render_job "$kind" system "$keepalive" > "$candidate" ||
        ! /usr/bin/plutil -lint "$candidate" >/dev/null; then
        rm -f "$candidate"
        return 1
    fi
    mv -f "$candidate" "$file"
}

cmd_install_daemon() {
    require_production
    local job target keepalive mode="${1:-install}"
    local jobs=("$LABEL" "$LABEL-logs")
    if [[ -n "$TUNNEL_NAME" ]]; then jobs+=("$LABEL-tunnel"); fi
    [[ "$(uname -s)" == Darwin && "$(id -u)" != 0 && -x "$SVC_CTL" ]] ||
        { log_error 'Use the service owner on macOS with svc-ctl installed.'; return 1; }
    ui_user_installed && /bin/launchctl print "$(ui_user_domain)" >/dev/null ||
        { log_error 'Keep the original GUI jobs and login session available for rollback.'; return 1; }
    for job in "${jobs[@]}"; do
        if [[ "$mode" == --rollback ]]; then
            target="/Library/LaunchDaemons/$job.plist"
            if [[ ! -e "$target" && ! -L "$target" ]] && ! rc_launchd_loaded "$job"; then continue; fi
            system_job_matches "$job" || { log_error "Unexpected system job: $job"; return 1; }
        elif ! rc_svc_ctl status "$job" >/dev/null 2>&1; then
            log_error "svc-ctl must allow $job before migration."
            return 1
        fi
    done
    if [[ "$mode" != --rollback ]]; then
        ui_user_running && check_health || { log_error 'Start and verify the user jobs first.'; return 1; }
        keepalive="$(ui_user_keepalive)"
        prepare_system_job "$LABEL" dashboard "$keepalive"
        prepare_system_job "$LABEL-logs" rotation false
        if [[ -n "$TUNNEL_NAME" ]]; then prepare_system_job "$LABEL-tunnel" tunnel true; fi
    fi

    printf 'set -euo pipefail\ncd %q\n' "$ROOT"
    printf 'jobs=('; printf ' %q' "${jobs[@]}"; printf ' )\n'
    cat <<'PLAN'
sudo -v
remove_system_jobs() {
    local job file deadline failed=0
    for job in "$@"; do
        file="/Library/LaunchDaemons/$job.plist"
        [[ -e "$file" || -L "$file" ]] || continue
        if /bin/launchctl print "system/$job" >/dev/null 2>&1; then
            sudo /bin/launchctl bootout "system/$job" || { failed=1; continue; }
            deadline=$((SECONDS + 30))
            while /bin/launchctl print "system/$job" >/dev/null 2>&1; do
                if (( SECONDS >= deadline )); then
                    echo "Timed out unloading system/$job. Preserving its plist." >&2
                    failed=1
                    continue 2
                fi
                sleep 0.25
            done
        fi
        sudo /bin/rm -f -- "$file" || failed=1
    done
    [[ "$failed" == 0 ]] && ./manage.sh start && ./manage.sh status
}
PLAN
    if [[ "$mode" == --rollback ]]; then
        echo 'remove_system_jobs "${jobs[@]}"'
        return
    fi
    cat <<'PLAN'
for job in "${jobs[@]}"; do
    file="/Library/LaunchDaemons/$job.plist"
    [[ ! -e "$file" && ! -L "$file" ]]
    /usr/bin/plutil -lint "config/$job.plist"
done
installed=()
rollback() {
    trap - EXIT
    echo 'Migration failed. Restoring the user jobs.' >&2
    remove_system_jobs ${installed[@]+"${installed[@]}"}
}
trap rollback EXIT
./manage.sh stop
for job in "${jobs[@]}"; do
    file="/Library/LaunchDaemons/$job.plist"
    sudo /usr/bin/install -o root -g wheel -m 0644 "config/$job.plist" "$file"
    installed+=("$job")
    sudo /bin/launchctl bootstrap system "$file"
done
./manage.sh start
./manage.sh status
trap - EXIT
PLAN
}
