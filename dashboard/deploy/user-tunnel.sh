# Sourced by the staged dashboard lifecycle script.
UI_TUNNEL_METRICS="127.0.0.1:$TUNNEL_METRICS_PORT"
UI_TUNNEL_CONFIG="$ROOT/config/own-tunnel.yml"
UI_TUNNEL_ORIGIN_CERT="$HOME/.cloudflared/cert.pem"

ui_tunnel_find_bin() {
    UI_TUNNEL_BIN="$(command -v cloudflared)" || UI_TUNNEL_BIN=/usr/local/bin/cloudflared
    if [[ ! -x "$UI_TUNNEL_BIN" ]]; then
        log_error "cloudflared is required to publish the dashboard."
        return 1
    fi
}

ui_tunnel_lookup() {
    "$UI_TUNNEL_BIN" tunnel --origincert "$UI_TUNNEL_ORIGIN_CERT" \
        list --output json --name "$TUNNEL_NAME" 2>/dev/null |
        node -e '
            try {
                const rows = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
                if (rows === null || (Array.isArray(rows) && rows.length === 0)) process.exit(0);
                if (!Array.isArray(rows) || rows.length !== 1) process.exit(1);
                const {id, name} = rows[0];
                if (name !== process.argv[1] || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) process.exit(1);
                process.stdout.write(id);
            } catch { process.exit(1); }
        ' "$TUNNEL_NAME"
}

ui_tunnel_create() (
    local temp
    umask 077
    temp="$(mktemp -d "${TMPDIR:-/tmp}/aiusage-tunnel.XXXXXX")" || return 1
    clean_tunnel_creation() {
        if [[ -f "$temp/credentials.json" ]]; then rm -- "$temp/credentials.json"; fi
        rmdir -- "$temp" || true
    }
    trap clean_tunnel_creation EXIT
    trap 'exit 1' HUP INT TERM
    "$UI_TUNNEL_BIN" tunnel --origincert "$UI_TUNNEL_ORIGIN_CERT" \
        create --credentials-file "$temp/credentials.json" "$TUNNEL_NAME" >/dev/null 2>&1
)

ui_tunnel_write_config() {
    local temp
    if [[ -L "$UI_TUNNEL_CONFIG" ]] ||
        [[ -e "$UI_TUNNEL_CONFIG" && ( ! -f "$UI_TUNNEL_CONFIG" || ! -O "$UI_TUNNEL_CONFIG" ) ]]; then
        return 1
    fi
    temp="$(mktemp "$ROOT/config/.own-tunnel.XXXXXX")" || return 1

    if ! cat > "$temp" <<EOF
tunnel: $UI_TUNNEL_ID
metrics: $UI_TUNNEL_METRICS
ingress:
  - hostname: $TUNNEL_HOST
    service: http://127.0.0.1:$PORT
  - service: http_status:404
EOF
    then rm -f "$temp"; return 1; fi
    if ! "$UI_TUNNEL_BIN" tunnel --config "$temp" ingress validate >/dev/null 2>&1; then
        rm -f "$temp"
        return 1
    fi
    if cmp -s "$temp" "$UI_TUNNEL_CONFIG"; then
        rm -f "$temp"
    else
        mv "$temp" "$UI_TUNNEL_CONFIG" || { rm -f "$temp"; return 1; }
        UI_TUNNEL_CHANGED=true
    fi
}

# Re-render ingress from the same settings as the listener. Keep the connector
# and DNS untouched on routine releases, including upgrades of fixed plists.
ui_tunnel_refresh() {
    local line
    [[ -n "$TUNNEL_NAME" ]] || return 0
    [[ -f "$UI_TUNNEL_CONFIG" && -O "$UI_TUNNEL_CONFIG" && ! -L "$UI_TUNNEL_CONFIG" ]] &&
        IFS= read -r line < "$UI_TUNNEL_CONFIG" &&
        [[ "$line" =~ ^tunnel:\ ([[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12})$ ]] ||
        { log_error 'Missing or invalid dedicated tunnel configuration.'; return 1; }
    UI_TUNNEL_ID="${BASH_REMATCH[1]}"
    # Never replace custom ingress policies or additional routes with the simple template.
    if ! awk '
        NR == 1 { next }
        NR == 2 && /^metrics: 127[.]0[.]0[.]1:[0-9]+$/ { next }
        NR == 3 && $0 == "ingress:" { next }
        NR == 4 && /^  - hostname: [A-Za-z0-9.-]+$/ { next }
        NR == 5 && /^    service: http:\/\/127[.]0[.]0[.]1:[0-9]+$/ { next }
        NR == 6 && $0 == "  - service: http_status:404" { next }
        { bad = 1 }
        END { exit (bad || NR != 6) }
    ' "$UI_TUNNEL_CONFIG"; then
        log_error 'Refusing to overwrite custom tunnel ingress.'
        return 1
    fi
    ui_tunnel_find_bin && ui_tunnel_write_config
}

ui_tunnel_prepare() {
    if [[ "$TUNNEL_MODE" == existing ]]; then ui_tunnel_refresh; return; fi
    UI_TUNNEL_ID=
    UI_TUNNEL_CHANGED=false
    ui_tunnel_find_bin || return 1
    if ! UI_TUNNEL_ID="$(ui_tunnel_lookup)"; then
        log_error "Could not look up the dedicated Cloudflare Tunnel: $TUNNEL_NAME"
        return 1
    fi
    if [[ -z "$UI_TUNNEL_ID" ]]; then
        ui_tunnel_create || {
            log_error "Could not create the dedicated aiusage-dashboard Cloudflare Tunnel."
            return 1
        }
        UI_TUNNEL_ID="$(ui_tunnel_lookup)" || UI_TUNNEL_ID=
    fi
    if [[ -z "$UI_TUNNEL_ID" ]]; then
        log_error "Could not verify the dedicated aiusage-dashboard Cloudflare Tunnel."
        return 1
    fi
    if ! ui_tunnel_write_config; then
        UI_TUNNEL_ID=
        log_error "Could not validate the dedicated dashboard Tunnel configuration."
        return 1
    fi
}

ui_tunnel_run() {
    local line tunnel_id
    ui_tunnel_find_bin || return 1
    if ! IFS= read -r line < "$UI_TUNNEL_CONFIG" ||
        [[ ! "$line" =~ ^tunnel:\ ([[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12})$ ]]; then
        log_error "The dedicated dashboard Tunnel configuration is missing or invalid."
        return 1
    fi
    tunnel_id="${BASH_REMATCH[1]}"
    unset TUNNEL_TOKEN TUNNEL_CRED_CONTENTS TUNNEL_CRED_FILE
    # Keep the scoped connector token out of files, process arguments, and environment.
    exec "$UI_TUNNEL_BIN" tunnel --config "$UI_TUNNEL_CONFIG" --no-autoupdate \
        run --token-file /dev/stdin < <(
            "$UI_TUNNEL_BIN" tunnel --origincert "$UI_TUNNEL_ORIGIN_CERT" token "$tunnel_id" \
                2>/dev/null || printf 'invalid\n'
        )
}

ui_tunnel_connected() {
    curl -fsS --noproxy '*' --max-time 2 "http://$UI_TUNNEL_METRICS/ready" |
        node -e '
            try {
                const status = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
                if (status.status !== 200 || !(status.readyConnections > 0)) process.exit(1);
            } catch { process.exit(1); }
        '
}

ui_tunnel_publish() {
    [[ "$TUNNEL_MODE" != existing ]] || return 0
    if [[ -z "${UI_TUNNEL_ID:-}" ]] || ! ui_tunnel_connected; then
        log_error "The dedicated dashboard Tunnel must be prepared and connected before publishing DNS."
        return 1
    fi
    if ! "$UI_TUNNEL_BIN" tunnel --origincert "$UI_TUNNEL_ORIGIN_CERT" \
        route dns "$UI_TUNNEL_ID" "$TUNNEL_HOST" >/dev/null 2>&1; then
        log_error "Cloudflare could not route $TUNNEL_HOST to the dedicated dashboard Tunnel."
        return 1
    fi
}
