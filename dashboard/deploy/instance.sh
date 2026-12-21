# Sourced by dashboard lifecycle commands after ROOT and log_error are set.
source "$ROOT/bin/node-path.sh"

load_instance() {
    local file="$ROOT/config/instance.env" line key value
    # A per-checkout file explicitly selects a separate instance.
    if [[ ! -e "$file" && ! -L "$file" ]]; then
        file="$HOME/.ai/aiusage/instance.env"
    fi
    PRODUCTION_ROOT="$HOME/.local/share/aiusage-dashboard"
    LABEL=org.aiusage.dashboard
    DATA_DIR="$HOME/.ai/aiusage/ui"
    PORT=8400
    PUBLIC_URL=
    TUNNEL_NAME=
    TUNNEL_MODE=managed
    TUNNEL_METRICS_PORT=18471
    ACCESS_CONFIGURED=false
    TRUSTED_PROXY=false
    EXTERNAL_API=false
    ALLOW_ANONYMOUS=false
    AUTO_REFRESH_SECONDS=0
    SVC_CTL=/usr/local/bin/svc-ctl

    if [[ -e "$file" || -L "$file" ]]; then
        [[ -f "$file" && ! -L "$file" && -O "$file" && ! -L "$ROOT/config" ]] || {
            log_error "Expected a current-user-owned instance configuration at $file."
            return 1
        }
        while IFS= read -r line || [[ -n "$line" ]]; do
            case "$line" in
                ''|\#*) continue ;;
                *=*) key="${line%%=*}"; value="${line#*=}" ;;
                *) log_error "Invalid instance setting in $file."; return 1 ;;
            esac
            if [[ "$value" == *[[:cntrl:]]* ]]; then
                log_error "Unexpected control character for $key in $file."
                return 1
            fi
            case "$key" in
                AIUSAGE_DASHBOARD_ROOT) PRODUCTION_ROOT="${value:-$PRODUCTION_ROOT}" ;;
                AIUSAGE_DASHBOARD_LABEL) LABEL="${value:-$LABEL}" ;;
                AIUSAGE_DASHBOARD_DATA_DIR) DATA_DIR="${value:-$DATA_DIR}" ;;
                AIUSAGE_DASHBOARD_PORT) PORT="${value:-$PORT}" ;;
                AIUSAGE_DASHBOARD_ORIGIN) PUBLIC_URL="$value" ;;
                AIUSAGE_DASHBOARD_TRUSTED_PROXY) TRUSTED_PROXY="${value:-$TRUSTED_PROXY}" ;;
                AIUSAGE_DASHBOARD_EXTERNAL_API) EXTERNAL_API="${value:-$EXTERNAL_API}" ;;
                AIUSAGE_DASHBOARD_ALLOW_ANONYMOUS) ALLOW_ANONYMOUS="${value:-false}" ;;
                AIUSAGE_DASHBOARD_AUTO_REFRESH_SECONDS) AUTO_REFRESH_SECONDS="${value:-$AUTO_REFRESH_SECONDS}" ;;
                AIUSAGE_TUNNEL_MODE) TUNNEL_MODE="${value:-$TUNNEL_MODE}" ;;
                AIUSAGE_TUNNEL_NAME) TUNNEL_NAME="$value" ;;
                AIUSAGE_TUNNEL_METRICS_PORT) TUNNEL_METRICS_PORT="${value:-$TUNNEL_METRICS_PORT}" ;;
                AIUSAGE_CLOUDFLARE_ACCESS_CONFIGURED) ACCESS_CONFIGURED="${value:-$ACCESS_CONFIGURED}" ;;
                AIUSAGE_SVC_CTL) SVC_CTL="${value:-$SVC_CTL}" ;;
                *) log_error "Unknown instance setting $key in $file."; return 1 ;;
            esac
        done < "$file"
    fi

    for value in "$PRODUCTION_ROOT" "$DATA_DIR" "$SVC_CTL"; do
        if [[ "$value" != /* || "$value" == / || "$value" == */ || "$value" == *//* ||
            "$value" == *'/../'* || "$value" == *'/./'* || "$value" == */.. || "$value" == */. ]]; then
            log_error "Set a normalized absolute path in $file: $value"
            return 1
        fi
    done
    if [[ ! "$LABEL" =~ ^[[:alnum:]][[:alnum:]._-]*$ ]]; then
        log_error "Invalid AIUSAGE_DASHBOARD_LABEL in $file."
        return 1
    fi
    for value in "$PORT" "$TUNNEL_METRICS_PORT"; do
        if [[ ! "$value" =~ ^[1-9][0-9]{0,4}$ ]] || (( value > 65535 )); then
            log_error "Invalid dashboard or tunnel metrics port in $file."
            return 1
        fi
    done
    for value in "$ACCESS_CONFIGURED" "$TRUSTED_PROXY" "$EXTERNAL_API" "$ALLOW_ANONYMOUS"; do
        if [[ "$value" != true && "$value" != false ]]; then
            log_error "Expected true or false for instance switches in $file."
            return 1
        fi
    done
    if [[ ! "$AUTO_REFRESH_SECONDS" =~ ^(0|[1-9][0-9]{0,4})$ ]] ||
        (( AUTO_REFRESH_SECONDS != 0 && (AUTO_REFRESH_SECONDS < 5 || AUTO_REFRESH_SECONDS > 86400) )); then
        log_error "Set AIUSAGE_DASHBOARD_AUTO_REFRESH_SECONDS to 0 or 5–86400 in $file."
        return 1
    fi

    if [[ "$TUNNEL_MODE" != managed && "$TUNNEL_MODE" != existing ]] ||
        [[ "$TUNNEL_MODE" == existing && -z "$TUNNEL_NAME" ]]; then
        log_error "Expected managed or existing tunnel mode and a name for an existing tunnel."
        return 1
    fi
    TUNNEL_HOST=
    if [[ -n "$PUBLIC_URL" ]]; then
        if [[ ! "$PUBLIC_URL" =~ ^https://([a-zA-Z0-9][a-zA-Z0-9.-]*)(:[1-9][0-9]{0,4})?$ ]]; then
            log_error "Set AIUSAGE_DASHBOARD_ORIGIN to an HTTPS origin without a path."
            return 1
        fi
        TUNNEL_HOST="${BASH_REMATCH[1]}"
        value="${BASH_REMATCH[2]:-}"
        if [[ -n "$value" ]] && (( ${value#:} > 65535 )); then
            log_error "Invalid port in AIUSAGE_DASHBOARD_ORIGIN."
            return 1
        fi
    fi
    if [[ -n "$TUNNEL_NAME" ]]; then
        if [[ ! "$TUNNEL_NAME" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ||
            -z "$TUNNEL_HOST" || "$PUBLIC_URL" != "https://$TUNNEL_HOST" ||
            "$TUNNEL_METRICS_PORT" == "$PORT" ]]; then
            log_error "A dedicated tunnel requires a name, HTTPS hostname and separate metrics port."
            return 1
        fi
        if [[ "$TUNNEL_MODE" == existing ]]; then
            # Reuse only the existing ingress. Never create a tunnel or publish DNS here.
            local ingress="$PRODUCTION_ROOT/config/own-tunnel.yml"
            if [[ ! -f "$ingress" || -L "$ingress" || ! -O "$ingress" ]] ||
                ! grep -Fxq -- "  - hostname: $TUNNEL_HOST" "$ingress"; then
                log_error 'The existing tunnel must already serve the configured hostname.'
                return 1
            fi
            return 0
        fi
        if [[ "$ACCESS_CONFIGURED" != true ]]; then
            log_error 'Configure Cloudflare Access for the dashboard hostname before enabling its tunnel.'
            return 1
        fi
        TRUSTED_PROXY=true
    fi
}

dashboard_args() {
    args=("$(command -v node)" "$ROOT/bin/abacat.js" ui serve --port "$PORT" --data-dir "$DATA_DIR")
    if [[ -n "$PUBLIC_URL" ]]; then args+=(--origin "$PUBLIC_URL"); fi
    if [[ "$TRUSTED_PROXY" == true ]]; then args+=(--trusted-proxy); fi
    if [[ "$EXTERNAL_API" == true ]]; then args+=(--enable-external-api); fi
    if [[ "$ALLOW_ANONYMOUS" == true ]]; then args+=(--allow-anonymous); fi
    if [[ "$AUTO_REFRESH_SECONDS" != 0 ]]; then args+=(--auto-refresh-seconds "$AUTO_REFRESH_SECONDS"); fi
}

render_job() {
    local kind="$1" scope="$2" keepalive="$3" node_path launch_path username="" label
    local args=()
    node_path="$(command -v node)" || return 1
    if [[ "$node_path" != /* || ! -x "$node_path" ]]; then
        log_error 'Put an executable Node.js installation on PATH before rendering launchd jobs.'
        return 1
    fi
    launch_path="$(dirname "$node_path"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    if [[ "$scope" == system ]]; then username="$(id -un)"; fi
    if [[ "$kind" == dashboard ]]; then
        label="$LABEL"
        if [[ "$scope" == system ]]; then
            args=("$ROOT/dashboard/deploy/run-dashboard.sh")
        else
            dashboard_args
        fi
    elif [[ "$kind" == tunnel ]]; then
        label="$LABEL-tunnel"
        args=("$ROOT/dashboard/deploy/run-user-tunnel.sh")
    else
        label="$LABEL-logs"
        args=("$node_path" "$ROOT/dashboard/deploy/rotate-logs.js" "$ROOT/logs")
    fi
    "$node_path" "$ROOT/dashboard/deploy/render-plist.js" \
        "$ROOT" "$HOME" "$label" "$username" "$launch_path" "$keepalive" "$kind" "${args[@]}"
}
