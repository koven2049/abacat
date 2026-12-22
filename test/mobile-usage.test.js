"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { splitUsageRanks } = require("../dashboard/public/usage-math.mjs");
const { mobileUsage, hourlyTrend, todayTrend, dailyTrend, delta, widgetLeaders } =
  require("../dashboard/public/mobile-usage.mjs");
const { providers } = require("../providers");
const seedPricing = require("../lib/pricing-cache.json");

const hour = (i) => new Date(Date.UTC(2026, 11, 9, 3 + i)).toISOString();
function device(id, n, options = {}) {
  const agent = (date, totalTokens) => {
    const costUSD = totalTokens / 10;
    return { date, totalTokens, costUSD, costPartial: false, tools: [
      { id: "test", name: "Test", totalTokens, costUSD, costPartial: false, modelTokens: { "test-model": totalTokens } },
    ] };
  };
  return { id, name: id, state: "ready", lastSync: hour(23),
    daily: [agent("2026-11-10", 9), agent("2026-12-01", 7), agent("2026-12-09", 2), agent("2026-12-10", n)],
    hourly: Array.from({ length: 24 }, (_, i) => ({ start: hour(i), totalTokens: n, costUSD: n / 10, costPartial: false })),
    ...options };
}
const data = { today: "2026-12-10", timezone: "Asia/Shanghai",
  sources: [device("A", 6), device("B", 10), device("secret", 100, { hidden: true })] };

const codex = (totalTokens, modelTokens) => ({ id: "codex", name: "Codex", totalTokens, modelTokens });
const claude = (totalTokens, modelTokens) => ({ id: "claude", name: "Claude Code", totalTokens, modelTokens });

test("widget ranks models only within the leading agent across devices", () => {
  const tools = [codex(40, { "gpt-5.4": 34, "gpt-6.2-sol": 6 }),
    claude(60, { "claude-opus-4-6": 60 }), codex(55, { "gpt-5.4": 20, "gpt-6.2-sol": 35 })];
  assert.deepEqual(widgetLeaders(tools), {
    topAgent: { name: "Codex", totalTokens: 95 }, topModel: { name: "GPT-5.4", totalTokens: 54 },
  });
});

test("widget ties are deterministic and model totals include ledger corrections", () => {
  const tools = [codex(20, { "gpt-6.2-sol": 20 }), claude(11, { "claude-opus-4-6": 11 }),
    codex(-9, { "gpt-6.2-sol": -9 })];
  const expected = {
    topAgent: { name: "Claude Code", totalTokens: 11 }, topModel: { name: "Claude Opus 4.6", totalTokens: 11 },
  };
  assert.deepEqual(widgetLeaders(tools), expected);
  assert.deepEqual(widgetLeaders(tools.reverse()), expected);
  const tiedModels = codex(22, { "gpt-6.2-sol": 11, "gpt-5.4-mini": 11 });
  assert.deepEqual(widgetLeaders([tiedModels]).topModel, { name: "GPT-5.4 mini", totalTokens: 11 });
  assert.deepEqual(widgetLeaders([codex(20, { "gpt-6.2-sol": 20 })]).topModel,
    { name: "GPT-6.2-sol", totalTokens: 20 });
  assert.deepEqual(widgetLeaders([codex(20, { "openai/gpt-10.1": 20 })]).topModel,
    { name: "GPT-10.1", totalTokens: 20 });
});

test("widget recognizes the reported Astra model and built-in catalog names", () => {
  for (const [id, model] of [["gpt-6.3-astra", "GPT-6.3-astra"], ["gpt-6-astra", "GPT-6-astra"],
    ["gpt-5.3-codex-spark", "GPT-5.3-codex-spark"], ["gpt-6-luna", "GPT-6-luna"]]) {
    assert.deepEqual(widgetLeaders([codex(20, { [id]: 20 })]).topModel, { name: model, totalTokens: 20 });
  }
  for (const id of Object.keys(seedPricing)) {
    assert.ok(widgetLeaders([codex(20, { [id]: 20 })]).topModel, id);
  }
  for (const { id, label } of providers) {
    const tool = { id, name: label, totalTokens: 20 };
    assert.deepEqual(widgetLeaders([tool]).topAgent, { name: label, totalTokens: 20 });
  }
});

test("widget hides incomplete model attribution for the winner only", () => {
  for (const modelTokens of [undefined, {}, { "gpt-5.4": 9 }, { "gpt-5.4": 9, unknown: 1 },
    { "gpt-5.4": 9.5, "gpt-6.2-sol": 0.5 }, { "gpt-5.4": "10" }]) {
    assert.deepEqual(widgetLeaders([{ ...codex(10, modelTokens), models: ["gpt-5.4"] },
      claude(8, { "claude-opus-4-6": 8 })]), { topAgent: { name: "Codex", totalTokens: 10 }, topModel: null });
  }
  assert.deepEqual(widgetLeaders([codex(10, { "gpt-5.4": 10 }), claude(8)]).topModel,
    { name: "GPT-5.4", totalTokens: 10 });
});

test("widget hides unsafe winners without promoting the next agent or model", () => {
  const runnerUp = claude(5, { "claude-opus-4-6": 5 });
  for (const name of ["/Users/private", "https://private.example", "sk-placeholder-example", "Office Mac"]) {
    assert.deepEqual(widgetLeaders([{ ...codex(10, { "gpt-5.4": 10 }), name }, runnerUp]),
      { topAgent: null, topModel: null });
  }
  assert.deepEqual(widgetLeaders([{ ...codex(10, { "gpt-5.4": 10 }), id: "custom-codex-0123456789ab" }, runnerUp]),
    { topAgent: null, topModel: null });
  for (const name of ["/Users/private", "https://private.example", "private/path", "gpt-5-sk-secret-sample",
    "gpt-5.4\n", "ghp_placeholder", "gpt-6.2-private-project", "private/glm-5", "zai/glm-5-internal",
    "xai/grok-private", "mistral/client-latest", "dashscope/qwen3.8-team", "stealth/ox-alpha-private"]) {
    assert.deepEqual(widgetLeaders([codex(10, { [name]: 9, "gpt-5.4": 1 }), runnerUp]),
      { topAgent: { name: "Codex", totalTokens: 10 }, topModel: null });
  }
});

test("widget emits positive safe integer counts only", () => {
  const empty = { topAgent: null, topModel: null };
  for (const totalTokens of [0, -3, NaN, Infinity, 2.5, "10", Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(widgetLeaders([codex(totalTokens)]), empty);
  }
  assert.deepEqual(widgetLeaders([]), empty);
  assert.deepEqual(widgetLeaders([codex(Number.MAX_SAFE_INTEGER + 1), claude(10)]), empty);
  assert.deepEqual(widgetLeaders([codex(Number.MAX_SAFE_INTEGER), codex(1)]), empty);
  const tools = [codex(Number.MAX_SAFE_INTEGER, { "gpt-5.4": Number.MAX_SAFE_INTEGER }),
    codex(1, { "gpt-5.4": 1 }), codex(-1, { "gpt-5.4": -1 })];
  assert.equal(widgetLeaders(tools).topModel.totalTokens, Number.MAX_SAFE_INTEGER);
  assert.equal(widgetLeaders(tools.reverse()).topModel.totalTokens, Number.MAX_SAFE_INTEGER);
});

test("overview, prior window and trends use the same visible devices", () => {
  const result = mobileUsage(data, 1, "");
  assert.deepEqual(result.total, { totalTokens: 16, costUSD: 1.6, costPartial: false });
  assert.equal(result.prior.totalTokens, 4);
  assert.equal(delta(result.total, result.prior, "totalTokens"), 300);
  assert.equal(result.groups.agent[0].totalTokens, 16);
  assert.equal(result.groups.agent[0].models[0].totalTokens, 16);
  assert.equal(result.groups.model[0].costUSD, null);
  assert.equal(result.groups.device.length, 2);
  assert.equal(mobileUsage(data, 7, "").total.totalTokens, 20);
  assert.equal(mobileUsage(data, 7, "").prior.totalTokens, 14);
  assert.equal(mobileUsage(data, 30, "").total.totalTokens, 34);
  assert.equal(mobileUsage(data, 30, "").prior.totalTokens, 18);
  assert.equal(mobileUsage(data, 1, "A").total.totalTokens, 6);
  assert.equal(mobileUsage(data, 1, "secret").device, "");
  const days = dailyTrend(result.scope, data.today, "en");
  assert.equal(days.length, 7);
  assert.deepEqual(days.map(d => d.totalTokens), [0, 0, 0, 0, 0, 4, 16]);
  assert.equal(hourlyTrend(result.scope, data.timezone, "en")[23].totalTokens, 16);
  assert.equal(hourlyTrend(result.scope, data.timezone, "en")[23].label.slice(0, 2), "10");
});

test("daily model costs follow the active device, Agent and dates without allocating unpriced tokens", () => {
  const a = device("A", 6);
  const b = device("B", 10);
  const known = costUSD => ({ costUSD, costPartial: false });
  Object.assign(a.daily.at(-1).tools[0], {
    modelTokens: { shared: 3, free: 2, missing: 1 },
    modelCosts: { shared: known(0.5), free: known(0), missing: { costUSD: null, costPartial: true } },
  });
  Object.assign(a.daily.at(-2).tools[0], { modelTokens: { shared: 2 } });
  b.daily.at(-1).tools = [
    { ...codex(6, { shared: 6 }), modelCosts: { shared: known(1.25) } },
    { ...claude(4, { shared: 4 }), modelCosts: { shared: { costUSD: 0.25, costPartial: true } } },
  ];
  const report = { ...data, sources: [a, b, data.sources[2]] };
  const costs = rows => rows.map(r => [r.name, r.totalTokens, r.costUSD, r.costPartial]);
  const { model, agent } = mobileUsage(report, 1).groups;
  assert.deepEqual(costs(model), [["shared", 13, 2, true], ["free", 2, 0, false], ["missing", 1, null, true]]);
  assert.deepEqual(costs(agent.find(row => row.id === "codex").models), [["shared", 6, 1.25, false]]);
  assert.deepEqual(costs(mobileUsage(report, 1, "A").groups.model)[0], ["shared", 3, 0.5, false]);
  assert.deepEqual(costs(mobileUsage(report, 7, "A").groups.model)[0], ["shared", 5, 0.5, true]);
});

test("cost-only models remain visible in both breakdowns without changing Token leaders", () => {
  const source = device("A", 10);
  const tool = source.daily.at(-1).tools[0];
  Object.assign(tool, codex(10, { "gpt-5.4": 10, charge: 0, empty: 0 }), { modelCosts: {
    "gpt-5.4": { costUSD: 0.75, costPartial: false }, charge: { costUSD: 0.25, costPartial: false },
    empty: { costUSD: 0, costPartial: false },
  } });
  const { agent, model } = mobileUsage({ ...data, sources: [source] }, 1).groups;
  assert.deepEqual(model.map(row => [row.name, row.totalTokens, row.costUSD]), [["gpt-5.4", 10, 0.75], ["charge", 0, 0.25]]);
  assert.deepEqual(agent[0].models, model);
  assert.deepEqual(widgetLeaders([tool]).topModel, { name: "GPT-5.4", totalTokens: 10 });
});

test("30 daily points cross New Year and match the selected device's rolling total", () => {
  const dates = ["2026-12-11", "2026-12-12", "2026-12-31", "2027-01-10"];
  const sources = data.sources.map(source => ({
    ...source, daily: source.daily.map((day, i) => ({ ...day, date: dates[i] })),
  }));
  const report = { ...data, today: "2027-01-10", sources };
  const { scope } = mobileUsage(report, 1, "A");
  const days = dailyTrend(scope, report.today, "zh-CN", 30);
  assert.equal(days.length, 30);
  assert.equal(days[0].title, "2026-12-12");
  assert.equal(days[20].title, "2027-01-01");
  assert.equal(days.at(-1).title, report.today);
  assert.equal(days.at(-1).label, "今天");
  assert.deepEqual([days[0].totalTokens, days[19].totalTokens, days[29].totalTokens], [7, 2, 6]);
  const { total } = mobileUsage(report, 30, "A");
  for (const metric of ["totalTokens", "costUSD"]) {
    assert.equal(days.reduce((sum, day) => sum + day[metric], 0), total[metric]);
  }
});

test("a missing model or unpriced agent never becomes an invented price or 100% share", () => {
  const source = device("A", 6);
  const day = source.daily.at(-1);
  Object.assign(day, { costUSD: null, costPartial: true });
  Object.assign(day.tools[0], { costUSD: null, costPartial: true, modelTokens: JSON.parse('{"__proto__":4}') });
  const result = mobileUsage({ ...data, sources: [source, device("B", 10)] }, 1);
  assert.equal(result.groups.agent[0].costUSD, 1);
  assert.equal(result.groups.agent[0].costPartial, true);
  assert.equal(result.groups.model.find(row => row.name === "__proto__").totalTokens, 4);
  assert.equal(result.incompleteModels, true);
  assert.equal(delta(result.total, result.prior, "costUSD"), null);
  assert.equal(delta(result.total, { totalTokens: 0 }, "totalTokens"), null);
});

test("waiting, stale and measured zero stay distinct, hours never borrow daily totals", () => {
  const empty = device("A", 0, { daily: [], hourly: null, state: "no_usage" });
  const report = (props) => mobileUsage({ ...data, sources: [{ ...empty, ...props }] }, 1);
  assert.equal(report({}).total.totalTokens, 0);
  assert.equal(report({ stale: true }).total.totalTokens, null);
  assert.equal(report({ state: "waiting", lastSync: null }).total.costUSD, null);
  for (const [stale, expected] of [[true, null], [false, 0]]) {
    const days = dailyTrend(report({ stale }).scope, data.today, "en", 30);
    assert.equal(days.length, 30);
    assert.ok(days.every(day => day.totalTokens === expected && day.costUSD === expected));
  }
  assert.equal(hourlyTrend([empty, device("B", 8)], data.timezone, "zh-CN").length, 0);
  const partial = device("B", 8);
  partial.hourly[23].totalTokens = null;
  const hours = hourlyTrend([partial, device("C", 6)], data.timezone, "zh-CN");
  assert.equal(hours[23].totalTokens, null);
  assert.equal(hours[22].totalTokens, 14);
  assert.equal(hourlyTrend([], data.timezone, "en").length, 0);
});

test("today waits for the first dashboard-day sync even while yesterday's snapshot is fresh", () => {
  const a = device("A", 1, { lastSync: "2026-12-09T15:55:00Z", stale: false });
  a.daily.pop();
  const report = { ...data, sources: [a, device("B", 10)] };
  const today = mobileUsage(report, 1, "A");
  assert.deepEqual(today.total, { totalTokens: null, costUSD: null, costPartial: true });
  assert.equal(today.scope[0].state, "waiting");
  assert.equal(today.devices[0].state, "waiting");
  assert.equal(today.prior.totalTokens, 2);
  assert.equal(today.comparable, false);
  const mixed = mobileUsage(report, 1);
  assert.deepEqual(mixed.total, { totalTokens: 10, costUSD: 1, costPartial: true });
  assert.equal(mixed.comparable, false);
  assert.equal(mobileUsage(report, 1, "B").comparable, true);
  const week = mobileUsage(report, 7, "A");
  assert.equal(week.total.totalTokens, 2);
  assert.equal(week.comparable, true);
  assert.deepEqual(dailyTrend(week.scope, data.today, "en").map(row => row.totalTokens),
    [0, 0, 0, 0, 0, 2, null]);
  assert.equal(mobileUsage(report, "24h", "A").total.totalTokens, 24);
  a.lastSync = "2026-12-09T16:00:00Z";
  const synced = mobileUsage(report, 1, "A");
  assert.deepEqual(synced.total, { totalTokens: 0, costUSD: 0, costPartial: false });
  assert.equal(synced.comparable, true);
  assert.equal(delta(synced.total, synced.prior, "totalTokens"), -100);
});

test("idle hours do not price another device’s unpriced usage at zero", () => {
  const a = device("A", 17);
  const b = device("B", 0);
  Object.assign(a.hourly[0], { costUSD: null, costPartial: true });
  const [unpriced] = hourlyTrend([a, b], data.timezone, "en");
  assert.equal(unpriced.totalTokens, 17);
  assert.equal(unpriced.costUSD, null);
  assert.equal(hourlyTrend([b], data.timezone, "en")[0].costUSD, 0);
});

test("stale periods do not create a zero day or a misleading previous-period comparison", () => {
  const source = device("A", 10, { stale: true });
  source.daily.pop();
  assert.equal(dailyTrend([source], data.today, "en").at(-1).totalTokens, null);
  const measured = mobileUsage({ ...data, sources: [source, device("B", 10)] }, 1);
  assert.equal(measured.total.totalTokens, 10);
  assert.equal(measured.comparable, false);
  assert.equal(dailyTrend(measured.scope, data.today, "en").at(-1).costPartial, true);
});

function hourlyDevice(id, entries) {
  const source = device(id, 0, { daily: device(id, 999).daily });
  for (const [index, agent, model, totalTokens, costUSD] of entries) {
    const amount = { totalTokens, costUSD, costPartial: costUSD == null };
    Object.assign(source.hourly[index], amount, {
      tools: [{ id: agent, name: agent, ...amount, modelTokens: { [model]: totalTokens },
        modelCosts: { [model]: { costUSD, costPartial: costUSD == null } } }],
    });
  }
  return source;
}

test("24 hours use hourly totals, device details and rankings across midnight, with no prior period", () => {
  const a = hourlyDevice("A", [[0, "one", "x", 11, 1], [23, "two", "y", 7, 2]]);
  const b = hourlyDevice("B", [[12, "one", "y", 8, 3], [22, "one", "x", 19, 4]]);
  const report = { ...data, sources: [a, b, data.sources[2]] };
  const result = mobileUsage(report, "24h");
  assert.deepEqual(result.total, { totalTokens: 45, costUSD: 10, costPartial: false });
  assert.equal(result.prior, null);
  assert.equal(result.comparable, false);
  assert.equal(delta(result.total, result.prior, "totalTokens"), null);
  assert.equal(result.hourlyIncomplete, false);
  assert.equal(result.breakdownUnavailable, false);
  const values = rows => rows.map(row => [row.id, row.totalTokens, row.costUSD]);
  assert.deepEqual(values(result.groups.agent), [["one", 38, 8], ["two", 7, 2]]);
  assert.deepEqual(values(result.groups.agent[0].models), [["x", 30, 5], ["y", 8, 3]]);
  assert.deepEqual(values(result.groups.model), [["x", 30, 5], ["y", 15, 5]]);
  assert.deepEqual(values(result.groups.device), [["B", 27, 7], ["A", 18, 3]]);
  const selected = mobileUsage(report, "24h", "A");
  assert.deepEqual(values(selected.devices), [["A", 18, 3], ["B", 27, 7]]);
  assert.deepEqual(values(selected.groups.device), [["A", 18, 3]]);
  assert.deepEqual(values(selected.groups.model), [["x", 11, 1], ["y", 7, 2]]);
  assert.equal(selected.total.totalTokens, 18);
  assert.equal(mobileUsage(report, 1, "A").total.totalTokens, 999);
});

test("an unreported hour leaves a gap while totals retain reported hours only", () => {
  const a = hourlyDevice("A", [[13, "one", "x", 11, 1]]);
  const b = hourlyDevice("B", [[23, "two", "y", 5, 2]]);
  a.hourly[23] = { start: hour(23), totalTokens: null, costUSD: null, costPartial: true };
  const report = { ...data, sources: [a, b] };
  const result = mobileUsage(report, "24h");
  assert.deepEqual(result.total, { totalTokens: 16, costUSD: 3, costPartial: true });
  assert.equal(result.hourlyIncomplete, true);
  assert.equal(result.breakdownUnavailable, false);
  assert.deepEqual(result.devices.map(row => row.hourlyIncomplete), [true, false]);
  assert.equal(result.devices[0].hourly[23].totalTokens, null);
  assert.deepEqual(result.groups.agent.map(row => row.totalTokens), [11, 5]);
  assert.equal(mobileUsage(report, "24h", "B").hourlyIncomplete, false);
  assert.equal(hourlyTrend(result.scope, data.timezone, "en").at(-1).totalTokens, null);
  assert.equal(todayTrend(result.scope, data.timezone, "en", data.today).at(-1).totalTokens, null);
  a.hourly = null;
  const missing = mobileUsage(report, "24h");
  assert.deepEqual(missing.total, { totalTokens: 5, costUSD: 2, costPartial: true });
  assert.equal(missing.devices[0].totalTokens, null);
  assert.equal(missing.hourlyIncomplete, true);
  assert.deepEqual(todayTrend(missing.scope, data.timezone, "en", data.today), []);
  assert.deepEqual(mobileUsage(report, "24h", "A").total,
    { totalTokens: null, costUSD: null, costPartial: true });
});

test("legacy hours with usage suppress incomplete rankings without hiding device totals", () => {
  const a = hourlyDevice("A", [[1, "one", "x", 11, 1]]);
  const b = device("B", 10);
  const report = { ...data, sources: [a, b] };
  const result = mobileUsage(report, "24h");
  assert.equal(result.total.totalTokens, 251);
  assert.equal(result.hourlyIncomplete, false);
  assert.equal(result.breakdownUnavailable, true);
  assert.deepEqual(result.groups.agent, []);
  assert.deepEqual(result.groups.model, []);
  assert.deepEqual(result.groups.device.map(row => row.totalTokens), [240, 11]);
  assert.equal(mobileUsage(report, "24h", "A").breakdownUnavailable, false);
  assert.equal(mobileUsage(report, 1).breakdownUnavailable, false);
});

test("idle hours and devices never price unpriced hourly activity at zero", () => {
  const a = hourlyDevice("A", [[1, "one", "x", 11, null], [2, "one", "x", 0, 0]]);
  const b = device("B", 0);
  const report = { ...data, sources: [a, b] };
  const result = mobileUsage(report, "24h");
  assert.deepEqual(result.total, { totalTokens: 11, costUSD: null, costPartial: true });
  assert.equal(result.groups.agent[0].costUSD, null);
  assert.equal(result.breakdownUnavailable, false);
  assert.deepEqual(mobileUsage(report, "24h", "B").total, { totalTokens: 0, costUSD: 0, costPartial: false });
});

test("today starts at dashboard midnight and retains the first hour and gaps", () => {
  const source = hourlyDevice("A", [[12, "one", "x", 99, 8], [13, "two", "y", 7, 2]]);
  const points = todayTrend([source], data.timezone, "zh-CN", data.today);
  assert.equal(points.length, 11);
  assert.equal(points[0].label, "00");
  assert.equal(points[0].totalTokens, 7);
  assert.equal(points.at(-1).label, "10");
  assert.equal(todayTrend([source], "UTC", "en", data.today).length, 3);
  assert.deepEqual(todayTrend([], "UTC", "en", data.today), []);
  assert.deepEqual(todayTrend([source], "America/New_York", "en", data.today), []);
  const firstHour = todayTrend([source], "Etc/GMT+2", "en", data.today);
  assert.equal(firstHour.length, 1);
  assert.equal(firstHour[0].label, "00");
});

test("today keeps repeated clock hours distinct when daylight saving ends", () => {
  const source = device("A", 10);
  source.hourly.forEach((row, i) => {
    row.start = new Date(Date.UTC(2026, 10, 1, 5 + i)).toISOString();
  });
  const points = todayTrend([source], "America/New_York", "en", "2026-11-01");
  assert.equal(points.length, 25);
  assert.deepEqual(points.slice(0, 3).map(row => row.label), ["00", "01", "01"]);
  assert.equal(points[0].totalTokens, null);
  assert.notEqual(points[1].title, points[2].title);
  assert.equal(points.at(-1).label, "23");
});

test("mobile ranks combine small entries without dropping significant or signed amounts", () => {
  const rows = [70, 16, 5, 4, 3, 2].map((totalTokens, id) => ({ id, totalTokens }));
  assert.deepEqual(splitUsageRanks(rows, 100), {
    leaders: rows.slice(0, 3), tail: rows.slice(3),
  });
  const equal = Array.from({ length: 7 }, (_, id) => ({ id, totalTokens: 10 }));
  assert.deepEqual(splitUsageRanks(equal, 70), { leaders: equal.slice(0, 5), tail: equal.slice(5) });
  const oneSmallEntry = rows.slice(0, 4);
  assert.deepEqual(splitUsageRanks(oneSmallEntry, 95), { leaders: oneSmallEntry, tail: [] });
  const correction = [...rows, { totalTokens: -1 }];
  assert.deepEqual(splitUsageRanks(correction, 99), { leaders: correction, tail: [] });
  const waiting = [...rows, { totalTokens: null }];
  assert.deepEqual(splitUsageRanks(waiting, 100), { leaders: waiting, tail: [] });
});
