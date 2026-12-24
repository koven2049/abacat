"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { choices, comparison, csvCell, distribution, modelGroup, rank, totalOf } = require("../dashboard/public/compare-math.mjs");
const { shiftDate } = require("../dashboard/public/usage-days.mjs");

const from = "2026-01-27";
function tool(id, models, more) {
  return { id, name: id, totalTokens: totalOf(Object.values(models)), modelTokens: models, ...more };
}

function device(id, rows) {
  return { id, name: "Desk", lastSync: from,
    daily: rows.map(([day, ...tools]) => ({ date: shiftDate(from, day), tools })) };
}

function report(days, sources, extra = {}) {
  const response = { from, to: shiftDate(from, days - 1), sources };
  return comparison(response, {
    mode: "model", by: "model", metric: "tokens", bucket: "day", view: "amount",
    filters: { agent: [], model: [], device: [] }, ...extra,
  }, choices(response, "en"), "en");
}

test("visible devices, agents, models and their groups preserve the daily totals", () => {
  const sources = [
    device("one", [[0, tool("a", { "gpt-5": 15, "GLM-5": 35 })], [6, tool("a", { "gpt-5": 15 })]]),
    device("two", [[0, tool("b", { "gpt-5": 40, "gpt-6": 10 })]]),
  ];
  for (const [mode, by] of [["device"], ["agent"], ["model", "model"], ["model", "family"], ["model", "vendor"]]) {
    const result = report(7, sources, { mode, by });
    assert.equal(result.total, 115);
    assert.equal(totalOf(result.list.map(r => r.daily[0])), 100);
    assert.equal(totalOf(result.list.map(r => r.daily[6])), 15);
    if (mode === "device") assert.notEqual(result.list[0].name, result.list[1].name);
  }
  const byModel = report(7, sources, { view: "share" });
  assert.equal(byModel.list[0].series[0], .55);
  assert.equal(byModel.list[0].series[1], null);
  assert.equal(byModel.list[0].series[6], 1);
  const filtered = report(7, sources, { mode: "device", filters: {
    device: ["one", "two"], agent: ["a"], model: ["gpt-5"],
  } });
  assert.deepEqual(filtered.list.map(r => [r.id, r.total]), [["one", 30]]);
  assert.equal(modelGroup("zai/GLM-5.3-Flash", "vendor"), "Z.ai");
  assert.equal(modelGroup("Claude Opus 4.6", "family"), "Claude Opus");
  assert.equal(modelGroup("local/private-name", "family"), "local/private-name");
});

test("short selections isolate the preceding period and long selections use both end weeks", () => {
  const source = device("one", [[-2, tool("a", { A: 50 })], [0, tool("a", { A: 60, B: 10 })],
    [1, tool("a", { A: 40 })], [7, tool("a", { A: 150 })]]);
  const short = report(2, [source]);
  assert.equal(short.total, 110);
  assert.equal(short.list[0].before, 25);
  assert.equal(short.list[0].rate, 1);
  assert.equal(short.list[1].isNew, true);
  assert.equal(short.list[1].rate, null);
  assert.equal(report(14, [source]).list[0].rate, .5);
  const day = report(1, [device("d", [[-1, tool("a", { A: 20 })], [0, tool("a", { A: 50 })]])]);
  assert.deepEqual(day.list[0].curve, [50]);
  assert.equal(day.list[0].total, 50);
  assert.equal(day.list[0].rate, null);
  assert.equal(day.note, "");
});

test("single-day trends use only measured calendar hours, preserving daily totals and filters", () => {
  const hourStarts = Array.from({ length: 24 }, (_, i) => new Date(Date.UTC(2026, 0, 26, 16 + i)).toISOString());
  const row = (n) => tool("a", { A: n, B: n * 2 }, {
    costUSD: n * 3, requests: n, modelCosts: { A: { costUSD: n }, B: { costUSD: n * 2 } },
  });
  const source = device("one", [[-1, tool("old", { old: 9 })], [0, row(10)]]);
  source.hourly = [
    { totalTokens: 12, costUSD: 12 },
    { totalTokens: 6, costUSD: 6, tools: [row(2)] },
    { totalTokens: 0, costUSD: 0, tools: [] },
    { totalTokens: 12, costUSD: 12, tools: [row(4)] },
    ...Array(20).fill(null),
  ];
  const response = { from, to: from, today: from, sources: [source], hourStarts, elapsedHours: 4, timezone: "Asia/Singapore" };
  const labels = choices(response, "en");
  const filters = { agent: [], model: [], device: [] };
  const run = (opts = {}) => comparison(response, {
    mode: "model", by: "model", metric: "tokens", bucket: "day", view: "amount", filters, ...opts,
  }, labels, "en");
  const day = run();
  assert.equal(labels.model.has("old"), false);
  assert.equal(day.bins.length, 24);
  assert.equal(day.bins[0].tick, "00:00");
  assert.equal(day.bins[23].tick, "23:00");
  assert.equal(day.total, 30);
  assert.equal(day.list.length, 2);
  assert.deepEqual(day.list[0].daily, [20]);
  assert.deepEqual(day.list[0].series.slice(0, 5), [null, 4, 0, 8, null]);
  assert.equal(day.flags.missingHours, true);
  assert.deepEqual(run({ mode: "device" }).list[0].series.slice(0, 5), [12, 6, 0, 12, null]);
  assert.deepEqual(run({ mode: "agent", filters: { ...filters, model: ["A"] } }).list[0].series.slice(0, 5),
    [null, 2, 0, 4, null]);
  assert.deepEqual(run({ metric: "cost" }).list[0].series.slice(0, 5), [null, 4, 4, 12, null]);
  assert.deepEqual(run({ view: "share" }).list[0].series.slice(0, 5), [null, 2 / 3, null, 2 / 3, null]);
  assert.deepEqual(run({ mode: "agent", metric: "calls" }).list[0].series, [10]);
  const missing = device("two", [[0, tool("b", { C: 7 })]]);
  response.sources.push(missing);
  const devices = run({ mode: "device" });
  assert.ok(devices.list[1].series.every(v => v === null));
  assert.ok(run().list.find(r => r.name === "C").series.every(v => v === null));
});

test("cost curves accumulate from the selected start, while shares use each bucket", () => {
  const cost = (a, b) => tool("a", { A: 1, B: 1 }, { modelCosts: { A: { costUSD: a }, B: { costUSD: b } } });
  const source = device("one", [[-1, cost(30, 20)], [0, cost(2, 1)], [2, cost(1, 3)]]);
  const result = report(3, [source], { metric: "cost" });
  assert.deepEqual(result.list[0].series, [1, 1, 4]);
  assert.deepEqual(result.list[0].daily, [1, 0, 3]);
  assert.deepEqual(report(3, [source], { metric: "cost", view: "share" }).list[0].series, [1 / 3, null, .75]);
  assert.deepEqual(report(8, [source], { metric: "cost", bucket: "week" }).list[0].series, [1, 4]);
});

test("week and month buckets use included days and changes use weighted shares", () => {
  const source = device("one", Array.from({ length: 90 }, (_, day) =>
    [day, tool("a", { A: 70, B: day < 7 ? 30 : 70 })]));
  for (const bucket of ["month", "week"]) {
    const { list, bins } = report(90, [source], { bucket });
    assert.equal(bins[0].end + 1, bucket === "week" ? 6 : 5);
    assert.ok(list[0].curve.every(n => n === 70));
    assert.ok(Math.abs(list[0].pp + .2) < 1e-9);
  }
});

test("known costs remain partial, unavailable prices and counts never become zero", () => {
  const source = device("one", [[0, tool("a", { A: 70, B: 30 }, { modelCosts: {
    A: { costUSD: null, costPartial: true }, B: { costUSD: .4, costPartial: false },
  }, requests: null })], [2, tool("a", { B: 50 })]]);
  const { list, flags } = report(14, [source], { metric: "cost", bucket: "week" });
  assert.equal(flags.partial, true);
  assert.equal(list[0].total, .4);
  assert.equal(list[0].partial, true);
  assert.equal(list[1].total, null);
  assert.equal(list[1].before, null);
  assert.equal(list[1].curve[0], null);
  assert.equal(report(7, [source], { mode: "agent", metric: "calls" }).list[0].total, null);
  assert.equal(rank(null, 0, false), 1);
  assert.equal(rank(null, 0, true), 1);
});

test("missing model tokens are retained separately and the distribution uses its own dates", () => {
  const source = device("one", [[0, tool("a", { A: 100 })], [7,
    tool("a", { A: 10, B: 20, C: 30, D: 40, E: 50 }, { totalTokens: 180 })]]);
  const { list, flags } = report(14, [source]);
  assert.equal(flags.missingModels, true);
  assert.equal(list.find(r => r.id === "unassigned").total, 30);
  const mix = distribution(list, 7);
  assert.equal(mix.total, 180);
  assert.equal(mix.items[0].name, "E");
  assert.equal(mix.rest.length, 2);
  assert.equal(distribution(list, 14).items[0].name, "A");
  assert.equal(distribution([{ daily: [-1] }], 1).negative, true);
});

test("CSV escapes quotes and neutralizes formulas in untrusted labels", () => {
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell(" =1+1"), '"\' =1+1"');
  assert.equal(csvCell(-3), '"-3"');
  assert.equal(csvCell(null), '""');
});
