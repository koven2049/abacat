# API and consumer contracts

[简体中文](api.zh.md) · [Home](../README.md)

- **Read usage** — [Local report](#local-daily-json) · [Read-only API](#external-read-only-https-api)
- **Manage the dashboard** — [Prices](#dashboard-price-management) · [Devices](#dashboard-device-controls) · [Sources](#dashboard-source-controls)
- **Sync and display** — [Snapshots](#peer-snapshots) · [Mobile dashboard](#mobile-dashboard-session) · [iPhone widget](#iphone-lock-screen-widget)

## Local daily JSON

Run this command in the source or shared installation directory to read all retained history.

```sh
node report.js daily --json
```

Use `--since YYYYMMDD` or `--since YYYY-MM-DD` to set the first local date.
Both endpoints count. For example, `--since 7d` includes the seven preceding calendar days and today, eight days in total.
Use `--since all` for all retained history. Invalid dates produce an error on stderr and a nonzero exit code.

Each ledger result includes `generatedAt`, `granularity: "daily"`, `since`,
`revision`, `ledger_id`, `tenant_id`, `lastSync`, `rows`, `requested` and `failed`. `lastSync`
is the UTC time of the most recent collection. Reading or querying a ledger
does not change it. When calculation rules are pending, the report also carries
`rulesPending: true` and marks the selected sources in `failed` until a rebuild.
Direct Claude Code and Codex previews before import omit
`lastSync` and ledger identity. `rows` groups by `date` and `source`:

| Fields | Meaning |
| --- | --- |
| `date`, `source`, `models` | ISO local day, provider ID and model strings. |
| `requests`, `totalTokens`, `inputTokens`, `outputTokens` | Counts supplied by the provider. |
| `cacheCreationTokens`, `cacheReadTokens`, `modelTokens`, `modelCosts` | Cache counts and optional per-model token counts and USD amounts. |
| `costUSD`, `unknownPriceRequests`, `costBasis` | Estimated or recorded USD, additional requests without a rate, and an optional estimate qualifier. |
| `credits`, `tokenPlanRequests` | Optional credits and requests without reported token data. |

`models` omits paths, URLs, labels longer than 256 UTF-16 code units, and names
containing control or format characters. The per-model maps also omit `unknown`
and `<synthetic>`. These records still count toward the daily totals for requests,
usage and cost by source.

When present, `modelCosts` has the same model IDs as `modelTokens`. Each value
has `costUSD` (a finite number or `null`) and `costPartial` (a boolean). The amount
sums the model's known ledger costs. `costPartial: true` means some or all of
the model's costs are unavailable. If none are known, `costUSD` is `null` and
`costPartial` is `true`. A known zero is `0`.

For example, a consumer that needs a current batch can require a `lastSync` on the same local day and at most 15 minutes old.
If it is stale, run `node ledger.js sync` and query the same range again.
A fresh empty result can represent a day with no activity. Without a fresh
ledger, an empty or partial result cannot establish absence of usage.
Use separate credentials for downstream uploads and internal APIs. Keep
Abacat read tokens scoped to this dashboard.

## Dashboard tool and skill rankings

With a [guest ranking source](dashboard-deploy.md#show-tool-rankings-from-another-dashboard),
guest requests use that dashboard's report. A source failure or a device mismatch returns 503.

Signed-in guests can use `GET /api/v1/tools` with or without `format=mobile`. Both return the mobile ranking fields with original tool, MCP server and skill names. Guests can filter by date, device and agent. Requests with `project` or `diagnose=1` and writes to `/tools/actions` return 403.

- `GET /api/v1/tools` returns the full tools, MCP and Skill report for administrators for `preset` (`today`, `24h`, `yesterday`, `7d`, `30d`, `90d`, default `30d` when dates are omitted) or paired `from`/`to` (up to 90 inclusive days), plus optional `device`, `agent`, `project`, and `diagnose=1`. The desktop dashboard sends the shared date range, initially `7d`. Desktop reports include the latest sync within the selected devices in `range.lastSync` (ISO string or `null`). The response includes `range`, `diagnosed`, `filters`, `coverage`, `summary`, `rankings` and `impacts`; `recommendations` is computed on demand when `diagnose=1`. Coverage separates analyzed ledger sessions from missing local logs and unavailable remote details. Recommendation `sessionKeys` include only navigable sessions in scope. Skill `assocRequests` and `assocTokens` are `null` when attribution is unavailable.
- Administrators can request `GET /api/v1/tools?format=mobile` with the same date, device and agent filters. The response contains only `range`, `filters` (devices and agents), `coverage`, `summary` and `rankings`. Ranking rows and nested MCP tools omit `sessionKeys` and `agents`. Mobile requests skip diagnostics and impact comparisons and reject `diagnose=1` or `project` with HTTP 400.
- `PUT /api/v1/tools/actions` requires a same-origin administrator session and accepts `{"key":"<actionKey>","ruleId":"<ruleId>","status":"optimized|dismissed|snoozed|active"}`. When marking a recommendation, return its `deviceId`, `projectKey`, `agent`, `category`, `targetName`, `targetKind` and `cohort` unchanged. Impact comparisons use matching samples over the 30 days before and after each marker independently of the selected dates. Insufficient evidence keeps the verdict at `collecting`.

## Dashboard price management

These endpoints require an administrator session. Writes must be same-origin.
The external read-only API does not expose the ledger’s list of unpriced models.

- `GET /api/v1/prices?review=all` includes models from visible devices.
  Set `review` to `pending`, `conflicts` or `matches` to filter the list.
  The `review` object counts detected models and groups per filter before search.
  Use a conflict's exact `choices[].model` and `version` with
  `PUT /api/v1/prices/<model>` and `{"keepKey":"<choice>","version":"<version>"}`.
  A stale selection returns 409. Search includes original names in `matches`.
- `GET /api/v1/prices/targets?model=<model>&q=<query>` lists eligible prices
  from the local and bundled catalogs.
- `PUT /api/v1/prices/<model>` accepts either `{"aliasOf":"<target>"}` or manual
  rates. Saving input and output rates replaces a link. Linked entries identify
  their pricing source in `aliasOf`.
- `POST /api/v1/prices/refresh` accepts `{}` or `{"model":"<model>"}`. Poll
  the same path with `GET`. In `result`, `fetchFailed` indicates an upstream
  failure, `unmatched` lists catalog misses and `unresolved` lists models
  still lacking reliable, complete rates. Check `changed` for local writes
  even on failure since bundled prices can fill gaps.

## External read-only HTTPS API

1. Open **Manage → Read-only API tokens**, enable the API and select **Create token**. Enter a name, set an expiry of 1–365 days, select the required scopes and click **Create**.
2. Save the token in a secret store. It appears once. The server stores only its SHA-256 digest. Revoke a lost token immediately.
3. Copy the dashboard address from **Manage → API guide**. Use the configured HTTPS `--origin` remotely or loopback on the dashboard host.
4. Send `Authorization: Bearer <token>` in the request header. Tokens grant read access only within their scopes. Keep them out of URLs, scripts and logs.

| GET path | Required scope | Query |
| --- | --- | --- |
| `/api/v1/ext/usage` | `usage:read` | Defaults to the dashboard's local day. Choose one of `date=YYYY-MM-DD`, `preset` (`today`, `yesterday`, `7d`, `30d`, `90d`), or inclusive `from` and `to` dates (up to 90 days ending no later than today). |
| `/api/v1/ext/prices` | `prices:read` | Optional model or provider search `q`, `limit` (default 50, capped at 200) and zero-based `offset`. Rates are USD per million tokens. |
| `/api/v1/ext/sources` | `sources:read` | No parameters. Returns provider and device collection status. |

Example request with a placeholder and selected fields from each JSON response:

```http
GET /api/v1/ext/usage?preset=7d HTTP/1.1
Host: usage.example.com
Authorization: Bearer <token>
```

```json
{"sources":[{"id":"local","totalTokens":1200,"costUSD":0.03,"costPartial":false}]}
```

`GET /api/v1/ext/prices?q=example&limit=1&offset=0`

```json
{"total":1,"items":[{"model":"example","rates":{"input":1,"output":2}}]}
```

`GET /api/v1/ext/sources`

```json
{"sources":[{"id":"codex","status":"ready"}]}
```

`200` returns JSON. `400` means invalid input, `401` needs a valid token,
`403` means the origin or scope was rejected and `404` means the API is off
or the route is unknown. Each token allows 60 requests per minute. For
`429`, wait the number of seconds in `Retry-After`. For `503`, check the
data source. Errors may include a `requestId`.

<details>
<summary>Manage tokens and pause or resume API access</summary>

The API defaults to off. The startup flag `--enable-external-api` supplies the initial setting.
Changes saved in the dashboard take precedence and survive restarts. Turning the API off immediately pauses
external reads and web issuance. Administrators can still list and revoke tokens.
Re-enabling the API restores unexpired, unrevoked tokens. Browser sessions and signed uploads authenticate
separately. See `abacat ui token -h` for local management.

An administrator session can use these endpoints.

- `GET /api/v1/tokens` lists tokens. `PUT /api/v1/tokens/settings` accepts `{"enabled":true}` or `{"enabled":false}`. Both return `{enabled, tokens}` without token values.
- `POST /api/v1/tokens` creates a token and returns its value once. `DELETE /api/v1/tokens/<id>` revokes it.

</details>

## Dashboard device controls

Once the dashboard receives a remote snapshot, usage, device and source lists omit the host if it has no local ledger.

The administrator dashboard prefers device aliases, then reported hostnames.
External usage and source views do not automatically use reported hostnames as
display names. Manual aliases and existing IDs remain visible, including SSH
identifiers used by older devices.

These operations require an administrator session. Tests and pushes are limited to preconfigured outgoing SSH targets.

- Send a same-origin `POST /api/v1/devices/enrollment` over HTTPS. Optional fields are `name`, `history` (`all` or `today`) and `autoSync`. For reauthorization, use `replaceId` for the existing ledger. Only the creation response includes the one-time code and its expiry.
- Poll `GET /api/v1/devices/enrollment/{requestId}` with the returned request ID. States are `pending`, `linked`, `synced`, `empty` and `expired`. Linking and receiving the first summary are separate events. Agent summaries contain only built-in IDs and `ok`, `empty` or `blocked`.
- `GET /api/v1/device-sync` returns device IDs, names, transport, address, last collection, receipt and push times, status and `canPush`.
- Send same-origin JSON `{"id":"<device ID>"}` to `POST /api/v1/device-sync/test` or `POST /api/v1/device-sync/push`. Success returns `{"ok":true}`. Concurrent requests return 409, connection or push failures 502, and timeouts 504.

## Dashboard source controls

Use an administrator session and submit same-origin JSON. External tokens cannot run tests or read custom paths.

| Action | Endpoint | Parameters and result |
| --- | --- | --- |
| List sources | `GET /api/v1/sources` | Returns the catalog and latest checks. |
| Scan | `POST /api/v1/sources/scan` | Send `{}` for all enabled sources or `{"id":"codex"}` for one. |
| Test a draft | `POST /api/v1/sources/test` | Returns `ok`, `code` and `checkedAt`. Saved checks remain intact. |
| Save | `PUT /api/v1/sources/config` | Supply `name`, `format` and `paths`. Include the existing `id` for updates. Use `paths: null` to restore built-in defaults. |

Only the dashboard API returns `singleDatabase`. When true, pass one SQLite file in `paths`. Other formats accept directories. See [Sources](sources.md).

Saves and scans return the catalog. Each source's `check` retains the latest completed result across restarts.
It is `null` for unchecked or disabled sources and after a change of format or paths. Disabled sources report `disabled`.

## Cache analysis

Administrators can call `GET /api/v1/usage/cache?from=YYYY-MM-DD&to=YYYY-MM-DD`.
Dates and optional `device` and `rolling=1` parameters match session analysis.
Each entry in `rows` has `agent`, `agentName`, `model`, and `cache`. Requests count toward
the agent and model that actually served them, even when a session switches models.
Unattributed counts use `model: null`. Top-level `partial` flags incomplete counts or
grouping. Per-row `cache.partial` flags incomplete savings. Read share divides a group's
reads by all reads in scope. Hit rate divides them by that group's input tokens.
External tokens and widgets cannot access this endpoint.

Signed-in clients can append `cache=counts` to cache analysis, session analysis (including
presets and `scope=1`), and `format=mobile` usage requests. Each `cache` then contains only `input`,
`read`, and `write`. Costs, hit-rate counters, and top-level coverage flags are unchanged.
Omit the parameter to get the full cache data.

## 2026 year in review

`GET /api/v1/usage/year-review` uses the same-origin administrator session. It returns a
self-contained HTML attachment (`abacat-2026.html`, private, no-store), or 204 if there are
no 2026 records. Pass `lang=en` for English. It includes all visible devices, regardless
of dashboard filters. Guests receive 403 and signed-out requests receive 401.
External read tokens do not grant access.

The dashboard passes `preview=1` to display the HTML report inline, or a message when
there are no records. **Download images** creates one `abacat-2026.zip` in the browser
with five 1080 × 1440 PNG files only. It does not request the data again.

## Usage comparison

Signed-in administrators and guests can request `GET /api/v1/usage?format=compare&preset=7d` on the dashboard origin.
Use a usage preset (default 7 days) or an inclusive `from` and `to` range of up to 90 days.
The response bounds describe the selection. For 1–13 days, `sources[].daily` also includes the preceding equal interval. Limit totals to the selected dates.
For visible devices only, `daily[].tools` includes agent totals, request counts, `modelTokens` and, where available, `modelCosts` with `costUSD` and `costPartial`.
This dashboard session format omits session content and per-model request counts.

Desktop panel, comparison, session, tool and task requests accept `preset=24h`.
Like the phone, it includes the current hour and the preceding 23 hours. Comparison returns
`rolling: true`, 24 `hourStarts`, aligned `hourly` values and an empty `daily` array.
Session details and cache requests use `from`, `to` and `rolling=1`. Tool and skill day totals
that cannot be split at the cutoff are omitted and flagged with `coverage.rollingPartial: true`.
Remote task rounds are unknown when only overlapping daily totals are available.
`preset=yesterday` still selects the previous calendar day.

For a selection of today or yesterday, including equal `from` and `to` dates, the response includes
`hourStarts` and `elapsedHours`. The hour starts are ISO timestamps on the same dashboard-local
calendar axis as the usage panel, including daylight saving transitions. `elapsedHours` counts
starts through the current hour. Each visible device's `hourly` array aligns with `hourStarts`.
An entry is `null` for an unreported or future hour, or contains `totalTokens`, `costUSD` and
`costPartial`. Where a breakdown is available, `tools` uses the daily tool fields with
`requests` included when known. An empty `tools` array denotes a reported hour with no agent usage.
An omitted `tools` field indicates that only the device total is available. The hourly data covers
the selected day. `daily` still provides the preceding interval.

## Session analysis

Desktop admins can add `names=1` to a session list request. Each row gets an `identity` with nullable `projectId`, `projectName`, `title`, `parentId`, `parentTitle`, `rootTitle`, `nativeId` and `parentNativeId`. Only DSH sessions collected on the dashboard host can populate the native IDs. A child can supply its parent’s native ID even when the parent log is missing. Remote sessions and other sources return null for both fields. Parent references identify the immediate parent. Nested sessions can also carry the root title. Costs stay per session. Guests, external tokens and widgets cannot access names or the following routes.

- `GET /api/v1/session-ai` returns `{baseURL, model, hasKey}`. Same-origin `PUT` accepts `{baseURL, model, apiKey}`. An empty key retains the saved key only at the same URL. Use `DELETE` to remove settings. Requires loopback or the configured HTTPS dashboard.
- `GET /api/v1/usage/session-diagnosis` requires a session detail query with an ID and dates. Returns numeric statistics in `summary`, costs by model in `models` and the highest-cost hour in `peak` when available. Same-origin `POST` accepts only `{"language":"zh"}` or `{"language":"en"}`, rebuilds the summary from the ledger and sends only those statistics to the configured model. It adds `ai` with text, model, input/output token counts, cache status and the estimated analysis cost in `costUSD`.

Signed-in administrators can request `GET /api/v1/usage/sessions?from=YYYY-MM-DD&to=YYYY-MM-DD`.
To open the session list, send `preset` (`today`, `24h`, `yesterday`, `7d`, `30d`, `90d`) or add
`scope=1` to paired `from` and `to` dates. Both accept an optional `device` and return
a `scope` containing `from`, `to`, `today`, `timezone` and visible `devices`.
For other filters and session details, use explicit dates without `scope`.
Session list items and details use the optional `entryPoint` field to identify the
platform that created a session. Currently the only supported value is `"orca"`.
Both phone and desktop views filter on this field locally. Sessions without it count toward
the overall totals and stay out of the cross-platform panel. Model breakdowns aggregate
`totalTokens`, `costUSD` and `costPartial` by `model` across matching `sessionUsage` segments
for the selected dates and visible devices.
Both days count toward the 90-day limit. Optional filters are `device`, `agent` and `model`.
Use `rolling=1` for the 24 hours ending with the current hour. The response includes
`sessions` and `partial`, excluding hidden devices. Rows contain an opaque `id`, device,
agent, models, last activity, request count, tokens, cost estimate and cache totals.
Lists may include `durationMs`. Pass `id` for one `session` in that range. Details can include
timings in milliseconds, output speed and latest context usage. Local logs can also supply
estimated token categories and a timeline. Known gaps in recorded time set `timingPartial: true`.
Missing metrics are omitted. External API tokens and widget credentials do not grant access.

In dashboard `cache` objects, `input`, `read` and `write` count uncached input, cache reads
and cache writes. The hit rate divides reads by the sum of all three. `savedUSD` is the
difference between regular input prices and cache rates for the same tokens. Write premiums
can make it negative. Only verifiable estimates contribute. Missing prices set `partial`
and a fully unknown amount is `null`. An absent `cache` object differs from a reported zero.

## Task analysis

`GET /api/v1/tasks/summary` is available without signing in and returns only a whitelisted aggregate: project count, main session count, session counts and tokens by category, and `tokenKnown`. Accepts `preset` (`today`, `24h`, `yesterday`, `7d`, `30d`, `90d`) or paired `from` and `to` dates (inclusive, up to 90 days), plus optional `device` and `agent`. The response contains no project names, rankings, session titles, rounds, row-level records, session identifiers, device identifiers or agent breakdown.

Administrators can read `GET /api/v1/tasks` with the same parameters. Only this administrator response includes a top-level `lastSync` with the same meaning as `range.lastSync` in the tools report. It returns `summary` (projects, main sessions, known rounds, `roundsPartial`, tokens, `tokenKnown`), `categories`, `projects` (`id`, `name`, `kind`, `detail`, sessions, rounds, tokens), `sessions` (main-session `id`, title, project, device, agent, category, rounds, tokens, last activity and `rawCount`), `devices` and `agents`. Ledger sessions without transcript metadata count toward the missing-log category and project but not the session count, and are omitted from `sessions`. Qoder reports `tokenKnown: false`. `PATCH /api/v1/tasks/session` accepts `{"id":"<32-char session ID>","category":0..6}` to persist a manual category, or `category: null` to clear it. `PATCH /api/v1/tasks/project` accepts `{"id":"<16-char project ID>","name":"...","mergeInto":"<project ID>"}` to rename or merge a project. These endpoints require an administrator session and same-origin writes; guests, external tokens and widgets cannot read them.

Each administrator `sessions` entry includes estimated `costUSD` and `costPartial`. Costs cover
the same date range and child sessions as tokens. `costUSD` sums known amounts, including
zero, and is `null` when all costs are unknown. Any unknown cost sets `costPartial` to `true`.

## Peer snapshots

Daily rows may include `cache`, `sessionUsage`, and `sessionMetrics`. Session summaries group measurements
by opaque session identifier, model and quarter hour, with the last activity time.
An optional `entryPoint` accepts only `"orca"` and adds no usage. Update receivers
before senders so they recognize this field.
Each daily `sessionMetrics` entry carries one matching session's available timing,
phase durations, and latest context counters. Transcripts,
raw session IDs, paths and tool arguments stay local. Optional `hourlyCache` entries align
with the latest 24 hours. An optional top-level `taskSessions` carries desensitized task metadata:
anonymized session `key`, source, project hash and kind, task category, parent session, first and
last times, `turnsKnown`, and per-local-date turn counts in `turns`. It contains no titles,
project names, paths or conversation text. Older senders and size-limited snapshots can omit
these fields. Matching sessions are counted as missing logs.

Private names require opt-in on the sending computer for each dashboard. After a complete signed
snapshot advertises `X-Aiusage-Task-Names: v1`, a separate signed HTTPS `PATCH` to the same URL
uses that header, the latest snapshot's `requestId` and `sentAt`, and `names`. The latter contains
`projects` and `titles` keyed by known IDs or is `null` to withdraw. A newer snapshot invalidates
the previous names.

When the sender enables `pushTo.taskNames` for an SSH destination, the envelope carries
`taskNames` alongside `report` on the final part only. Its `projects` and `titles` maps use the
project hashes and anonymous session keys in that report. The receiver encrypts these names
separately and decrypts them for administrator task details only. Daily reports and signed
HTTPS uploads exclude this extension. A repeat push at the current revision can refresh or
remove names. Older revisions cannot replace them.

A linked device uses a signed `PATCH` to the snapshot path to report automatic sync changes. This sends no usage and leaves the last receipt time unchanged.

The compatibility endpoint for signed uploads is
`PUT /api/v1/ledgers/<ledger-id>/daily-snapshot`. SSH uses the receiving Abacat
CLI. Both accept legacy v1 and windowed v2 snapshots. A v3 transfer splits an
oversized full report into ordered date windows for a compatible receiver and
publishes it only after all parts arrive. The cap is 16 MiB per message. The receiver
keeps previously received dates outside the window. After its initial snapshot
the sender usually sends up to 90 days, with periodic full snapshots.
A day exceeding the cap is rejected as a whole. A full snapshot also propagates corrections outside the normal window.
Replays or older versions leave the accepted snapshot in place.

The HTTPS receiver requires `Content-Type: application/json` and reads at most
two snapshots at a time, each with a 15-second deadline. Eight failed signature
checks in one minute temporarily limit that source. Behind an unidentified
proxy, the receiver counts failures separately for each registered ledger.
On `429`, wait for the interval in `Retry-After`. Oversized bodies receive
`413` and the connection closes.

SSH and signed HTTPS snapshots use the daily report's model name checks.
For older daily reports, the receiver checks the fields, counts and amounts
before omitting invalid labels and keeping the totals. Reading previously
stored snapshots applies the same filtering. Daily rows can include `modelCosts`. The
optional top-level `hourly` array contains 24 consecutive hours ending with
the hour of `lastSync`. When present, `hourlyTools` contains 24 arrays in the
same order. Each array has at most one row per agent, with `source`,
`totalTokens`, `costUSD`, `costPartial` and `modelTokens`. Agent totals must
agree with the corresponding hour.

Snapshots with `hourly` can also include `earlierHourly` for the 25 consecutive
hours immediately preceding it. Together these cover yesterday and today even
when clocks move back an hour. Both arrays run from oldest to newest and obey
the same history limit. Earlier hours contain only `start`, `totalTokens`,
`costUSD` and `costPartial`.

The optional top-level `hourlyModelCosts` contains 24 objects aligned with
`hourlyTools`. Each object maps `source` to that agent's `modelCosts` for the
hour. An idle hour uses `{}`. The maps follow the
[daily JSON contract](#local-daily-json). Older v2 receivers can ignore the new
top-level field. See [peer snapshots](ledger.md#peer-snapshots) for size limits.

## Mobile dashboard session

The same-origin dashboard uses `GET /api/v1/usage?format=mobile&hourly=1`.
This request uses an administrator session and reads previously collected data.
The 60 calendar days ending on the dashboard's
`today` cover Today, 7 days and 30 days and their preceding periods. The
mobile format takes no date selector. Each source includes `daily[].tools`
with the day's agent totals, `modelTokens` and `modelCosts` when available.

For session usage JSON, `hourly=1` adds `sources[].hourly`. The 24 consecutive
buckets end with the dashboard's current hour. Each has an absolute ISO
`start`, `totalTokens`, `costUSD` and `costPartial`. A null series means no
compatible snapshot. Null tokens mark a missing hour, zero a reported empty
hour. Labels use the returned `timezone`.

When a platform matches, mobile usage includes a `platforms` array on the matching
`sources[].daily[]` and reported `sources[].hourly[]` entries. Each platform/model pair
has `id`, `model` (null when unknown), `totalTokens`, `costUSD` and `costPartial`.
These subtotals omit session IDs and are already included in the usage totals.

Only `format=mobile&hourly=1` can also return `sources[].hourly[].tools`.
Each agent row has `id`, `name`, `totalTokens`, `costUSD`, `costPartial` and
`modelTokens`, plus `modelCosts` when available. A reported idle hour can have
`tools: []`. Missing `tools` means no hourly breakdown is available. The
24-hour view sums reported hours, flags gaps and has no comparison period.
It never substitutes daily rows for missing agent or model data or infers
model costs from token shares.
Model costs are available through mobile session JSON. The desktop summary
and external token API keep their existing schemas. The response uses
`Cache-Control: no-store`.

On the configured HTTPS origin, an authenticated same-origin
`POST /api/v1/mobile-link` returns a short `url`, an `expiresAt` timestamp
in milliseconds and a QR `matrix`, plus a `widget` object with the same three
fields. The top-level URL redirects to `/#mobile`. The distinct `widget.url`
at `/m/<id>/Abacat.scriptable` accepts GET and HEAD without a phone login.
The file includes the dashboard origin and no pairing code or credential.
Neither link creates a session. Both return HTTP 410 after five minutes or
when the server no longer has the link in memory.

## iPhone Lock Screen widget

The [Scriptable widget](iphone-widget.md) pairs over HTTPS and uses its own credential.
Keep credentials out of URLs and
logs. The endpoints reject query parameters and cross-origin browser requests.

| Request | Authorization | Request body | Success |
| --- | --- | --- | --- |
| `GET /api/v1/widget/pairing` | Administrator session | None | `{paired, leaders?}` |
| `POST /api/v1/widget/pairing` | Same-origin administrator session | `{code, leaders?}` | `{paired, leaders?}` |
| `PATCH /api/v1/widget/pairing` | Same-origin administrator session | `{leaders: true}` or `{leaders: false}` | `{paired, leaders?}` |
| `DELETE /api/v1/widget/pairing` | Same-origin administrator session | None | `{"paired":false}` |
| `POST /api/v1/widget/claim` | New widget Bearer credential | `{code}` | `{"paired":true}` |
| `GET /api/v1/widget/today` | Paired widget Bearer credential | None | Today's summary |

Both POST requests send the same eight-digit string in a JSON object. Only
the latest code is valid. It expires after five minutes, one successful claim
or a server restart. Incorrect guesses are rate-limited and leave the code valid. A successful claim
replaces the previous pairing. DELETE revokes both the code and the pairing.

Scriptable generates its own credential and sends it in the `Authorization`
header. The server stores a SHA-256 digest. The summary covers all visible
devices for the dashboard date and includes `date`, `timezone`, `totalTokens`,
`lastSync` and `incomplete`.
Unavailable totals or sync times are `null`. A widget request never extends a web session.

| `X-Abacat-Widget` request header | Additional summary fields |
| --- | --- |
| `tokens` | No cost or trend fields |
| `trends` | `hourly` contains `{hour, totalTokens}` through the current hour, using two-digit local hours. It is empty if unavailable. `daily` contains seven token totals ending today. Missing samples are `null`, distinct from zero. |
| Omitted | `costUSD` and `costPartial` for older scripts |

Other values return HTTP 400. The range is fixed. Ranking permissions apply independently.

An administrator can request `leaders: true` when issuing a code or use PATCH
to turn rankings on or off for the paired phone. Existing pairings and requests
without this option default to totals only. Only when enabled does the pairing
status include `leaders: true` and the summary include `topAgent` and `topModel`.
Each is `{name, totalTokens}` or `null`. Rank agents by tokens across visible
devices, then rank models within the top agent. An entry is `null` if there is
no positive usage, its name is unsafe to display, or model attribution is
incomplete for the model ranking. No device names or full rankings are returned.
