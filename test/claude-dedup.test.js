"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("Claude counts one usage per identified response across content blocks", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-claude-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "projects", "project");
  fs.mkdirSync(project, { recursive: true });
  const id = "msg_01A23456789BCDEFGHJKLMNP";
  const other = "msg_01B23456789BCDEFGHJKLMNP";
  const events = [
    [id], [id], [other], // Two responses, three content blocks.
    [id, "req_a"], [id, "req_a"], [id, "req_b"], // Two identified requests.
    ["placeholder"], ["placeholder"],
    [undefined], [undefined], // Preserve independently unidentifiable records.
  ].map(([messageId, requestId]) => ({
    timestamp: "2026-11-17T10:00:00Z",
    message: { id: messageId, model: "claude-opus-5-5",
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3 } },
    requestId, costUSD: 0.25,
  }));
  // A late-arriving copy of an earlier snapshot must not replace the final usage.
  events[1].timestamp = "2026-11-17T10:00:01Z";
  events[1].message.usage.output_tokens = 12;
  events[1].costUSD = 0.75;

  fs.writeFileSync(path.join(project, "session.jsonl"), events.map(e => JSON.stringify(e)).join("\n"));
  const copies = [
    { ...events[1], timestamp: "2026-11-17T10:00:02Z" },
    events[0],
  ];
  fs.writeFileSync(path.join(project, "copy.jsonl"), copies.map(e => JSON.stringify(e)).join("\n"));
  const report = path.join(__dirname, "../lib/report.js");
  const env = { ...process.env, CLAUDE_CONFIG_DIR: root,
    AIUSAGE_LEDGER_DB: path.join(root, "ledger.sqlite3"),
    AIUSAGE_PRICING_CACHE: path.join(root, "prices.json") };
  for (const view of ["daily", "monthly", "session"]) {
    const result = JSON.parse(execFileSync(process.execPath, [
      report, view, "--only", "claude", "--json",
    ], { env, encoding: "utf8" }));
    const rows = Array.isArray(result) ? result : result.rows;
    assert.equal(rows.reduce((sum, row) => sum + row.totalTokens, 0), 58, view);
    assert.equal(rows.reduce((sum, row) => sum + row.costUSD, 0), 2.5, view);
  }
});
