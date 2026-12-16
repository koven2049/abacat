# Sourced by manage.sh before loading any local dashboard settings.
client_usage() {
    cat <<'USAGE'
Usage: ./manage.sh deploy-client USER@HOST [-d|--dry-run]

Install or update a Mac client from the current commit. Keep existing data.
The Mac needs Node.js 22.15+ and non-interactive SSH with a known host key.

  -d, --dry-run   Check the package and destination without installing.
  -h, --help      Show this help and exit.

Example: ./manage.sh deploy-client user@host --dry-run
Inspect: ./manage.sh status user@host
USAGE
}

client_target() {
    [[ "$1" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]
}

cmd_client_status() {
    client_target "$1" || { status_usage >&2; return 2; }
    check_remote_host "$1" status
    printf 'Host: %s\n' "$1"
    client_request "$1" status
}

cmd_deploy_client() (
    set -euo pipefail
    local target="" mode=apply arg revision archive digest tree
    for arg in "$@"; do
        case "$arg" in
            -h|--help|help) client_usage; exit 0 ;;
            -d|--dry-run) mode=preview ;;
            *) if [[ -n "$target" ]] || ! client_target "$arg"; then
                   client_usage >&2; exit 2
               fi
               target="$arg" ;;
        esac
    done
    [[ -n "$target" ]] || { client_usage >&2; exit 2; }
    [[ ! -e "$ROOT/config/env" && "$(git -C "$ROOT" rev-parse --show-toplevel)" == "$ROOT" ]] ||
        { log_error "Deploy clients from a source checkout."; exit 1; }
    check_remote_host "$target"
    revision="$(git -C "$ROOT" rev-parse --verify HEAD)"
    git -C "$ROOT" diff --quiet HEAD -- ||
        { log_error "Commit changes before deploying a client."; exit 1; }

    # Only ship runtime files. Reject links and unexpected files in code directories.
    local files=() entry
    while IFS= read -r entry; do
        files+=("$entry")
    done < "$ROOT/dashboard/deploy/client-files.txt"
    [[ ${#files[@]} -gt 0 ]] || { log_error "Missing client file list."; exit 1; }
    tree="$(git -C "$ROOT" ls-tree -r "$revision" -- "${files[@]}")"
    if grep -Ev '^(100644|100755) blob [0-9a-f]+[[:space:]]((bin|lib|providers)/[a-zA-Z0-9_-]+\.(js|cmd|sh)|dashboard/((auth|connection-assistant|enrollment|http|link-policy|private-store|terminal|tokens|transfer)\.js|assistant/(assistant\.(css|mjs)|index\.html|messages\.mjs|system\.js)|public/(core\.css|favicon(-dark)?\.svg))|lib/pricing-cache\.json|scripts/usage\.sh|package\.json|ledger\.js|report\.js|LICENSE|THIRD_PARTY_NOTICES\.md)$' <<<"$tree" >/dev/null
    then
        log_error "Unexpected client file or link in the committed release."; exit 1
    fi
    umask 077
    archive="$(mktemp)"
    trap 'rm -f -- "$archive"' EXIT
    git -C "$ROOT" archive --format=tar "$revision" -- "${files[@]}" | gzip -9 > "$archive"
    digest="$(shasum -a 256 "$archive" | cut -d ' ' -f1)"
    printf 'Client %s: %s -> %s\n' "$mode" "$revision" "$target"
    client_request "$target" "$mode" "$revision" "$digest" "$archive"
)

client_request() {
    local target="$1" mode="$2" revision="${3:-}" digest="${4:-}" archive="${5:-}"
    {
        cat <<'REMOTE'
set -euo pipefail
umask 077
[[ "$(uname -s)" == Darwin ]] || { echo "Expected a macOS client." >&2; exit 1; }
export PATH="$HOME/.local/share/mise/installs/node/24/bin:$PATH:/opt/homebrew/bin:/usr/local/bin"
command -v node >/dev/null || { echo "Install Node.js 24 on the client." >&2; exit 1; }
node --disable-warning=ExperimentalWarning - "$@" <<'CLIENT_JS'
REMOTE
        cat "$ROOT/dashboard/deploy/client-install.js"
        if [[ "$mode" == status ]]; then
            printf '\nshowClientStatus();\n'
        else
            printf '\ninstallClient(process.argv.slice(2), Buffer.from("'
            base64 < "$archive" | tr -d '\r\n'
            printf '", "base64"));\n'
        fi
        printf 'CLIENT_JS\n'
    } | ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
        -o ForwardAgent=no -o ClearAllForwardings=yes -o UpdateHostKeys=no \
        -- "$target" "bash -s -- $mode $revision $digest"
}
