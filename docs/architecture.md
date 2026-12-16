# Architecture

[简体中文](architecture.zh.md) · [Home](../README.md)

![Local logs feed a per-device SQLite ledger. SSH or signed HTTPS snapshots reach one dashboard hub. Browsers use a local or protected public route. A paired iPhone reads today's totals. External agents use a scoped read API.](images/architecture.svg)

Each collecting account has a SQLite ledger of usage records and revisions.
Snapshots carry daily totals and optional model and 24-hour breakdowns.
Raw transcripts and private signing keys stay on the collector.

## Devices and access

| Entry point | Requirements |
| --- | --- |
| [Local collection](sources.md) | Node.js 22.15+ with SQLite and Zstandard and readable agent logs. The first collection creates the ledger. |
| [SSH uploads](ledger.md#peer-snapshots) | Verify the receiver's SSH host key. Use `abacat peers setup` to configure the destination and allowed sender IDs. |
| [HTTPS uploads](dashboard.md#add-a-device) | Pair with a code from the dashboard or authorize the sender's Ed25519 public key on the receiver. |
| [Web dashboard](dashboard.md) | The local dashboard listens on loopback. [HTTPS proxy access](dashboard-deploy.md#configure-https) keeps background collection running. Startup at login saves the port and configured origin. Public access also requires an access policy. |
| [iPhone widgets](iphone-widget.md) | Pair Scriptable over HTTPS to read today's totals across visible devices. The administrator can also share the leading agent and its top model. |
| [External API](api.md#external-read-only-https-api) | Enable the read-only API and issue a scoped token. Public calls use the configured HTTPS origin. |

## How the dashboard combines usage

- **Same ledger** — Within each transport, the dashboard selects the latest snapshot by collection time, revision and receipt time, in that order. An authorized signed snapshot takes precedence over SSH for the same ledger ID. Revoking upload authorization restores SSH as a fallback. Device preferences follow the ledger ID.
- **Dates and availability** — Each collector groups usage by its local day. Date controls use the dashboard's time zone. Offline status depends on the last successful collection.
- **Desktop dashboard** — The server renders totals, charts and details for the selected range. The browser loads interactive controls on demand.
- **[Mobile dashboard](dashboard.md#mobile-dashboard)** — One authenticated 60-day query covers today, the last 24 hours, the last 7 days and the last 30 days. The server aligns hourly samples across devices. The browser filters devices and groups daily totals. Only the offline page and its public assets are cached.
- **[Session analysis](dashboard.md#session-analysis)** — Desktop and mobile request lists and details on demand. The ledger groups usage by device, source, opaque session ID, model, and time. Collectors store available timing and context counts by day. Local logs can add a timeline on demand. Cache totals group each usage record by model and agent.

[Snapshot fields and limits](api.md#peer-snapshots) · [Adding a provider](providers.md)
