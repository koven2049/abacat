"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");

const app = path.resolve(__dirname, "..");

function fixture(t, prices, remote) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-price-refresh-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cache = path.join(home, ".cache/aiusage/pricing-cache.json");
  const preload = path.join(home, "fetch.cjs");
  if (prices) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, JSON.stringify(prices), { mode: 0o600 });
  }
  fs.writeFileSync(preload, "global.fetch = async () => {\n"
    + 'require("node:fs").appendFileSync(process.env.FIXTURE_FETCH, "fetch\\n");\n'
    + (remote
      ? 'return new Response(process.env.FIXTURE_PRICES);\n'
      : 'throw new Error("fixture offline");\n') + "};\n");
  const fetchLog = path.join(home, "fetch.log");
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    NODE_NO_WARNINGS: "1",
    FIXTURE_PRICES: JSON.stringify(remote ?? {}),
    FIXTURE_FETCH: fetchLog,
  };
  const run = (...args) =>
    execFileSync(process.execPath, ["--require", preload, ...args], {
      env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  return {
    home,
    cache,
    ledger: (...args) => JSON.parse(run(path.join(app, "ledger.js"), ...args)),
    ledgerSync: () => run(path.join(app, "ledger.js"), "sync"),
    refresh: (...args) => run(path.join(app, "lib/update-price.js"), ...args),
    refreshResult: (options) => JSON.parse(run("-e",
      `require(${JSON.stringify(path.join(app, "lib/update-price.js"))})
        .refreshPrices(${JSON.stringify(options)}).then((result) => console.log(JSON.stringify(result)))`)),
    dashboard: (expression) => run("-e", `const prices = require(${JSON.stringify(path.join(app, "dashboard/prices.js"))});
      const store = require(${JSON.stringify(path.join(app, "lib/ledger-store.js"))});
      ${expression}`),
    prices: () => JSON.parse(fs.readFileSync(cache, "utf8")),
    cacheMode: () => fs.statSync(cache).mode & 0o777,
    setRemote: (catalog) => { env.FIXTURE_PRICES = JSON.stringify(catalog); },
    pinCatalog: () => run("--disable-warning=ExperimentalWarning", "-e",
      `const { openLedger } = require(${JSON.stringify(path.join(app, "lib/ledger-store.js"))});
      const db = openLedger(true);
      db.prepare("INSERT OR REPLACE INTO settings VALUES('catalog_locked','1')").run();
      db.close();`),
    fetches: () => (fs.existsSync(fetchLog)
      ? fs.readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean).length
      : 0),
  };
}

// One assistant message, so the ledger holds exactly one billable request.
function claudeLog(home, model, input) {
  const file = path.join(home, ".claude/projects/p/sample.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    type: "assistant",
    uuid: "usage-row",
    timestamp: "2026-11-19T10:00:00Z",
    sessionId: "usage-session",
    message: {
      id: "msg_01A23456789BCDEFGHJKLMNP",
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      model,
      usage: { input_tokens: input, output_tokens: 20, cache_read_input_tokens: 5 },
    },
  }) + "\n");
  return file;
}

function codexLog(home, dir, model) {
  const file = path.join(home, ".codex", dir, model + ".jsonl");
  const timestamp = "2026-11-19T10:00:00Z";
  const usage = { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      { type: "session_meta", timestamp, payload: { id: model, model_provider: "openai" } },
      { type: "turn_context", timestamp, payload: { model } },
      {
        type: "event_msg",
        timestamp,
        payload: { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage } },
      },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n",
  );
  return file;
}

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push(value % 128 + 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function proto(...fields) {
  return Buffer.concat(fields.flatMap(([tag, value]) => {
    if (typeof value === "number") return [varint(tag * 8), varint(value)];
    const bytes = Buffer.from(value);
    return [varint(tag * 8 + 2), varint(bytes.length), bytes];
  }));
}

function antigravityLog(home, model) {
  const file = path.join(home, ".gemini/antigravity/conversations/fixture.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    const stats = proto([2, 10], [3, 12], [5, 90], [9, 8]);
    const timestamp = proto([4, proto([1, 1_800_000_000])]);
    const chat = proto([4, stats], [9, timestamp], [19, model]);
    db.prepare("INSERT INTO gen_metadata VALUES (3, ?)").run(proto([1, chat], [2, 3]));
  } finally {
    db.close();
  }
  return file;
}

const rate = (input, provider = "openai") => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 2,
  litellm_provider: provider,
});

test("catalog refresh imports valid rate fields and leaves malformed quotes untouched", (t) => {
  const known = rate(2e-6);
  const update = rate(8e-6);
  const malformed = {
    "bad-periods": { effective_rates: { length: 1 } },
    "bad-date": { effective_rates: [{ from: "2026-02-31" }] },
    "backwards-dates": { effective_rates: [{ from: "2026-11-02" }, { from: "2026-11-01" }] },
    "bad-base-rate": { output_cost_per_token: -2 },
    "bad-tier-rate": { input_cost_per_token_priority: "7e-6" },
    "bad-fast": { provider_specific_entry: { fast: 0 } },
    "bad-dated-fast": { effective_rates: [{ from: "2026-11-01", provider_specific_entry: { fast: -2 } }] },
  };
  const original = Object.fromEntries(Object.keys(malformed).map((name) => [name, known]));
  const valid = {
    ...update,
    provider_specific_entry: { fast: 2 },
    effective_rates: [{ from: "2026-11-01", input_cost_per_token: 5e-6 }],
  };
  const { prices, refreshResult } = fixture(t, original, {
    ...Object.fromEntries(Object.entries(malformed).map(([name, fields]) => [name, { ...update, ...fields }])),
    "valid-model": { ...valid, provider_specific_entry: { fast: 2, ignored: { nested: 1 } },
      effective_rates: [{ ...valid.effective_rates[0], price_alias: "adversarial" }],
      unrecognized: ["ignored"], manual_price: true },
  });
  const result = refreshResult({ models: [...Object.keys(malformed), "valid-model"], manualRefresh: true });
  assert.equal(result.added, 1);
  assert.deepEqual(result.unmatched, Object.keys(malformed));
  assert.deepEqual(prices(), { ...original, "valid-model": valid });
});

test("catalog download rejects redirects and bounds received bytes with or without a length header", async (t) => {
  const { fetchPricingCatalog } = require("../lib/pricing.js");
  const block = new Uint8Array(1024 * 1024);
  let settings, response;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    settings = options;
    return response;
  });
  response = new Response(null, { status: 302, headers: { location: "https://example.test/" } });
  await assert.rejects(fetchPricingCatalog(), /HTTP 302/);
  assert.equal(settings.redirect, "error");
  for (const [length, expectedBlocks] of [[17 * block.length, 0], [1, 17], [null, 17]]) {
    let sent = 0, cancelled = false;
    const body = new ReadableStream({
      pull(controller) { sent++; controller.enqueue(block); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    response = new Response(body, { headers: length == null ? undefined : { "content-length": length } });
    await assert.rejects(fetchPricingCatalog(), /16 MiB download limit/);
    assert.equal(sent, expectedBlocks);
    assert.equal(cancelled, true);
  }
});

test("explicitly absent remote rates clear cached overrides and dated rates fall back to input", (t) => {
  const model = "fixture-refresh-null";
  const cached = { ...rate(2e-6), cache_read_input_token_cost: 1e-6, cache_creation_input_token_cost: 5e-6 };
  const quote = { ...rate(3e-6), cache_read_input_token_cost: 1e-6, cache_creation_input_token_cost: null,
    effective_rates: [{ from: "2026-11-01", cache_read_input_token_cost: null }] };
  const { refreshResult, prices } = fixture(t, { [model]: cached }, { [model]: quote });
  const result = refreshResult({ models: [model], manualRefresh: true });
  assert.equal(result.refreshed, 1);
  assert.deepEqual(prices()[model], quote);
  const { modelRates, pricingTable } = require("../lib/ledger-calc.js");
  const entry = pricingTable(prices()).get(model);
  for (const [date, expectedRead] of [["2026-10-31", 1e-6], ["2026-11-01", 3e-6]]) {
    const rates = modelRates(entry, 1, "", Date.parse(date));
    assert.equal(rates.read, expectedRead);
    assert.equal(rates.write, 3e-6);
  }
});

test("first targeted operator refresh keeps bundled rates for other models", (t) => {
  const model = "fixture-new-price-model";
  const newRate = rate(2e-6);
  const { refresh, prices } = fixture(t, null, { [model]: newRate });
  refresh(model);
  const after = prices();
  assert.deepEqual(after[model], newRate);
  assert.deepEqual(after["glm-5.3"], require("../lib/pricing-cache.json")["glm-5.3"]);
});

test("full refresh discovers Codex models from live, archive and retained ledger facts", (t) => {
  const corrected = rate(1.2e-6);
  const archiveRate = rate(2e-6);
  const liveRate = rate(3e-6);
  const { home, ledgerSync, refresh, prices } = fixture(t, {
    "gpt-90-luna": {
      ...rate(1e-6),
      source: "回落自 gpt-80-luna（同系列不同版本）",
    },
    "gpt-90-codex": {
      ...rate(5e-6),
      source: "回落自 gpt-80-codex（同系列不同版本）",
    },
  }, {
    "gpt-90-luna": rate(5e-6, "openrouter"),
    "openai/gpt-90-luna": corrected,
    "gpt-90-archived": archiveRate,
    "openai/gpt-90-live": liveRate,
    "gpt-80-codex": rate(5e-6),
    "gpt-80-luna": rate(5e-6),
    "openrouter/gpt-90-codex": rate(6e-6, "openrouter"),
    "openai/gpt-90-unpriced": { litellm_provider: "openai" },
    "gpt-80-unpriced": rate(7e-6),
    "gpt-90-retained": rate(4e-6),
    "qwen93.6-max": rate(8e-6, "dashscope"),
  });
  const oldLog = codexLog(home, "sessions", "gpt-90-retained");
  ledgerSync();
  fs.unlinkSync(oldLog);
  codexLog(home, "archived_sessions", "gpt-90-archived");
  codexLog(home, "sessions", "gpt-90-live");
  codexLog(home, "sessions", "gpt-90-unpriced");
  codexLog(home, "sessions", "qwen93.7-max");
  refresh();
  const updated = prices();
  assert.deepEqual(updated["gpt-90-luna"], corrected);
  assert.deepEqual(updated["gpt-90-archived"], archiveRate);
  assert.deepEqual(updated["gpt-90-live"], liveRate);
  assert.deepEqual(updated["gpt-90-retained"], rate(4e-6));
  assert.equal(updated["gpt-90-codex"], null);
  assert.equal(updated["gpt-90-unpriced"], null);
  assert.equal(updated["qwen93.7-max"], null);
});

test("targeted refresh uses the seed offline and updates just the selected cache key", (t) => {
  const original = { "qwen3.7-max": null, untouched: rate(5e-6) };
  const { fetches, refresh, prices, cacheMode } = fixture(t, original);
  assert.throws(() => refresh("GLM-5.3"),
    (err) => err.status === 1 && /LiteLLM fetch failed: fixture offline/.test(err.stderr));
  const updated = prices();
  const { "GLM-5.3": selected, ...others } = updated;
  assert.deepEqual(selected, require("../lib/pricing-cache.json")["glm-5.3"]);
  assert.deepEqual(others, original);
  assert.equal(fetches(), 1);
  if (process.platform !== "win32") assert.equal(cacheMode(), 0o600);
});

test("a full operator refresh prices the seed in an empty cache using trusted online rates", (t) => {
  const seed = require("../lib/pricing-cache.json");
  const model = "gpt-6-luna";
  const updated = rate(1.2e-6);
  const { fetches, prices, refreshResult } = fixture(t, {}, {
    "openai/gpt-6-luna": updated,
    "glm-5.3": rate(8e-6, "openrouter"),
  });
  const result = refreshResult({ seedOnMissing: true });
  assert.equal(fetches(), 1);
  assert.equal(result.fetched, true);
  assert.equal(result.fetchFailed, false);
  assert.equal(result.unmatched.includes("glm-5.3"), true);
  assert.equal(result.unresolved.includes("glm-5.3"), false);
  assert.deepEqual(prices()["glm-5.3"], seed["glm-5.3"]);
  assert.equal(prices()[model].input_cost_per_token, updated.input_cost_per_token);
  assert.equal(prices()[model].output_cost_per_token_priority, seed[model].output_cost_per_token_priority);
});

test("offline discovery keeps one editable row per local model and excludes placeholders", (t) => {
  const { home, prices, refreshResult } = fixture(t, {}, null);
  codexLog(home, "sessions", "new-preview");
  codexLog(home, "archived_sessions", "NEW-preview");
  codexLog(home, "sessions", "undefined");
  const result = refreshResult({ seedOnMissing: true });
  assert.equal(result.fetchFailed, true);
  const { isFallback } = require("../lib/pricing.js");
  const estimates = Object.entries(require("../lib/pricing-cache.json")).filter(([, p]) => isFallback(p));
  assert.deepEqual(result.unresolved.map(x => x.toLowerCase()).sort(),
    ["new-preview", ...estimates.map(([name]) => name.toLowerCase())].sort());
  const [preview] = Object.keys(prices()).filter(name => name.toLowerCase() === "new-preview");
  assert.equal(prices()[preview], null);
  assert.equal(Object.hasOwn(prices(), "undefined"), false);
});

test("offline backfill of a bundled link installs its target in a sparse cache", (t) => {
  const seed = require("../lib/pricing-cache.json");
  const manual = { ...rate(3e-6), manual_price: true };
  const { refreshResult, prices, fetches } = fixture(t, { "QWEN3.6-PLUS": manual, "ox-alpha": manual });
  const result = refreshResult({ models: ["auto", "codex-auto-review", "ox-alpha"] });
  assert.deepEqual(result.unresolved, []);
  assert.equal(fetches(), 0);
  assert.deepEqual(prices(), {
    "QWEN3.6-PLUS": manual, "ox-alpha": manual,
    auto: { ...rate(3e-6), price_alias: "QWEN3.6-PLUS" },
    "codex-auto-review": seed["codex-auto-review"],
    "gpt-5.3-codex-spark": seed["gpt-5.3-codex-spark"],
  });
});

test("repeated targeted updates replace a bundled quote with the latest matching rate", (t) => {
  const model = "glm-5.3";
  const { prices, refresh, fetches, setRemote } = fixture(t, {}, {});
  for (const price of [2e-6, 5e-6, 1e-6]) {
    setRemote({ ["zai/" + model]: rate(price, "zai") });
    refresh(model);
    assert.equal(prices()[model].input_cost_per_token, price);
  }
  assert.equal(fetches(), 3);
});

test("an operator refresh preserves existing prices when the upstream is offline or incomplete", (t) => {
  const name = "gpt-6-luna";
  const known = rate(9e-6);
  for (const remote of [null, { [name]: { input_cost_per_token: 8e-6 } }]) {
    const { fetches, refreshResult, prices } = fixture(t, { [name]: known }, remote);
    for (const models of [[name], null]) {
      const result = refreshResult({ models, seedOnMissing: true });
      assert.equal(result.fetchFailed, remote == null);
      assert.equal(result.unmatched.includes(name), remote != null);
      assert.equal(result.unresolved.includes(name), false);
      assert.deepEqual(prices()[name], known);
    }
    assert.equal(fetches(), 2);
  }
});

test("targeted refresh follows a price association and synchronizes its rate snapshot", (t) => {
  const target = "anthropic/claude-test-model";
  const alias = "local-preview";
  const manual = "manual-model";
  const historic = [{ from: "2025-01-01", input_cost_per_token: 0.000001 }];
  const variant = { input_cost_per_token_priority: 7e-6, cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 4e-6, effective_rates: historic };
  const newRates = rate(3e-6, "anthropic");
  const { cache, fetches, refreshResult, prices } = fixture(t, {
    [target]: { ...rate(2e-6, "anthropic"), ...variant },
    [alias]: { ...rate(2e-6, "anthropic"), price_alias: target },
    [manual]: { ...rate(4e-6), manual_price: true },
  }, {
    [target]: { ...newRates, price_alias: "wrong", manual_price: true },
    [alias]: rate(5e-6),
    [manual]: rate(1e-6),
  });
  assert.equal(refreshResult({ models: [alias.toUpperCase(), manual], seedOnMissing: true }).refreshed, 1);
  const next = { ...newRates, ...variant, effective_rates: [...historic, { from: new Date().toISOString().slice(0, 10) }] };
  assert.deepEqual(prices(), {
    [target]: next,
    [alias]: { ...next, price_alias: target },
    [manual]: { ...rate(4e-6), manual_price: true },
  });
  const { pricingTable, modelRates } = require("../lib/ledger-calc.js");
  const linked = pricingTable(prices()).get(alias);
  assert.equal(modelRates(linked, 0, null, Date.parse("2025-01-02")).input, 1e-6);
  assert.equal(modelRates(linked, 0).input, 3e-6);
  assert.equal(modelRates(linked, 0).read, 1e-7);
  assert.equal(modelRates(linked, 0).write, 4e-6);
  const { cacheFetchedPrice, writeCache } = require("../lib/update-price.js");
  assert.deepEqual(cacheFetchedPrice(cache, alias.toUpperCase(), rate(8e-6)), prices()[alias]);
  writeCache(cache, (cached) => {
    cached[target].manual_price = true;
    cached[target].input_cost_per_token = 8e-6;
    return { changed: true };
  });
  assert.deepEqual(prices()[alias], { ...next, price_alias: target, input_cost_per_token: 8e-6 });
  assert.equal(fetches(), 1);
});

test("targeted refresh leaves broken associations untouched and reports them as unresolved", (t) => {
  const original = {
    self: { ...rate(1e-6), price_alias: "SELF" },
    dangling: { ...rate(1e-6), price_alias: "missing" },
    chain: { ...rate(1e-6), price_alias: "dangling" },
  };
  const { refreshResult, prices } = fixture(t, original, {
    self: rate(4e-6),
    dangling: rate(4e-6),
    chain: rate(4e-6),
  });
  const result = refreshResult({ models: Object.keys(original), seedOnMissing: true });
  assert.deepEqual(result.unresolved, Object.keys(original));
  assert.deepEqual(prices(), original);
});

test("targeted refresh exits unsuccessfully if the requested price is unavailable", (t) => {
  const original = { unrelated: rate(1e-6) };
  const { refresh, prices } = fixture(t, original);
  assert.throws(
    () => refresh("gpt-90-unpriced"),
    (err) => err.status === 1 && /Prices still missing: gpt-90-unpriced/.test(err.stderr),
  );
  assert.deepEqual(prices(), original);
});

const claudeRate = {
  input_cost_per_token: 2e-6,
  output_cost_per_token: 8e-6,
  cache_read_input_token_cost: 2e-7,
};
// 1000 input, 20 output, 5 cache-read tokens at claudeRate.
const claudeCost = 1000 * 2e-6 + 20 * 8e-6 + 5 * 2e-7;

test("OpenCode backfills provider-specific prices without sharing them across providers", (t) => {
  const model = "scope-test";
  const { home, ledger, prices, fetches, refresh, setRemote } =
    fixture(t, {}, { ["demo/" + model]: claudeRate });
  const file = path.join(home, ".local/share/opencode/opencode.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE message(id TEXT PRIMARY KEY, session_id, time_created, data)");
  const add = db.prepare("INSERT INTO message VALUES(?, 's', ?, ?)");
  const reply = { role: "assistant", modelID: model, providerID: "demo", tokens: { input: 1000 } };
  add.run("a", Date.now(), JSON.stringify(reply));
  add.run("b", Date.now(), JSON.stringify({ ...reply, providerID: "other", cost: 0 }));
  db.close();
  assert.deepEqual(ledger("sync").priceBackfill.unresolved, []);
  assert.deepEqual(prices()["demo/" + model], claudeRate);
  assert.ok(!prices()[model]);
  assert.equal(fetches(), 1);
  const [row] = ledger("report", "daily").rows;
  assert.equal(row.unknownPriceRequests, 0);
  assert.equal(row.costUSD, 0.002);
  setRemote({ ["demo/" + model]: { ...claudeRate, input_cost_per_token: 3e-6 } });
  refresh();
  assert.equal(prices()["demo/" + model].input_cost_per_token, 3e-6);
});

test("sync backfills a rate for a model collected before the rate existed", (t) => {
  const model = "claude-wren-9";
  const { home, ledger, ledgerSync, prices, fetches } = fixture(t, {}, { [model]: claudeRate });
  claudeLog(home, model, 1000);
  const first = JSON.parse(ledgerSync());
  assert.deepEqual(prices()[model], claudeRate);
  assert.deepEqual(first.priceBackfill.models, [model]);
  assert.equal(first.priceBackfill.unresolved.length, 0);
  const rows = ledger("report", "daily").rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unknownPriceRequests, 0);
  assert.ok(Math.abs(rows[0].costUSD - claudeCost) < 1e-12, String(rows[0].costUSD));
  assert.equal(ledger("history")[0].reason, "Price backfill");
  assert.equal(fetches(), 1);
});

test("an unpriced model is not refetched on every sync", (t) => {
  const model = "claude-wren-9";
  const legacy = { ...claudeRate, source: "回落自 claude-owl-8（同系列不同版本）" };
  const { home, ledger, ledgerSync, fetches, prices, refresh } =
    fixture(t, { "claude-owl-10": legacy }, { "claude-wren-8": claudeRate, "claude-owl-8": rate(7e-6) });
  claudeLog(home, model, 1000);
  const first = JSON.parse(ledgerSync());
  assert.deepEqual(first.priceBackfill.unresolved, [model]);
  assert.equal(fetches(), 1);
  assert.equal(ledger("report", "daily").rows[0].unknownPriceRequests, 1);
  const second = JSON.parse(ledgerSync());
  assert.equal(second.priceBackfill, undefined);
  assert.equal(fetches(), 1);
  refresh();
  assert.equal(prices()[model], null);
  assert.deepEqual(prices()["claude-owl-10"], legacy);
});

test("a manual refresh imports the new rate into the existing ledger", (t) => {
  const model = "claude-wren-9";
  const { home, ledger, ledgerSync, refresh, prices, setRemote } = fixture(t, {}, {});
  claudeLog(home, model, 1000);
  ledgerSync();
  assert.equal(ledger("report", "daily").rows[0].unknownPriceRequests, 1);
  setRemote({ [model]: claudeRate });
  refresh(model);
  assert.deepEqual(prices()[model], claudeRate);
  const rows = ledger("report", "daily").rows;
  assert.equal(rows[0].unknownPriceRequests, 0);
  assert.ok(Math.abs(rows[0].costUSD - claudeCost) < 1e-12, String(rows[0].costUSD));
});

test("a pinned price catalog is never backfilled", (t) => {
  const model = "claude-wren-9";
  const { home, ledger, ledgerSync, prices, fetches, pinCatalog } = fixture(t, {}, { [model]: claudeRate });
  ledgerSync();
  pinCatalog();
  claudeLog(home, model, 1000);
  const result = JSON.parse(ledgerSync());
  assert.equal(result.priceBackfill, undefined);
  assert.equal(fetches(), 0);
  assert.deepEqual(prices(), {});
  assert.equal(ledger("report", "daily").rows[0].unknownPriceRequests, 1);
});

test("recalculation follows a linked rate while keeping the original usage and model", (t) => {
  const { home, ledgerSync, ledger, dashboard } = fixture(t, { reference: claudeRate }, {});
  claudeLog(home, "claude-preview", 1000);
  ledgerSync();
  const totals = () => ledger("report", "daily").rows[0];
  const initial = totals();
  assert.equal(initial.unknownPriceRequests, 1);
  dashboard('prices.updatePrice("claude-preview", { aliasOf: "reference" })');
  assert.deepEqual(totals(), initial);
  const recalculate = () => dashboard('const db = store.openLedger(true); store.reprice(db, { apply: true, useCache: true, reason: "fixture" }); db.close()');
  recalculate();
  const linked = totals();
  assert.equal(linked.unknownPriceRequests, 0);
  assert.equal(linked.totalTokens, initial.totalTokens);
  assert.deepEqual(linked.models, initial.models);
  assert.ok(Math.abs(linked.costUSD - claudeCost) < 1e-12);
  dashboard('prices.updatePrice("reference", { input: 3 })');
  assert.deepEqual(totals(), linked);
  recalculate();
  assert.ok(Math.abs(totals().costUSD - claudeCost - 0.001) < 1e-12);
});

test("Antigravity retained response model needs an exact rate for historical estimates", (t) => {
  const model = "gemini-80-flash";
  const substitute = "gemini-79-flash";
  const fallback = { ...rate(0.01, "gemini"), source: "回落自 gemini-79-flash（同系列不同版本）" };
  const { home, refresh, prices, setRemote, ledger, ledgerSync } =
    fixture(t, { [model]: fallback }, { [substitute]: rate(0.02, "gemini") });

  const source = antigravityLog(home, model);
  ledgerSync();
  fs.unlinkSync(source);
  const report = () => ledger("report", "daily", "--source", "antigravity").rows[0];
  assert.equal(report().totalTokens, 112);
  assert.equal(report().unknownPriceRequests, 1);
  assert.match(prices()[model].source, /gemini-79-flash/);

  setRemote({ ["gemini/" + model]: { ...rate(1, "gemini"), cache_read_input_token_cost: 0.1 } });
  refresh();
  ledgerSync();
  const row = report();
  assert.equal(row.requests, 1);
  assert.equal(row.costUSD, 43);
  assert.equal(row.costBasis, "model-price-estimate");
  assert.equal(row.unknownPriceRequests, 0);
});

test("a targeted refresh fills the scoped Argon quote offline on an unused account", (t) => {
  const model = "gemini-4-argon-trial";
  const { refreshResult, prices, fetches } = fixture(t, { [model]: null }, null);
  assert.equal(refreshResult({ models: [model] }).fetchFailed, false);
  assert.equal(fetches(), 0);
  assert.equal(prices()["antigravity/" + model].estimated_model, "gemini-4-argon");
  assert.equal(prices()[model], null);
});

test("a retained Antigravity model ignores an unrelated provider with the same bare ID", (t) => {
  const model = "fixture-orchestrator";
  const google = rate(2e-6, "gemini");
  const { home, ledgerSync, refresh, prices } = fixture(t, {}, {
    [model]: rate(1e-6, "openrouter"), ["gemini/" + model]: google,
  });
  antigravityLog(home, model);
  ledgerSync();
  refresh(model);
  assert.deepEqual(prices()[model], google);
});

test("Spark uses the configured Codex estimate while retaining its original model", (t) => {
  const model = "gpt-5.3-codex-spark";
  const { home, ledgerSync, refresh, ledger, prices, fetches } =
    fixture(t, { [model]: null }, null);
  ledgerSync();
  codexLog(home, "sessions", model);

  assert.throws(() => refresh(model),
    (err) => err.status === 1 && /LiteLLM fetch failed: fixture offline/.test(err.stderr));
  const [row] = ledger("report", "daily", "--source", "codex").rows;
  assert.deepEqual(row.models, [model]);
  assert.equal(row.totalTokens, 120);
  assert.equal(row.cacheReadTokens, 10);
  assert.equal(row.unknownPriceRequests, 0);
  assert.equal(row.costBasis, "model-price-estimate");
  assert.ok(Math.abs(row.costUSD - 0.00043925) < 1e-12);
  assert.equal(prices()[model].estimated_model, "gpt-5.3-codex");
  assert.equal(fetches(), 1);
});
