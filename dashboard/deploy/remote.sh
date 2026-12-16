# Only dashboard deployment reads the target from config/deploy.cfg.
load_deploy_target() {
    local cfg="$ROOT/config/deploy.cfg" line key value
    env=""; ssh_target=""; remote_path=""; install_global=false
    if [[ -f "$ROOT/config/env" && "$(<"$ROOT/config/env")" == production ]]; then
        log_error "Deploy from a source checkout, not the running dashboard."
        return 1
    fi
    [[ -f "$cfg" && -O "$cfg" && ! -L "$cfg" && ! -L "$ROOT/config" ]] ||
        { log_error "Configure config/deploy.cfg using config/deploy.cfg.example."; return 1; }
    while IFS= read -r line || [[ -n "$line" ]]; do
        [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
        if [[ ! "$line" =~ ^([a-z_]+)[[:space:]]*=[[:space:]]*([a-zA-Z0-9_@./-]+)[[:space:]]*$ ]]; then
            log_error "Invalid line in config/deploy.cfg."
            return 1
        fi
        key="${BASH_REMATCH[1]}"; value="${BASH_REMATCH[2]}"
        case "$key" in
            env) env="$value" ;;
            ssh_target) ssh_target="$value" ;;
            remote_path) remote_path="$value" ;;
            install_global) install_global="$value" ;;
            *) log_error "Unknown deployment setting: $key"; return 1 ;;
        esac
    done < "$cfg"
    if [[ ! "$env" =~ ^(production|test)$ || ! "$install_global" =~ ^(true|false)$ ||
          ! "$ssh_target" =~ ^([a-zA-Z0-9_][a-zA-Z0-9._-]*@)?[a-zA-Z0-9][a-zA-Z0-9._-]*$ ||
          ! "$remote_path" =~ ^/?[a-zA-Z0-9_][a-zA-Z0-9_./-]*$ ||
          "/$remote_path/" == */../* || "/$remote_path/" == */./* ]]; then
        log_error "Check env, ssh_target, remote_path and install_global in config/deploy.cfg."
        return 1
    fi
    check_remote_host "$ssh_target"
}

check_remote_host() {
    local ssh_target="$1" host="${1##*@}" guard
    case "$host" in
        localhost|localhost.localdomain|127.*|0.0.0.0|"$(hostname)"|"$(hostname -s)")
            if [[ "${2:-}" == status ]]; then log_error "Same host. Use ./manage.sh status."
            else log_error "Same host. Use ./manage.sh deploy-local."; fi
            return 1 ;;
    esac
    # Only run a deploy-check.sh explicitly trusted by this checkout's owner.
    if [[ -e "$ROOT/.git" ]] && guard="$(git -C "$ROOT" config --local --get aiusage.deployCheck)"; then
        [[ "$guard" == /* && -f "$guard" && -O "$guard" && -r "$guard" && ! -L "$guard" ]] ||
            { log_error "Check the trusted aiusage.deployCheck path in local Git config."; return 1; }
        source "$guard"
        _check_deploy_target "$ssh_target" || return 1
    fi
}

_cmd_deploy() {
    local ui_only="$1" env ssh_target remote_path install_global mode=apply revision
    shift
    case "${1:-}" in
        -d|--dry-run) mode=preview ;;
        '') ;;
        *) if [[ "$ui_only" == true ]]; then deploy_ui_usage >&2; else usage >&2; fi; return 2 ;;
    esac
    load_deploy_target || return 1
    if [[ "$ui_only" == true ]]; then install_global=false; fi
    revision="$(git -C "$ROOT" rev-parse --verify HEAD)"
    [[ "$revision" =~ ^[0-9a-f]{40}$ && -f "$ROOT/.rsync-exclude" ]] ||
        { log_error "Missing release commit or .rsync-exclude."; return 1; }
    git -C "$ROOT" diff --quiet HEAD -- ||
        { log_error "Commit tracked changes before deploying."; return 1; }
    printf 'Dashboard %s: %s -> %s (%s)\n' "$mode" "$revision" "$ssh_target" "$env"
    # Only validated arguments cross the SSH boundary. Read configuration and
    # credentials on the target. The existing stage/restart gate checks the PID and SHA.
    ssh -o BatchMode=yes -o ConnectTimeout=10 "$ssh_target" \
        "bash -s -- $remote_path $revision $mode $install_global" <<'REMOTE'
set -euo pipefail
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
printf 'Target host: %s\n' "$(hostname)"
cd -- "$1"
revision="$2"
[[ "$(git rev-parse --show-toplevel)" == "$(pwd -P)" &&
   "$(git branch --show-current)" == main && -f .rsync-exclude &&
   ! -f config/env && -x ./manage.sh && -z "$(git status --porcelain --untracked-files=all)" ]] ||
    { echo 'Expected a clean remote main checkout.' >&2; exit 1; }
published="$(git ls-remote --exit-code origin refs/heads/main | cut -f1)"
[[ "$published" == "$revision" ]] ||
    { echo 'The requested release must be the published origin/main commit.' >&2; exit 1; }
# Check protected wrappers even when the remote checkout predates this release.
shared_args=(--global)
if [[ "$4" == true ]]; then
    prefix="${AIUSAGE_INSTALL_PREFIX:-/usr/local}"
    # SSH deployment never prompts. Match the installer's parent-directory check.
    parent="$prefix/bin"
    while [[ "$parent" == /* && ! -d "$parent" ]]; do parent="${parent%/*}"; done
    if [[ ! -w "${parent:-/}" || ! -x "${parent:-/}" ]]; then
        entry="$prefix/bin/abacat"
        shared="$prefix/lib/aiusage"
        launch="$shared/scripts/usage.sh"
        # Check the exact wrapper without executing a potentially unrelated file.
        [[ -d "$shared" && ! -L "$shared" && -O "$shared" &&
           -f "$entry" && ! -L "$entry" && -x "$entry" ]] &&
            { printf '#!/usr/bin/env bash\nexec %q "$@"\n' "$launch" | cmp -s - "$entry" ||
              { [[ ! "$launch" =~ [^a-zA-Z0-9_./[:space:]-] ]] &&
                printf '#!/usr/bin/env bash\nexec "%s" "$@"\n' "$launch" | cmp -s - "$entry"; }; } ||
            { echo 'Run ./scripts/init.sh --global on the target to install abacat.' >&2; exit 1; }
        shared_args+=(--code-only)
    fi
fi
if [[ "$3" == preview ]]; then
    printf 'Remote main: %s -> %s. Shared CLI: %s. No changes made.\n' "$(git rev-parse HEAD)" "$revision" "$4"
    if [[ "$(git rev-parse HEAD)" == "$revision" ]]; then
        if [[ "$4" == true ]]; then ./scripts/init.sh "${shared_args[@]}" --dry-run; fi
        ./manage.sh deploy-local --dry-run
    fi
    exit 0
fi
git fetch --quiet origin main
[[ "$(git rev-parse FETCH_HEAD)" == "$revision" ]] ||
    { echo 'Remote main moved during deployment.' >&2; exit 1; }
git merge --ff-only --quiet "$revision"
[[ "$(git rev-parse HEAD)" == "$revision" && -z "$(git status --porcelain)" ]] ||
    { echo 'Remote checkout does not match the published release.' >&2; exit 1; }
if [[ "$4" == true ]]; then ./scripts/init.sh "${shared_args[@]}" --dry-run; fi
./manage.sh deploy-local
if [[ "$4" == true ]]; then
    ./scripts/init.sh "${shared_args[@]}" || {
        result=$?
        echo 'Dashboard deployment succeeded. The shared CLI update failed.' >&2
        exit "$result"
    }
fi
REMOTE
}

cmd_deploy() {
    _cmd_deploy false "$@"
}

cmd_deploy_ui() {
    _cmd_deploy true "$@"
}
