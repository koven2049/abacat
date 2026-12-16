"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { renderUsagePanel } = require("../dashboard/usage-panel.js");
const { sessionDatesForPreset } = require("../dashboard/public/desktop-sessions.mjs");
const { desktopSessionFilters } = require("../dashboard/public/usage-view.mjs");
const { dailyUsage, hourlyUsage, sumUsage } = require("../dashboard/public/usage-math.mjs");

const from = "2026-12-12";
const to = "2026-12-15";
const cache = { input: 10, read: 30, write: 10, savedUSD: -0.25, partial: false };
const usage = { totalTokens: 80, costUSD: 1, costPartial: false };
const name = 'Model "exact"&';
const device = {
  id: "desk-1", name: "Work desktop", state: "ready", ...usage, cache,
  tools: [{ id: "codex", name: "Codex", ...usage, cache, modelTokens: { [name]: 80 } }],
  daily: [{ date: to, ...usage, cache }],
};
const peer = { ...device, id: "peer1", name: "Other device", cache: undefined };
const hidden = { ...device, id: "hidden", hidden: true };
const report = { from, to, today: to, timezone: "UTC", sources: [device, peer, hidden] };
const shell = readFileSync(join(__dirname, "../dashboard/public/index.html"), "utf8");

function summary(markup) {
  return markup.match(/<details[^>]+id="usage-cache-summary"[^>]*>[\s\S]*?<\/details>/)?.[0] ?? "";
}

test("desktop cache summary follows the selected scope and presents counts independently of prices", () => {
  const complete = renderUsagePanel(report, { device: device.id, language: "zh-CN" }).markup;
  const known = summary(complete);
  assert.match(known, /缓存读取\s+<strong>30 Token<\/strong>/);
  assert.match(known, /命中率\s+<strong>60%<\/strong>/);
  assert.match(known, /全部输入<\/dt><dd>50 Token<\/dd>/);
  assert.match(known, /未命中输入<\/dt><dd>20 Token<\/dd>/);
  assert.doesNotMatch(known, /缓存写入|未缓存输入|净省|无缓存估算|缺报/);

  const mixed = summary(renderUsagePanel(report).markup);
  assert.match(mixed, /Cache reads\s+<strong>30 Token<\/strong>/);
  assert.match(mixed, /Hit rate\s+<strong>60%<\/strong>/);
  assert.doesNotMatch(mixed, /savings|cost without caching|costs are unavailable/i);
  const unavailable = summary(renderUsagePanel(report, { device: peer.id }).markup);
  assert.match(unavailable, /Cache reads\s+<strong>—<\/strong>/);
  assert.match(unavailable, /Hit rate\s+<strong>—<\/strong>/);
  assert.match(unavailable, /No cache data available/);
});

test("desktop cache aggregation retains signed savings and separates missing and idle reports", () => {
  const measured = { ...usage, cache };
  const idle = { totalTokens: 0, costUSD: 0, costPartial: false };
  const unpriced = { ...usage, cache: { input: 20, read: 10, write: 0, savedUSD: null, partial: true } };
  assert.deepEqual(sumUsage([measured, idle]).cache, cache);
  assert.equal(sumUsage([idle, usage]).cache, undefined);
  assert.equal(sumUsage([unpriced]).cache.savedUSD, null);
  assert.deepEqual(sumUsage([measured, unpriced, usage]).cache,
    { input: 30, read: 40, write: 10, savedUSD: -0.25, partial: true });
  assert.deepEqual(dailyUsage([device, { state: "waiting", daily: [] }], { from: to, to })[0].cache,
    { ...cache, partial: true });
  assert.deepEqual(hourlyUsage([{ hourly: [measured] }, { hourly: [null] }], ["2026-12-15T12:00:00Z"])[0].cache,
    { ...cache, partial: true });
});

test("server-rendered desktop session entrances carry exact IDs for each rank and device", () => {
  const { markup } = renderUsagePanel({
    ...report,
    sources: [...report.sources, { ...peer, id: "peer2", name: "Another device" }],
  }, { device: "", language: "en" });
  assert.match(markup, /id="usage-cache-analysis"/);
  assert.doesNotMatch(markup, /id="(?:view-sessions|usage-sessions|usage-sessions-back)"/);
  assert.match(markup, /data-session-entry="agent" data-session-id="codex" data-session-label="Codex"/);
  assert.match(markup, /data-session-entry="model" data-session-id="Model &quot;exact&quot;&amp;"/);
  assert.match(markup, /data-session-entry="agent"[^>]*aria-controls="sessions"/);
  assert.equal((markup.match(/data-session-entry="device" data-session-id="desk-1"/g) ?? []).length, 2);
  assert.doesNotMatch(markup, /data-session-entry="device" data-session-id="hidden"/);
});

test("desktop shell keeps session analysis and mobile inside the ordered top navigation", () => {
  const navigation = shell.match(/<nav id="nav"[^>]*>([\s\S]*?)<\/nav>/)[1];
  assert.deepEqual([...navigation.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]),
    ["usage", "sessions", "prices", "sources", "settings", "mobile"]);
  assert.match(shell, /<section id="sessions" class="page"[^>]+ hidden>/);
  assert.match(shell, /id="mobile-preview"/);
  assert.doesNotMatch(shell, /<iframe\b/);
});

test("desktop Token ranking keeps five leaders and expands the summed remainder", () => {
  const modelTokens = Object.fromEntries(Array.from({ length: 8 }, (_, index) =>
    [`Model ${index + 1}`, 80 - index * 10]));
  const source = { ...device, tools: [{ ...device.tools[0], modelTokens }] };
  const { markup } = renderUsagePanel({ ...report, sources: [source] });
  const leaders = markup.match(/id="model-rank"[^>]*>([\s\S]*?)<\/ul>/)[1];
  const rest = markup.match(/id="model-rank-rest"[^>]*>([\s\S]*?)<\/ul>/)[1];
  assert.equal((leaders.match(/data-session-entry="model"/g) ?? []).length, 5);
  assert.match(leaders, /data-session-id="Model 5"/);
  assert.doesNotMatch(leaders, /data-session-id="Model 6"/);
  assert.match(markup, /id="model-rank-summary"><span>Other \(3\)<\/span><span[^>]*>60</);
  assert.equal((rest.match(/data-session-entry="model"/g) ?? []).length, 3);
  assert.match(rest, /data-session-id="Model 8"/);
});

test("a handful of minor models occupy one expandable line even below the five-row limit", () => {
  const modelTokens = { main: 77, small: 2, tiny: 1 };
  const source = { ...device, tools: [{ ...device.tools[0], modelTokens }] };
  const { markup } = renderUsagePanel({ ...report, sources: [source] });
  assert.match(markup, /id="model-rank-summary"><span>Other \(2\)<\/span><span[^>]*>3</);
});

test("session date presets use the dashboard day across month and year boundaries", () => {
  assert.deepEqual(sessionDatesForPreset("2026-01-01", "today"), { from: "2026-01-01", to: "2026-01-01" });
  assert.deepEqual(sessionDatesForPreset("2026-01-01", "yesterday"), { from: "2025-12-31", to: "2025-12-31" });
  assert.deepEqual(sessionDatesForPreset("2026-01-01", "7d"), { from: "2025-12-26", to: "2026-01-01" });
});

test("desktop drill-down carries the applied dates and device while adding its own optional filter", () => {
  const panel = { from, to, activeDevice: "desk-1" };
  const base = { from, to, device: "desk-1" };
  assert.deepEqual(desktopSessionFilters(panel, { sessionEntry: "all" }), base);
  assert.deepEqual(desktopSessionFilters(panel,
    { sessionEntry: "agent", sessionId: "codex", sessionLabel: "Codex" }),
  { ...base, agent: "codex", label: "Codex" });
  assert.deepEqual(desktopSessionFilters(panel,
    { sessionEntry: "model", sessionId: name, sessionLabel: name }),
  { ...base, model: name, label: name });
  assert.deepEqual(desktopSessionFilters(panel,
    { sessionEntry: "device", sessionId: "peer1", sessionLabel: "Other device" }),
  { ...base, device: "peer1", label: "Other device" });
  assert.deepEqual(desktopSessionFilters({ ...panel, activeDevice: "" }), { from, to });
});
