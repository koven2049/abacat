"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { collect, collectSessions } = require("../lib/zcode-usage.js");

test("ZCode counts cached input and reasoning output once in every view", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "aiusage-zcode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "usage.db");
  const prices = path.join(dir, "prices.json");
  writeFileSync(prices, JSON.stringify({ sample: {
    input_cost_per_token: 2, output_cost_per_token: 4,
    cache_read_input_token_cost: 1, cache_creation_input_token_cost: 3,
  } }));
  const previous = process.env.AIUSAGE_PRICING_CACHE;
  process.env.AIUSAGE_PRICING_CACHE = prices;
  t.after(() => {
    if (previous === undefined) delete process.env.AIUSAGE_PRICING_CACHE;
    else process.env.AIUSAGE_PRICING_CACHE = previous;
  });

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (id, parent_id, title, directory);
      CREATE TABLE model_usage (session_id, model_id, started_at, input_tokens,
        output_tokens, reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens);
      INSERT INTO session VALUES ('s', 'removed-parent', 'test', '/project');
      INSERT INTO model_usage VALUES ('s', 'sample', 1, 100, 10, 3, 60, 15);
    `);
  } finally {
    db.close();
  }

  // Input is 25 ordinary + 60 read + 15 written. Output includes reasoning.
  for (const row of [
    ...["hourly", "daily", "monthly"].map(granularity =>
      collect({ dbPath, granularity }).days[0]),
    collectSessions({ dbPath })[0],
    collectSessions({ dbPath, expand: true })[0],
  ]) {
    assert.ok(row, "Usage survives a missing parent session");
    assert.equal(row.inputTokens, 25);
    assert.equal(row.totalTokens, 110);
    assert.equal(row.costUSD, 195);
    assert.equal(row.cacheReadTokens, 60);
    assert.equal(row.cacheCreationTokens, 15);
  }
  const changed = new DatabaseSync(dbPath);
  try {
    changed.exec("ALTER TABLE session RENAME TO previous_session; CREATE VIEW session AS SELECT * FROM previous_session");
  } finally {
    changed.close();
  }
  assert.equal(collect({ dbPath }).days[0].totalTokens, 110);
  assert.throws(() => collectSessions({ dbPath }), { code: "ERR_AIUSAGE_SCHEMA" });
});
