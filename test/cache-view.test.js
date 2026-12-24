"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const scope = { from: "2026-12-09", to: "2026-12-15", device: "Local Mac & laptop" };

function report(model, agent, read, { input = 0, write = 0, savedUSD = 0, partial = false } = {}) {
  return { model, agent, agentName: agent.toUpperCase(), cache: { read, input, write, savedUSD, partial } };
}

async function fixture(options) {
  const { createCacheView } = await import("../dashboard/public/cache-view.mjs");
  const listeners = new Map();
  const classes = new Set();
  const root = {
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
    },
    ownerDocument: { activeElement: null },
    contains: node => node?.root === root,
    addEventListener: (event, listener) => listeners.set(event, listener),
    removeEventListener: event => listeners.delete(event),
    replaceChildren() { this.innerHTML = ""; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    innerHTML: "",
  };
  const opened = [];
  const view = createCacheView(root, { locale: () => "en", onSessions: filters => opened.push(filters), ...options });
  return {
    root, view, opened, classes, listeners,
    html: () => root.innerHTML,
    click(action, { key, row } = {}) {
      const target = { root, dataset: { cacheAction: action, cacheKey: key, cacheRow: row }, closest() { return this; } };
      return listeners.get("click")({ target });
    },
  };
}

function arcs(markup) {
  return (markup.match(/class="cache-view-slice"/g) ?? []).length;
}

function names(markup) {
  return [...markup.matchAll(/class="cache-view-name" title="([^"]*)"/g)].map(match => match[1]);
}

test("short cache lists show every model and agent, regardless of share", async () => {
  for (const mode of ["desktop", "mobile"]) {
    for (const reads of [[979, 21], [996, 1, 1, 1, 1]]) {
      const rows = reads.map((read, i) => report(`Model ${i}`, `agent ${i}`, read));
      const ui = await fixture({ mode, fetcher: async () => ({ rows }) });
      await ui.view.load(scope);
      for (const key of ["model", "agent"]) {
        ui.click("dimension", { key });
        assert.deepEqual(names(ui.html()), rows.map(row => key === "model" ? row.model : row.agentName));
        assert.equal(arcs(ui.html()), rows.length);
        assert.doesNotMatch(ui.html(), /data-cache-action="expand|Other ·|cache-view-footer/);
      }
    }
  }
});

test("read leaders and chart membership are stable across sorting and disclose the long tail", async () => {
  const known = [
    report("A", "one", 500, { input: 500 }),
    report("B", "one", 200),
    report("C", "one", 100, { input: 200 }),
    report("D", "two", 90),
    report("E", "two", 85),
    report("F", "two", 75),
    report("G", "one", 4),
  ];
  const ui = await fixture({ fetcher: async () => ({ rows: known, partial: false }) });
  await ui.view.load(scope);
  assert.deepEqual(names(ui.html()), ["A", "B", "C", "D", "Other · 3 items"]);
  assert.equal(arcs(ui.html()), 5);
  assert.match(ui.html(), /aria-hidden="true">1\.05K<\/strong>\s*<span class="visually-hidden">1,054 Token/);
  assert.match(ui.html(), />\s*Show all 7 items/);
  assert.doesNotMatch(ui.html(), /data-cache-action="sessions"|View all sessions/);
  assert.match(ui.html(), /aria-label="A · 500 Token · 47\.4%"/);
  assert.match(ui.html(), /aria-label="Other · 3 items · 164 Token · 15\.6%"/);

  ui.click("sort", { key: "hit" });
  assert.deepEqual(names(ui.html()), ["B", "D", "A", "C", "Other · 3 items"]);
  ui.click("sort", { key: "hit" });
  assert.deepEqual(names(ui.html()), ["C", "A", "B", "D", "Other · 3 items"]);
  ui.click("sort", { key: "read" });
  ui.click("expand-other");
  assert.deepEqual(names(ui.html()), ["A", "B", "C", "D", "E", "F", "G"]);
  assert.equal(arcs(ui.html()), 5);
  assert.match(ui.html(), /aria-label="Other · 3 items · 164 Token · 15\.6%"/);
  assert.match(ui.html(), /data-cache-part="group:F"/);
  assert.match(ui.html(), /data-cache-part="group:G"/);
  assert.match(ui.html(), />\s*Show fewer/);
  assert.doesNotMatch(ui.html(), /data-cache-action="sessions"/);
  ui.click("expand");
  assert.deepEqual(names(ui.html()), ["A", "B", "C", "D", "Other · 3 items"]);
});

test("a long list fills all five rows even when all shares are below five percent", async () => {
  const groups = Array.from({ length: 21 }, (_, index) => report(`Model ${index + 1}`, "one", 10));
  const ui = await fixture({ fetcher: async () => ({ rows: groups }) });
  await ui.view.load(scope);
  assert.deepEqual(names(ui.html()), ["Model 1", "Model 2", "Model 3", "Model 4", "Other · 17 items"]);
  assert.equal(arcs(ui.html()), 5);
  ui.click("expand-other");
  assert.deepEqual(names(ui.html()).slice(0, 3), ["Model 1", "Model 2", "Model 3"]);
  assert.equal(names(ui.html()).length, 21);
});

test("model and Agent drilldowns open only the scoped related sessions", async () => {
  const entries = [report("Shared", "one", 40), report("Shared", "two", 30), report("Solo", "one", 100)];
  const requests = [];
  const ui = await fixture({ fetcher: async (...args) => {
    requests.push(args);
    return { rows: entries };
  } });
  await ui.view.load({ ...scope, rolling: true });
  const [url, options] = requests[0];
  assert.equal(url, "/usage/cache?from=2026-12-09&to=2026-12-15&device=Local+Mac+%26+laptop&rolling=1&cache=counts");
  assert.equal(options.signal.aborted, false);
  assert.doesNotMatch(ui.html(), /cache-view-footer|data-cache-action="sessions"/);
  ui.click("sessions");
  assert.deepEqual(ui.opened, []);
  ui.click("open", { row: 1 });
  assert.deepEqual(names(ui.html()), ["ONE", "TWO"]);
  assert.match(ui.html(), /data-cache-action="sessions"[^>]*>\s*View related sessions/);
  ui.click("sessions");
  ui.click("open", { row: 1 });
  ui.click("clear");
  assert.deepEqual(names(ui.html()), ["Solo", "Shared"]);
  ui.click("dimension", { key: "agent" });
  ui.click("open", { row: 0 });
  assert.deepEqual(names(ui.html()), ["Solo", "Shared"]);
  ui.click("open", { row: 0 });
  ui.click("sessions");
  assert.deepEqual(ui.opened, [{ model: "Shared" }, { model: "Shared", agent: "two" },
    { agent: "one", model: "Solo" }, { agent: "one" }]);
  await ui.view.load({ ...scope, rolling: true });
  assert.equal(requests.length, 1);
});

test("mobile rankings ignore legacy savings and distinguish missing counts and signed corrections", async () => {
  let language = "en";
  const rows = [
    report('<img src=x onerror="alert(1)">', "one", 95, { write: 100, savedUSD: -3 }),
    report("Correction", "one", -5, { savedUSD: null }),
    report(null, "two", 10, { input: 30, savedUSD: 2, partial: true }),
    report("<synthetic>", "two", 5, { input: 5, savedUSD: null }),
    report("unknown", "two", 10, { input: 15, savedUSD: null }),
    report("Idle model", "three", 0, { savedUSD: 9 }),
  ];
  const ui = await fixture({ locale: () => language, mode: "mobile", fetcher: async () => ({ rows, partial: true }) });
  await ui.view.load(scope);
  const markup = ui.html();
  assert(ui.classes.has("cache-view-mobile"));
  assert.deepEqual(names(markup), ["&lt;img src=x onerror=&quot;alert(1)&quot;&gt;", "Unknown model", "Correction"]);
  assert.doesNotMatch(markup, /<img|style=|Idle model|NaN|Infinity/);
  assert.match(markup, /Some cache counts are missing/);
  assert.deepEqual([...markup.matchAll(/data-cache-action="sort" data-cache-key="([^"]+)"/g)].map(match => match[1]),
    ["read", "hit"]);
  assert.doesNotMatch(markup, /Cache writes|savings|savedUSD|\$/i);
  assert.match(markup, /Hit rate<\/dt><dd>43\.4%/);
  assert.doesNotMatch(markup, /data-cache-part=|role="tooltip"/);
  assert.match(markup, /Negative read adjustments/);
  assert.match(markup, /class="visually-hidden">115 Token/);
  assert.equal(arcs(markup), 0);
  ui.click("open", { row: 1 });
  assert.deepEqual(ui.opened, []);
  ui.click("sort", { key: "hit" });
  ui.click("sort", { key: "hit" });
  assert.equal(names(ui.html())[0], "Unknown model");
  language = "zh-CN";
  await ui.view.load(scope);
  assert.match(ui.html(), /缓存分析/);
  assert.match(ui.html(), /未知模型/);
  assert.doesNotMatch(ui.html(), /缓存写入|净省|价格/);
});

test("absent counts differ from a report with no usage", async () => {
  for (const partial of [false, true]) {
    const ui = await fixture({ fetcher: async () => ({ rows: [report("Idle", "one", 0)], partial }) });
    await ui.view.load(scope);
    assert.deepEqual(names(ui.html()), []);
    assert.equal(arcs(ui.html()), 0);
    assert.match(ui.html(), partial ? /No cache data has been reported/ : /No cache usage/);
    assert.doesNotMatch(ui.html(), /Some cache counts are missing|cache-view-footer|data-cache-action="sessions"/);
  }
});

test("new scopes replace in-flight requests, retries recover, and destruction cancels refresh", async () => {
  const requests = [];
  const ui = await fixture({ fetcher: (path, { signal }) => new Promise((resolve, reject) => {
    requests.push({ path, signal, resolve, reject });
  }) });
  const first = ui.view.load(scope);
  assert.match(ui.html(), /Loading cache data/);
  const second = ui.view.load({ ...scope, device: "" });
  assert.equal(requests[0].signal.aborted, true);
  requests[1].reject(new Error("Unavailable"));
  await second;
  assert.match(ui.html(), /Couldn’t load cache data/);
  const retry = ui.click("retry");
  requests[2].resolve({ rows: [report("Current", "one", 5)] });
  await retry;
  requests[0].resolve({ rows: [report("Stale", "one", 400)] });
  await first;
  assert.deepEqual(names(ui.html()), ["Current"]);
  const refresh = ui.view.load({ ...scope, device: "" }, { refresh: true });
  assert.deepEqual(names(ui.html()), ["Current"]);
  ui.view.destroy();
  assert.equal(requests[3].signal.aborted, true);
  requests[3].resolve({ rows: [report("Late", "one", 400)] });
  await refresh;
  assert.equal(ui.html(), "");
  assert.equal(ui.listeners.size, 0);
});
