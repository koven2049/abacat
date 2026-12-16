# Adding a usage provider

[简体中文](providers.zh.md) · [Home](../README.md)

For a client using an existing format, configure it under
[Sources](sources.md#test-and-configure-sources). For a new format, add a
CommonJS reader in `providers/` and register it in `providers/index.js`.
The registry supplies source IDs, CLI filters, and dashboard source metadata.

## Interface

| Field | Contract |
| --- | --- |
| `id` | Stable lowercase identifier used in ledger evidence, reports, and snapshots. |
| `label`, `paths`, `versions`, `billing`, `gaps` | Public metadata. Use arrays of strings for paths, versions, billing units, and coverage gaps. Use `~/…` templates for paths. |
| `discover(context)` | Iterate inputs with `{ file, origin }`. Keep `origin` stable across scans of the same file. `jsonlProvider` discovers files beneath `roots()`. |
| `defaultDb()`, `sampleDatabase(db)` | For a single SQLite file, return its default path and provide a bounded, read-only probe. Return `ok`, `empty` or `invalid-format`. The registry owns the probe connection. |
| `parse(input, context)` | Extract usage from a discovered input. For `jsonlProvider`, this function receives one decoded line and its per-file state. |
| `normalize(observation)` | Return a ledger observation containing `source`, `origin`, `position`, `time`, `model`, `session`, `eventId`, `kind`, and `usage`. Time is epoch milliseconds. Keep only fields needed to calculate or audit usage. |
| `dedupe(observation)` | Return a stable fact key. Keep IDs scoped to their issuer. The helper falls back to source, origin, and position when an event has no ID. |
| `price(observation, entry, counters)` | Return reported or estimated USD, or `null` when USD is unavailable. The helper prefers the reported cost, then uses the active price catalog. |
| `capabilities` | Use `incremental` for append-safe or verifiable prefixes with serializable parser state, `ordered` when calculations depend on other facts in chronological order, and `catalogPrices: false` for sources outside USD pricing. `live` enables collection before the first ledger import. |

Token and request counters must be nonnegative safe integers. Bad counters
skip the affected record. Failed reads and bad counters leave the file eligible
for retry. Shared readers keep complete records from partial files. When using
`fileProvider`, call `reportIssue` for incomplete input. Persist only billing
data and identifiers in parser state. The dashboard shows aggregate issue counts
and collection status. Collector logs identify the origin by hash.

## Example

Create `providers/example.js` for a JSONL client with one billing event per line.

```js
"use strict";

const os = require("node:os");
const path = require("node:path");
const { jsonlProvider } = require("./provider.js");

module.exports = jsonlProvider({
  id: "example",
  label: "Example Agent",
  paths: ["~/.example-agent/usage"],
  versions: ["Example billing JSONL v1"],
  billing: ["Catalog USD estimate"],
  gaps: ["Only completed requests appear in the transcript"],
  capabilities: { incremental: true },
  roots: () => [process.env.AIUSAGE_EXAMPLE_DIR ?? path.join(os.homedir(), ".example-agent/usage")],
  parse(event, state) {
    if (event.type !== "request.completed" || !Number.isFinite(event.inputTokens)) return;
    return {
      time: Date.parse(event.timestamp),
      model: event.model,
      session: state.fileSession,
      eventId: event.id,
      kind: "request",
      usage: { input: event.inputTokens },
    };
  },
});
```

Add `require("./example.js"),` to the provider array in `providers/index.js`. Use the test below as `test/ledger-example.test.js` and run `node --test test/ledger-example.test.js`.

```js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { readJsonSources } = require("../lib/ledger-json.js");

test("archives only Example billing fields", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-example-"));
  const previous = process.env.AIUSAGE_EXAMPLE_DIR;
  process.env.AIUSAGE_EXAMPLE_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.AIUSAGE_EXAMPLE_DIR;
    else process.env.AIUSAGE_EXAMPLE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, "demo.jsonl"), JSON.stringify({
    type: "request.completed", timestamp: "2026-01-01T00:00:00Z", model: "demo",
    id: "request-1", inputTokens: 12, prompt: "Synthetic transcript text",
  }) + "\n");
  const [row] = await Array.fromAsync(readJsonSources({ only: ["example"] }));
  assert.equal(row.source, "example");
  assert.equal(row.eventId, "request-1");
  assert.deepEqual(row.usage, { input: 12 });
  assert.equal(JSON.stringify(row).includes("Synthetic transcript text"), false);
});
```

For incremental readers, compare an import followed by an append with a
clean full scan. Test a partial final record completed before the next scan.
If the client edits older records, test an in-place correction too.
