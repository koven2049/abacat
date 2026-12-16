# Skill invocations

[简体中文](skills.zh.md) · [Home](../README.md)

Run `abacat skills` to count skill invocations across supported clients, or
`abacat codex skills` to report on one client.

| Option | What the report includes |
| --- | --- |
| `--since DATE\|Nd\|all` | From the start day through today, both inclusive in local time. The default `30d` starts 30 days ago. For example, `--since 3d` on November 18 starts at midnight November 15. Use `all` for retained history. |
| `--strict` (default) | Exact matches to skill names found recursively in `~/.agents/skills`, including symlinked directories with a `SKILL.md`. An empty or missing directory matches no skills. |
| `--full` | Include built-in and uninstalled skills, plus invocations with unknown names. |
| `--include-inferred` | Explicit invocations plus eligible reads of a single `SKILL.md`. The default counts explicit events only. |
| `--json` | Counts and coverage as JSON. |

The command reads the local ledger after the first skill sync and scans local
logs before that. Run `abacat ledger sync` to refresh now. If installed, the
collection task refreshes skills alongside usage about every 15 minutes.
Recorded events stay in the ledger after client logs are pruned and are
included in ledger backups. Query options apply to the report.

## Read the results

The table shows each skill's total beside its name, highest totals first.
Rows with equal totals are sorted by name. A zero means Abacat could read the
source and observed no matching invocations. A dash means the count is
unavailable. An asterisk marks partial coverage, with gaps listed below.

With `--include-inferred`, `5 (~2)` means five invocations, two of them
inferred. Within a turn, Abacat groups reads of the same skill, merges chunked
reads, and prefers explicit events. It excludes inferred reads when the same
skill was edited in that turn. Independent explicit calls with distinct event
IDs count individually. An explicit call whose name cannot be recovered
adds to invocation totals under the unknown-name row in `--full`.

<details>
<summary>Evidence by client</summary>

| Client | Evidence and coverage |
| --- | --- |
| Claude, Codex | Claude logs Skill tool calls and marked skill loads. Codex logs client-selected skill markers. |
| WorkBuddy, Qoder | Skill tool calls and marked preloads or loads. WorkBuddy's session index can flag deleted sessions in the selected period. |
| ZCode | Completed tool usage linked to session arguments. Forked copies of one original message count once. A copy can recover the event if it carries the original ID and timestamp. Dates with only desktop index tasks and no invocation events have partial coverage. |
| Kimi | Newer wire logs record Skill calls and activation markers. A marker that mirrors a Skill call adds no count. Older wire logs and successful Kimi desktop reads of built-in skills support inference. Background skill summary tasks are excluded from inference. |
| DSH | Skill tool arguments and manual activations marked `skill-invocation` in v4 session details. The usage cache cannot supply missing skill events. |
| pi | v3 tool reads support inference. |

Plain messages, skill listings, and dollar signs in prices do not establish
invocations. Inference requires a tool argument that identifies the read of
one `SKILL.md` in a skill directory.

</details>

<details>
<summary>JSON fields</summary>

- `interval` gives the start and end dates and time zone. Its `start` is
  `null` for all retained history. `scope` is `strict` or `full`.
  `mode` is `explicit` or `include-inferred`.
- `coverage` gives each source's status and notes. Sorted `rows` contain
  `name`, `bySource`, and `total`. Unknown names are `null`.
- `subtotals` and `total` give per-source and overall counts. Count objects
  have numeric `explicit`, `inferred`, and `total` fields. Unavailable counts
  are `null`. `skillCount` counts known names only.
- `syncedAt` gives the ledger sync time, or `null` when reading logs directly.

</details>

Run `abacat skills --help` for options or `abacat SOURCE skills --help`
for client-specific notes.
