"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { Worker } = require("node:worker_threads");
const test = require("node:test");
const { cancelRefresh, listPrices, priceTargets, updatePrice, startRefresh, refreshStatus } = require("../dashboard/prices.js");
const { writeCache } = require("../lib/update-price.js");

const app = path.resolve(__dirname, "..");

function fixture(t, prices) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-dashboard-prices-"));
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, "cache"),
    AIUSAGE_PRICING_CACHE: path.join(home, "cache", "aiusage", "pricing-cache.json"),
    AIUSAGE_LEDGER_DB: path.join(home, "ledger.sqlite3") };
  const cacheFile = env.AIUSAGE_PRICING_CACHE;
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const mockCatalog = path.join(home, "catalog.cjs");
  fs.writeFileSync(mockCatalog, "global.fetch = async () => Response.json({});");
  t.mock.method(require("node:worker_threads"), "Worker", class extends Worker {
    constructor(file, options) {
      super(file, { ...options, execArgv: ["--require", mockCatalog] });
    }
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  if (prices !== undefined) {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(prices), { mode: 0o600 });
  }
  return { home, cacheFile, env, mockCatalog, read: () => JSON.parse(fs.readFileSync(cacheFile, "utf8")) };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw Error("Timed out waiting for the price fixture");
    await delay(10);
  }
}

const base = { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6 };

test("price review finds active local models without a cache entry and keeps unassignable usage separate", (t) => {
  const { cacheFile, read } = fixture(t, {});
  const { openLedger, revision } = require("../lib/ledger-store.js");
  const db = openLedger(true);
  const rev = revision(db, "fixture", {}, "rule");
  const insert = db.prepare("INSERT INTO facts VALUES (?, ?, ?, ?, ?)");
  for (const [index, [source, model, cost, until]] of [
    ["claude", "Acme-1"], ["claude", "acme-1"], ["codex", "Acme-2"], ["claude", "unknown"],
    ["claude", "<synthetic>"], ["qoder", "credits"], ["workbuddy", "plan"], ["claude", "archived", null, rev],
    ["claude", "billed", 3],
  ].entries()) insert.run(source, String(index), rev, until ?? null, JSON.stringify({ model, cost: cost ?? null, total: 1 }));
  db.close();
  const all = listPrices({ review: "all" });
  assert.equal(all.review.detected, 3);
  assert.equal(all.review.pending, 2);
  assert.equal(all.total, 2);
  assert.ok(all.items.every(x => x.needsPrice && x.rates.input === null));
  assert.equal(listPrices().total, 0);
  assert.deepEqual(read(), {});
  assert.ok(fs.existsSync(cacheFile));
  updatePrice("acme-1", { input: 0, output: 2 });
  const pending = listPrices({ review: "pending", limit: 1 });
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].model, "Acme-2");
  assert.equal(listPrices({ review: "all", q: "acme" }).items[0].model, "Acme-2");
  assert.equal(listPrices({ review: "pending", q: "no-match" }).review.pending, 1);
});

test("target choices keep related models first and sort equal matches by natural name", (t) => {
  fixture(t, { "fixture/Core-10": base, "fixture/core-2": base, "fixture/abc": base });
  assert.deepEqual(priceTargets("vendor/core", "fixture/").items.map(item => item.model),
    ["fixture/core-2", "fixture/Core-10", "fixture/abc"]);
});

test("link prices to a known target, follow its edits, then replace the link with manual rates", (t) => {
  const original = { "cloud/new": null, "cloud/m": base, empty: null, incomplete: { input_cost_per_token: 0 } };
  const { read } = fixture(t, original);
  const choices = priceTargets("cloud/new", "cloud/");
  assert.deepEqual(choices.items.map(x => x.model), ["cloud/m"]);
  for (const aliasOf of ["cloud/new", "missing-model", "empty", "incomplete", "__proto__", null]) {
    assert.throws(() => updatePrice("cloud/new", { aliasOf }), { status: 400 });
  }
  assert.throws(() => updatePrice("cloud/new", { aliasOf: "cloud/m", input: 0 }), { status: 400 });
  assert.deepEqual(read(), original);
  const linked = updatePrice("CLOUD/new", { aliasOf: "Cloud/M" });
  assert.equal(linked.aliasOf, "cloud/m");
  assert.equal(linked.rates.output, 8);
  assert.equal(listPrices({ review: "pending" }).total, 2);
  assert.throws(() => updatePrice("other", { aliasOf: "cloud/new" }), { status: 400 });
  assert.throws(() => updatePrice("cloud/m", { aliasOf: "cloud/new" }), { status: 400 });
  updatePrice("cloud/m", { input: 4, output: 12 });
  assert.deepEqual(read()["cloud/new"], { ...base, input_cost_per_token: 4e-6, output_cost_per_token: 12e-6, price_alias: "cloud/m" });
  updatePrice("cloud/new", { input: 5, output: 9 });
  updatePrice("cloud/m", { output: 14 });
  assert.deepEqual(read()["cloud/new"], { manual_price: true, input_cost_per_token: 5e-6, output_cost_per_token: 9e-6 });
});

test("a cleared cache still lists models priced by the ledger and flags legacy guesses", (t) => {
  fixture(t, { estimate: { ...base, source: "回落自 old-model" } });
  const { openLedger, revision } = require("../lib/ledger-store.js");
  const db = openLedger(true);
  const rev = revision(db, "fixture", { priced: base }, "rule");
  db.prepare("INSERT INTO facts VALUES (?, ?, ?, NULL, ?)").run("claude", "1", rev,
    JSON.stringify({ model: "Priced", cost: 1, total: 10 }));
  db.close();
  assert.deepEqual(listPrices({ review: "pending" }).items.map(item => item.model), ["estimate", "Priced"]);
  assert.equal(priceTargets("Priced", "estimate").total, 0);
  updatePrice("Priced", { aliasOf: "glm-5.3" });
  updatePrice("estimate", { input: 0, output: 0 });
  assert.equal(listPrices({ review: "pending" }).total, 0);
});

test("a partial provider quote is repaired under the key used for billing", (t) => {
  const { read } = fixture(t, { "vendor/preview": { input_cost_per_token: 1e-6 }, reference: base });
  const { openLedger, revision } = require("../lib/ledger-store.js");
  const db = openLedger(true);
  const rev = revision(db, "fixture", {}, "rule");
  db.prepare("INSERT INTO facts VALUES (?, ?, ?, NULL, ?)").run("codex", "1", rev,
    JSON.stringify({ model: "preview", provider: "vendor", cost: null, total: 10 }));
  db.close();
  assert.deepEqual(listPrices({ review: "pending" }).items.map(item => item.model), ["vendor/preview"]);
  updatePrice("vendor/preview", { aliasOf: "reference" });
  assert.equal(listPrices({ review: "pending" }).total, 0);
  assert.equal(read()["vendor/preview"].output_cost_per_token, base.output_cost_per_token);
});

test("even an empty catalog offers bundled targets and materializes only the selected price", (t) => {
  const { read } = fixture(t, {});
  assert.ok(priceTargets("example", "glm-5.3").items.some(x => x.model === "glm-5.3"));
  updatePrice("example", { aliasOf: "glm-5.3" });
  assert.deepEqual(Object.keys(read()).sort(), ["example", "glm-5.3"]);
  assert.equal(read().example.input_cost_per_token, read()["glm-5.3"].input_cost_per_token);
});

test("lists exact local keys and preserves existing rate variants and provenance on edit", (t) => {
  const original = {
    ...base,
    litellm_provider: "acme",
    source: "https://example.com/pricing",
    cache_read_input_token_cost: 2e-7,
    cache_creation_input_token_cost: 3e-6,
    input_cost_per_token_priority: 4e-6,
    effective_rates: [{ from: "2027-01-01", output_cost_per_token: 5e-6 }],
  };
  const { read } = fixture(t, { "acme/Model-7": original, "model-7": base, "model-70": null });
  const page = listPrices({ q: "MODEL-7", limit: "1", offset: "1" });
  assert.equal(page.total, 3);
  assert.equal(page.items.length, 1);
  assert.equal(listPrices({ q: "Acme" }).items[0].model, "acme/Model-7");

  const item = updatePrice("ACME/model-7", { input: 2.5, cacheRead: 0, cacheWrite: null });
  assert.deepEqual(item, {
    model: "acme/Model-7", rates: { input: 2.5, output: 8, cacheRead: 0, cacheWrite: null, cacheWrite1h: null },
    manual: true, source: original.source, provider: "acme", estimatedModel: null,
    hasVariants: true, hasEffectiveRates: true,
  });
  const updated = { ...original, input_cost_per_token: 2.5e-6, cache_read_input_token_cost: 0, manual_price: true };
  delete updated.cache_creation_input_token_cost;
  assert.deepEqual(read(), { "acme/Model-7": updated, "model-7": base, "model-70": null });
  const cli = execFileSync(process.execPath, [path.join(app, "report.js"), "price", "acme/Model-7"], { encoding: "utf8" });
  assert.match(cli, /\$2\.50/);
  assert.match(cli, /Cache \(Manual override, reference https:\/\/example\.com\/pricing\)/);
});

test("a fresh offline dashboard has complete rates, labeled estimates and working links", (t) => {
  const { cacheFile, read } = fixture(t);
  const seed = require("../lib/pricing-cache.json");
  const { pricingTable, resolvePriceKey, modelRates } = require("../lib/ledger-calc.js");
  const table = pricingTable(seed);
  assert.equal(table.size, Object.keys(seed).length);
  const byName = new Map();
  for (let offset = 0; offset < table.size; offset += 40) {
    const page = listPrices({ review: "all", limit: 40, offset });
    assert.equal(page.total, table.size);
    for (const item of page.items) {
      assert.ok(Number.isFinite(item.rates.input) && Number.isFinite(item.rates.output), item.model);
      byName.set(item.model, item);
    }
  }
  assert.equal(byName.size, table.size);
  assert.equal(fs.existsSync(cacheFile), false);
  for (const model of ["kimi-k2.7-code-highspeed", "ox-alpha", "stealth/ox-alpha"]) {
    assert.equal(byName.get(model).manual, true);
    assert.ok(byName.get(model).estimatedModel);
  }
  assert.equal(byName.get("auto").aliasOf, "qwen3.6-plus");
  assert.equal(byName.get("codex-auto-review").aliasOf, "gpt-5.3-codex-spark");
  assert.equal(byName.get("kimi-code/k3.1-pro").needsPrice, true);
  assert.equal(resolvePriceKey(table, "glm-5", "zai"), "zai/glm-5");
  assert.equal(resolvePriceKey(table, "kimi-k2.6", "moonshot"), "moonshot/kimi-k2.6");
  const sol = table.get("gpt-6.2-sol");
  assert.equal(modelRates(sol, 272000, "priority").input, 4e-6);
  assert.equal(modelRates(sol, 272001, "priority").input, 8e-6);
  updatePrice("qwen3.6-plus", { input: 8, output: 12 });
  assert.equal(read().auto.input_cost_per_token, 8e-6);
  assert.equal(read().auto.price_alias, "qwen3.6-plus");
});

test("creates a custom exact price using the seed and rejects invalid writes", (t) => {
  const { cacheFile, read, env } = fixture(t);
  const seeded = listPrices({ q: "glm-5.3" });
  assert.ok(seeded.total);
  assert.equal(fs.existsSync(cacheFile), false);
  assert.throws(() => updatePrice("custom/model", { input: 1 }), { status: 400 });
  assert.throws(() => updatePrice("custom/model", { input: -1, output: 4 }), { status: 400 });
  assert.throws(() => updatePrice("custom/model", { input: "1", output: 4 }), { status: 400 });
  assert.throws(() => updatePrice("custom/model", { input: 1, arbitraryField: 4 }), { status: 400 });
  assert.throws(() => updatePrice("custom/test\nmodel", { input: 1, output: 4 }), { status: 400 });
  assert.throws(() => listPrices({ offset: "bad" }), { status: 400 });
  assert.equal(fs.existsSync(cacheFile), false);

  const item = updatePrice("custom/model", { input: 1, output: 4, cacheWrite1h: 0.25 });
  assert.equal(item.rates.cacheWrite1h, 0.25);
  assert.deepEqual(read()["custom/model"], {
    manual_price: true, input_cost_per_token: 1e-6, output_cost_per_token: 4e-6,
    cache_creation_input_token_cost_above_1hr: 2.5e-7,
  });
  assert.equal(fs.existsSync(env.AIUSAGE_LEDGER_DB), false);
  assert.deepEqual(listPrices({ q: "glm-5.3" }), seeded);
  if (process.platform !== "win32") assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);
});

test("the exact dashboard refresh runs in the background and reports errors", async (t) => {
  const { cacheFile, read, env } = fixture(t, {});
  assert.equal(refreshStatus().status, "idle");
  const started = startRefresh("GLM-5.3");
  assert.equal(started.status, "running");
  assert.equal(started.model, "GLM-5.3");
  assert.throws(() => startRefresh("GLM-5.3"), { status: 409 });
  await waitFor(() => refreshStatus().status !== "running");
  assert.equal(refreshStatus().status, "succeeded");
  assert.equal(refreshStatus().result.added, 1);
  assert.deepEqual(read()["GLM-5.3"], require("../lib/pricing-cache.json")["glm-5.3"]);
  assert.equal(fs.existsSync(env.AIUSAGE_LEDGER_DB), false);

  fs.writeFileSync(cacheFile, "[]");
  startRefresh("GLM-5.3");
  await waitFor(() => refreshStatus().status !== "running");
  assert.equal(refreshStatus().status, "failed");
  assert.match(refreshStatus().error, /Invalid local price cache/);
  assert.equal(fs.readFileSync(cacheFile, "utf8"), "[]");
});

test("dashboard refresh distinguishes a new rate, an upstream miss and a network failure", async (t) => {
  const { mockCatalog, read } = fixture(t, { "glm-5.3": base });
  const updated = { input_cost_per_token: 3e-6, output_cost_per_token: 12e-6, litellm_provider: "zai" };
  const seed = require("../lib/pricing-cache.json")["glm-5.3"];
  async function run(source) {
    fs.writeFileSync(mockCatalog, source);
    startRefresh("glm-5.3");
    await waitFor(() => refreshStatus().status !== "running");
    assert.deepEqual(read()["glm-5.3"], {
      ...updated, cache_read_input_token_cost: seed.cache_read_input_token_cost,
      cache_creation_input_token_cost: seed.cache_creation_input_token_cost,
    });
    return refreshStatus();
  }
  const success = await run(`global.fetch = async () => Response.json({ "glm-5.3": ${JSON.stringify(updated)} });`);
  assert.equal(success.status, "succeeded");
  assert.equal(success.result.refreshed, 1);
  const miss = await run("global.fetch = async () => Response.json({});");
  assert.deepEqual(miss.result.unmatched, ["glm-5.3"]);
  assert.deepEqual(miss.result.unresolved, []);
  const offline = await run('global.fetch = async () => { throw Error("offline") };');
  assert.equal(offline.status, "failed");
  assert.equal(offline.result.fetchFailed, true);
  assert.equal(offline.result.changed, false);
});

test("a dashboard refresh retains the full seed when creating a cache", async (t) => {
  const { cacheFile, read } = fixture(t);
  const seed = require("../lib/pricing-cache.json");
  const initial = listPrices();

  startRefresh("GLM-5.3");
  await waitFor(() => refreshStatus().status !== "running");
  assert.equal(refreshStatus().status, "succeeded");
  assert.equal(refreshStatus().result.changed, false);
  assert.equal(fs.existsSync(cacheFile), false);
  assert.deepEqual(listPrices(), initial);

  const model = "openai/gpt-5.3-codex-spark";
  startRefresh(model);
  await waitFor(() => refreshStatus().status !== "running");
  assert.equal(refreshStatus().status, "succeeded");
  assert.equal(refreshStatus().result.added, 1);
  assert.deepEqual(read(), { ...seed, [model]: seed["gpt-5.3-codex-spark"] });
  assert.equal(listPrices().total, initial.total + 1);
});

test("opening a cache writer in a worker leaves the active process lock intact", async (t) => {
  const { cacheFile } = fixture(t, {});
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const probe = `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    try {
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("unlocked");
    } catch (error) {
      if (error.errcode !== 5) throw error;
      process.stdout.write("locked");
    } finally {
      db.close();
    }
  `;
  let exited;
  writeCache(cacheFile, () => {
    const worker = new Worker(`
      const { workerData: { gate, cacheFile, script } } = require("node:worker_threads");
      const sqlite = require("node:sqlite");
      const DatabaseSync = sqlite.DatabaseSync;
      sqlite.DatabaseSync = function (...args) {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        Atomics.wait(gate, 1, 0);
        return new DatabaseSync(...args);
      };
      require(script).writeCache(cacheFile, () => ({ changed: false }));
    `, { eval: true, workerData: { gate, cacheFile, script: path.join(app, "lib/update-price.js") } });
    exited = once(worker, "exit");
    t.after(() => worker.terminate());
    try {
      assert.notEqual(Atomics.wait(gate, 0, 0, 5000), "timed-out");
      const status = execFileSync(process.execPath, ["-e", probe, cacheFile + ".lock"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      assert.equal(status, "locked");
    } finally {
      Atomics.store(gate, 1, 1);
      Atomics.notify(gate, 1);
    }
    return { changed: false };
  });
  assert.deepEqual(await exited, [0]);
});

test("a CLI refresh in progress preserves a concurrent dashboard override", async (t) => {
  const { home, read } = fixture(t, { "custom-model": base, separate: base });
  const preload = path.join(home, "fetch.cjs");
  const loading = path.join(home, "loading");
  const resume = path.join(home, "resume");
  fs.writeFileSync(preload, `
    const fs = require("node:fs");
    const { setTimeout: delay } = require("node:timers/promises");
    global.fetch = async () => {
      fs.writeFileSync(${JSON.stringify(loading)}, "");
      while (!fs.existsSync(${JSON.stringify(resume)})) await delay(10);
      return Response.json({
        "custom-model": { input_cost_per_token: 7e-6, output_cost_per_token: 12e-6 },
      });
    };
  `);
  const child = spawn(process.execPath, ["--require", preload, path.join(app, "lib/update-price.js"), "custom-model"],
    { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  t.after(() => child.kill());
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  await waitFor(() => fs.existsSync(loading));
  updatePrice("CUSTOM-MODEL", { input: 0, output: 3 });
  updatePrice("separate", { input: 5 });
  fs.writeFileSync(resume, "");
  const [code] = await exited;
  assert.equal(code, 0, stderr);
  assert.deepEqual(read()["custom-model"], { input_cost_per_token: 0, output_cost_per_token: 3e-6, manual_price: true });
  assert.equal(read().separate.input_cost_per_token, 5e-6);
});

test("cancellation and timeout leave the price cache intact and permit another refresh", async (t) => {
  const { cacheFile, read } = fixture(t, {});
  const model = "GLM-5.3";
  assert.equal(startRefresh(model).status, "running");
  assert.equal(cancelRefresh().status, "cancelled");
  assert.equal(cancelRefresh().status, "cancelled");
  assert.equal(startRefresh(model, { timeoutMs: 1 }).status, "running");
  await waitFor(() => refreshStatus().status !== "running");
  assert.equal(refreshStatus().status, "failed");
  assert.match(refreshStatus().error, /timed out/);
  assert.equal(fs.readFileSync(cacheFile, "utf8"), "{}");
  assert.equal(startRefresh(model).status, "running");
  await waitFor(() => refreshStatus().status !== "running");
  assert.equal(refreshStatus().status, "succeeded");
  assert.equal(read()[model].input_cost_per_token > 0, true);
});

test("a refresh that is committing under the price cache lock cannot be cancelled", async (t) => {
  const { home, cacheFile, read } = fixture(t, {});
  const preload = path.join(home, "fetch.cjs");
  const writing = path.join(home, "writing");
  const resume = path.join(home, "resume");
  fs.writeFileSync(preload, `
    const fs = require("node:fs");
    if (!require("node:worker_threads").isMainThread) {
      global.fetch = async () => Response.json({});
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(cacheFile)}) {
          const gate = new Int32Array(new SharedArrayBuffer(4));
          const deadline = Date.now() + 5000;
          fs.writeFileSync(${JSON.stringify(writing)}, "");
          while (!fs.existsSync(${JSON.stringify(resume)}) && Date.now() < deadline) {
            Atomics.wait(gate, 0, 0, 5);
          }
        }
        return rename(from, to);
      };
    }
  `);
  const script = `
    const { cancelRefresh, startRefresh, refreshStatus } = require(process.argv[1]);
    startRefresh("GLM-5.3");
    process.on("message", (message) => {
      if (message === "cancel") {
        try { cancelRefresh(); process.send(0); }
        catch (error) { process.send(error.statusCode); }
      } else {
        process.send(refreshStatus().status);
        if (refreshStatus().status !== "running") process.disconnect();
      }
    });
  `;
  const child = spawn(process.execPath, ["--require", preload, "-e", script, path.join(app, "dashboard/prices.js")],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  t.after(() => child.kill());
  const closed = once(child, "close");
  await waitFor(() => fs.existsSync(writing));
  const request = async (message) => {
    const reply = once(child, "message");
    child.send(message);
    return (await reply)[0];
  };
  assert.equal(await request("cancel"), 409);
  assert.equal(fs.readFileSync(cacheFile, "utf8"), "{}");
  fs.writeFileSync(resume, "");
  let status = "running";
  for (let attempt = 0; attempt < 100 && status === "running"; attempt++) {
    status = await request("status");
    if (status === "running") await delay(10);
  }
  assert.equal(status, "succeeded");
  assert.deepEqual(await closed, [0, null]);
  assert.equal(Object.hasOwn(read(), "GLM-5.3"), true);
});
