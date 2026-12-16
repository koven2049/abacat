#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

usage() {
    cat <<'USAGE'
Usage: ./scripts/init.sh [--global [--code-only]] [--dry-run]
                         [--uninstall [--purge] [--purge-data]]

Install or remove the abacat CLI wrapper. Requires Node.js >=22.15 with
SQLite and Zstandard. The default wrapper points to this checkout
(AIUSAGE_BIN_DIR or ~/.local/bin). Any recognized legacy wrapper is cleaned
up automatically.
--global     Install or remove committed code under AIUSAGE_INSTALL_PREFIX
             (/usr/local). Requires Git, tar and rsync.
             Only protected paths under /usr/local may prompt for sudo.
--code-only  Update an existing shared release without changing wrappers.
--dry-run    Preview changes and any steps needing sudo, without writing.
--uninstall  Remove matching wrappers and keep code, jobs and data.
--purge      With --uninstall: also stop and remove user LaunchAgents, staged
             dashboard, pricing cache, and (with --global) shared code.
--purge-data With --uninstall --purge: also remove ~/.ai/aiusage (ledger,
             config and UI state).

Examples:
  ./scripts/init.sh --dry-run
  ./scripts/init.sh
  ./scripts/init.sh --global --code-only --dry-run
  ./scripts/init.sh --uninstall
  ./scripts/init.sh --uninstall --purge --dry-run
  ./scripts/init.sh --uninstall --purge --purge-data
USAGE
}

fail() { printf '[ERROR] %s\n' "$*" >&2; exit 1; }
safe_absolute_path() {
    [[ "$1" == /* && "$1" != / && "$1" != *//* && "$1" != *[[:cntrl:]]* &&
        "$1" != */./* && "$1" != */../* && "$1" != */. && "$1" != */.. ]]
}

global=false dry_run=false uninstall=false code_only=false purge=false purge_data=false
for arg in "$@"; do
    case "$arg" in
        --global) global=true ;;
        --code-only) code_only=true ;;
        --dry-run|-d) dry_run=true ;;
        --uninstall) uninstall=true ;;
        --purge) purge=true ;;
        --purge-data) purge_data=true ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done
if [[ "$code_only" == true && ( "$global" != true || "$uninstall" == true || "$purge" == true || "$purge_data" == true ) ]]; then
    usage >&2
    exit 2
fi
if [[ "$purge" == true && "$uninstall" != true ]]; then
    printf '[ERROR] --purge requires --uninstall.\n' >&2
    usage >&2
    exit 2
fi
if [[ "$purge_data" == true && ( "$uninstall" != true || "$purge" != true ) ]]; then
    printf '[ERROR] --purge-data requires --uninstall --purge.\n' >&2
    usage >&2
    exit 2
fi

bin_dir="${AIUSAGE_BIN_DIR:-$HOME/.local/bin}"
launch="$SCRIPT_DIR/scripts/usage.sh"
if [[ "$global" == true ]]; then
    prefix="${AIUSAGE_INSTALL_PREFIX:-/usr/local}"
    [[ "$prefix" != */ ]] && safe_absolute_path "$prefix" ||
        fail 'Set AIUSAGE_INSTALL_PREFIX to an absolute directory without a trailing slash.'
    [[ ! -L "$prefix" && ! -L "$prefix/lib" ]] ||
        fail "Refusing a symbolic link in the install prefix: $prefix"
    bin_dir="$prefix/bin"
    lib_dir="$prefix/lib/aiusage"
    launch="$lib_dir/scripts/usage.sh"
fi
bin_dir="${bin_dir%/}"
safe_absolute_path "$bin_dir" || fail 'Set AIUSAGE_BIN_DIR to an absolute directory.'
[[ -n "$bin_dir" && ! -L "$bin_dir" && ! -L "$(dirname "$bin_dir")" ]] ||
    fail "Refusing an unsafe wrapper directory: $bin_dir"
if [[ -e "$bin_dir" && ! -d "$bin_dir" ]]; then
    fail "Wrapper directory is not a directory: $bin_dir"
fi
if [[ "$global" != true && -e "$bin_dir" && ! -O "$bin_dir" ]]; then
    fail "Wrapper directory must be owned by the current user: $bin_dir"
fi
link="$bin_dir/abacat"
legacy_link="$bin_dir/aiusage"

wrapper() { printf '#!/usr/bin/env bash\nexec %q "$@"\n' "${1:-$launch}"; }
legacy_wrapper() { printf '#!/usr/bin/env bash\nexec "%s" "$@"\n' "${1:-$launch}"; }
matches_wrapper() {
    if [[ -L "$1" ]]; then
        printf '%s\n' "$2" | cmp -s - <(readlink "$1")
    else
        wrapper "$2" | cmp -s - "$1" || legacy_wrapper "$2" | cmp -s - "$1"
    fi
}
recognized_wrapper() {
    local previous="${SCRIPT_DIR%/*}/aiusage"
    if matches_wrapper "$1" "$launch" || matches_wrapper "$1" "${launch%/scripts/usage.sh}/usage.sh"; then
        return 0
    fi
    # Claim wrappers from a renamed checkout only if the old path is gone.
    [[ "$global" == false && "$SCRIPT_DIR" == */abacat && ! -e "$previous" && ! -L "$previous" ]] ||
        return 1
    matches_wrapper "$1" "$previous/scripts/usage.sh" || matches_wrapper "$1" "$previous/usage.sh"
}
usable_wrapper() {
    [[ -x "$1" ]] || return 1
    wrapper | cmp -s - "$1" && return 0
    # Old wrappers used double quotes, which allow command substitution.
    [[ ! "$launch" =~ [^a-zA-Z0-9_./[:space:]-] ]] && legacy_wrapper | cmp -s - "$1"
}

validate_primary() {
    [[ -e "$link" || -L "$link" ]] || return 0
    [[ ! -L "$link" && -f "$link" ]] && recognized_wrapper "$link" ||
        fail "Refusing to replace an unrelated entry at $link."
    [[ "$global" == true || -O "$link" ]] ||
        fail "The wrapper must be owned by the current user: $link"
}
managed_legacy_wrapper() {
    if [[ -L "$legacy_link" ]]; then
        # -O follows the target. Check ownership of the link itself, even if dangling.
        [[ "$global" == false && "$legacy_link" == "$HOME/.local/bin/aiusage" ]] || return 1
        local owner
        if [[ "$OSTYPE" == darwin* ]]; then owner="$(stat -f %u "$legacy_link")" || return 1
        else owner="$(stat -c %u "$legacy_link")" || return 1; fi
        [[ "$owner" == "$EUID" ]] || return 1
    else
        [[ -f "$legacy_link" && ( "$global" == true || -O "$legacy_link" ) ]] || return 1
    fi
    recognized_wrapper "$legacy_link"
}

# An unrelated command under the old name must not block installation.
validate_primary
legacy_cleanup=false
if managed_legacy_wrapper; then legacy_cleanup=true; fi
if [[ "$code_only" == true ]]; then
    [[ -d "$lib_dir" ]] && usable_wrapper "$link" ||
        fail 'Run ./scripts/init.sh --global without --code-only to install or repair abacat.'
fi

# Directory permissions govern creation, replacement and unlinking of entries.
install_step() {
    local action="$1" target="$2" parent="${2%/*}"
    shift 2
    while [[ -n "$parent" && ! -d "$parent" ]]; do parent="${parent%/*}"; done
    parent="${parent:-/}"
    if [[ -w "$parent" && -x "$parent" ]]; then
        if [[ "$dry_run" != true ]]; then "$@"; fi
    elif [[ "$global" == true && "$prefix" == /usr/local && "$EUID" != 0 ]]; then
        printf 'Requires sudo: %s %s\n' "$action" "$target"
        if [[ "$dry_run" != true ]]; then
            /usr/bin/sudo "$@" || fail "Could not $action $target. Retry this command with administrator approval."
        fi
    else
        fail "Cannot $action $target. Choose a writable installation directory."
    fi
}

install_shared_wrapper() {
    if [[ ! -d "$bin_dir" ]]; then
        install_step create "$bin_dir" /usr/bin/install -d -m 0755 "$bin_dir"
    fi
    wrapper > "$stage/wrapper"
    install_step install "$link" /usr/bin/install -m 0755 "$stage/wrapper" "$link"
}

shorten_home() {
    local value="$1"
    if [[ "$value" == "$HOME" ]]; then
        printf '~'
    elif [[ "$value" == "$HOME"/* ]]; then
        printf '~/%s' "${value#"$HOME"/}"
    else
        printf '%s' "$value"
    fi
}

repeat_char() {
    local ch="$1" count="$2" out="" i
    for (( i = 0; i < count; i++ )); do out+="$ch"; done
    printf '%s' "$out"
}

truncate_str() {
    local text="$1" max="$2"
    if (( ${#text} <= max )); then
        printf '%s' "$text"
    elif (( max > 1 )); then
        printf '%s…' "${text:0:$((max - 1))}"
    else
        printf '…'
    fi
}

detect_term_cols() {
    local cols="${COLUMNS:-}"
    if [[ ! "$cols" =~ ^[0-9]+$ || "$cols" -le 0 ]]; then
        if [[ -t 1 ]] && command -v tput >/dev/null 2>&1; then
            cols="$(tput cols 2>/dev/null || true)"
        fi
    fi
    if [[ ! "$cols" =~ ^[0-9]+$ || "$cols" -le 0 ]]; then cols=100; fi
    printf '%s' "$cols"
}

print_uninstall_summary() {
    local use_color=false
    if [[ -t 1 && -z "${NO_COLOR:-}" && "${TERM:-}" != dumb ]]; then use_color=true; fi
    if [[ -n "${FORCE_COLOR:-}" && "${FORCE_COLOR:-}" != 0 ]]; then use_color=true; fi
    local dim="" bold="" cyan="" green="" yellow="" reset=""
    if [[ "$use_color" == true ]]; then
        dim=$'\033[2m' bold=$'\033[1m' cyan=$'\033[1;36m' green=$'\033[32m' yellow=$'\033[33m' reset=$'\033[0m'
    fi
    local cols
    cols="$(detect_term_cols)"
    local subtitle="Uninstall Summary"
    if [[ "$dry_run" == true ]]; then subtitle="Uninstall Summary (dry-run)"; fi
    printf '\n  %sAbacat%s %s· %s%s\n\n' "$cyan" "$reset" "$dim" "$subtitle" "$reset"

    local i name status tone loc ncolor scolor lcolor
    if (( cols < 62 )); then
        local max_loc=$((cols - 4))
        (( max_loc < 16 )) && max_loc=16
        for (( i = 0; i < ${#uninstall_names[@]}; i++ )); do
            name="${uninstall_names[$i]}"
            status="${uninstall_statuses[$i]}"
            tone="${uninstall_tones[$i]}"
            loc="$(truncate_str "${uninstall_paths[$i]}" "$max_loc")"
            ncolor="$dim" scolor="$dim" lcolor="$dim"
            if [[ "$tone" == ok ]]; then ncolor="$bold" scolor="$green" lcolor=""
            elif [[ "$tone" == warn ]]; then ncolor="$bold" scolor="$yellow" lcolor=""
            fi
            printf '  %s%s%s  %s%s%s\n    %s%s%s\n' \
                "$scolor" "$status" "$reset" "$ncolor" "$name" "$reset" "$lcolor" "$loc" "$reset"
        done
        printf '\n'
        return 0
    fi

    local w0=9 w1=6 w2=8 c s l
    for (( i = 0; i < ${#uninstall_names[@]}; i++ )); do
        c="${#uninstall_names[$i]}"
        s="${#uninstall_statuses[$i]}"
        l="${#uninstall_paths[$i]}"
        (( c > w0 )) && w0=$c
        (( s > w1 )) && w1=$s
        (( l > w2 )) && w2=$l
    done
    local cap=$((cols - 12 - w0 - w1))
    (( cap < 18 )) && cap=18
    (( cap > 58 )) && cap=58
    (( w2 > cap )) && w2=$cap

    local h0 h1 h2
    h0="$(repeat_char '─' $((w0 + 2)))"
    h1="$(repeat_char '─' $((w1 + 2)))"
    h2="$(repeat_char '─' $((w2 + 2)))"
    pad_cell() {
        local color="$1" width="$2" text
        text="$(truncate_str "$3" "$width")"
        printf '%s%s%s%s' "$color" "$text" "$reset" "$(repeat_char ' ' $((width - ${#text})))"
    }
    printf '  %s┌%s┬%s┬%s┐%s\n' "$dim" "$h0" "$h1" "$h2" "$reset"
    printf '  %s│%s %s %s│%s %s %s│%s %s %s│%s\n' \
        "$dim" "$reset" "$(pad_cell "$dim" "$w0" "Component")" \
        "$dim" "$reset" "$(pad_cell "$dim" "$w1" "Action")" \
        "$dim" "$reset" "$(pad_cell "$dim" "$w2" "Location")" "$dim" "$reset"
    printf '  %s├%s┼%s┼%s┤%s\n' "$dim" "$h0" "$h1" "$h2" "$reset"
    for (( i = 0; i < ${#uninstall_names[@]}; i++ )); do
        name="${uninstall_names[$i]}"
        status="${uninstall_statuses[$i]}"
        tone="${uninstall_tones[$i]}"
        loc="${uninstall_paths[$i]}"
        ncolor="$dim" scolor="$dim" lcolor="$dim"
        if [[ "$tone" == ok ]]; then
            ncolor="$bold" scolor="$green" lcolor=""
        elif [[ "$tone" == warn ]]; then
            ncolor="$bold" scolor="$yellow" lcolor=""
        fi
        printf '  %s│%s %s %s│%s %s %s│%s %s %s│%s\n' \
            "$dim" "$reset" "$(pad_cell "$ncolor" "$w0" "$name")" \
            "$dim" "$reset" "$(pad_cell "$scolor" "$w1" "$status")" \
            "$dim" "$reset" "$(pad_cell "$lcolor" "$w2" "$loc")" "$dim" "$reset"
    done
    printf '  %s└%s┴%s┴%s┘%s\n\n' "$dim" "$h0" "$h1" "$h2" "$reset"
}

record_uninstall() {
    uninstall_names+=("$1")
    uninstall_statuses+=("$2")
    uninstall_tones+=("$3")
    uninstall_paths+=("$4")
}

uninstall_user_agent() {
    local name="$1" label="$2" allow_symlink="$3"
    local plist="$HOME/Library/LaunchAgents/$label.plist"
    local short
    short="$(shorten_home "$plist")"
    if [[ ! -e "$plist" && ! -L "$plist" ]]; then
        record_uninstall "$name" "○ Not present" dim "$short"
        return 0
    fi
    if [[ "$purge" != true ]]; then
        record_uninstall "$name" "○ Kept (--purge)" dim "$short"
        return 0
    fi
    if [[ -L "$plist" ]]; then
        [[ "$allow_symlink" == true ]] || fail "Refusing to remove a symlinked LaunchAgent: $plist"
    elif [[ ! -f "$plist" || ! -O "$plist" ]]; then
        fail "Refusing to remove an unowned LaunchAgent: $plist"
    fi
    if [[ "$dry_run" == true ]]; then
        record_uninstall "$name" "~ Would remove" warn "$short"
    else
        /bin/launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
        rm -f -- "$plist"
        record_uninstall "$name" "✓ Removed" ok "$short"
    fi
}

# External directories can be shared with unrelated applications. Only remove
# a private, standalone Abacat auth database, never a directory tree.
external_ui_state() (
    source "$SCRIPT_DIR/bin/node-path.sh"
    node --disable-warning=ExperimentalWarning - "$ui_dir" "$SCRIPT_DIR" "$1" <<'NODE'
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const [dir, checkout, action] = process.argv.slice(2);
try {
  if (dir === fs.realpathSync(process.env.HOME) || dir === checkout || fs.realpathSync(dir) !== dir)
    process.exit(1);
  process.chdir(dir);
  const entries = fs.readdirSync(".");
  if (fs.statSync(".").uid !== process.getuid() || entries.length !== 1 || entries[0] !== "auth.sqlite3")
    process.exit(1);
  const file = entries[0];
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077))
    process.exit(1);
  // WAL-mode databases can create sidecars on open, even during a preview.
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  fs.readSync(fd, header);
  fs.closeSync(fd);
  if (header[18] !== 1 || header[19] !== 1) process.exit(1);
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  const extra = db.prepare("SELECT 1 FROM sqlite_schema WHERE type != 'table' AND name NOT GLOB 'sqlite_*'").get();
  const columns = db.prepare("SELECT name FROM pragma_table_xinfo(?) ORDER BY cid");
  const schema = tables.map(({ name }) => [name, ...columns.all(name).map(c => c.name)]);
  db.close();
  const expected = [
    ["auth_epoch", "id", "generation"], ["password", "id", "salt", "hash"],
    ["sessions", "digest", "expires_at", "last_seen_at"], ["widget_access", "id", "generation", "digest"],
  ];
  if (schema[2]?.at(-1) === "role") expected[2].push("role");
  if (schema.at(-1)?.at(-1) === "leaders") expected.at(-1).push("leaders");
  if (extra || JSON.stringify(schema) !== JSON.stringify(expected)) process.exit(1);
  if (action === "remove") {
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
} catch {
  process.exit(1);
}
NODE
)

if [[ "$uninstall" == true ]]; then
    data_dir="$HOME/.ai/aiusage"
    ui_dir="${AIUSAGE_UI_DATA_DIR:-}"
    if [[ "$purge_data" == true && -n "$ui_dir" ]]; then
        safe_absolute_path "$ui_dir" || fail "Invalid AIUSAGE_UI_DATA_DIR: $ui_dir"
        ui_dir="${ui_dir%/}"
        if [[ "$ui_dir" != "$data_dir" && "$ui_dir" != "$data_dir"/* && ( -e "$ui_dir" || -L "$ui_dir" ) ]]; then
            external_ui_state check || fail "Refusing to purge unverified or mixed AIUSAGE_UI_DATA_DIR: $ui_dir"
        fi
    fi

    uninstall_names=()
    uninstall_statuses=()
    uninstall_tones=()
    uninstall_paths=()

    cli_scope="user"
    if [[ "$global" == true ]]; then cli_scope="global"; fi
    printf 'Wrapper to remove: %s\n' "$link"
    if [[ -f "$link" ]]; then
        validate_primary
        install_step remove "$link" /bin/rm -- "$link"
        if [[ "$dry_run" == true ]]; then
            record_uninstall "abacat ($cli_scope)" "~ Would remove" warn "$(shorten_home "$link")"
        else
            record_uninstall "abacat ($cli_scope)" "✓ Removed" ok "$(shorten_home "$link")"
        fi
    else
        record_uninstall "abacat ($cli_scope)" "○ Not present" dim "$(shorten_home "$link")"
    fi
    if [[ "$legacy_cleanup" == true ]] && managed_legacy_wrapper; then
        printf 'Wrapper to remove: %s\n' "$legacy_link"
        install_step remove "$legacy_link" /bin/rm -- "$legacy_link"
        if [[ "$dry_run" == true ]]; then
            record_uninstall "aiusage (legacy)" "~ Would remove" warn "$(shorten_home "$legacy_link")"
        else
            record_uninstall "aiusage (legacy)" "✓ Removed" ok "$(shorten_home "$legacy_link")"
        fi
    fi

    if [[ "$global" == true ]]; then
        if [[ -e "$lib_dir" || -L "$lib_dir" ]]; then
            if [[ "$purge" != true ]]; then
                record_uninstall "Shared code" "○ Kept (--purge)" dim "$(shorten_home "$lib_dir")"
            else
                [[ ! -L "$lib_dir" && -d "$lib_dir" && -O "$lib_dir" ]] ||
                    fail "Shared directory must be owned by the current user: $lib_dir"
                [[ "$(cd "$lib_dir" && pwd -P)" != "$SCRIPT_DIR" ]] ||
                    fail 'The shared release directory must differ from its source checkout.'
                marker="$lib_dir/.aiusage-install"
                [[ ! -L "$marker" && -f "$marker" && -O "$marker" &&
                    "$(< "$marker")" == 'aiusage shared release v1' ]] ||
                    fail "Refusing to remove an unrecognized shared directory: $lib_dir"
                if [[ "$dry_run" == true ]]; then
                    record_uninstall "Shared code" "~ Would remove" warn "$(shorten_home "$lib_dir")"
                else
                    rm -rf -- "$lib_dir"
                    record_uninstall "Shared code" "✓ Removed" ok "$(shorten_home "$lib_dir")"
                fi
            fi
        elif [[ "$purge" == true ]]; then
            record_uninstall "Shared code" "○ Not present" dim "$(shorten_home "$lib_dir")"
        fi
    fi

    if [[ "$OSTYPE" == darwin* ]]; then
        uninstall_user_agent "Ledger job" "com.personal.aiusage.ledger" false
        for job_suffix in "" "-logs" "-tunnel"; do
            job_label="org.aiusage.dashboard${job_suffix}"
            job_plist="$HOME/Library/LaunchAgents/$job_label.plist"
            if [[ -z "$job_suffix" || -e "$job_plist" || -L "$job_plist" ]]; then
                job_name="Dashboard job"
                if [[ -n "$job_suffix" ]]; then job_name="Dashboard${job_suffix}"; fi
                uninstall_user_agent "$job_name" "$job_label" true
            fi
        done
        if [[ -e /Library/LaunchDaemons/org.aiusage.dashboard.plist ]]; then
            record_uninstall "Boot daemon" "! Kept (system)" warn "/Library/LaunchDaemons/org.aiusage.dashboard.plist"
        fi
    fi

    dashboard_root="${AIUSAGE_DASHBOARD_ROOT:-$HOME/.local/share/aiusage-dashboard}"
    dashboard_root="${dashboard_root%/}"
    if [[ -e "$dashboard_root" || -L "$dashboard_root" ]]; then
        if [[ "$purge" != true ]]; then
            record_uninstall "Dashboard" "○ Kept (--purge)" dim "$(shorten_home "$dashboard_root")"
        else
            safe_absolute_path "$dashboard_root" || fail "Invalid dashboard directory: $dashboard_root"
            [[ ! -L "$dashboard_root" && -d "$dashboard_root" && -O "$dashboard_root" ]] ||
                fail "Refusing to remove an unsafe dashboard directory: $dashboard_root"
            [[ "$(cd "$dashboard_root" && pwd -P)" != "$SCRIPT_DIR" ]] ||
                fail 'Refusing to remove the source checkout as staged dashboard.'
            [[ -f "$dashboard_root/dashboard/manage.sh" || -f "$dashboard_root/REVISION" || -f "$dashboard_root/config/env" ]] ||
                fail "Refusing to remove an unrecognized dashboard directory: $dashboard_root"
            if [[ "$dry_run" == true ]]; then
                record_uninstall "Dashboard" "~ Would remove" warn "$(shorten_home "$dashboard_root")"
            else
                rm -rf -- "$dashboard_root"
                record_uninstall "Dashboard" "✓ Removed" ok "$(shorten_home "$dashboard_root")"
            fi
        fi
    elif [[ "$purge" == true ]]; then
        record_uninstall "Dashboard" "○ Not present" dim "$(shorten_home "$dashboard_root")"
    fi

    cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}"
    pricing_file="${AIUSAGE_PRICING_CACHE:-$cache_dir/aiusage/pricing-cache.json}"
    if [[ -e "$pricing_file" || -L "$pricing_file" ]]; then
        if [[ "$purge" != true ]]; then
            record_uninstall "Pricing" "○ Kept (--purge)" dim "$(shorten_home "$pricing_file")"
        else
            safe_absolute_path "$pricing_file" || fail "Invalid pricing cache path: $pricing_file"
            [[ ! -L "$pricing_file" && -f "$pricing_file" && -O "$pricing_file" ]] ||
                fail "Refusing to remove an unsafe pricing cache: $pricing_file"
            if [[ "$dry_run" == true ]]; then
                record_uninstall "Pricing" "~ Would remove" warn "$(shorten_home "$pricing_file")"
            else
                rm -f -- "$pricing_file"
                rmdir "$(dirname "$pricing_file")" 2>/dev/null || true
                record_uninstall "Pricing" "✓ Removed" ok "$(shorten_home "$pricing_file")"
            fi
        fi
    elif [[ "$purge" == true ]]; then
        record_uninstall "Pricing" "○ Not present" dim "$(shorten_home "$pricing_file")"
    fi

    if [[ -e "$data_dir" || -L "$data_dir" ]]; then
        if [[ "$purge_data" != true ]]; then
            record_uninstall "Data" "○ Kept (--purge-data)" dim "$(shorten_home "$data_dir")"
        else
            [[ ! -L "$data_dir" && -d "$data_dir" && -O "$data_dir" ]] ||
                fail "Refusing to remove an unsafe data directory: $data_dir"
            if [[ "$dry_run" == true ]]; then
                record_uninstall "Data" "~ Would remove" warn "$(shorten_home "$data_dir")"
            else
                rm -rf -- "$data_dir"
                rmdir "$HOME/.ai" 2>/dev/null || true
                record_uninstall "Data" "✓ Removed" ok "$(shorten_home "$data_dir")"
            fi
        fi
    elif [[ "$purge_data" == true ]]; then
        record_uninstall "Data" "○ Not present" dim "$(shorten_home "$data_dir")"
    fi

    if [[ -n "${AIUSAGE_LEDGER_DB:-}" && "$AIUSAGE_LEDGER_DB" != "$data_dir"/* ]]; then
        if [[ -e "$AIUSAGE_LEDGER_DB" || -L "$AIUSAGE_LEDGER_DB" ]]; then
            if [[ "$purge_data" != true ]]; then
                record_uninstall "Ledger DB" "○ Kept (--purge-data)" dim "$(shorten_home "$AIUSAGE_LEDGER_DB")"
            else
                safe_absolute_path "$AIUSAGE_LEDGER_DB" || fail "Invalid AIUSAGE_LEDGER_DB: $AIUSAGE_LEDGER_DB"
                [[ ! -L "$AIUSAGE_LEDGER_DB" && -f "$AIUSAGE_LEDGER_DB" && -O "$AIUSAGE_LEDGER_DB" ]] ||
                    fail "Refusing to remove an unsafe ledger file: $AIUSAGE_LEDGER_DB"
                if [[ "$dry_run" == true ]]; then
                    record_uninstall "Ledger DB" "~ Would remove" warn "$(shorten_home "$AIUSAGE_LEDGER_DB")"
                else
                    rm -f -- "$AIUSAGE_LEDGER_DB" "${AIUSAGE_LEDGER_DB}-wal" "${AIUSAGE_LEDGER_DB}-shm" "${AIUSAGE_LEDGER_DB}-journal"
                    record_uninstall "Ledger DB" "✓ Removed" ok "$(shorten_home "$AIUSAGE_LEDGER_DB")"
                fi
            fi
        fi
    fi

    if [[ -n "$ui_dir" && "$ui_dir" != "$data_dir" && "$ui_dir" != "$data_dir"/* &&
          ( -e "$ui_dir" || -L "$ui_dir" ) ]]; then
        if [[ "$purge_data" != true ]]; then
            record_uninstall "UI state" "○ Kept (--purge-data)" dim "$(shorten_home "$ui_dir")"
        elif [[ "$dry_run" == true ]]; then
            record_uninstall "UI state" "~ Would remove" warn "$(shorten_home "$ui_dir")"
        else
            external_ui_state remove || fail "Could not safely purge AIUSAGE_UI_DATA_DIR: $ui_dir"
            record_uninstall "UI state" "✓ Removed" ok "$(shorten_home "$ui_dir")"
        fi
    fi

    print_uninstall_summary
    exit 0
fi

check_help() {
    local entry="$1" output command=abacat
    shift
    if (( $# )); then command+=" $*"; fi
    output="$("$entry" "$@" --help)" && [[ "$output" == "Usage: $command"* ]] ||
        fail "Could not verify '$command --help' via $entry."
}

check_release() {
    local release="$1" file
    for file in bin/abacat.js bin/node-path.sh scripts/usage.sh package.json report.js ledger.js \
        lib/skills.js lib/peers.js lib/pricing-cache.json lib/cli-io.js lib/date-options.js \
        lib/install-summary.js providers/index.js; do
        [[ -f "$release/$file" ]] || fail "Missing release file: $file"
    done
    [[ -x "$release/scripts/usage.sh" ]] || fail "Not executable: $release/scripts/usage.sh"
    source "$release/bin/node-path.sh"
    command -v node >/dev/null 2>&1 || fail 'Install Node.js 22.15 or newer and put it on PATH.'
    "$release/scripts/usage.sh" --runtime-check || fail 'Could not verify the Abacat runtime.'
    check_help "$release/scripts/usage.sh"
    check_help "$release/scripts/usage.sh" ledger sync
    check_help "$release/scripts/usage.sh" ui
    # Help skips the modules that open ledgers, collect reports or serve the UI.
    # Import their definitions without running any of these operations.
    node --disable-warning=ExperimentalWarning -e '
        const load = require("node:module").createRequire(process.argv[1]);
        for (const file of ["report.js", "lib/skills-ledger.js", "lib/ledger-store.js", "lib/ledger-query.js",
                            "lib/ledger-peer.js", "lib/ledger-schedule.js", "lib/install-summary.js"])
            load("./" + file);
        load("./dashboard/server.js").prepareDashboard();
    ' "$release/package.json" || fail "Could not load runtime modules from $release."
}

repair_collector() (
    [[ "$global" == false && "$OSTYPE" == darwin* && "$SCRIPT_DIR" == */abacat ]] || exit 0
    source "$SCRIPT_DIR/bin/node-path.sh"
    node --disable-warning=ExperimentalWarning -e '
        const dryRun = process.argv[2] === "true";
        const { repairMovedSchedule } = require(process.argv[1]);
        if (repairMovedSchedule({ dryRun })) {
            console.log(dryRun ? "Would update the scheduled collector path." : "Updated the scheduled collector path.");
        }
    ' "$SCRIPT_DIR/lib/ledger-schedule.js" "$dry_run"
)

caller_path="$PATH"
printf 'Wrapper: %s -> %s\n' "$link" "$launch"
if [[ "$legacy_cleanup" == true && "$code_only" != true ]]; then
    printf 'Legacy wrapper to remove: %s\n' "$legacy_link"
fi
if [[ "$global" == true ]]; then
    for tool in git tar rsync find mktemp install; do
        command -v "$tool" >/dev/null 2>&1 || fail "Install $tool and put it on PATH for --global."
    done
    printf 'Shared code: %s\n' "$lib_dir"
    [[ ! -L "$lib_dir" ]] || fail "Refusing a symbolic link at $lib_dir."
    # Keep the on-disk identity stable for upgrades and rollbacks.
    marker="$lib_dir/.aiusage-install"
    if [[ -e "$lib_dir" ]]; then
        [[ -d "$lib_dir" && -O "$lib_dir" ]] ||
            fail "Shared directory must be owned by the current user: $lib_dir"
        [[ "$(cd "$lib_dir" && pwd -P)" != "$SCRIPT_DIR" ]] ||
            fail 'The shared release directory must differ from its source checkout.'
        if [[ -e "$marker" || -L "$marker" ]]; then
            [[ ! -L "$marker" && -f "$marker" && -O "$marker" ]] &&
                [[ "$(< "$marker")" == 'aiusage shared release v1' ]] ||
                fail "Unrecognized installation marker at $marker."
        elif [[ -n "$(find "$lib_dir" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
            [[ ( -f "$link" || "$legacy_cleanup" == true ) && -f "$lib_dir/report.js" &&
               ( -f "$lib_dir/scripts/usage.sh" || -f "$lib_dir/usage.sh" ) ]] ||
                fail "Refusing to prune an unrecognized shared directory: $lib_dir"
        fi
    fi
    [[ "$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)" == "$SCRIPT_DIR" ]] ||
        fail 'Run --global from the Abacat Git checkout.'
    stage="$(mktemp -d "${TMPDIR:-/tmp}/abacat-install.XXXXXX")"
    trap 'rm -r -- "$stage"' EXIT
    mkdir "$stage/package"
    git -C "$SCRIPT_DIR" archive HEAD | tar -xf - -C "$stage/package" ||
        fail 'Could not extract the committed Abacat release from Git HEAD.'
    [[ -f "$stage/package/.rsync-exclude" ]] || fail 'The committed release lacks .rsync-exclude.'
    check_release "$stage/package"
    options=(-a --delay-updates --delete-after --chmod=a+rX,go-w
        --exclude-from="$stage/package/.rsync-exclude" --exclude=/.aiusage-install)
    if [[ ! -d "$lib_dir" ]]; then
        [[ "$code_only" != true ]] || fail "Shared directory disappeared: $lib_dir"
        install_step create "$lib_dir" /usr/bin/install -d -m 0755 -o "$(id -un)" -g "$(id -gn)" "$lib_dir"
    fi
    if [[ "$dry_run" == true ]]; then
        if [[ "$code_only" != true ]]; then
            if ! usable_wrapper "$link"; then install_shared_wrapper; fi
            if [[ "$legacy_cleanup" == true ]]; then install_step remove "$legacy_link" /bin/rm -- "$legacy_link"; fi
        fi
        # A dry run can preview a first install even when its parent paths are absent.
        target="$lib_dir"
        if [[ ! -d "$target" ]]; then mkdir "$stage/empty"; target="$stage/empty"; fi
        rsync "${options[@]}" --dry-run --itemize-changes "$stage/package/" "$target/"
        exit 0
    fi
    if [[ ! -e "$marker" ]]; then
        (set -o noclobber; printf 'aiusage shared release v1\n' > "$marker")
    fi
    rsync "${options[@]}" "$stage/package/" "$lib_dir/"
else
    check_release "$SCRIPT_DIR"
    if [[ "$dry_run" == true ]]; then repair_collector; fi
fi

[[ "$dry_run" != true ]] || exit 0
# A valid wrapper already launches the shared copy, even if it is root-owned.
if [[ "$code_only" != true ]] && ! usable_wrapper "$link"; then
    validate_primary
    if [[ "$global" == true ]]; then
        install_shared_wrapper
    else
        mkdir -p "$bin_dir"
        candidate="$(mktemp "$bin_dir/.abacat.XXXXXX")"
        trap 'rm -f -- "$candidate"' EXIT
        wrapper > "$candidate"
        chmod 0755 "$candidate"
        node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$candidate" "$link"
        trap - EXIT
    fi
fi
PATH="$caller_path"
validate_primary
check_help "$link"
repair_collector
if [[ "$legacy_cleanup" == true && "$code_only" != true ]] && managed_legacy_wrapper; then
    install_step remove "$legacy_link" /bin/rm -- "$legacy_link"
fi
install_mode=user
install_release="$SCRIPT_DIR"
if [[ "$global" == true ]]; then
    install_mode=global
    install_release="$lib_dir"
fi
resolved="$(type -P abacat || true)"
if [[ "$code_only" == true ]]; then
    path_status=unchanged
elif [[ "$resolved" -ef "$link" ]]; then
    path_status=ready
elif [[ -n "$resolved" ]]; then
    path_status=shadowed
else
    path_status=missing
fi
summary_args=(
    --mode "$install_mode"
    --wrapper "$link"
    --launch "$launch"
    --release "$install_release"
    --path-status "$path_status"
)
if [[ -n "$resolved" ]]; then summary_args+=(--resolved "$resolved"); fi
(
    source "$install_release/bin/node-path.sh"
    node --disable-warning=ExperimentalWarning "$install_release/lib/install-summary.js" "${summary_args[@]}"
)
if [[ "$code_only" == true ]]; then
    printf '[OK] Updated shared code. Wrappers are unchanged.\n'
    exit 0
fi

if [[ "$path_status" == ready ]]; then
    printf '[OK] Run abacat --help to get started.\n'
else
    if [[ -n "$resolved" ]]; then
        printf 'PATH selects another abacat first: %q\n' "$resolved"
    else
        printf 'The installed wrapper is not on PATH.\n'
    fi
    if [[ "$bin_dir" != *:* ]]; then
        printf 'To use this installation in the current shell, run:\n  export PATH=%q:"$PATH"\n' "$bin_dir"
    fi
    printf '[OK] Run the installed wrapper directly:\n  %q --help\n' "$link"
fi
