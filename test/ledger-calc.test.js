"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { calculate } = require("../lib/ledger-calc.js");

const price = {
  model: {
    input_cost_per_token: 1,
    output_cost_per_token: 5,
    cache_read_input_token_cost: 0.1,
    cache_creation_input_token_cost: 1.25,
    cache_creation_input_token_cost_above_1hr: 2,
  },
};
function record(source, position, eventId, usage, extra) {
  return {
    source,
    origin: "a",
    kind: "request",
    position,
    eventId,
    usage,
    time: position,
    session: "session",
    model: "model",
    _id: position,
    ...extra,
  };
}

test("invalid frozen price entries remain unpriced while other ledger rates are usable", () => {
  const rows = [record("claude", 1, "one", { input: 10, speed: "fast" }),
    record("claude", 2, "two", { input: 12, speed: "fast" }, { model: "valid" })];
  for (const fields of [
    { effective_rates: "invalid" }, { provider_specific_entry: { fast: 0 } },
    { provider_specific_entry: { fast: Infinity } },
  ]) {
    const facts = [...calculate(rows, { model: { ...price.model, ...fields }, valid: {
      ...price.model, provider_specific_entry: { fast: 2 },
    } })];
    assert.deepEqual(facts.map((fact) => fact.cost), [null, 24]);
  }
});

test("Claude snapshot ties retain usage and both provenance IDs in either scan order", () => {
  const messageId = "msg_01A23456789BCDEFGHJKLMNP";
  const full = record(
    "claude",
    1,
    messageId,
    { messageId, input: 10, output: 1, cacheWrite: 7, cacheWrite1h: 4, cacheRead: 20 },
    { time: 5 },
  );
  const zero = record("claude", 2, messageId, { messageId, output: 0 }, { time: 5 });
  const independent = record("claude", 3, messageId, { messageId, requestId: "req-b", input: 2 });
  const all = [...calculate([zero, full, independent], price)];
  assert.deepEqual(all, [...calculate([independent, full, zero], price)]);
  assert.equal(all.length, 2);
  assert.deepEqual(all[1].evidenceIds, [1, 2]);
  assert.equal(all[1].total, 38);
  assert.equal(all[1].cost, 10 + 5 + 3 * 1.25 + 4 * 2 + 20 * 0.1);
  const anonymous = [1, 2].map((n) =>
    record("claude", n, "placeholder", { messageId: "placeholder", input: 1 }),
  );
  assert.equal([...calculate(anonymous, price)].length, 2);
});

test("Codex duplicate cumulative snapshots and total-only events replay once per session", () => {
  const a = { input: 100, cacheRead: 60, cacheWrite: 20, output: 10, total: 110 };
  const b = { input: 150, cacheRead: 70, cacheWrite: 25, output: 15, total: 165 };
  const rows = [
    record("codex", 1, "a", { ...a, hasLast: true, cumulative: a }),
    record("codex", 2, "dup", { input: 0, output: 0, hasLast: true, cumulative: a }, { time: 0 }),
    record("codex", 3, "b", { hasLast: false, cumulative: b }),
  ];
  const [first, next] = [...calculate(rows.reverse(), price)];
  assert.deepEqual(
    [first.input, first.read, first.write, first.output, first.total],
    [20, 60, 20, 10, 110],
  );
  assert.equal(first.time, 1);
  assert.deepEqual(first.evidenceIds, [1, 2]);
  assert.deepEqual(
    [next.input, next.read, next.write, next.output, next.total],
    [35, 10, 5, 5, 55],
  );
});

test("Codex uses a provider quote when present and identifies generic estimates", () => {
  const entries = [
    record("codex", 1, "one", { provider: "OneRouter", input: 12, cacheRead: 10 }),
    record("codex", 2, "two", { provider: "openai", input: 12, cacheRead: 10 }),
  ];
  const [router, standard] = [...calculate(entries, {
    ...price,
    "onerouter/model": { input_cost_per_token: 3, cache_read_input_token_cost: 2 },
  })];
  assert.deepEqual([router.provider, router.priceKey, router.cost], ["OneRouter", "onerouter/model", 26]);
  assert.deepEqual([standard.provider, standard.priceKey, standard.cost], ["openai", "model", 3]);
});

test("Luna switches to long-context rates only above 272k including cached input", () => {
  const entries = [272000, 272001].map((input, i) => record("codex", i + 1, i + 1,
    { input, cacheRead: 270000, output: 1000 }, { model: "gpt-6-luna" }));
  const [short, long] = [...calculate(entries, require("../lib/pricing-cache.json"))];
  assert.ok(Math.abs(short.cost - 0.0034) < 1e-12);
  assert.ok(Math.abs(long.cost - 0.0065502) < 1e-12);
});

test("Codex rejects guessed GPT prices and resolves exact OpenAI aliases past empty channel entries", () => {
  const model = "gpt-example";
  const reply = record("codex", 1, "one", { input: 3, provider: "router" }, { model });
  const rates = { input_cost_per_token: 2, output_cost_per_token: 5 };
  const guesses = { [model]: { ...rates, source: "回落自 gpt-older" } };
  assert.equal([...calculate([reply], guesses)][0].cost, null);
  const [priced] = [...calculate([reply], { ...guesses,
    ["openai/" + model]: rates, ["router/" + model]: { litellm_provider: "router" },
  })];
  assert.equal(priced.priceKey, "openai/" + model);
  assert.equal(priced.cost, 6);
});

test("Codex Fast and Priority use the same context-specific estimate", () => {
  const catalog = { model: {
    ...price.model,
    input_cost_per_token_above_32k_tokens: 2,
    input_cost_per_token_priority: 3,
    input_cost_per_token_above_32k_tokens_priority: 4,
    cache_read_input_token_cost_priority: 0.25,
  } };
  const rows = [
    record("codex", 1, "fast", { input: 32001, cacheRead: 100, serviceTier: "fast" }),
    record("codex", 2, "priority", { input: 32001, cacheRead: 100, serviceTier: "priority" }),
    record("codex", 3, "at-boundary", { input: 32000, cacheRead: 100, serviceTier: "fast" }),
    record("claude", 4, "other-fast", { input: 10, serviceTier: "fast" }),
  ];
  const costs = [...calculate(rows, catalog)].map((fact) => fact.cost);
  assert.deepEqual(costs, [31901 * 4 + 25, 31901 * 4 + 25, 31900 * 3 + 25, 10]);
});

test("Kimi copies share prefix, independent equal usage survives and unpriced USD is null", () => {
  const rows = [
    record("kimi", 1, "prefix-a", { input: 10 }),
    record("kimi", 2, "prefix-a", { input: 10 }, { session: "fork" }),
    record("kimi", 3, "prefix-b", { input: 10 }),
  ];
  const result = [...calculate(rows, {})];
  assert.equal(result.length, 2);
  assert.equal(result[0].cost, null);
  assert.deepEqual(result[0].evidenceIds, [1, 2]);
});

test("ZCode and WorkBuddy partition inclusive input; source credit units stay separate", () => {
  const [z, wb, q] = [
    ...calculate(
      [
        record("zcode", 1, "one", {
          input_tokens: 100,
          output_tokens: 8,
          cache_read_input_tokens: 70,
          cache_creation_input_tokens: 20,
        }),
        record("workbuddy", 2, "two", { input: 100, output: 8, cacheRead: 70, credits: 0.25 }),
        record("qoder", 3, "three", { input: 5, credits: 9 }),
      ],
      price,
    ),
  ];
  assert.deepEqual([z.input, z.total, z.cost], [10, 108, 82]);
  assert.deepEqual([wb.input, wb.total, wb.cost, wb.credits], [30, 108, null, 0.25]);
  assert.deepEqual([q.cost, q.credits], [null, 9]);
});

test("Partial pricing stays unknown only where a required rate is missing", () => {
  const rows = [record("kimi", 1, "a", { output: 1 }), record("kimi", 2, "b", { input: 1 })];
  assert.deepEqual(
    [...calculate(rows, { model: { input_cost_per_token: 0 } })].map((r) => r.cost),
    [null, 0],
  );
});

test("DSH projections fill gaps after deduplicating detail", () => {
  const rows = [
    record("dsh", 1, "seq1", { inputTokens: 10, cacheReadTokens: 5 }),
    record("dsh", 2, "seq1", { inputTokens: 10, cacheReadTokens: 5 }),
    record(
      "dsh",
      3,
      "p",
      { uncachedInputTokens: 20, cacheReadTokens: 8, steps: 3 },
      { kind: "projection" },
    ),
    record(
      "dsh",
      4,
      "q",
      { uncachedInputTokens: 40, steps: 3 },
      { kind: "projection", session: "archive" },
    ),
    record("dsh", 5, "failed", { inputTokens: 0 }, { session: "archive" }),
    record("dsh", 6, "detail", { inputTokens: 9, cacheReadTokens: 5 }, { session: "stale" }),
    record(
      "dsh",
      7,
      "stale",
      { uncachedInputTokens: 8, cacheReadTokens: 8 },
      { kind: "projection", session: "stale" },
    ),
    record("dsh", 8, "detail", { inputTokens: 5 }, { session: "complete" }),
    record(
      "dsh",
      9,
      "exact",
      { uncachedInputTokens: 5 },
      { kind: "projection", session: "complete" },
    ),
  ];
  const results = [...calculate(rows, {})];
  assert.deepEqual(
    results.map((r) => [r.total, r.requests]),
    [
      [15, 1],
      [13, 2],
      [40, 3],
      [14, 1],
      [5, 1],
    ],
  );
  const remainder = results[1];
  assert.deepEqual(
    [remainder.input, remainder.read, remainder.estimatedGranularity],
    [10, 3, "session"],
  );
  assert.deepEqual(remainder.evidenceIds, [1, 2, 3]);
  assert.equal(remainder.selectedEvidenceId, 3);
});

test("Pi retains known independent reported cost", () => {
  const rows = [record("pi", 5, "p", { input: 6, cost: { total: 0 } })];
  assert.equal([...calculate(rows, {})][0].cost, 0);
});

test("Claude proxies group known reply IDs in one session even when another file is appended", () => {
  const messageId = "msg_202611181352253efe9d620b806128";
  const first = record("claude", 1, messageId, { messageId, rowUuid: "a", input: 10, output: 5 });
  const copy = record(
    "claude",
    2,
    messageId,
    { messageId, rowUuid: "b", input: 10, output: 5 },
    { origin: "copy" },
  );
  const appended = record("claude", 3, messageId, {
    messageId,
    rowUuid: "c",
    input: 10,
    output: 8,
  });
  const other = record(
    "claude",
    4,
    messageId,
    { messageId, rowUuid: "d", input: 10, output: 3 },
    { session: "other" },
  );
  const old = [...calculate([first, copy], price)];
  const all = [...calculate([first, copy, appended, other], price)];
  assert.equal(old.length, 1);
  assert.equal(old[0].key, all[0].key);
  assert.deepEqual(
    all.map((r) => r.total),
    [18, 13],
  );
  assert.deepEqual(all[0].evidenceIds, [1, 2, 3]);
});

test("Antigravity Argon trial follows the dated standard rate and keeps its response ID", () => {
  const model = "gemini-4-argon-trial";
  const boundary = Date.parse("2026-12-01T00:00:00Z");
  const prices = require("../lib/pricing-cache.json");
  const usage = { input: 80449, cacheRead: 75786, output: 1483 };
  const at = (source, time, id = model) => [...calculate([
    record(source, 1, "reply", usage, { model: id, time }),
  ], prices)][0];
  for (const [time, usd] of [[boundary - 1, 0.1833066], [boundary, 0.3666132], [boundary + 1, 0.3666132]]) {
    const fact = at("antigravity", time);
    assert.equal(fact.model, model);
    assert.equal(fact.total, 157718);
    assert.equal(fact.estimatedModel, "gemini-4-argon");
    assert.equal(fact.priceKey, "antigravity/" + model);
    assert.ok(Math.abs(fact.cost - usd) < 1e-12);
  }
  assert.equal(at("pi", boundary).cost, null);
  assert.equal(at("antigravity", boundary, model + "-preview").cost, null);
});

test("Antigravity role IDs require evidence of the underlying model", () => {
  const prices = require("../lib/pricing-cache.json");
  const time = Date.parse("2026-11-23");
  const model = "gemini-flash-worker-agy";
  const fact = (displayName) => [...calculate([
    record("antigravity", 1, "reply", {
      input: 1_000_000,
      cacheRead: 1_000_000,
      output: 1_000_000,
      raw: { modelDisplayName: displayName },
    }, { model, time }),
  ], prices)][0];

  assert.equal(fact().cost, null);
  assert.equal(fact("Gemini 3.8 Flash (Orchestrator)").cost, null);
  const hydrogen = fact("Gemini 4 Hydrogen (Orchestrator)");
  assert.equal(hydrogen.model, model);
  assert.equal(hydrogen.estimatedModel, "gemini-4-hydrogen");
  assert.equal(hydrogen.total, 3_000_000);
  assert.ok(Math.abs(hydrogen.cost - 9.075) < 1e-12);
});

test("qoder token-plan requests aggregate separately from credits by plan", () => {
  const { aggregateFacts } = require("../lib/ledger-query.js");
  const rows = [
    record("qoder", 1, "sub", { input: 5, credits: 9, plan: "subscription" }, { model: "qmodel_latest" }),
    record("qoder", 2, "tp", { degraded: true, credits: 0, plan: "token-plan" }, { model: "Qwen-4.0-Max-Preview" }),
  ];
  const facts = [...calculate(rows, price)];
  assert.deepEqual(facts.map((f) => f.plan), ["subscription", "token-plan"]);
  const [row] = aggregateFacts(facts, { cmd: "monthly" }).rows;
  assert.equal(row.requests, 2);
  assert.equal(row.credits, 9);
  assert.equal(row.tokenPlanRequests, 1);
});

test("Antigravity Neon planner and standalone calls use the same report model and price", () => {
  const { aggregateFacts } = require("../lib/ledger-query.js");
  const planner = "gemini-pro-orchestrator-neon";
  const neon = "gemini-4-neon";
  const usage = { input: 100, cacheRead: 200, output: 300 };
  const facts = [...calculate([
    record("antigravity", 1, "planner", usage, { model: planner }),
    record("antigravity", 2, "standalone", usage, { model: neon }),
    record("codex", 3, "unrelated", usage, { model: planner }),
  ], require("../lib/pricing-cache.json"))];

  assert.deepEqual(facts.map((fact) => fact.model), [neon, neon, planner]);
  assert.equal(facts[0].responseModel, planner);
  assert.equal(facts[0].priceKey, neon);
  assert.equal(facts[0].cost, facts[1].cost);
  const [row] = aggregateFacts(facts, { only: ["antigravity"] }).rows;
  assert.deepEqual(row.models, [neon]);
  assert.deepEqual(row.modelTokens, { [neon]: 1200 });
  assert.equal(row.requests, 2);
  assert.equal(row.unknownPriceRequests, 0);
});

test("-tiered-high suffix falls back to base model pricing unless explicitly priced", () => {
  const { pricingTable, resolvePriceKey } = require("../lib/ledger-calc.js");
  const table = pricingTable({
    "gemini-4-hydrogen": { input_cost_per_token: 0.0000015, output_cost_per_token: 0.0000075 },
    "gemini-4-hydrogen-tiered-high": null,
    "custom-model": { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
    "custom-model-tiered-high": { input_cost_per_token: 0.000003, output_cost_per_token: 0.000004 },
  });
  assert.equal(resolvePriceKey(table, "gemini-4-hydrogen-tiered-high", "antigravity"), "gemini-4-hydrogen");
  assert.equal(resolvePriceKey(table, "custom-model-tiered-high"), "custom-model-tiered-high");
});
