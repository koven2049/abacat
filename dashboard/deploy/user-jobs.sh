# Sourced by dashboard/manage.sh for the user-owned dashboard and tunnel.
ui_user_tunnel_label() { printf '%s-tunnel\n' "$LABEL"; }
ui_user_logs_label() { printf '%s-logs\n' "$LABEL"; }
ui_user_domain() { printf 'gui/%s\n' "$(id -u)"; }
ui_user_job_dir() { printf '%s/config/user-launchd\n' "$PRODUCTION_ROOT"; }
ui_user_plist() { printf '%s/%s.plist\n' "$(ui_user_job_dir)" "$1"; }
ui_user_link() { printf '%s/Library/LaunchAgents/%s.plist\n' "$HOME" "$1"; }
ui_user_job_labels() {
    printf '%s\n' "$LABEL"
    if [[ -n "$TUNNEL_NAME" ]]; then ui_user_tunnel_label; fi
    ui_user_logs_label
}

ui_user_expected() {
    local label="$1" file="$2"
    [[ -f "$file" && ! -L "$file" && -O "$file" ]] &&
        [[ "$(/usr/bin/plutil -extract Label raw -o - "$file")" == "$label" ]] &&
        [[ "$(/usr/bin/plutil -extract WorkingDirectory raw -o - "$file")" == "$PRODUCTION_ROOT" ]]
}

ui_user_installed() {
    ui_user_expected "$LABEL" "$(ui_user_plist "$LABEL")" &&
        { [[ -z "$TUNNEL_NAME" ]] ||
            ui_user_expected "$(ui_user_tunnel_label)" "$(ui_user_plist "$(ui_user_tunnel_label)")"; }
}

ui_user_keepalive() {
    /usr/bin/plutil -extract KeepAlive raw -expect bool -o - "$(ui_user_plist "$LABEL")"
}

ui_user_install_plist() {
    local label="$1" file candidate keepalive=true
    local kind=tunnel
    if [[ "$label" == "$LABEL" ]]; then kind=dashboard; fi
    if [[ "$label" == "$(ui_user_logs_label)" ]]; then kind=rotation; keepalive=false; fi
    file="$(ui_user_plist "$label")"
    if [[ -e "$file" || -L "$file" ]]; then
        ui_user_expected "$label" "$file" ||
            { log_error "Unexpected LaunchAgent plist at $file."; return 1; }
        if [[ "$label" == "$LABEL" ]]; then
            keepalive="$(ui_user_keepalive)" || return 1
        fi
    fi
    candidate="$(mktemp "$(ui_user_job_dir)/.plist.XXXXXX")" || return 1
    if ! render_job "$kind" user "$keepalive" > "$candidate" ||
        ! /usr/bin/plutil -lint "$candidate" >/dev/null; then
        rm -f "$candidate"
        return 1
    fi
    if cmp -s "$candidate" "$file"; then
        rm -f "$candidate"
    else
        mv -f "$candidate" "$file" || { rm -f "$candidate"; return 1; }
        UI_USER_JOBS_CHANGED=true
    fi
}

ui_user_install() {
    local job_dir label tunnel_plist
    UI_USER_JOBS_CHANGED=false
    job_dir="$(ui_user_job_dir)"
    require_production || return 1
    [[ ! -L "$job_dir" ]] || { log_error "Unexpected symbolic link at $job_dir."; return 1; }
    mkdir -p "$job_dir" || return 1
    [[ -O "$job_dir" ]] || { log_error "The current user must own $job_dir."; return 1; }
    for label in $(ui_user_job_labels); do
        ui_user_install_plist "$label" || return 1
    done
    label="$(ui_user_tunnel_label)"
    tunnel_plist="$(ui_user_plist "$label")"
    if [[ -z "$TUNNEL_NAME" && -f "$tunnel_plist" ]]; then
        ui_user_expected "$label" "$tunnel_plist" &&
            ui_user_deactivate_job "$label" && rm "$tunnel_plist" || return 1
    fi
}

ui_user_print() {
    local label="$1" state job_path
    state="$(/bin/launchctl print "$(ui_user_domain)/$label" 2>/dev/null)" || return 1
    job_path="$(awk -F ' = ' '/^\tpath = / {print $2; exit}' <<<"$state")"
    [[ "$job_path" == "$(ui_user_link "$label")" || "$job_path" == "$(ui_user_plist "$label")" ]] ||
        { log_error "Unexpected launchd job path for $label."; return 2; }
    printf '%s\n' "$state"
}

ui_user_pid() {
    local state
    state="$(ui_user_print "$1")" || return
    awk '/^\tpid = [1-9][0-9]*$/ {print $3; found=1; exit} END {exit !found}' <<<"$state"
}

ui_user_running() {
    local label
    for label in $(ui_user_job_labels); do
        if [[ "$label" == "$(ui_user_logs_label)" ]]; then ui_user_print "$label" >/dev/null || return 1
        else ui_user_pid "$label" >/dev/null || return 1; fi
    done
}

ui_user_disabled() {
    local label found link
    [[ -f "$(ui_user_job_dir)/stopped" ]] || return 1
    for label in $(ui_user_job_labels); do
        link="$(ui_user_link "$label")"
        [[ ! -e "$link" && ! -L "$link" ]] || return 1
        ui_user_print "$label" >/dev/null && found=0 || found=$?
        [[ "$found" == 1 ]] || return 1
    done
}

ui_user_prepare_link() {
    local label="$1" link="$2" plist="$3"
    if [[ -L "$link" && "$(readlink "$link")" == "$plist" ]]; then
        return 0
    fi
    if [[ -e "$link" || -L "$link" ]]; then
        log_error "Unexpected LaunchAgent link at $link for $label."
        return 1
    fi
    ln -s "$plist" "$link"
}

ui_user_loaded_keepalive() {
    awk '/^\tproperties = / && /(^| )keepalive( |$)/ {found=1}
        END {print found ? "true" : "false"}' <<<"$1"
}

ui_user_bootstrap() {
    local domain="$1" label="$2" link="$3" attempt failed
    # A just-unloaded GUI job may take a moment to become loadable again.
    for attempt in 1 2 3 4 5; do
        if failed="$(/bin/launchctl bootstrap "$domain" "$link" 2>&1)" ||
            ui_user_print "$label" >/dev/null; then
            return 0
        fi
        if [[ "$attempt" != 5 ]]; then sleep 1; fi
    done
    log_error "Could not load $label: $failed"
    return 1
}

ui_user_activate() {
    local action="$1" label result domain target link plist link_dir
    domain="$(ui_user_domain)"
    /bin/launchctl print "$domain" >/dev/null 2>&1 ||
        { log_error "The dashboard account needs an active macOS login session ($domain)."; return 1; }
    link_dir="$(dirname "$(ui_user_link "$LABEL")")"
    if [[ -L "$link_dir" || -L "$(dirname "$link_dir")" ]]; then
        log_error "Unexpected symbolic link in $link_dir."
        return 1
    fi
    mkdir -p "$link_dir" && [[ -O "$link_dir" ]] || return 1

    for label in $(ui_user_job_labels); do
        target="$domain/$label"
        link="$(ui_user_link "$label")"
        plist="$(ui_user_plist "$label")"
        ui_user_print "$label" >/dev/null && result=0 || result=$?
        [[ "$result" -ne 2 ]] || return 1
        ui_user_prepare_link "$label" "$link" "$plist" || return 1
        if [[ "$result" != 0 ]]; then
            ui_user_bootstrap "$domain" "$label" "$link" || return 1
        elif [[ "$action" == restart ]] &&
            { [[ "$label" == "$LABEL" ]] ||
                [[ "$label" == "$(ui_user_tunnel_label)" && "${UI_TUNNEL_CHANGED:-false}" == true ]]; }; then
            /bin/launchctl bootout "$target" || return 1
            ui_user_bootstrap "$domain" "$label" "$link" || return 1
        elif [[ "$label" != "$(ui_user_logs_label)" ]] && ! ui_user_pid "$label" >/dev/null; then
            /bin/launchctl kickstart "$target" || return 1
        fi
    done
    rm -f "$(ui_user_job_dir)/stopped"
}

ui_user_start() { require_production && ui_user_installed && ui_user_install && ui_user_activate start; }
ui_user_restart() { require_production && ui_user_installed && ui_user_activate restart; }

ui_user_deactivate_job() {
    local label="$1" link plist result
    link="$(ui_user_link "$label")"
    plist="$(ui_user_plist "$label")"
    ui_user_print "$label" >/dev/null && result=0 || result=$?
    [[ "$result" -ne 2 ]] || return 1
    if [[ -e "$link" || -L "$link" ]]; then
        if [[ ! -L "$link" || "$(readlink "$link")" != "$plist" ]]; then
            log_error "Unexpected LaunchAgent link at $link."
            return 1
        fi
        rm "$link" || return 1
    fi
    if [[ "$result" == 0 ]]; then
        /bin/launchctl bootout "$(ui_user_domain)/$label" || return 1
    fi
}

ui_user_stop() {
    require_production && ui_user_installed || return 1
    if [[ -n "$TUNNEL_NAME" ]]; then
        ui_user_deactivate_job "$(ui_user_tunnel_label)" || return 1
    fi
    ui_user_deactivate_job "$LABEL" || return 1
    ui_user_deactivate_job "$(ui_user_logs_label)" || return 1
    : > "$(ui_user_job_dir)/stopped"
    # bootout returns while launchd can still report a terminating job.
    local deadline=$((SECONDS + 30))
    until ui_user_disabled; do
        if (( SECONDS >= deadline )); then
            log_error "Timed out waiting for the login jobs to unload."
            return 1
        fi
        sleep 0.25
    done
}

rc_user_launchd_read() {
    R_MANAGER=launchd; R_TARGET="$LABEL"; R_SUPPORTED=true; R_ONLINE=false
    local configured effective="" literal state result
    literal="$(ui_user_keepalive)" ||
        { R_ERROR="Missing or invalid KeepAlive for $LABEL"; return 0; }
    configured=off
    [[ "$literal" != true ]] || configured=on
    state="$(ui_user_print "$LABEL")" && result=0 || result=$?
    if [[ "$result" == 2 ]]; then
        R_ERROR="Unexpected launchd job path for $LABEL"
        return 0
    fi
    if [[ "$result" == 0 ]]; then
        effective=off
        if [[ "$(ui_user_loaded_keepalive "$state")" == true ]]; then
            effective=on
        fi
    fi
    R_COMPONENTS+=("$LABEL|$configured|$effective|KeepAlive=$literal")
}

rc_user_launchd_write() (
    local plist candidate keepalive=false
    plist="$(ui_user_plist "$LABEL")"
    candidate="$(mktemp "$(ui_user_job_dir)/.plist.XXXXXX")" || return 1
    trap 'rm -f "$candidate"' EXIT
    [[ "$1" != on ]] || keepalive=true
    cp "$plist" "$candidate" &&
        /usr/bin/plutil -replace KeepAlive -bool "$keepalive" "$candidate" &&
        mv -f "$candidate" "$plist"
)
