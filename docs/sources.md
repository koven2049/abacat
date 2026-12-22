# Data sources

[简体中文](sources.zh.md) · [Home](../README.md)

Run `abacat ledger sync` as the account that runs the clients. Abacat can only
collect usage the clients record and retain. Open **Sources** on the dashboard
to see supported versions, collection status, and coverage gaps by device.

## Sources on other computers

[Connection Assistant](dashboard.md#add-a-device) checks common locations and remembers verified custom locations on that computer. Manual settings take priority. Undetected agents stay hidden. If an agent has no usage yet, sync again after using it.

To add a missing source, select the agent’s usage folder or database file on that computer. Locations outside the home directory require local approval. Choose a location containing valid usage records. Symbolic links are unsupported. If reading fails, check account permissions and the log format. Paths and raw logs stay on the computer.

## Supported logs

| Source ID | Default locations | Counts and estimates |
| --- | --- | --- |
| `claude` | `~/.claude/projects`, `~/.config/claude/projects` | Requests, tokens, reported cost when present, and API estimates. Replayed calls are deduplicated. |
| `codex` | `~/.codex/sessions`, `~/.codex/archived_sessions` | Cumulative `token_count` events become request deltas. Uses retained charge or a model estimate. |
| `workbuddy` | `~/.workbuddy/projects` | Tokens and credits when emitted by the client. |
| `kimi` | `~/.kimi-code/sessions`, `~/.kimi/sessions` and the [Kimi Work desktop runtime](../providers/kimi.js) | Usage records or legacy status deltas. Copied prefixes count once. Catalog rates are estimates. |
| `qoder` | `~/.qoder/projects`, `~/.qoder-cn/projects` | Subscription credits when recorded, or requests from newer CLI logs. Token Plan is a request count. |
| `zcode` | `~/.zcode/cli/db/db.sqlite` | SQLite usage rows. Some client versions omit fields or use different tables. |
| `pi` | `~/.pi/agent/sessions`, `~/.multica/pi-sessions` | Session v3 JSONL. Reported cost or catalog estimate. |
| `dsh` | `~/.dsh/sessions`, `~/.multica/dsh-sessions` and projection cache | Detailed v4 Zstandard events. Session-level estimates fill gaps when totals match. |
| `antigravity` | `~/.gemini/antigravity/conversations`, `~/.gemini/antigravity-cli/conversations` | Desktop and CLI usage metadata. Estimates require usable exact model evidence. |
| `opencode` | `~/.local/share/opencode/opencode.db` | Assistant messages and V2 context compaction usage. Recorded USD or catalog estimates. |

On Windows and Linux, the logs must use a supported format and path. macOS
desktop paths apply only on macOS. See the [pricing guide](pricing.md) for how
recorded and estimated amounts are reported.

## Orca session matching on macOS

Collection opens `~/Library/Application Support/orca/agent-session-domain.db` read-only to
identify local Claude Code, Codex and Antigravity sessions created by Orca. The ledger retains only
the agent type and an opaque session key for this association, even if Orca clears its history.

Token, request and cost totals still come from the underlying agent logs. Each session
counts once and stays with the platform that created it when resumed elsewhere. Imported sessions,
remote sessions and records without a native session ID receive no Orca label. Missing
agent logs contribute no estimated usage.

## Task analysis metadata

`abacat ledger sync` identifies projects from working directories and repository URLs in session
records. Sessions without a URL use the single known URL for that directory, or the directory
itself when URLs conflict or are missing. Collection, reporting and the dashboard never inspect
project `.git` files or directories and do not require Git.

Task metadata also includes trusted standalone titles, timestamps and dedupe keys for user prompts. Only the project identity, title, category and turn times are stored; prompt and reply
text is never stored. Task metadata is anonymous by default. A sender may also share display
names and standalone titles with a [trusted SSH destination](ledger.md#project-names-and-session-titles-on-another-computer).
Full paths and Git URLs stay local. Claude Code uses a manual title first, then an existing
`ai-title` checked against the first prompt. Codex also reads thread
titles from `session_index.jsonl` and `state_*.sqlite`; DSH accepts only `provider` titles; Kimi reads
the working directory in `state.json` and `turn.prompt`/`turn.steer`; ZCode reads its session table
and `real_user` prompts; Antigravity reads conversation summaries and `USER_EXPLICIT` inputs.

Before sharing, the sender checks Codex and Antigravity titles against the first prompt and
verifies the ZCode title source. It omits unconfirmed titles, prompt copies, paths and suspected
credentials. The project label uses the repository short name or the final directory name.

## Test and configure sources

1. Sign in as an administrator and open **Sources**. Use **Refresh** for one
   source or **Refresh all** for every enabled source on the dashboard host.
   The page shows the last result and time, including after a restart. Other
   devices show their last report and cannot be checked from this page.
2. Read the light beside **Refresh**. Gray means the source has yet to be
   checked, green means at least one path yielded a compatible usage record,
   and red means the check failed. The card shows the reason for a failure.
   Sampling is read-only and may miss sparse records.
3. Import usage with **Usage → Collect now**, or wait for the next scheduled
   ledger sync. Dashboard collection and repricing jobs time out after 15 minutes.

Use **Edit** to move an existing source and keep its ID and history. Use
**Add agent** for another source in a compatible format. Enter one directory
per line under the dashboard user's home, such as `~/my-agent/sessions`.
For ZCode and OpenCode, enter one SQLite file per source. You can save paths
before the client writes the logs. **Test** checks a draft without replacing
saved results. Saving an enabled source runs the check again.

Paths must be separate and must not pass through symlinks. Protected directories
such as `~/.ssh`, `~/.cloudflared`, `~/.abacat-service`, `~/.config/gcloud`,
and `~/.docker` are blocked. A source with a blocked path is disabled until you
choose a permitted path or use **Restore defaults** for a built-in source.
Disabled agents keep their paths and history. To query a source by the ID
shown on its card, run `abacat <id> daily --json`.

## OpenCode

Set `XDG_DATA_HOME` to change the data directory or `AIUSAGE_OPENCODE_DB`
to select the file directly. The collector opens the database read-only.

It counts assistant usage from V1 `message` and V2 `session_message`, plus
separately recorded V2 context compaction usage. A message with the same ID
in both versions counts once. It excludes message parts, session totals,
legacy JSON files, and skill activity.

Reasoning tokens count as output. Cache reads and writes are tracked separately.
Recorded USD amounts, including zero, take precedence. A missing amount uses
the catalog estimate where available and otherwise stays unknown.

On setups with peer snapshots, upgrade the dashboard and receiving CLI before
the senders. If `abacat ledger status` shows `rulesPending: true`, follow the
[ledger upgrade steps](ledger.md#collect-and-verify).

## Configuration and reader details

- The dashboard and CLI share `~/.ai/aiusage/sources.json` for the current account.
  Its version 1 `sources` array stores path overrides and additional agents.
  Each entry has a stable `id`, `name`, immutable `format`, `paths`, and optional
  `disabled` flag. The chosen format supplies parsing, billing, and deduplication.
- `~/.ai/aiusage/source-checks.sqlite3` stores results by dashboard state directory.
  It uses hashes to match sources and settings and stores neither raw paths
  nor log content. SQLite checks use ordinary tables with the schema marked
  untrusted.
- The JSONL line limit is 32 MiB. Collection skips overlong lines and retries
  unfinished lines on the next scan. DSH caps the compressed Zstandard frame,
  decoded frame, and decompression window at 32 MiB each. An over-limit frame
  stops that file's scan and preserves earlier records. On POSIX systems the
  Qoder model-name cache uses owner-only permissions.
- See the [registry](../providers/index.js) for provider settings and the
  [provider guide](providers.md) to add a reader for a new format.
