"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const source = path.resolve(__dirname, "..");

test("price reports malformed local schedules and multipliers without rewriting the cache", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-invalid-price-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = path.join(root, "pricing-cache.json");
  const env = { ...process.env, AIUSAGE_LEDGER_DB: path.join(root, "ledger.sqlite3"), AIUSAGE_PRICING_CACHE: cachePath };
  const invalid = [
    { effective_rates: { length: 1 } }, { provider_specific_entry: { fast: -2 } },
    { effective_rates: [null] }, { price_alias: 123 },
  ].map((fields) => JSON.stringify({ example: { input_cost_per_token: 1, ...fields } }));
  for (const original of [...invalid, "null"]) {
    fs.writeFileSync(cachePath, original);
    assert.throws(() => execFileSync(process.execPath, [path.join(source, "report.js"), "price", "example"], {
      env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }), (error) => error.status === 1 && /Could not read the pricing cache/.test(error.stderr));
    assert.equal(fs.readFileSync(cachePath, "utf8"), original);
  }
});

test("price shows case-insensitive ledger tiers separately from changed cache rates", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-price-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = path.join(root, "pricing-cache.json");
  const ledgerPath = path.join(root, "ledger.sqlite3");
  const env = { ...process.env, AIUSAGE_LEDGER_DB: ledgerPath, AIUSAGE_PRICING_CACHE: cachePath };
  const price = (...args) => execFileSync(process.execPath, [path.join(source, "report.js"), "price", ...args], {
    env, encoding: "utf8",
  });

  assert.match(price("claude-opus-4-8"), /Seed .*\n[\s\S]+Fast mode applies a 2× multiplier/);
  const trial = price("gemini-4-argon-trial");
  assert.match(trial, /estimated using gemini-4-argon /);
  assert.match(trial, /Before 2026-12-01 UTC: input \$2.00, cache read \$0.10, output \$10.00/);
  assert.match(trial, /From 2026-12-01 UTC: input \$4.00, cache read \$0.20, output \$20.00/);
  assert.deepEqual(fs.readdirSync(root), []);
  fs.writeFileSync(cachePath, "{}");
  assert.match(price(), /^No model prices found\./);

  const cached = JSON.stringify({
    DAILY: { input_cost_per_token: 7e-6, output_cost_per_token: 9e-6 },
    "cache-only": { input_cost_per_token: 3e-6, output_cost_per_token: 0 },
    "onerouter/ledger-only": { input_cost_per_token: 6e-6 },
  });
  fs.writeFileSync(cachePath, cached);
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", `
    const { openLedger, revision } = require("./lib/ledger-store.js");
    const db = openLedger(true);
    revision(db, "Test price", {
      daily: {
        input_cost_per_token: 1e-6, output_cost_per_token: 2e-6,
        input_cost_per_token_above_32k_tokens: 4e-6,
        input_cost_per_token_priority: 3e-6,
        output_cost_per_token_priority: 6e-6,
        input_cost_per_token_above_32k_tokens_priority: 8e-6,
        input_cost_per_token_ultrafast: 15e-6,
        output_cost_per_token_ultrafast: 25e-6,
        cache_creation_input_token_cost_above_1hr: 1.25e-6,
        cache_creation_input_token_cost_above_12hr: 9.5e-6,
      },
      "ledger-only": { input_cost_per_token: 5e-6 },
    }, "test");
    db.close();
  `], { env, cwd: source });
  const before = fs.readFileSync(ledgerPath);

  const summary = price();
  assert.match(summary, /daily \* +│ +\$1\.00.*Ledger ≠ cache/);
  assert.match(summary, /cache-only .*Cache only/);
  assert.match(summary, /ledger-only .*Ledger/);
  assert.doesNotMatch(summary, /Output\/M[\s\S]+Ultrafast/);

  const detailed = price("DAILY", "cache-only", "missing-model");
  assert.match(detailed, /^DAILY\nLedger r1/m);
  assert.match(detailed, /Standard +│ ≤32K +│ +\$1\.00.*\$1\.25/);
  assert.match(detailed, /Standard +│ >32K +│ +\$4\.00.*\$4\.00/);
  assert.match(detailed, /Priority \/ Codex Fast +│ >32K +│ +\$8\.00 +│ +\$6\.00/);
  assert.match(detailed, /Ultrafast +│ ≤32K +│ +\$15\.00/);
  assert.doesNotMatch(detailed, /\$9\.50/);
  assert.match(detailed, /Cache differs from ledger\n[\s\S]+\$7\.00/);
  assert.match(detailed, /cache-only\nCache only\n[\s\S]+\$0\.00/);
  assert.match(detailed, /missing-model\nUnknown model/);
  const qualified = price("ONEROUTER/ledger-only", "onerouter/missing-model");
  assert.match(qualified, /Ledger r1, estimated using ledger-only\n[\s\S]+\$5\.00/);
  assert.match(qualified, /Cache differs from ledger\n[\s\S]+\$6\.00/);
  assert.match(qualified, /onerouter\/missing-model\nUnknown model/);
  assert.equal(fs.readFileSync(cachePath, "utf8"), cached);
  assert.deepEqual(fs.readFileSync(ledgerPath), before);
});
