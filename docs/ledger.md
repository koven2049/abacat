# Local usage ledger

[简体中文](ledger.zh.md) · [Home](../README.md)

[Collect and verify](#collect-and-verify) · [Pair devices](#peer-snapshots) · [Inspect and recalculate](#inspect-and-recalculate) · [Backup and recovery](#backup-and-recovery)

Each account owns a ledger under `~/.ai/aiusage/ledger.sqlite3` by default.
Set `AIUSAGE_LEDGER_DB` for another path. Facts, revision history, identity and
backups stay with the account. Run the operator commands below from the checkout
or from the shared code directory.

Date-range reports use a time index on current entries. The next writable open
(for example, a normal sync) adds the index to an older ledger in one transaction.
Read-only access still works before the upgrade. Building the index leaves entries,
revision history and booked costs unchanged.

## Collect and verify

```sh
abacat ledger sync
abacat ledger status
abacat --since all --json
```

After the first sync, check source coverage, observation and entry counts,
and token totals in `status`. Check requests, credits, known USD and unpriced
requests in the report. Retry partial collection with `abacat ledger sync`.
Logs deleted before the first sync leave gaps if no readable copy remains.

If an upgrade reports `rulesPending: true`, [preview and apply a full rebuild](#inspect-and-recalculate)
and run `abacat ledger sync` again. Pending rules leave `lastSync` at the
previous calculation and pause scheduled uploads while collection continues.

On macOS, use `abacat ledger install-schedule` from the collecting account's
desktop session. The job runs about every 15 minutes to collect, send any
configured snapshot, and check for a scheduled backup. Maintenance reports backup
errors separately from collection results.

`ledger status`, `ledger sync` and `maintain` report `taskCoverage` for today and the previous two days
on this computer and in received SSH snapshots. Each entry in `gaps` identifies a device and source,
sessions without task metadata (`missingSessions` and `missingTokens`), and the difference between
daily and session token totals (`ungroupedTokens`). An empty list covers received usage only. Check each
device's last sync separately. A failed check returns `null`. Scheduled collection logs gaps and failures.

The local ledger keeps extracted task records when logs rotate, become unreadable or need reclassification.
Entries without supporting source records no longer supply shared names. The receiver matches anonymous
metadata by ledger, source and session to retain tasks still referenced by recent usage. Name sharing
remains a separate sender setting.

Ledger sync also updates [skill invocation counts](skills.md). Full ledger backups include these records.
The standalone pi and DSH session reports use session IDs in the `title` field.

## Peer snapshots

New devices use [signed HTTPS uploads](dashboard.md#add-a-device) and do not need this section. The rest covers legacy SSH pairing and compatibility maintenance.

### Pair and verify

Both accounts need access to `abacat`. In the collector account, verify the
receiver's SSH host key in the known-hosts file and confirm that the existing
SSH key permits a non-interactive login.

The examples use `laptop` as the collector's peer ID and `viewer@desk` as
the receiving account's SSH destination. Replace both values before running
the commands. For an existing collector, keep the `Local ID` shown by `abacat peers`.

1. In the receiving account, allow the collector's ID. Keep any other allowed
   IDs you still need in the comma-separated list.

   ```sh
   abacat peers setup --receive-from laptop
   ```

2. In the collector account, set the destination, collect usage and push it.
   SSH checks the remote `PATH` and standard CLI or managed dashboard paths
   automatically. If the command cannot be found in a custom installation or
   extracted ZIP, use `--remote-cli '/path/to/scripts/usage.sh'` with the absolute
   path to the receiver's script.

   ```sh
   abacat peers setup --id laptop --push-to viewer@desk
   abacat ledger sync
   abacat peers push
   ```

3. The sender prints `saved` or `already has` when the receiver confirms
   delivery. In the receiving account, check **Received snapshots** with
   `abacat peers`, then read the daily totals.

   ```sh
   abacat --peer laptop --since 7d
   ```

For two-way sync, repeat with the roles reversed. Scheduled collection pushes
automatically. If a push fails, the receiver keeps its last snapshot and the
next scheduled run retries. Use `abacat peers --json` for settings, last push
status and received snapshots. Add `--json` to the daily report for JSON.

### Settings and upgrades

Run `abacat peers setup` without flags for prompts or with `--help` for
scriptable options. Settings are stored next to the ledger in `peers.json`
(`~/.ai/aiusage/peers.json` by default). SSH uses batch mode and strict host
verification with forwarding disabled.

- Set the SSH port (1–65535) with `abacat peers setup --port 2222`. Use
  `--port ''` to restore the SSH default. Connection tests, manual pushes
  and scheduled jobs share this setting.
- Use `--push-to ''` to stop sending and `--receive-from ''` to stop receiving.
  Enter `-` at the corresponding prompt in the setup wizard.
- When migrating the CLI name, update the sender first. SSH looks for
  `abacat` on the remote `PATH`, then `aiusage`. If `pushTo.cli` points to
  `/usr/local/bin/aiusage`, `/Users/<user>/.local/bin/aiusage` or
  `/home/<user>/.local/bin/aiusage`, SSH uses `abacat` in the same directory
  if present. It uses the old path only if the new one is absent. Other
  absolute paths are used as configured. Run
  `abacat peers setup --remote-cli ''` to restore `PATH` lookup, then verify
  delivery with `abacat peers push`.
- When adding a new source, update the dashboard and receiving CLI before
  the sender. Older receivers reject snapshots with unknown source IDs.

### Project names and session titles on another computer

Update the receiving CLI and dashboard first, then the sender. Check the destination in
`abacat peers`. For a trusted SSH account, run these commands on the sender.

```sh
abacat peers setup --task-names on
abacat peers push
```

This option defaults to off. Manual and scheduled pushes include project display names and
trusted standalone titles for this destination. Changing the destination, port, remote CLI or
sender ID resets the option. To remove current names on the receiver, use
`abacat peers setup --task-names off` and push again. Existing backups keep their ciphertext.
Configure each direction separately. Signed HTTPS uploads always use anonymous task metadata.

### Sharing tool statistics

Tool statistics require separate consent and default to off. Update both ends, run
`abacat peers setup --tool-stats on` on the sender, then run `abacat peers push`.
Manual and scheduled pushes to this SSH account include the last 90 calendar days of tool,
MCP and Skill names, pseudonymous session IDs and numeric statistics. This adds no messages,
arguments, commands, result content or paths. The receiver encrypts this data separately.
Regular snapshots, HTTPS uploads and onward pushes exclude it. Changing the destination,
port, remote CLI or sender ID resets consent. Run `abacat peers setup --tool-stats off` and
push again to clear the current copy. Existing backups keep their ciphertext. An older
receiver or an oversized payload can leave tool statistics unconfirmed while usage syncs.

### Snapshot coverage

The first push sends all daily totals in the sender's time zone. Later
pushes normally send the last 90 days and preserve earlier days on the
receiver. A full push runs after seven days or when older data changes.
Large snapshots can span several date windows, each capped at 16 MiB.
The receiver updates once all parts arrive. SSH receivers bind each
sender ID to the ledger UUID they first receive.

New snapshots can include a host name. The dashboard uses any device alias
first, then the reported host name. Older devices remain identifiable by
their SSH host or peer ID. Authorization, delivery and queries use the peer
ID. When a device has both an SSH snapshot and an authorized [signed HTTPS
snapshot](dashboard.md#add-a-device), the dashboard uses the signed one.
Revoke that upload authorization before switching the device back to SSH.

A snapshot can include 24 consecutive hours through the hour of `lastSync`
and totals for the preceding 25 hours.
Daily and hourly data share a revision. In multipart uploads, only the
last part carries hourly data. To fit the size limit, senders omit hourly
model costs first, then hourly agent detail, earlier totals, hourly cache counts,
and finally the most recent 24 hours. If the report still exceeds the limit, the sender
retries with hourly data after dropping session diagnostics, then session groups if needed. Daily rows retain cache totals.
A v1 fallback carries legacy daily rows only. See the [snapshot contract](api.md#peer-snapshots)
for fields and validation.

The [mobile dashboard](dashboard.md#mobile-dashboard) aligns hours to its
time zone, using elapsed hours across midnight and daylight saving changes.
**Today** takes its totals from the daily report and plots hours from midnight
through the current hour. The 24-hour view sums reported usage from the current
hour and the preceding 23 hours. Missing hours leave gaps and mark the total as
incomplete. Session totals count in the hour of their recorded time.

Daily reports remain available when compatible hourly data is missing.
With hourly totals alone, daily rows cannot fill missing agent or model
detail. Older snapshots may show model token counts with unknown costs.
After [upgrading](maintenance.md) the sender, receiver and dashboard, the
next successful collection and push supplies model costs for the rows it sends.

## Inspect and recalculate

Use `node report.js --help` for available reports. The daily JSON groups
by local date and source. `modelTokens` and `modelCosts` use the same model
keys, and costs sum known amounts from the selected revision, including any
applicable adjustments. See the [daily JSON contract](api.md#local-daily-json)
for the missing-data flags.

Preview a rebuild before applying it. The preview shows changes and conflicts
with manual adjustments. To apply, pass `--apply` with a reason.

```sh
node ledger.js rebuild
node ledger.js rebuild --apply --reason "Use updated collector rules"
```

Use `node ledger.js rebuild --help` for scope filters and price-file options.
If the latest revision is a rebuild, preview its reversal with
`node ledger.js restore REV`, where `REV` is the revision immediately before
the rebuild. Applying the reversal creates a new revision.

An administrator can record a verified adjustment with `node ledger.js adjust`
and reverse it with `node ledger.js undo`. Read each command's help to provide
its required identifier and reason. Saved events and corrections both count in
a report. The built-in price seed and local overrides are covered in [pricing](pricing.md).

## Backup and recovery

Create a consistent SQLite snapshot at a new path. Verify its identity,
integrity, revision and totals before recovery.

```sh
node ledger.js backup "$HOME/usage-backup.sqlite3"
AIUSAGE_LEDGER_DB="$HOME/usage-backup.sqlite3" abacat ledger status
AIUSAGE_LEDGER_DB="$HOME/usage-backup.sqlite3" node ledger.js report daily
```

Scheduled maintenance stores automatic backups under `~/.ai/aiusage/backups/` as
`YYYY-MM-DD.sqlite3` (UTC date). By default it creates a backup every 7 days and
keeps at most 1 automatic backup. To customize, place `backup.json` next to the
ledger (for example `{"intervalDays": 7, "keep": 1}`) or set
`AIUSAGE_BACKUP_INTERVAL_DAYS` and `AIUSAGE_BACKUP_KEEP` (environment variables
override `backup.json`; set either to `0` to disable automatic backups).

Stop collection and close other ledger connections. Move the old database
and its `-wal` and `-shm` files together to a separate directory. Copy the
verified snapshot to the ledger path, check the reports, then resume collection.
Keep the old files until verification succeeds.
