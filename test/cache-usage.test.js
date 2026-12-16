"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { calculateSource, openLedger, put, reprice, restoreFacts, revision } = require("../lib/ledger-store.js");
const { query } = require("../lib/ledger-query.js");
const { cacheForFact } = require("../lib/cache-usage.js");

const time = new Date(2026, 10, 17, 12, 10).getTime();
const price = {
  input_cost_per_token: 2,
  output_cost_per_token: 3,
  cache_read_input_token_cost: 0.5,
  cache_creation_input_token_cost: 4,
  cache_creation_input_token_cost_above_1hr: 6,
};
const prices = { example: price };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-cache-"));
  const previous = process.env.AIUSAGE_LEDGER_DB;
  process.env.AIUSAGE_LEDGER_DB = path.join(dir, "ledger.sqlite3");
  let db;
  try {
    db = openLedger(true);
  } finally {
    if (previous == null) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = previous;
  }
  t.after(() => {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  put(db, "last_sync", time);
  let id = 0;
  function insert(rev, source, usage, options = {}) {
    id++;
    const row = {
      source, origin: "fixture", position: id, eventId: String(id), time, model: "example",
      session: "session", kind: "request", ...options.row, usage, _id: id,
    };
    const [fact] = calculateSource(source, [row], options.prices ?? prices);
    if (!options.missingEvidence) {
      db.prepare("INSERT INTO evidence VALUES(?,?,?,?,?,?)")
        .run(id, source, String(id), String(id), JSON.stringify(row), rev);
      db.prepare("INSERT INTO active_evidence VALUES(?,?,?)").run(source, String(id), id);
    }
    db.prepare("INSERT INTO facts VALUES(?,?,?,?,?)")
      .run(source, fact.key, rev, options.until ?? null, JSON.stringify(fact));
    return fact;
  }
  return { db, dir, insert };
}

test("normalizes cache input and prices context, tier, date, speed, and write durations", (t) => {
  const { db, insert } = fixture(t);
  const billedPrices = {
    example: {
      ...price,
      provider_specific_entry: { fast: 2 },
      input_cost_per_token_above_1k_tokens: 4,
      input_cost_per_token_above_1k_tokens_priority: 8,
      output_cost_per_token_priority: 3,
      cache_read_input_token_cost_priority: 1,
      effective_rates: [{ from: "2026-10-01", cache_read_input_token_cost_priority: 2 }],
    },
  };
  const rev = revision(db, "import", billedPrices, "test");
  const codex = insert(rev, "codex", { input: 1100, cacheRead: 100, serviceTier: "fast" }, { prices: billedPrices });
  const claude = insert(rev, "claude", {
    input: 10, output: 1, cacheRead: 2, cacheWrite: 5, cacheWrite1h: 3, speed: "fast",
  }, { prices: billedPrices });
  const readCache = cacheForFact(db);
  assert.deepEqual(readCache(codex, rev), { input: 1000, read: 100, write: 0, savedUSD: 600, partial: false });
  assert.deepEqual(readCache(claude, rev), { input: 10, read: 2, write: 5, savedUSD: -26, partial: false });
});

test("missing prices, provider totals, unsupported currency, and missing evidence stay partial", (t) => {
  const { db, insert } = fixture(t);
  const quote = { example: { ...price, cache_read_input_token_cost: undefined } };
  const rev = revision(db, "import", quote, "test");
  const usage = { input: 5, cacheRead: 10, cacheWrite: 0 };
  const readCache = cacheForFact(db);
  for (const [source, evidence, options] of [
    ["claude", usage, {}],
    ["claude", { ...usage, providerCost: 5 }, {}],
    ["pi", { ...usage, cost: { total: 5 } }, {}],
    ["workbuddy", { ...usage, input: 15, credits: 2 }, {}],
    ["claude", usage, { missingEvidence: true }],
  ]) {
    const fact = insert(rev, source, evidence, { ...options, prices: quote });
    assert.deepEqual(readCache(fact, rev), { input: 5, read: 10, write: 0, savedUSD: null, partial: true });
  }
  const noCache = insert(rev, "claude", { input: 5, cacheRead: 0, cacheWrite: 0 });
  assert.equal(readCache(noCache, rev).savedUSD, 0);
  assert.equal(readCache({ ...noCache, cost: null }, rev).savedUSD, null);
  const noCounters = insert(rev, "claude", { input: 5 });
  assert.deepEqual(readCache(noCounters, rev), { input: 5, read: 0, write: 0, savedUSD: null, partial: true });
});

test("cache aggregation is opt-in and uses fact revisions for each date, hour and session", (t) => {
  const { db, insert } = fixture(t);
  const old = revision(db, "old price", prices, "test");
  const currentPrices = { example: { ...price, cache_read_input_token_cost: 1 } };
  const current = revision(db, "new price", currentPrices, "test");
  const usage = { input: 5, output: 2, cacheRead: 10, cacheWrite: 0 };
  const olderTime = time - 24 * 3_600_000;
  const prior = insert(old, "claude", usage, { row: { time: olderTime } });
  const latest = insert(current, "claude", usage, { prices: currentPrices });
  const unpriced = insert(current, "claude", { ...usage, providerCost: 8 }, { prices: currentPrices });
  const day = new Date(time - new Date(time).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const options = { day, hourly: true, earlierHourly: true };
  const baseline = query(db, options);
  assert.ok(!Object.hasOwn(baseline.rows[0], "cache"));
  assert.ok(!Object.hasOwn(baseline.hourlyTools.at(-1)[0], "cache"));
  assert.ok(!Object.hasOwn(baseline.hourly.at(-1), "cache"));
  const observed = [];
  const report = query(db, {
    ...options, cache: true,
    observeFact(fact, cache, raw) { observed.push([fact.selectedEvidenceId, cache.savedUSD, raw.providerCost]); },
  });
  assert.deepEqual(observed, [[latest.selectedEvidenceId, 10, undefined], [unpriced.selectedEvidenceId, null, 8]]);
  const expected = { input: 10, read: 20, write: 0, savedUSD: 10, partial: true };
  assert.deepEqual(report.rows[0].cache, expected);
  assert.equal(report.rows[0].costUSD, latest.cost + unpriced.cost);
  assert.equal(report.rows[0].totalTokens, latest.total + unpriced.total);
  assert.deepEqual(report.hourly.at(-1).cache, expected);
  assert.deepEqual(report.hourlyTools.at(-1)[0].cache, expected);
  assert.equal(report.hourly.at(-2).cache.savedUSD, 0);
  assert.deepEqual(report.earlierHourly.at(-1).cache,
    { input: 5, read: 10, write: 0, savedUSD: 15, partial: false });
  assert.deepEqual(query(db, { cmd: "session", cache: true }).rows[0].cache,
    { input: 15, read: 30, write: 0, savedUSD: 25, partial: true });
  assert.deepEqual(query(db, { cmd: "hourly", day, calendarHours: true, cache: true })
    .hourly.find((hour) => hour.totalTokens).cache, expected);
  const historical = query(db, { cache: true, asOf: old });
  assert.equal(historical.rows[0].cache.savedUSD, 15);
  assert.equal(historical.rows[0].costUSD, prior.cost);
});


test("scoped rebuilds use their own quote and a restored fact retains its last matching quote", (t) => {
  const { db, dir, insert } = fixture(t);
  const original = revision(db, "original catalog", prices, "test");
  insert(original, "claude", { input: 5, cacheRead: 10, cacheWrite: 0 });
  const activePrices = { example: { ...price, cache_read_input_token_cost: 1 } };
  const before = revision(db, "catalog expanded", activePrices, "test");
  const scopedFile = path.join(dir, "scoped-quotes.json");
  const scopedPrices = { example: { ...price, cache_read_input_token_cost: 1.25 } };
  fs.writeFileSync(scopedFile, JSON.stringify(scopedPrices));
  const rebuild = reprice(db, { model: "example", prices: scopedFile, apply: true });
  assert.equal(rebuild.changed, 1);
  assert.equal(query(db, { cache: true }).rows[0].cache.savedUSD, 7.5);
  restoreFacts(db, before, { apply: true });
  assert.deepEqual(query(db, { cache: true }).rows[0].cache,
    { input: 5, read: 10, write: 0, savedUSD: 15, partial: false });
});
