"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("first-run Codex reports share request totals and prices across every view", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-codex-live-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.resolve(__dirname, "..");
  const codex = path.join(home, "custom-codex-home");
  const ledger = path.join(home, "state", "ledger.sqlite3");
  const pricing = path.join(home, ".cache", "aiusage", "pricing-cache.json");
  const knownModel = "example-tiered";
  const unknownModel = "gpt-example-no-price";
  const price = {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 4e-6,
    cache_read_input_token_cost: 0.5e-6,
    input_cost_per_token_above_128k_tokens: 4e-6,
    output_cost_per_token_above_128k_tokens: 6e-6,
    cache_read_input_token_cost_above_128k_tokens: 1e-6,
  };
  const env = {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codex,
    AIUSAGE_LEDGER_DB: ledger,
    PATH: process.env.PATH,
    TZ: "Asia/Shanghai",
    NODE_NO_WARNINGS: "1",
  };
  function writeLines(file, ...rows) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  }
  function counts(input, output, cached) {
    return {
      input_tokens: input, output_tokens: output, cached_input_tokens: cached,
      reasoning_output_tokens: 0, total_tokens: input + output,
    };
  }
  function tokens(time, last, total = last) {
    return {
      type: "event_msg",
      timestamp: "2026-04-05T" + time + "Z",
      payload: {
        type: "token_count",
        info: { last_token_usage: last, total_token_usage: total },
      },
    };
  }
  function session(id, model, ...events) {
    return [
      { type: "session_meta", payload: { id, model_provider: "onerouter" } },
      { type: "turn_context", payload: { model } },
      ...events,
    ];
  }
  writeLines(pricing, { [knownModel]: price, "example-kimi": price });
  const short = counts(100_000, 10_000, 80_000);
  const rollout = session("known-session", knownModel,
    tokens("15:59:10", short),
    tokens("16:01:10", short),
    tokens("16:02:10", undefined, counts(200_000, 20_000, 160_000)),
    tokens("16:03:10", short, counts(300_000, 30_000, 240_000)),
    tokens("16:04:10", counts(130_000, 10_000, 100_000), counts(430_000, 40_000, 340_000)),
  );
  const filename = "rollout-2026-04-05T15-59-00-11111111-1111-4111-8111-111111111111.jsonl";
  writeLines(path.join(codex, "sessions", "2026", "04", "05", filename), ...rollout);
  writeLines(path.join(codex, "sessions", "copy", filename), ...rollout);
  writeLines(path.join(codex, "archived_sessions", filename), ...rollout);
  writeLines(path.join(codex, "archived_sessions", "unknown.jsonl"),
    ...session("unknown-session", unknownModel, tokens("16:05:10", counts(5, 2, 0))));
  writeLines(path.join(home, ".kimi-code", "sessions", "sample", "agents", "main", "wire.jsonl"), {
    type: "usage.record",
    time: Date.parse("2026-04-05T16:06:00Z"),
    model: "example-kimi",
    usage: { inputOther: 2, output: 3 },
  });

  function cli(...args) {
    if (process.platform === "win32") return operator("bin/abacat.js", ...args);
    return execFileSync(path.join(project, "scripts/usage.sh"), args, {
      env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  }
  function operator(script, ...args) {
    return execFileSync(process.execPath, [path.join(project, script), ...args], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  function codexReport(view, ...args) {
    return view === "daily" && !args.includes("--no-offline")
      ? cli("codex", view, "--since", "all", ...args)
      : operator("report.js", view, "--only", "codex", ...args);
  }
  function codexJson(view, ...args) {
    return JSON.parse(codexReport(view, "--json", ...args));
  }
  function check(row, tokens, requests, price, unpriced) {
    assert.equal(row.totalTokens, tokens);
    assert.equal(row.requests, requests);
    assert.ok(Math.abs(row.costUSD - price) < 1e-12, `${row.costUSD} != ${price}`);
    assert.equal(row.unknownPriceRequests, unpriced);
  }

  const before = codexJson("daily").rows;
  assert.deepEqual(before.map((row) => row.date), ["2026-04-05", "2026-04-06"]);
  check(before[0], 110_000, 1, 0.12, 0);
  assert.equal(before[0].costBasis, "model-price-estimate");
  assert.equal(before[0].inputTokens, 20_000);
  assert.equal(before[0].cacheReadTokens, 80_000);
  check(before[1], 360_007, 4, 0.52, 1);
  check(codexJson("monthly").rows[0], 470_007, 5, 0.64, 1);
  const hourly = codexJson("hourly");
  assert.deepEqual(hourly.map((row) => row.hour), ["2026-04-05 23:00", "2026-04-06 00:00"]);
  check(hourly[1], 360_007, 4, 0.52, 1);
  const sessions = codexJson("session");
  check(sessions.find((row) => row.session === "known-session"), 470_000, 4, 0.64, 0);
  check(sessions.find((row) => row.session === "unknown-session"), 7, 1, 0, 1);
  assert.equal(codexJson("days").unionDays, 2);
  assert.deepEqual(codexJson("daily", "--since", "2026-04-06").rows, [before[1]]);

  for (const view of ["daily", "monthly", "hourly", "session"]) {
    const text = codexReport(view);
    assert.match(text, /~\$0\.64 .+unknown USD/);
    assert.match(text, /Usage logs read/);
  }
  const mixed = JSON.parse(operator("report.js", "monthly", "--only", "codex,kimi", "--json"));
  check(mixed.rows.find((row) => row.source === "codex"), 470_007, 5, 0.64, 1);
  assert.deepEqual(mixed.failed, ["kimi"]);
  assert.ok(!mixed.rows.some((row) => row.source === "kimi"));

  const fetchStub = path.join(home, "stub-fetch.cjs");
  const fetchLog = path.join(home, "fetch.log");
  fs.writeFileSync(fetchStub, `
globalThis.fetch = async (url) => {
  require("node:fs").appendFileSync(process.env.PRICING_FIXTURE_LOG, String(url) + "\\n");
  return new Response(process.env.PRICING_FIXTURE_CATALOG);
};
`);
  // The CLI also starts Node subprocesses, so pass the preload through the environment.
  env.NODE_OPTIONS = `--require "${fetchStub.replace(/[\\"]/g, "\\$&")}"`;
  env.PRICING_FIXTURE_LOG = fetchLog;
  const remoteRate = {
    litellm_provider: "openai", input_cost_per_token: 0.01, output_cost_per_token: 0.02,
  };
  env.PRICING_FIXTURE_CATALOG = JSON.stringify({ [unknownModel + "-mini"]: remoteRate });
  assert.deepEqual(codexJson("daily").rows, before);
  assert.equal(fs.existsSync(fetchLog), false);
  assert.deepEqual(codexJson("daily", "--no-offline").rows, before);
  env.PRICING_FIXTURE_CATALOG = JSON.stringify({ ["openai/" + unknownModel]: remoteRate });
  check(codexJson("hourly", "--no-offline")[1], 360_007, 4, 0.61, 0);
  const requests = fs.readFileSync(fetchLog, "utf8").trim().split("\n");
  assert.equal(requests.length, 2);
  for (const url of requests) assert.match(url, /model_prices_and_context_window\.json$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(pricing, "utf8")), {
    [knownModel]: price, "example-kimi": price,
  });
  assert.equal(fs.existsSync(path.dirname(ledger)), false);

  // The import must reproduce the offline report row for row. The remote catalog
  // stays empty here so the ledger does not backfill the unpriced model; the
  // backfill itself is covered by update-price.test.js.
  env.PRICING_FIXTURE_CATALOG = "{}";
  cli("ledger", "sync");
  assert.deepEqual(codexJson("daily").rows, before);
  const imported = JSON.parse(operator("report.js", "monthly", "--only", "codex,kimi", "--json"));
  assert.equal(imported.rows.find((row) => row.source === "kimi").totalTokens, 5);

  const scoped = path.join(home, "quoted-prices.json");
  writeLines(scoped, { ["onerouter/" + knownModel]: { ...price, input_cost_per_token: 4e-6 } });
  operator("ledger.js", "rebuild", "--source", "codex", "--model", knownModel,
    "--prices", scoped, "--apply", "--reason", "Apply channel quote");
  check(codexJson("daily").rows[0], 110_000, 1, 0.16, 0);
  writeLines(path.join(codex, "sessions", "new.jsonl"),
    ...session("new-session", knownModel, tokens("16:10:00", short)));
  cli("ledger", "sync");
  check(codexJson("daily").rows[0], 110_000, 1, 0.16, 0);
});

test("pre-import Claude reports use bundled rates without changing the checkout or cache", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-report-pricing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.resolve(__dirname, "..");
  const sessions = path.join(root, "claude", "projects", "fixture");
  const cacheRoot = path.join(root, "cache");
  const priceCache = path.join(cacheRoot, "aiusage", "pricing-cache.json");
  const seedFile = path.join(project, "lib/pricing-cache.json");
  const seed = fs.readFileSync(seedFile, "utf8");
  const rates = JSON.parse(seed)["glm-5.3"];
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "session.jsonl"), JSON.stringify({
    type: "assistant", timestamp: "2026-04-05T16:06:00Z",
    sessionId: "fixture-session", uuid: "fixture-response",
    message: { model: "GLM-5.3", role: "assistant",
      usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } },
  }) + "\n");
  const env = {
    ...process.env,
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    AIUSAGE_LEDGER_DB: path.join(root, "ledger.sqlite3"),
    XDG_CACHE_HOME: cacheRoot,
    NODE_NO_WARNINGS: "1",
  };
  delete env.AIUSAGE_PRICING_CACHE;
  const report = (...args) => JSON.parse(execFileSync(process.execPath, [
    path.join(project, "report.js"), "monthly", "--only", "claude", "--json", ...args,
  ], { env, encoding: "utf8" }));
  const offline = report();
  assert.equal(offline.rows[0].totalTokens, 2_000_000);
  assert.equal(offline.rows[0].costUSD, (rates.input_cost_per_token + rates.output_cost_per_token) * 1_000_000);
  assert.equal(fs.existsSync(priceCache), false);
  assert.deepEqual(report("--no-offline").rows, offline.rows);
  assert.equal(fs.existsSync(priceCache), false);
  assert.equal(fs.readFileSync(seedFile, "utf8"), seed);
});
