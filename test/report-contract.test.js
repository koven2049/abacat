"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { resolveSince } = require("../lib/date-options.js");

const root = path.resolve(__dirname, "..");
const reportFile = path.join(root, "report.js");

test("daily consumer contract preserves freshness, date window and additive source fields", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-consumer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AIUSAGE_LEDGER_DB: path.join(dir, "test.sqlite3"), TZ: "Asia/Shanghai" };
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
  const sync = Number(run("-e", [
    "const s = require('./lib/ledger-store'); const db = s.openLedger(true);",
    "const revision = s.revision(db, 'fixture', {}, 'fixture');",
    "const insert = db.prepare('INSERT INTO facts VALUES (?,?,?,NULL,?)');",
    "const now = new Date(); const old = new Date(now); old.setDate(old.getDate() - 46);",
    "const base = { source:'qoder', model:'example', input:9, output:4, read:2, write:1,",
    "  total:16, requests:1, credits:2.5, kind:'request', plan:'token-plan' };",
    "for (const [id, time] of [['recent', +now], ['older', +old]])",
    "  insert.run('qoder', id, revision, JSON.stringify({...base, time}));",
    "s.put(db, 'last_sync', +now); db.close(); console.log(+now);",
  ].join("\n")));
  const query = (...args) => JSON.parse(run(reportFile, "daily", "--json", ...args));
  const report = query("--since", "7d");
  assert.equal(report.granularity, "daily");
  assert.equal(report.lastSync, new Date(sync).toISOString());
  assert.ok(Date.now() - Date.parse(report.lastSync) < 15 * 60_000);
  assert.match(report.ledger_id, /^[\da-f-]{36}$/);
  assert.match(report.tenant_id, /^[\da-f-]{36}$/);
  assert.deepEqual(report.failed, []);
  assert.equal(report.rows.length, 1);
  assert.equal(query("--since", report.since).lastSync, report.lastSync);
  assert.deepEqual(query("--since", report.since).rows, report.rows);
  assert.equal(query("--since", "all").rows.length, 2);
  const [row] = report.rows;
  assert.deepEqual(
    [row.source, row.requests, row.totalTokens, row.inputTokens, row.outputTokens,
      row.cacheCreationTokens, row.cacheReadTokens, row.credits, row.tokenPlanRequests, row.costUSD],
    ["qoder", 1, 16, 9, 4, 1, 2, 2.5, 1, 0],
  );
  assert.deepEqual(row.modelTokens, { example: 16 });
  assert.deepEqual(row.modelCosts, { example: { costUSD: null, costPartial: true } });
  assert.match(row.date, /^\d{4}-\d{2}-\d{2}$/);
  const invalid = spawnSync(process.execPath, [reportFile, "daily", "--json", "--since", "2026-02-30"], {
    env, encoding: "utf8",
  });
  assert.notEqual(invalid.status, 0);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /Set a valid date/);
  assert.equal(resolveSince("1d", new Date(2026, 0, 1)), "20251231");
});

test("daily and rolling hourly model costs follow priced facts within each source", () => {
  const { aggregateFacts, hourlyTotals } = require("../lib/ledger-query.js");
  const time = new Date(2026, 10, 17, 12, 10).getTime();
  const facts = [
    ["opencode", "shared-model", 10, 1.5],
    ["opencode", "shared-model", 40, null],
    ["opencode", "shared-model", -1, -0.25],
    ["opencode", "cancelled-cost", 1, 2],
    ["opencode", "cancelled-cost", 0, -2],
    ["opencode", "free", 3, 0],
    ["opencode", "unpriced", 4, null],
    ["opencode", "__proto__", 8, 0.125],
    ["opencode", "unknown", 16, 4],
    ["opencode", "<synthetic>", 32, 8],
    ["opencode", "", 64, 16],
    ["opencode", "/local/model", 128, 32],
    ["qoder", "shared-model", 128, null, 20],
  ].map(([source, model, total, cost, credits]) => ({
    time, source, model, total, cost, credits, input: total, output: 0, read: 0, write: 0,
  }));
  const daily = aggregateFacts(facts).rows;
  const rolling = hourlyTotals(time);
  for (const fact of facts) rolling.add(fact);
  const { hourlyTools, hourlyModelCosts } = rolling.rows();
  const hourly = hourlyTools.at(-1);
  const costs = hourlyModelCosts.at(-1);
  const modelCosts = {
    "shared-model": { costUSD: 1.25, costPartial: true },
    "cancelled-cost": { costUSD: 0, costPartial: false },
    free: { costUSD: 0, costPartial: false },
    unpriced: { costUSD: null, costPartial: true },
    ["__proto__"]: { costUSD: 0.125, costPartial: false },
  };
  assert.deepEqual(daily[0].modelCosts, modelCosts);
  assert.equal(daily[0].totalTokens, 305);
  assert.ok(!daily[0].models.includes("/local/model"));
  assert.deepEqual(costs.opencode, modelCosts);
  assert.deepEqual(daily[1].modelCosts, { "shared-model": { costUSD: null, costPartial: true } });
  assert.deepEqual(costs.qoder, daily[1].modelCosts);
  for (const row of daily) assert.deepEqual(Object.keys(row.modelCosts), Object.keys(row.modelTokens));
  for (const row of hourly) assert.deepEqual(Object.keys(costs[row.source]), Object.keys(row.modelTokens));
  assert.equal(daily[0].costUSD, 61.375);
  assert.equal(hourly[0].costUSD, daily[0].costUSD);
  assert.equal(hourly[0].costPartial, true);
  assert.equal(hourly[1].costUSD, null);
});

test("table width computation handles a long report without argument spreading", () => {
  const { boxTable } = require("../lib/table.js");
  const rows = Array.from({ length: 140_000 }, () => ["示例", "1"]);
  const output = boxTable([rows], ["Source", "N"], null, new Set([1]));
  assert.ok(output.startsWith("┌────────┬───┐\n│ Source │ N │"));
  assert.ok(output.endsWith("└────────┴───┘"));
});

test("corrupt user price cache fails clearly and atomic replacement updates lookups", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-price-file-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const file = path.join(scratch, "prices.json");
  const { lookupPrice, readPricingFile } = require("../lib/pricing.js");
  assert.deepEqual(readPricingFile(file, {}), {});
  fs.writeFileSync(file, "{broken");
  assert.throws(() => readPricingFile(file, {}), /Could not read the pricing cache/);
  fs.writeFileSync(file, '{"Model":{"input_cost_per_token":1}}');
  assert.equal(lookupPrice(readPricingFile(file, {}), "model").input_cost_per_token, 1);
  const next = path.join(scratch, "new.json");
  fs.writeFileSync(next, '{"Model":{"input_cost_per_token":2}}');
  fs.renameSync(next, file);
  assert.equal(lookupPrice(readPricingFile(file, {}), "MODEL").input_cost_per_token, 2);
});

test("explicit price writes keep the bundled seed read-only", () => {
  const { writeCache } = require("../lib/update-price.js");
  const file = require.resolve("../lib/pricing-cache.json");
  assert.throws(() => writeCache(file, () => ({ changed: true })), /bundled price seed is read-only/);
  assert.equal(fs.existsSync(file + ".lock"), false);
});

test("table colorizes API estimate and token columns only when enabled and preserves alignment", () => {
  const { renderTable } = require("../lib/report.js");
  const rows = [{
    date: "2026-12-11",
    source: "codex",
    models: ["gpt-6.2-sol", "label\u009bx\u202ey\u001b\u0007"],
    requests: 1905,
    costUSD: 47.87,
    costBasis: "model-price-estimate",
    unknownPriceRequests: 0,
    totalTokens: 221_000_000,
    inputTokens: 6_100_000,
    outputTokens: 835_000,
    cacheCreationTokens: 0,
    cacheReadTokens: 214_000_000,
  }];
  const plain = renderTable(rows, "daily", ["codex"], { color: false });
  const colored = renderTable(rows, "daily", ["codex"], { color: true });
  assert.match(plain, /Abacat — Daily \(codex\)/);
  assert.match(plain, /labelxy/);
  assert.doesNotMatch(plain, /[\u0007\u001b\u009b\u202e]/u);
  assert.match(colored, /\x1b\[33m~\$47\.87\x1b\[0m/);
  assert.match(colored, /\x1b\[32m221M\x1b\[0m/);
  assert.match(colored, /\x1b\[1;33m~\$47\.87\x1b\[0m/);
  assert.match(colored, /\x1b\[1;32m221M\x1b\[0m/);
  assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain);
});


test("terminal reports render log strings safely while JSON preserves the session IDs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-terminal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AIUSAGE_LEDGER_DB: path.join(dir, "fixture.sqlite3"),
    AIUSAGE_PRICING_CACHE: path.join(dir, "prices.json"), NO_COLOR: "1" };
  const control = "\u001b]52;fixture\u0007\u009b\u009d\u202e\u{e0001}\r\n";
  const sessions = ["known-" + control + "-visible", ..."ab".split("").map((c) => "x".repeat(300) + c)];
  const seed = [
    "const s = require('./lib/ledger-store'); const db = s.openLedger(true);",
    "const rev = s.revision(db, 'fixture', {}, 'fixture');",
    "const insert = db.prepare('INSERT INTO facts VALUES (?,?,?,NULL,?)');",
    "const time = Date.now();",
    "for (const [key, session] of JSON.parse(process.argv[1]).entries()) {",
    "  const fact = { source: 'codex', time, session, model: 'provider/model',",
    "    total: 1, input: 1, output: 0, write: 0, read: 0, cost: 0 };",
    "  insert.run('codex', String(key), rev, JSON.stringify(fact));",
    "}",
    "s.put(db, 'last_sync', time); db.close();",
  ].join("\n");
  const run = (...args) => spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
  assert.equal(run("-e", seed, JSON.stringify(sessions)).status, 0);
  const table = run(reportFile, "session");
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /known-\]52;fixture-visible/);
  assert.doesNotMatch(table.stdout, /[\u0007\u001b\u009b\u009d\u202e\u{e0001}\r]/u);
  const json = run(reportFile, "session", "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).map(({ session }) => session), sessions);
  assert.doesNotMatch(json.stdout, /[\u0007\u001b\u009b\u009d\u202e\u{e0001}\r]/u);

  const ledger = run(path.join(root, "ledger.js"), "report", "session");
  assert.equal(ledger.status, 0, ledger.stderr);
  assert.deepEqual(JSON.parse(ledger.stdout).rows.map(({ session }) => session), sessions);
  assert.doesNotMatch(ledger.stdout, /[\u0007\u001b\u009b\u009d\u202e\u{e0001}\r]/u);

  const price = run(reportFile, "price", "visible" + control);
  assert.equal(price.status, 0, price.stderr);
  assert.doesNotMatch(price.stdout, /[\u0007\u001b\u009b\u009d\u202e\u{e0001}\r]/u);
  for (const file of [reportFile, path.join(root, "bin/abacat.js")]) {
    const invalid = run(file, "--invalid" + control);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Usage:/);
    assert.doesNotMatch(invalid.stderr, /[\u0007\u001b\u009b\u009d\u202e\u{e0001}\r]/u);
  }
});
