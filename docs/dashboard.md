# Dashboard

[简体中文](dashboard.zh.md) · [Home](../README.md)

For [local use](maintenance.md#start-locally), run `node bin/abacat.js start`
and set a password when prompted on the first run. Open the URL printed in
the terminal and sign in. Use a current Chromium or Firefox browser, or Safari
16.4 or later.

For a [foreground dashboard](maintenance.md#cli-entry), run `node bin/abacat.js ui init`
only if no password is set. Use the same `--data-dir` for setup and startup
when using a custom state directory. Repeating setup
preserves the password, sessions and widget pairing.

Sign in again after 7 days without an authenticated request or 30 days from
sign-in. Manual and automatic refreshes count toward the idle limit.
`abacat ui changepw` and signing out all sessions in **Manage** revoke sessions
and widget access.

Usage rankings, cache analysis and the comparison ring show all groups when there are five or fewer,
regardless of share. Longer lists show the top four and group the rest under **Other**. Select **Other** for details.
On Usage, expanded rankings list all entries in order. Select **Collapse** below the last row to restore the summary.

## Usage comparison

Open **Compare** (`#compare`) next to Usage. The date range and single-device selection carry over within the tab. Today and Last 24 hours show hourly trends. Last 24 hours includes the current hour and the preceding 23 hours. Totals use only reported hours. Request counts use daily data. Single-day charts include just that date, and the table and CSV omit growth against the previous day.

- Tokens show each interval’s usage. Costs accumulate from the start of the selection. **Weekly** groups count back seven days at a time from the end date. **Monthly** uses calendar months. Both show daily averages for tokens and requests, and cumulative cost at each group’s end. **Share** uses each group’s known usage.
- Future and unreported hours remain blank. Remote devices may only have hourly totals beyond the latest 24 hours. Select **Devices** to see these totals. Model and agent trends use available hourly details. Whole-day totals use daily reports.
- Compare models, agents or devices. Models can be grouped by family or provider. Unrecognized names remain separate. Request counts are available without a model breakdown or filter.
- Filters affect the entire page. The trend starts with the top four by total usage and supports up to six items. Click a row name to isolate it. Searching and choosing lines preserve the denominator.
- The distribution defaults to the full range. You can switch it to the last 7 or 30 days. Sort the full-range table by clicking a heading or export matching rows with daily values to CSV.
- Ranges of at least 14 days compare the first and last 7 days. Ranges of 2 to 13 days use the preceding equal period. Growth compares daily averages and share changes use percentage points. New identifies a zero baseline. Estimates include known amounts only. Missing prices and model details are flagged.

## Cache analysis

Find **Cache analysis** below the trends in **Usage**. On a phone, open it from **Overview**
or **Details → Cache**. Group by model or agent. The chart shows each group's share of all
cache reads in the selected range. A model can account for 40% of all cache reads while
serving 90% of its own input from cache. Its read share is 40% and its hit rate is 90%.
Hover over or tap a ring segment to see the exact read count and share. You can also
hover over the corresponding row or focus it with Tab.

For more than five groups, the chart names the four with the most reads. Select **Other** or use the
button at the bottom right to expand the full list. Sort by reads or hit rate.
Select a model to see its agents or an agent to see its models. Select a row again to
open matching sessions. When a session switches models, each model gets its own reads.

## 2026 year in review

On the Usage home page, administrators can select **View 2026 recap** to open the HTML
report in a new tab. Opening it starts no downloads.

Select **Download images** to save one `abacat-2026.zip` created in your browser. Extract
the five 1080 × 1440 PNGs and share them in order, 01 through 05. The archive contains
only the images. The spending card uses the selected model or Agent view and month.

The report covers the first through last recorded dates in 2026 across all visible
local and synced devices, independent of current filters. It includes aggregate usage
and estimated USD costs at public API rates. It does not reflect subscription charges.
Review these figures before sharing the images. No report is uploaded.

After installing or updating, let the collector finish a sync before opening the report.
It backfills conversation turns and tool calls from all readable logs, including those older
than 90 days. Deleted logs cannot be recovered without a readable copy.

Activity hours use each session's first recorded activity in 2026. Tool calls cover local records only.
Break down costs by model or agent and select a month for details. An asterisk marks partial data
and a dash marks unavailable data.

Select × to hide the invitation for this tab or permanently in this browser.
The invitation expires on January 7, 2027 at 23:00 in the dashboard's time zone.
Anonymous visitors cannot see the invitation or generate the file.

## Session analysis

Desktop admins can choose a project, search titles, projects or session IDs, then sort by **Highest cost**. A short ID such as `#ab12cd` or `ab12cd` finds the session and its direct children within the current filters. Local DSH sessions also show and match their native session ID, including their parent's native ID. Children still match when their parent falls outside the selected range.

Child sessions show their parent task. Each row counts only that session in the selected period. Task analysis rolls children into their parent, so totals may differ. Missing titles fall back to native local DSH IDs or short IDs. Remote names require [separate sharing permission](ledger.md). **Hide titles** also hides parent titles and clears the search.

- **Local diagnosis** shows requests, tokens and known costs by model. For multi-hour activity with pricing, the most expensive hour uses the last activity time of each usage segment. Available tool records show errors, retries, repeat reads and result sizes. Cache rebuilds and context drops are inferred. Missing records cannot establish retry behavior.
- **AI analysis** requires a public HTTPS base URL compatible with OpenAI Chat Completions (such as `https://api.example.com/v1`), model ID and your own API key under **AI settings**. Only clicking **AI analysis** calls the provider, which may charge for the request. The provider receives numeric session statistics without device or session identifiers, titles, projects, source model names, conversations, tool names or results. Explanations are inferences. Usage and estimated catalog cost for the analysis appear separately when known and do not change the original session.

Settings belong to the dashboard and are shared by its administrators. Enter a new key when changing the URL. Use **Remove key** to clear the configuration. Matching settings, language and statistics reuse an in-memory result for five minutes. Saving never invokes the model.

On desktop, **Refresh** reloads the current view and keeps your filters and selection.
**Refresh list** in Prices and Sources only reads saved data. It does not fetch prices or scan logs.

**Usage**, **Usage comparison**, **Sessions**, **Tools & skills** and **Task analysis** share a date range.
Choose **Last 90 days**, apply custom dates or step to another period on any page and the
others follow. Reloading or opening a new tab starts on **Last 7 days**. Each page keeps
its own device, agent and model filters.

Both dashboards show token counts above 10 million in millions (M). For example,
1.2 billion appears as 1,200 M. Counts and cost calculations keep their original precision.

On a phone with recorded usage, tap **Share report** in **Overview** to preview and
save a PNG or share it through the system share sheet where supported. The image is
created locally with the date, selected period, token count and up to three recognized
public models. It excludes custom model names, devices, projects, sessions and costs.
The QR code opens the [public repository](https://github.com/koven2049/abacat).

On a phone, scroll to **Cross-platform agents** in **Overview** or **Breakdown**.
Tap **Orca** for each model’s tokens, share and estimated cost. A dash means no price
was available. An asterisk marks partial costs. Tap **View sessions** to see Orca
sessions for the selected device and period.

On desktop, **Usage → Cross-platform agents** groups token counts by platform.
Expand **Model breakdown** under **Orca** to see tokens, share of Orca tokens and estimated USD
per model. The total cost and **Collapse** appear below the list.
Each request counts toward its own model, even in a mixed session. Missing prices
show as **Unknown cost** or **Known costs only** when some requests have a price.
Select **Codex** under **Orca** to see Codex sessions created by Orca. Choose
**All platforms** in **Sessions** to clear the platform filter. Only agents with
matching usage appear. The panel stays hidden when none match the selected dates
and devices. Each agent's total already includes these tokens.
See [Orca session matching](sources.md#orca-session-matching-on-macos).

On a phone, tap **Sessions** in the bottom bar to see today, the last 24 hours, or the last
7, 30, or 90 days. Changing this range leaves the overview range unchanged.
Tap **View sessions** in **Overview** to start with the current overview range.
Long lists appear in batches as you scroll. Totals and sorting include all matching sessions.
Use the filters to choose a device, agent, or model. On a phone, tap the device filter to open
the device picker. Choose **Recent activity**, **Highest cost**, or **Most tokens** in the sort controls.
With the sort control focused, use the arrow keys to switch options. Select a session to see its details
on the right on desktop or full screen on a phone.
Opening sessions from a ranking or cache chart carries over the filters. A model filter finds
sessions that used that model. Each session includes all its models within the selected period.

The session summary shows the session count, tokens, estimated cost, cache reads, and hit rate for all matching
sessions. Sorting or opening a session leaves these totals unchanged. An asterisk marks an incomplete cost
estimate. A dash indicates unavailable data. Expand the cache summary to see total input and cache misses.
Misses include ordinary input and tokens newly written to the cache.
The [hit rate](pricing.md#cache-hit-rate) divides cache reads by all input tokens.

In session details, hover over or tap a pie slice to see its value and share.
The values also appear below the chart. For a small slice, tap the corresponding
row or use Tab to focus it. Press Escape to dismiss the tooltip.

- **Token breakdown** shows cache reads, cache misses and output as shares of all tokens. Output includes reasoning tokens.
  With enough request data, DSH can estimate the shares of system prompts, tools, skills, and messages.
- **Timing** covers recorded intervals. For Codex and Claude Code, tool time runs from a call to its result
  and may include queuing and approvals. Parallel intervals count once. Tool events alone give no total turn time.
- **Context** uses the latest request with a recorded count in the selected period.
  If the window limit is available, the pie shows used and remaining capacity.
  Otherwise, the view shows the count and time, with a breakdown of the contents
  if category estimates are available.

Details omit unavailable metrics. Collectors work through available logs from the past 90 days
in batches, saving timing and context counts by day. **Partial** marks gaps in timing coverage.
For example, a daily duration that crosses the start of the last 24 hours is excluded.
Missing events and logs deleted before collection cannot be recovered.

Collectors can sync these counts. Original session IDs, conversation text, tool arguments and
file paths stay on the collector. Older or oversized snapshots may omit sessions or metrics.
Update the collector, allow time for backfill, then sync again. For local session details, the
dashboard can also read matching logs within a size limit for a timeline and category estimates.

## Tools and skills

After signing in, open **Tools & skills** (`#tools`) on desktop or tap **Tools** in the
bottom bar on a phone. Guests can browse rankings and details with the original tool,
MCP server and skill names. Desktop uses the shared date range. Choose today,
the last 24 hours, the last 7, 30 or 90 days, or a custom range of up to 90 days including both dates.
The arrows move by the length of a calendar range. Last 24 hours only counts calls known to fall
inside the window. A note flags any daily tool or skill records omitted at the cutoff. On a phone, choose the last 7, 30 or 90 days.
Both views support device and agent filters and exclude hidden devices.

On a phone, tap a row to expand its metrics. Under an MCP server, tap a tool for its
individual results. If coverage is incomplete, tap the session count to check for missing
local or remote logs. Only administrators on desktop can run diagnostics and review optimization impact.

- **Usage breakdown**: shown first on the page, switching between **MCP**, **Skills**, and **Built-in**. MCP servers expand to show individual tools with call counts, errors, retries, byte totals, P90 size, and top-5 share. Skills combine explicit and inferred calls. Associated request tokens overlap across tools and are not summed into ledger totals.
- **Run diagnostics**: runs local rule checks on demand when clicked, showing hit counts and highest priority across four categories (**MCP efficiency**, **Cache & context**, **Extract to Skills**, and **Model tiering**). Click a hit category to expand its cards with color-coded High / Medium / Low priority badges. View sessions opens matching ledger sessions in the selected range; items can be marked tried or permanently dismissed (recoverable under **Dismissed**), and older resolved findings are not resurfaced when recent sessions are clean.
- **Optimization impact**: appears once at least one item is marked tried, comparing similar sessions in the 30 days before and after each marker. Missing evidence for the target keeps the result at **Collecting**. Old markers remain available to inspect or reset. These comparisons do not expand the date range of the rankings.

Readable Claude Code, Codex and ZCode records can restore local tool statistics. Kimi, DSH, WorkBuddy, Qoder and pi require matched call and result records. Other sources with independent Skill events can still appear in the Skills list. A dash means token attribution is unavailable. Usage totals cannot reconstruct deleted records that were never collected.

The page reports missing local logs and remote sessions without tool details separately. Coverage includes verifiable ZCode sessions with zero completed calls. Calls without matching ledger sessions still contribute to rankings but have no session link. Codex wrappers and nested tools count as distinct calls when separately recorded. Their output bytes may overlap.

Remote senders can [opt in to SSH tool statistics](ledger.md#sharing-tool-statistics) and push again. No prompts, command arguments, full paths, or tool payloads are stored.

## Task analysis

**Task analysis** in the desktop navigation shows what you did with AI by date, device and agent.
It follows the shared date range. On this page and **Tools & skills**, **Data as of** shows the selected device’s
latest sync, or the latest sync among visible devices when all are selected.

The sign-in page and anonymous guests see only project count, main session count,
and session counts, tokens and shares by task category. Project names, rankings, session titles,
rounds and row-level records appear only after an administrator signs in.

Administrators can switch between **Task distribution**, **Project board** and **Projects & sessions**.
Task distribution shows a ring chart by category with session counts or tokens. Project board
compares project shares by sessions and tokens in two pies. Each chart shows up to seven projects.
For longer lists it shows the top six and groups the rest under **Other projects**. Its ranking table sorts by sessions, rounds or tokens; select a slice or project
to open Projects & sessions. Projects & sessions lists project names, kinds and session counts on the
left, and the selected project's session titles, device, agent, time, task category, rounds, tokens and estimated API cost in USD
on the right. Each parent session includes child sessions in the selected period.
An asterisk marks a partial estimate. A dash means no estimate is available. **Hide titles** masks session titles. Manual category changes persist and override the
keyword rules. **Project settings** renames a project or merges it into another.

Remote devices use anonymous numbers by default. The sender can
[share names with a trusted HTTPS dashboard or SSH destination](ledger.md#project-names-and-session-titles-on-another-computer).
Sessions without a trusted standalone title keep their short number. Full paths, prompts and replies stay local.
**Missing log** includes tokens for sessions without task metadata. These tokens still count toward
usage, but the sessions cannot be assigned to tasks or counted as main sessions. A missing title alone
does not put a session in this group. Qoder records requests only, so its tokens are shown as not provided. Signing out
or losing the session clears the page immediately.

## Mobile dashboard

1. Sign in at the [configured HTTPS URL](dashboard-deploy.md#configure-https) on your computer and
   click **Scan on phone** in the desktop toolbar. Scan **View usage · Mobile dashboard**
   on your phone and sign in if prompted. Generate a new QR code if it expires
   after five minutes. You can also open the HTTPS address directly on your phone.
2. To launch from the Home Screen, choose **Share → Add to Home Screen** in
   Safari on iPhone, or **Install app** or **Add to Home screen** in your Android
   browser. Open the new icon and sign in if prompted. Choose your language under
   **More** before adding the icon if you want its suggested name to be
   **Abacat** in English or **账房猫** in Chinese.

Use an address the phone can reach and an HTTPS certificate it trusts. The
local loopback address points to the device opening it. Use a protected public
domain or [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)
on a Tailscale network shared by the host and phone to refresh away from home.
With a LAN-only address, updates pause when the phone leaves the network.

On a local address, **Scan on phone** highlights the Tailscale command with the
current port. Select **View connection guide** to compare connection options.
Open the configured HTTPS URL to generate QR codes. The hint stays below them.
**Back to QR codes** keeps the original expiry time.

On a computer, **Mobile** (`#mobile`) at the end of the navigation opens an interactive phone
preview. The navigation stays in place. Click **Usage** to return. Phones open **Overview** by default.
On the phone, **More → Open full dashboard** (`#usage`) opens the
desktop controls. Change the language or theme or sign out from **More**.

### Read and refresh usage

**Overview**, **Details** and **Display** share the selected date range
and visible-device filter. The first visit defaults to **Today** and later
visits restore the saved range. Hidden devices are excluded from totals.

| Range | Chart | Comparison when available |
| --- | --- | --- |
| **Today** | Hourly since midnight in the dashboard's time zone | Yesterday |
| **24 hours** | Current hour and the previous 23 hours | None |
| **7 days** or **30 days** | Daily, including today | Previous 7 or 30 days |

**Today** uses the calendar day's totals. **24 hours** adds only reported
hours and marks incomplete totals. A gap means missing data, and zero means
a device reported no usage. Older snapshots may lack hourly agent and model
breakdowns. Switch to a calendar range or [update paired devices and the dashboard](ledger.md#peer-snapshots).

Tap the ranking heading to switch between agents and models. In **Details**,
group by model, agent or device to see token shares, or switch to **Cache**.
Tap a model or device row to see its sessions. Tap an agent row or ring
segment to see each model's tokens and estimated USD. Tap it again or change
the device, range or grouping to clear the selection. An asterisk (`*`) marks
an estimate based on partial ledger costs, a dash (`—`) marks an unknown cost,
and `$0.00` marks a known zero. Tap a trend point or bar to see tokens and cost.

Select **7 days**, tap **Display** and turn your phone sideways to see the weekly trend.
Tap a total to change the chart, a device name to filter it,
or the exit icon to return. The view requests a screen wake lock while visible.
If the browser or power settings block it, tap the retry notice. The system
can still turn the screen off.

Tap the sync time to reread existing snapshots. Returning to the app or
reconnecting also reloads them. Automatic refresh follows `--auto-refresh-seconds`.
Collection runs separately. **Refresh failed** keeps the last successful
snapshot on screen with its actual date. While visible and online, the app
retries after 30 seconds, with delays up to five minutes. The notice clears on
success. Devices still waiting to sync today delay the daily comparison.

Usage stays in memory. After a successful online visit in a supported browser,
opening the dashboard offline shows a reconnect page. The service worker
caches only that page and its public assets.

### iPhone Lock Screen widget

Scan **Install widget · Scriptable** under **Scan on phone** and follow the
[installation and pairing steps](iphone-widget.md#scan-to-install). After
pairing, the Lock Screen widget shows today's tokens and latest sync time.
If rankings are enabled, anyone who can see the Lock Screen can also see the
leading agent and model and their counts.

## Add a device

In this example, you’ll **sync Codex usage from a work laptop to an office Mac**. Leave the dashboard running on the Mac. Complete every step below on the laptop. Replace the example `https://office-mac.example.ts.net` with [your dashboard’s HTTPS URL](dashboard-deploy.md#configure-https).

### Open Connection Assistant on the laptop

Connection Assistant comes with the Abacat ZIP and runs in your browser. You don’t need a separate download, a second dashboard or a new password.

1. Sign in to the laptop with the account you use for Codex. Follow the first two [manual ZIP installation](../README.md#install-the-zip-yourself) steps to extract Abacat and set up Node.js if needed. Keep the folder in place for automatic sync.
2. Open a terminal in the folder containing `bin` and `dashboard` and run the command below. Connection Assistant opens in your browser. Keep this tab open.

   ```sh
   node bin/abacat.js connect
   ```

### Copy connection details between tabs

![Copy connection details from the dashboard tab on the laptop, switch to Connection Assistant, paste into Dashboard URL and select Connect.](images/connect-example.svg)

1. **Dashboard tab.** Open a second tab, enter the Mac’s dashboard URL and sign in with your existing dashboard password. Select **Usage → Add device**.
2. **Generate a code.** For this example, enter **Work laptop** as the device name, set **Usage history** to **From today** and keep **Sync every 15 minutes** selected. Select **Generate code**, then **Copy connection details**. The code works once and expires after ten minutes.
3. **Connection Assistant tab.** Paste once into **Dashboard URL**. Check that the URL matches the dashboard you signed in to and the one-time code is filled in. Select **Connect**. If copying both values fails, copy the URL and code separately.

**Check the first sync.** Once the assistant shows **Connected**, open **Manage → Devices** on the dashboard. A **Last received** time for **Work laptop** confirms the first upload. If you’ve used Codex on the laptop today, select **Work laptop** in **Usage** to see those records.

Leave the name blank to use the detected computer name. The default includes all usage history for this account. **From today** starts at local midnight on the laptop. If the settings differ, the more restrictive selection applies.

A large history may take a few minutes. If the computer is connected but the first upload is pending, check [upload access](dashboard-deploy.md#configure-https) and select **Sync now** in the assistant. You can retry without pairing again.

The assistant detects supported agents. If an agent has no usage yet, sync again after using it. For missing agents, [check the data sources](sources.md) on the new computer. The dashboard shows detection status and usage summaries. It cannot browse remote files.

When enabled, automatic sync runs every 15 minutes under the current account. Check the assistant for the actual schedule status. Sleep, offline periods and signing out can delay uploads. Pause, resume or disconnect in the assistant. Disconnecting keeps previous uploads on the dashboard. To replace credentials after reinstalling, select **Reauthorize** on the original device card.

<details>
<summary>Command-line setup and maintenance</summary>

Run the command from your dashboard in the extracted folder. Paste the code at the prompt. Keep the code out of the command itself. This example starts with today’s usage and disables automatic uploads.

```sh
node bin/abacat.js enroll "https://office-mac.example.ts.net" --today --manual
node bin/abacat.js connect status
node bin/abacat.js connect sync
```

**Add a second dashboard.** Generate a separate code on that dashboard, run `node bin/abacat.js enroll https://demo.example.org --secondary` and enter the code at the prompt. Add `--today` to limit history. A dashboard reads its own local ledger directly. You can link each address only once.

Scheduled sync collects once and contacts the primary first. Each dashboard has its own signing key, history limit and receipt. If either upload fails, the other still runs. Only the primary supplies prices. Updated dashboards accept compressed uploads and acknowledge changes by date range. The client refreshes the full history periodically and when the dashboard loses its baseline.

`connect status` shows both links. The assistant and other commands manage the primary by default. To sync, pause, resume or disconnect the second link, append `--secondary`, for example `node bin/abacat.js connect pause --secondary`. Use the same client version throughout the account. Disconnecting from an older client removes credentials for both dashboards.

Run `node bin/abacat.js connect --help` for other actions. Keep the installation path stable during updates and disconnect before removing the client. If calculation rules are pending, [rebuild the ledger](ledger.md#inspect-and-recalculate) before retrying. Existing devices using a manually managed passphrase can continue using `ui enroll` and `ui push`.

</details>

## Device management

If the dashboard host has no local ledger, it disappears from device lists, including **Hidden devices**, once the first remote snapshot arrives.

In **Manage → Devices**, check the connection direction, address, last
collection, receipt and push attempt. **Refresh** reloads status. Collection
is marked stale after two hours by default.

Only the configured outbound SSH target offers **Test connection** and
**Push now**. The test checks SSH and the remote CLI and reports its own status.
A push sends the dashboard account's latest ledger snapshot. On an SSH sender,
run `abacat ledger sync` and `abacat peers push` to upload new data, or wait for
its next scheduled collection.

In **Manage**, enable the [read-only API](api.md), issue or revoke scoped tokens,
and open **API guide** for request examples.

## Desktop controls

- **Usage** — Check the selected range, server time zone and latest collection.
  **Refresh** reads snapshots. **Collect now** syncs the local ledger.
  `--auto-refresh-seconds` defaults to `0`. The offline badge follows the last
  successful collection, and a recently synced device can show an empty day.
- **Tokens by model** — View counts by exact model ID across tools and selected
  visible devices. Missing model details from older snapshots or logs are flagged.
- **Charts and tables** — For **Today** and **Last 24 hours**, the line shows the
  cumulative estimate from the start of the period and each bar shows one hour of tokens.
  The axis uses the dashboard time zone. Future hours and hours
  with no reports stay blank. Hover, tap or use the arrow keys to select an
  hour on both charts. Open **Hourly breakdown** for hourly and cumulative
  costs. Other ranges use daily charts and **Daily breakdown**. Older devices
  may report only some hours. Charts include the hours received. Calendar
  totals use daily reports in each device's own time zone. To see the previous calendar day,
  choose **Today** and click the left arrow.
- **Devices and breakdown** — Pick from **All devices** followed by display names
  in natural order. Usage rankings follow the totals. Under **Device breakdown**,
  expand a tool row to see each model's tokens and estimated USD.
- **Sources** — Use **Refresh** to check one source or **Refresh all** for every
  enabled source on the dashboard host. The page keeps the last check and shows
  the latest report for other devices. See [source paths and agents](sources.md).
- **Prices** — Set missing rates first, or link existing rates while preserving
  recorded usage. A catalog refresh can be canceled before saving.
  **Recalculate** applies new rates to eligible records. See [pricing](pricing.md).
- **Appearance** — Change the browser's theme or the dashboard language.
