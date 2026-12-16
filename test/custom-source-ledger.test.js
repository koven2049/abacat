"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { validateSnapshot } = require("../lib/snapshot.js");

test("custom sources retain independent counters, history and snapshot identities", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-custom-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TZ: "UTC", NODE_NO_WARNINGS: "1" };
  const run = (script, ...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], {
    cwd: path.resolve(__dirname, ".."), env, encoding: "utf8",
  }));
  const ledger = (...args) => run("ledger.js", ...args);
  const daily = (...args) => run("report.js", "daily", "--json", ...args);
  function write(file, ...values) {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, values.map((v) => JSON.stringify(v) + "\n").join(""));
    return target;
  }
  const model = "fixture";
  const rates = (price) => ({ [model]: { input_cost_per_token: price, cache_read_input_token_cost: price } });
  write(".cache/aiusage/pricing-cache.json", rates(1));
  const event = (input) => ({
    type: "event_msg", timestamp: Date.UTC(2026, 10, 1, 0, 0, input),
    payload: { type: "token_count", info: { model, total_token_usage: {
      input_tokens: input, cached_input_tokens: 2, total_tokens: input,
    } } },
  });
  const agent = { id: "custom-codex-012345abcdef", format: "codex", name: "Second", paths: ["~/second"] };
  const builtin = { id: "codex", format: "codex", name: "Codex", paths: ["~/first"] };
  const config = (...sources) => write(".ai/aiusage/sources.json", { version: 1, sources });
  write(".codex/sessions/s.jsonl", event(55));
  write("first/s.jsonl", event(10));
  write("second/s.jsonl", event(10), event(10), event(16));
  config(builtin, agent);
  const preview = daily("--only", agent.id).rows;
  assert.deepEqual(preview.map((r) => [r.source, r.requests, r.totalTokens]), [[agent.id, 2, 16]]);
  config(builtin);
  assert.deepEqual(ledger("sync").observationsChanged, { codex: 1 });
  config(builtin, agent);
  const added = ledger("sync");
  assert.equal(added.rulesPending, false);
  assert.deepEqual(added.observationsChanged, { [agent.id]: 3 });
  assert.deepEqual(ledger("sync").observationsChanged, {});
  const report = daily();
  assert.ok(report.requested.includes(agent.id));
  assert.deepEqual(report.rows.map((r) => [r.source, r.requests, r.totalTokens, r.cacheReadTokens, r.costUSD]), [
    ["codex", 1, 10, 2, 10], [agent.id, 2, 16, 2, 16],
  ]);
  assert.deepEqual(daily("--only", agent.id).rows, preview);
  assert.equal(report.rows[1].costBasis, "model-price-estimate");
  const entries = ledger("entries", "--source", agent.id);
  assert.equal(entries.length, 2);
  assert.ok(entries.every((r) => JSON.parse(r.key)[0] === agent.id));
  const detail = ledger("entry", agent.id, entries[0].key);
  assert.equal(detail.evidence.length, 2);
  assert.ok(detail.evidence.every((row) => row.source === agent.id));
  config(builtin, { ...agent, disabled: true });
  write("second/s.jsonl", event(10), event(16), event(27));
  assert.deepEqual(ledger("sync").observationsChanged, {});
  assert.equal(ledger("status").sources.find((r) => r.id === agent.id).status, "disabled");
  assert.deepEqual(daily("--only", agent.id).rows, preview);
  config(builtin);
  validateSnapshot(report, { version: 1, ssh: true });
  const invalid = { ...report, rows: [{ ...report.rows[0], source: "custom-unknown-012345abcdef" }] };
  assert.throws(() => validateSnapshot(invalid, { version: 1 }), /Invalid daily snapshot row/);
  const prices = write("new-prices.json", rates(2));
  const revision = daily().revision;
  ledger("rebuild", "--prices", prices, "--apply", "--reason", "Fixture");
  assert.equal(daily("--only", agent.id).rows[0].costUSD, 32);
  ledger("restore", String(revision), "--apply", "--reason", "Fixture");
  assert.deepEqual(daily("--only", agent.id).rows, preview);

  const credits = { id: "custom-workbuddy-ab123456abcd", format: "workbuddy", name: "Credits", paths: ["~/credits"] };
  const reply = {
    id: "repeated", timestamp: Date.UTC(2026, 10, 1),
    message: { usage: { input_tokens: 15, cache_read_input_tokens: 5 } },
    providerData: { model, rawUsage: { credit: 2 } },
  };
  write("credits/agent.jsonl", reply, reply);
  config(builtin, credits);
  assert.deepEqual(ledger("sync").observationsChanged, { [credits.id]: 2 });
  const [row] = daily("--only", credits.id).rows;
  assert.deepEqual([row.requests, row.totalTokens, row.credits, row.unknownPriceRequests], [1, 15, 2, 0]);
});
