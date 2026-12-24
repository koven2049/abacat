"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { drawTrend } = require("../dashboard/public/compare-charts.mjs");
const { renderUsagePanel } = require("../dashboard/usage-panel.js");

const from = "2026-12-08";
const to = "2026-12-10";
const lastSync = "2026-12-10T11:00:00.000Z";
const part = (totalTokens, costUSD, costPartial = false) => ({ totalTokens, costUSD, costPartial });
const tokens = {
  id: "qoder", name: "Qoder", ...part(76, 1.5, true), credits: 8.25, requests: 7, tokenPlanRequests: 3,
  modelTokens: { sample: 70, small: 6 },
};
const local = {
  id: "local", name: "First device", kind: "local", state: "ready", stale: false, hidden: false,
  lastSync, tools: [tokens], ...part(76, 1.5, true),
  daily: [{ date: from, ...part(80, 1) }, { date: to, ...part(-4, 0.5, true) }],
};
const other = {
  id: "peer", name: "Offline device", kind: "peer", state: "no_usage", stale: true, hidden: false,
  lastSync, tools: [], daily: [], ...part(0, 0),
};
const hidden = { ...other, id: "hidden", name: "Third device", hidden: true, stale: false };
const results = {
  from, to, today: to, timezone: "UTC", lastSync, autoRefreshSeconds: 60, sources: [local, other, hidden],
};

function modelPanel(markup) {
  return markup.match(/<section id="model-comparison"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? "";
}

function rankedModels(markup) {
  return Array.from(modelPanel(markup).matchAll(/<span>([^<]*)<\/span><span class="rank-value"[^>]* aria-label="([^"]*)"/g),
    ([, model, total]) => [model, total]);
}

test("compare chart selects the latest measured hour, preserves gaps and thins narrow ticks", () => {
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.attrs = new Map();
    }
    setAttribute(key, value) { this.attrs.set(key, String(value)); }
    getAttribute(key) { return this.attrs.get(key) ?? null; }
    removeAttribute(key) { this.attrs.delete(key); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
  }
  const plot = new Element("div");
  plot.ownerDocument = {
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
    defaultView: { getComputedStyle: () => ({ fontSize: "16px" }) },
    documentElement: {},
  };
  plot.clientWidth = 800;
  plot.clientHeight = 200;
  const bins = Array.from({ length: 24 }, (_, i) => ({
    start: i, end: i, hour: true, tick: String(i).padStart(2, "0") + ":00", label: "Hour " + i,
  }));
  const color = "#abc";
  const draw = (series) => drawTrend(plot, {
    bins, lines: [{ id: "a", name: "A", color, series }], unit: "tokens", format: String, exact: String,
    t: (_, en) => en,
  });
  const key = (key) => plot.dispatchEvent(Object.assign(new Event("keydown"), { key }));
  const hourTicks = () => plot.children[0].children[0].children.filter(
    (node) => node.tag === "text" && /^\d\d:\d\d$/.test(node.textContent)
  ).map((node) => node.textContent);

  const cleanup = draw([10, null, 20, 21, ...Array(20).fill(null)]);
  const [svg, status] = plot.children;
  const line = svg.children[0].children.find((node) => node.tag === "path" && node.getAttribute("stroke") === color);
  assert.equal(line.getAttribute("d").match(/M/g).length, 2);
  assert.deepEqual(hourTicks(), ["00:00", "04:00", "08:00", "12:00", "16:00", "20:00", "23:00"]);
  plot.dispatchEvent(new Event("focus"));
  assert.match(status.textContent, /^Hour 3.*A 21$/);
  key("ArrowRight");
  assert.match(status.textContent, /^Hour 3.*A 21$/);
  key("ArrowLeft");
  key("ArrowLeft");
  assert.match(status.textContent, /^Hour 1.*A —$/);
  key("End");
  assert.match(status.textContent, /^Hour 3.*A 21$/);
  cleanup();

  plot.clientWidth = 260;
  const cleanupNarrow = draw([5, ...Array(23).fill(null)]);
  assert.deepEqual(hourTicks(), ["00:00", "12:00", "23:00"]);
  plot.dispatchEvent(new Event("focus"));
  key("ArrowRight");
  assert.match(plot.children[1].textContent, /^Hour 0.*A 5$/);
  cleanupNarrow();
});

test("today shares a full local time axis, selects the last report and keeps future hours blank", () => {
  const hourStarts = Array.from({ length: 24 }, (_, i) => new Date(Date.UTC(2026, 11, 9, 16 + i)).toISOString());
  const hourly = [part(10, 0.2), part(0, 0), part(66, 1.3, true), ...Array(21).fill(null)];
  const report = { ...results, from: to, timezone: "Asia/Shanghai", hourStarts, elapsedHours: 3,
    sources: [{ ...local, hourly }, hidden] };
  const { markup } = renderUsagePanel(report, { language: "zh-CN", preset: "today" });
  assert.match(markup, /每小时 Token/);
  assert.match(markup, /每小时明细/);
  assert.match(markup, /<th [^>]*>小时<\/th>/);
  assert.match(markup, /00:00<\/text>.*12:00<\/text>.*23:00<\/text>/);
  assert.match(markup, /id="cost-chart-value"[^>]*>02:00 · \$1.50<span class="partial"/);
  assert.match(markup, /id="token-chart-value"[^>]*>02:00 · 66</);
  assert.match(markup, /id="total-tokens">76</);
  assert.equal((markup.match(/data-chart-index=/g) ?? []).length, 48);
  assert.equal((markup.match(/data-chart-index="2"[^>]*class="selected-point"/g) ?? []).length, 2);
  assert.equal((markup.match(/class="chart-cost-point"/g) ?? []).length, 3);
  assert.match(markup, /01:00<\/th><td>0<\/td><td>\$0.00<\/td><td>\$0.20</);
  assert.match(markup, /23:00<\/th><td>—<\/td><td[^>]*>—<\/td><td[^>]*>—</);
  assert.doesNotMatch(markup, /每日明细|每日 Token|不同日期|NaN|Infinity/);
  const missing = { ...local, id: "missing", hourly: null };
  const mixed = { ...report, sources: [...report.sources, missing] };
  const combined = renderUsagePanel(mixed).markup;
  assert.match(combined, /Some devices lack hourly breakdowns/);
  assert.match(combined, /id="total-tokens">152</);
  assert.match(combined, /id="token-chart-value"[^>]*>02:00 · 66</);
  assert.match(renderUsagePanel(mixed, { device: "local" }).markup, /id="chart-error"[^>]* hidden/);
  const absent = renderUsagePanel(mixed, { device: "missing" }).markup;
  assert.match(absent, /Hourly data unavailable/);
  assert.doesNotMatch(absent, /data-chart-index=/);
});

test("yesterday distinguishes missing hours, unpriced activity and repeated local times", () => {
  const hourStarts = Array.from({ length: 25 }, (_, i) => new Date(Date.UTC(2026, 10, 1, 4 + i)).toISOString());
  const hourly = [part(0, 0), part(16, null, true), part(60, null, true), ...Array(22).fill(part(0, 0))];
  const report = { ...results, from: "2026-11-01", to: "2026-11-01", today: "2026-11-02",
    timezone: "America/New_York", hourStarts, sources: [{ ...local, hourly, ...part(76, null, true) }] };
  const { markup } = renderUsagePanel(report, { preset: "yesterday" });
  assert.match(markup, /Hourly tokens/);
  assert.match(markup, /Hourly breakdown/);
  assert.match(markup, /id="cost-chart"[^>]* hidden/);
  assert.match(markup, /01:00 GMT-4<\/th><td>16</);
  assert.match(markup, /01:00 GMT-5<\/th><td>60</);
  assert.match(markup, /id="token-chart-value"[^>]*>23:00 · 0</);
  const gap = renderUsagePanel({ ...report, sources: [{ ...local,
    hourly: hourly.with(0, null).with(1, part(16, 1.5)) }] }).markup;
  assert.match(gap, /00:00<\/th><td>—</);
  assert.match(gap, /id="cost-chart-value"[^>]*>23:00 · \$1.50<span class="partial"/);
  const offline = renderUsagePanel({ ...report, sources: [{ ...local, hourly: hourly.slice(0, 9) }] });
  assert.match(offline.markup, /id="chart-error"[^>]*role="status">Some devices/);
});

test("device detail rows and totals show amounts without a second partial-cost label", () => {
  const unpriced = { id: "other", name: "Other", ...part(1, null, true) };
  const source = { ...local, tools: [tokens, unpriced], totalTokens: 77 };
  for (const language of ["zh-CN", "en"]) {
    const { markup } = renderUsagePanel({ ...results, sources: [source] }, { language });
    const table = markup.match(/<table class="source-table"[\s\S]*?<\/table>/)[0];
    assert.doesNotMatch(table, /已知部分|Known costs only|class="partial"/);
    assert.match(table, /<tbody>[\s\S]*?>\$1\.50<\/td><\/tr>/);
    assert.match(table, /<tfoot>[\s\S]*?>\$1\.50<\/td><\/tr>/);
    assert.match(table, /aria-label="(?:费用未知|Unknown cost)">—<\/td>/);
  }
});

test("usage panel embeds the real signed totals, accessible charts, dates and billing fields", () => {
  const { markup, ...metadata } = renderUsagePanel(results, { language: "en", preset: "7d" });
  assert.deepEqual(metadata, {
    from, to, today: to, timezone: "UTC", autoRefreshSeconds: 60, activeDevice: "",
    devices: [{ id: "local", name: "First device", stale: false, hidden: false },
      { id: "peer", name: "Offline device", stale: true, hidden: false },
      { id: "hidden", name: "Third device", stale: false, hidden: true }],
  });
  assert.match(markup, /<h1[^>]*>Usage<\/h1>/);
  assert.match(markup, /id="usage-data">/);
  assert.match(markup, /id="date-next"[^>]* disabled/);
  assert.match(markup, /data-preset="7d" aria-pressed="true"/);
  assert.match(markup, /id="total-tokens">76<\/dd>/);
  assert.match(markup, /id="total-cost">\$1.50<span class="partial"/);
  assert.match(markup, /id="cost-chart"[^>]* role="img"/);
  assert.match(markup, /class="chart-cost-line" d="M[\d ]+(?:L[\d ]+)+"/);
  assert.match(markup, /class="chart-token-bar" x="[\d.]+" y="[\d.]+" width="[\d.]+" height="[\d.]+"/);
  assert.equal((markup.match(/data-chart-index=/g) ?? []).length, 6);
  const charts = [...markup.matchAll(/<svg id="(?:cost|token)-chart"([^>]*)>(.*?)<\/svg><text(.*?)<\/svg>/g)];
  assert.equal(charts.length, 2);
  for (const [, outer, series, dates] of charts) {
    assert.doesNotMatch(outer, /viewBox/);
    assert.match(series, /preserveAspectRatio="none"/);
    assert.doesNotMatch(series, /<text/);
    assert.match(dates, /12\/08.*12\/10/);
  }
  assert.match(markup, /data-date="2026-12-10" data-cost="\$1.50" data-tokens="-4" data-partial="true"/);
  assert.match(markup, /8\.25/);
  assert.match(markup, /<div class="plan-requests">3 Token Plan<\/div>/);
  assert.match(markup, /data-model-key="local\/qoder"/);
  assert.match(markup, /data-device-action="restore" data-device-id="hidden"/);
  assert.match(markup, /Usage while offline has not been synced/);
  assert.doesNotMatch(markup, /NaN|Infinity|data-en=|<canvas/);
});

test("device menu uses display names, preserves ID selection and leaves report order alone", () => {
  const sources = [{ ...local, name: "node 10" }, { ...other, name: "Node 2" },
    { ...other, id: "a", name: "Alpha" }, hidden];
  const panel = renderUsagePanel({ ...results, sources }, { device: "local" });
  const menu = panel.markup.match(/<select id="usage-device"[^>]*>([\s\S]+?)<\/select>/)[1];
  assert.deepEqual(Array.from(menu.matchAll(/<option value="([^"]*)"/g), match => match[1]), ["", "a", "peer", "local"]);
  assert.match(menu, /<option value="local" selected>node 10<\/option>/);
  assert.deepEqual(panel.devices.map(d => d.id), ["local", "peer", "a", "hidden"]);
});

test("device filters exclude hidden and stale amounts, and escaping retains label text without executable markup", () => {
  const injected = 'A"><svg onload="run()">&';
  const source = {
    ...local, name: injected, tools: [{ ...tokens, modelTokens: { [injected]: 76 } }],
  };
  const result = { ...results, sources: [source, other, hidden] };
  const chinese = renderUsagePanel(result, { language: "zh-CN", device: "local" });
  assert.equal(chinese.activeDevice, "local");
  assert.match(chinese.markup, /<h1[^>]*>用量<\/h1>/);
  assert.match(chinese.markup, /<option value="local" selected>A&quot;&gt;&lt;svg onload=&quot;run\(\)&quot;&gt;&amp;<\/option>/);
  assert.match(chinese.markup, /<dt>A&quot;&gt;&lt;svg onload=&quot;run\(\)&quot;&gt;&amp;<\/dt>/);
  assert.match(modelPanel(chinese.markup), /<span>A&quot;&gt;&lt;svg onload=&quot;run\(\)&quot;&gt;&amp;<\/span>/);
  assert.doesNotMatch(chinese.markup, /<svg onload=|data-device-id="peer"/);
  assert.equal(renderUsagePanel(result, { device: "hidden" }).activeDevice, "");
  const stale = renderUsagePanel(result, { device: "peer" });
  assert.match(stale.markup, /id="total-cost" aria-label="Unknown cost">—/);
  assert.match(stale.markup, /id="cost-chart"[^>]* hidden><\/svg>/);
});

test("model ranking combines exact IDs across tools and visible devices in the selected scope", () => {
  const codex = { id: "codex", name: "Codex", ...part(12, 0), modelTokens: { sample: 10, Small: 2 } };
  const peer = { ...local, id: "peer", kind: "peer", tools: [{ ...codex, ...part(15, 0), modelTokens: { sample: 17, small: -2 } }] };
  const result = {
    ...results,
    sources: [
      { ...local, tools: [tokens, codex] },
      peer,
      { ...peer, id: "hidden", hidden: true, tools: [{ ...codex, modelTokens: { sample: 12 } }] },
    ],
  };
  const { markup } = renderUsagePanel(result);
  assert.match(modelPanel(markup), /Tokens by model/);
  assert.deepEqual(rankedModels(markup), [["sample", "97"], ["small", "4"], ["Small", "2"]]);
  assert.match(modelPanel(markup), /id="model-coverage"[^>]* hidden/);
  assert.deepEqual(rankedModels(renderUsagePanel(result, { device: "peer" }).markup), [["sample", "17"], ["small", "-2"]]);
});

test("model ranking reports missing coverage without attributing legacy model names or tokens", () => {
  const older = { id: "codex", name: "Codex", ...part(35, 0), models: ["legacy-name"] };
  const tracked = { ...tokens, modelTokens: { sample: 70 } };
  const result = { ...results, sources: [{ ...local, tools: [tracked] }] };
  const partial = renderUsagePanel(result, { language: "zh-CN" }).markup;
  assert.match(modelPanel(partial), /模型 Token 用量/);
  assert.match(modelPanel(partial), /部分 Token 缺少模型明细。/);
  assert.deepEqual(rankedModels(partial), [["sample", "70"]]);

  const mixed = renderUsagePanel({ ...result, sources: [{ ...local, tools: [tokens, older] }] }).markup;
  assert.match(modelPanel(mixed), /Some tokens lack model details\./);
  assert.deepEqual(rankedModels(mixed), [["sample", "70"], ["small", "6"]]);

  const unavailable = renderUsagePanel({ ...result, sources: [{ ...local, tools: [older] }] }).markup;
  assert.match(modelPanel(unavailable), /No model token details available\./);
  assert.match(modelPanel(unavailable), /id="model-rank"[^>]* hidden/);
  assert.doesNotMatch(modelPanel(unavailable), /legacy-name/);
});

test("an empty usage panel keeps the next actions available without synthetic plotted data", () => {
  const { markup } = renderUsagePanel({ ...results, sources: [] });
  assert.match(markup, /id="no-sources" class="empty">/);
  assert.match(markup, /data-copy-command="abacat ledger sync"/);
  assert.match(markup, /data-copy-command="abacat peers setup"/);
  assert.match(markup, /id="daily-details"[^>]* hidden/);
  assert.match(modelPanel(markup), /id="model-comparison"[^>]* hidden/);
  assert.doesNotMatch(markup, /data-chart-index=/);
});
