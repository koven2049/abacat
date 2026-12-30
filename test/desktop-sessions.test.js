"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { setImmediate: flushEvents } = require("node:timers/promises");
const { renderUsagePanel } = require("../dashboard/usage-panel.js");
const { createDesktopSessions, sessionDatesForPreset } = require("../dashboard/public/desktop-sessions.mjs");
const { matchesSessionSearch } = require("../dashboard/public/session-insights.mjs");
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

test("desktop shell keeps the dashboard views inside the ordered top navigation", () => {
  const navigation = shell.match(/<nav id="nav"[^>]*>([\s\S]*?)<\/nav>/)[1];
  assert.deepEqual([...navigation.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]),
    ["usage", "compare", "sessions", "tools", "tasks", "prices", "sources", "settings", "mobile"]);
  assert.match(shell, /<section id="compare" class="page"[^>]+ hidden>/);
  assert.match(shell, /<section id="sessions" class="page"[^>]+ hidden>/);
  assert.match(shell, /id="mobile-preview"/);
  assert.doesNotMatch(shell, /<iframe\b/);
});

test("desktop Token ranking includes the expandable remainder in its five rows", () => {
  const modelTokens = Object.fromEntries(Array.from({ length: 8 }, (_, index) =>
    [`Model ${index + 1}`, 80 - index * 10]));
  const source = { ...device, tools: [{ ...device.tools[0], modelTokens }] };
  const { markup } = renderUsagePanel({ ...report, sources: [source] });
  const leaders = markup.match(/id="model-rank"[^>]*>([\s\S]*?)<\/ul>/)[1];
  const rest = markup.match(/id="model-rank-rest"[^>]*>([\s\S]*?)<\/ul>/)[1];
  assert.equal((leaders.match(/data-session-entry="model"/g) ?? []).length, 4);
  assert.match(leaders, /data-session-id="Model 4"/);
  assert.doesNotMatch(leaders, /data-session-id="Model 5"/);
  assert.match(markup, /id="model-rank-summary"><span>Other \(4\)<\/span><span[^>]*>100</);
  assert.equal((rest.match(/data-session-entry="model"/g) ?? []).length, 4);
  assert.match(rest, /data-session-id="Model 8"/);
});

test("a short desktop ranking keeps minor models visible without expansion", () => {
  const modelTokens = { main: 77, small: 2, tiny: 1 };
  const source = { ...device, tools: [{ ...device.tools[0], modelTokens }] };
  const { markup } = renderUsagePanel({ ...report, sources: [source] });
  const leaders = markup.match(/id="model-rank"[^>]*>([\s\S]*?)<\/ul>/)[1];
  assert.match(leaders, /data-session-id="small"/);
  assert.match(leaders, /data-session-id="tiny"/);
  assert.match(markup, /id="model-rank-more"[^>]* hidden/);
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

test("session search finds children by their direct parent ID even when the parent is outside the list", () => {
  const parentId = "ab12cd345678";
  const parentNativeId = "session-e640ff3a-61d9-444c-8403-7b8f5e6fc5da";
  const child = { id: "123456789abc", identity: { parentId, nativeId: "ca4c2f5d-2026-4085-be3b-21b0a714881b", parentNativeId } };
  const sibling = { id: "789abcdef012", identity: { parentId, parentTitle: "Design review", parentNativeId } };
  const rows = [child, sibling, { id: "ef0123456789", identity: { parentId: child.id } }, { id: "111111" }];
  const find = (query, masked = false, t = zh => zh) => rows.filter(row => matchesSessionSearch(row, query, masked, t));
  for (const query of ["ab12cd", " #AB12CD ", "上级 #ab12cd", parentId]) {
    assert.deepEqual(find(query), [child, sibling]);
  }
  assert.deepEqual(find("Parent #ab12cd", true, (_, en) => en), [child, sibling]);
  assert.deepEqual(find("#ab12cd", true), [child, sibling]);
  assert.deepEqual(find("design review"), [sibling]);
  assert.deepEqual(find("design review", true), []);
  assert.deepEqual(find("#789abc"), [sibling]);
  assert.deepEqual(find("#123456"), [child, rows[2]]);
  for (const query of [parentNativeId, "SESSION-E640FF3A-61D9-444C-8403-7B8F5E6FC5DA", "上级 " + parentNativeId]) {
    assert.deepEqual(find(query), [child, sibling]);
    assert.deepEqual(find(query, true), [child, sibling], "native IDs remain searchable when titles are hidden");
  }
  assert.deepEqual(find(child.identity.nativeId), [child]);
});

test("desktop platform filtering uses registered choices and survives date, device, and evidence navigation", async () => {
  const elements = new Map();
  const document = { activeElement: null };
  const byId = id => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, {
        ownerDocument: document, classList: { add() {}, toggle() {} }, innerHTML: "", selectedOptions: [],
        setAttribute() {}, toggleAttribute() {}, querySelector: () => null, querySelectorAll: () => [],
        addEventListener: (name, callback) => listeners.set(name, callback),
        removeEventListener: name => listeners.delete(name),
        replaceChildren() { this.innerHTML = ""; },
        trigger: (name, target) => listeners.get(name)({ target }),
      });
    }
    return elements.get(id);
  };
  const rows = [
    { id: "orca-codex", agentId: "codex", model: "codex-model", deviceId: device.id, entryPoint: "orca" },
    { id: "orca-peer", agentId: "codex", model: "peer-model", deviceId: peer.id, entryPoint: "orca" },
    { id: "orca-claude", agentId: "claude", model: "claude-model", deviceId: device.id, entryPoint: "orca" },
    { id: "unknown-codex", agentId: "codex", model: "codex-model", deviceId: device.id },
    { id: "unregistered-codex", agentId: "codex", model: "codex-model", deviceId: device.id, entryPoint: "unregistered" },
    { id: "native-codex", agentId: "codex", model: "native-model", deviceId: device.id },
  ];
  const scope = { today: to, timezone: "UTC", devices: [device, peer] };
  const requests = [];
  const dateFilter = { value: { from, to } };
  let language = "en";
  const page = createDesktopSessions({
    byId, dateFilter, mountMarkup() {}, showMessage() {},
    node: (tag, className, textContent) => ({ textContent }),
    language: () => language, t: (zh, en) => language === "en" ? en : zh,
    api(path) {
      const { searchParams } = new URL(path, "http://localhost");
      requests.push(searchParams);
      const id = searchParams.get("id");
      if (id) return { session: rows.find(row => row.id === id) };
      const from = searchParams.get("from");
      const device = searchParams.get("device");
      const dated = from === report.from ? rows : rows.filter(row => !row.entryPoint);
      return {
        scope: { ...scope, from, to: searchParams.get("to") },
        sessions: device ? dated.filter(row => row.deviceId === device) : dated,
      };
    },
  });
  const root = byId("sessions-content");
  const facets = byId("session-facets");
  const change = (control, value) => facets.trigger("change", { value, dataset: { sessionControl: control } });
  const ids = () => Array.from(root.innerHTML.matchAll(/data-session-id="([^"]+)"/g), match => match[1]);

  await page.open({ scope, filters: { from, to, device: device.id, agent: "codex", entryPoint: "orca" } });
  assert.deepEqual(ids(), ["orca-codex"]);
  assert.match(facets.innerHTML, /data-session-control="entryPoint" aria-label="Cross-platform agent"/);
  assert.match(facets.innerHTML, /value="">All platforms<\/option>/);
  assert.match(facets.innerHTML, /value="orca" selected>Orca/);
  assert.doesNotMatch(facets.innerHTML, /Other or unknown|value="unregistered"|value="native-model"/);
  assert.equal((root.innerHTML.match(/class="session-entry-badge">Orca/g) ?? []).length, 2);

  await change("model", "codex-model");
  const listRequests = requests.filter(params => !params.has("id")).length;
  await change("entryPoint", "other");
  assert.deepEqual(ids(), ["orca-codex"]);
  await change("entryPoint", "");
  assert.deepEqual(ids(), ["orca-codex", "unknown-codex", "unregistered-codex"]);
  assert.match(facets.innerHTML, /value="" selected>All platforms<\/option>/);
  assert.match(facets.innerHTML, /value="native-model"/);
  assert.doesNotMatch(root.innerHTML, /class="session-entry-badge">unregistered/);
  assert.equal(requests.filter(params => !params.has("id")).length, listRequests);

  await change("model", "native-model");
  assert.deepEqual(ids(), ["native-codex"]);
  assert.doesNotMatch(facets.innerHTML, /data-session-control="entryPoint"/);
  await change("model", "codex-model");
  await change("entryPoint", "orca");

  const deviceSelect = byId("session-device");
  const changeDevice = async id => {
    deviceSelect.value = id;
    deviceSelect.trigger("change");
    await flushEvents();
  };
  await changeDevice(peer.id);
  assert.deepEqual(ids(), []);
  assert.match(facets.innerHTML, /value="orca" selected/);
  assert.equal(requests.at(-1).get("device"), peer.id);
  await changeDevice(device.id);
  assert.deepEqual(ids(), ["orca-codex"]);
  await byId("session-date-previous").trigger("click");
  assert.deepEqual(ids(), []);
  assert.match(root.innerHTML, /No matching sessions/);
  assert.match(facets.innerHTML, /value="orca" selected/);

  const originalDates = dateFilter.value;
  page.close();
  await page.open({ scope, filters: { from, to, sessionKeys: ["orca-claude", "unknown-codex"] } });
  assert.deepEqual(ids(), ["orca-claude", "unknown-codex"]);
  await change("entryPoint", "orca");
  assert.deepEqual(ids(), ["orca-claude"]);
  assert.equal((root.innerHTML.match(/class="session-entry-badge">Orca/g) ?? []).length, 2);
  await change("entryPoint", "");
  assert.deepEqual(ids(), ["orca-claude", "unknown-codex"]);
  page.close();

  await page.open();
  assert.deepEqual(ids(), []);
  assert.equal(dateFilter.value, originalDates);
  assert.match(facets.innerHTML, /value="orca" selected/);
  assert.match(facets.innerHTML, /value="codex" selected/);
  assert.match(facets.innerHTML, /value="codex-model" selected/);

  language = "zh-CN";
  page.translate();
  assert.match(facets.innerHTML, /data-session-control="entryPoint" aria-label="跨平台 Agent"/);
  assert.match(facets.innerHTML, /value="">不限平台<\/option>/);
  assert.doesNotMatch(facets.innerHTML, /其他或未识别/);
  await change("entryPoint", "");
  assert.deepEqual(ids(), ["unknown-codex"]);
  assert.doesNotMatch(facets.innerHTML, /data-session-control="entryPoint"/);
  assert.ok(requests.every(params => !params.has("entryPoint")));
  page.close();
  await page.open({ scope, filters: { from, to, entryPoint: "unregistered", sessionKeys: ["unregistered-codex"] } });
  assert.deepEqual(ids(), ["unregistered-codex"]);
  assert.doesNotMatch(facets.innerHTML, /data-session-control="entryPoint"/);
  assert.doesNotMatch(root.innerHTML, /session-entry-badge/);
  page.close();
});
