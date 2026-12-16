"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

function sessionRoot() {
  const listeners = new Map();
  const root = {
    classList: { add() {}, toggle() {} },
    ownerDocument: { activeElement: null },
    innerHTML: "",
    contains: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: name => listeners.delete(name),
    replaceChildren() { root.innerHTML = ""; },
    click(dataset) { return listeners.get("click")({ target: { closest: () => ({ dataset }) } }); },
    change(control, value, checked) {
      const type = control === "sort" ? "radio" : "select-one";
      return listeners.get("change")({ target: { dataset: { sessionControl: control }, value, type, checked } });
    },
  };
  return root;
}

function listSummary(root) {
  return root.innerHTML.match(/<p class="session-list-summary"[^>]*>(.*?)<\/p>/)?.[1] ?? "";
}

function sessionMetric(root, kind) {
  return root.innerHTML.match(new RegExp(`data-session-metric="${kind}"[^>]*>([\\s\\S]*?)</section>`))?.[1] ?? "";
}

test("cache summary uses all billed input categories without depending on price coverage", async () => {
  const { renderCacheSummary } = await import("../dashboard/public/session-format.mjs");
  const cache = { input: 15, read: 80, write: 5, savedUSD: -0.02, partial: false };
  const options = { locale: "en", open: true, id: 'cache"<test>' };
  const full = renderCacheSummary(cache, options);
  assert.match(full, /id="cache&quot;&lt;test&gt;" open/);
  assert.match(full, /Hit rate <strong>80%/);
  assert.match(full, /Cache reads\s+<strong>80 Token/);
  assert.match(full, /Total input<\/dt><dd>100 Token/);
  assert.match(full, /Cache misses<\/dt><dd>20 Token/);
  assert.doesNotMatch(full, /Cache writes|Uncached input|savings|cost without caching/i);
  assert.equal(renderCacheSummary({ ...cache, savedUSD: null, partial: true }, options), full);
  assert.match(renderCacheSummary({ ...cache, read: 4_724_001_543 }, options),
    /Cache reads\s+<strong title="4,724,001,543 Token">4\.72B Token<\/strong>/);
  assert.match(renderCacheSummary(undefined, { locale: "en", showUnavailable: true }), /No cache data available/);
});

test("new cache entries and ordinary input count once as misses in the summary and pie", async () => {
  const { createSessionView } = await import("../dashboard/public/session-view.mjs");
  const root = sessionRoot();
  const session = {
    id: "writes", totalTokens: 10_200, inputTokens: 10_000, outputTokens: 200,
    cache: { read: 9_833, write: 166, input: 1 },
  };
  const view = createSessionView(root, {
    mode: "mobile", fetcher: path => path.includes("&id=") ? { session } : { sessions: [session] },
  });
  await view.load({ from: "2026-12-14", to: "2026-12-15" });
  await root.click({ sessionId: session.id });
  assert.match(root.innerHTML, /命中率 <strong>98\.33%/);
  assert.match(root.innerHTML, /未命中输入<\/dt><dd>167 Token/);
  assert.doesNotMatch(root.innerHTML, /缓存写入|未缓存输入|tokens-write/);
  const tokens = sessionMetric(root, "tokens");
  assert.match(tokens, /未命中输入 · 167 Token · 1\.64%/);
  assert.match(tokens, /缓存读取 · 9,833 Token · 96\.4%/);
  assert.match(tokens, /输出 · 200 Token · 1\.96%/);
  view.destroy();
});

test("mobile session detail retains the list filters and drops a stale selection", async () => {
  const { createSessionView } = await import("../dashboard/public/session-view.mjs");
  const root = sessionRoot();
  const pending = new Map();
  const requests = [];
  const state = [];
  const list = [{ id: "first", model: "Older", models: ["Older", "<Newer>"], lastActive: 1 }, {
    id: "second &", model: "<Newer>", lastActive: 2, totalTokens: 4, deviceName: 'Mac "studio"',
  }, { id: "excluded", model: "Other", lastActive: 3 }];
  const filters = {
    from: "2026-12-14", to: "2026-12-15", rolling: true,
    device: "device / A", model: "<Newer>", label: "<Newer>",
  };
  const view = createSessionView(root, {
    mode: "mobile", locale: () => "en", timezone: () => "UTC",
    onDetailChange: opened => state.push(opened),
    fetcher: (path, { signal }) => {
      const url = new URL(path, "http://localhost");
      requests.push({ signal, url });
      const id = url.searchParams.get("id");
      return id ? new Promise(resolve => pending.set(id, resolve)) : { sessions: list, partial: true };
    },
  });

  await view.load(filters);
  const totals = listSummary(root);
  assert.match(totals, /2 sessions/);
  assert.match(totals, /Est\. cost <strong>—<\/strong>/);
  assert.match(totals, /Hit rate <strong>—<\/strong>/);
  assert.match(root.innerHTML, /Some devices or sources lack session data/);
  assert.ok(root.innerHTML.indexOf("data-session-id=\"second &amp;") < root.innerHTML.indexOf('data-session-id="first"'));
  assert.doesNotMatch(root.innerHTML, /<Newer>/);
  assert.doesNotMatch(root.innerHTML, /data-session-id="excluded"|<small>Older/);

  const first = root.click({ sessionId: "first" });
  const second = root.click({ sessionId: "second &" });
  assert.deepEqual(state, [true]);
  assert.equal(requests[0].url.pathname, "/usage/sessions");
  assert.equal(requests[0].url.searchParams.has("model"), false);
  assert.equal(requests[1].signal.aborted, true);
  assert.deepEqual(Object.fromEntries(requests[2].url.searchParams), {
    from: filters.from, to: filters.to, device: filters.device, model: filters.model,
    rolling: "1", id: "second &", cache: "counts",
  });
  pending.get("second &")({ session: {
    ...list[1], inputTokens: 3, outputTokens: 1, reasoningTokens: 1,
    cache: { input: 1, write: 0, read: 2, savedUSD: null, partial: true },
    phases: { reasoning: 20, reply: 15 },
    timeline: [["reasoning", 20], ["reply", 15]],
    context: { used: 10, limit: 100, parts: { tool: 2, history: 8 } },
  } });
  await second;
  pending.get("first")({ session: { ...list[0] } });
  await first;
  assert.equal(listSummary(root), totals);
  assert.match(root.innerHTML, /<h2 class="session-title">&lt;Newer&gt;<\/h2>/);
  assert.match(root.innerHTML, /Metered breakdown/);
  assert.match(root.innerHTML, /Reasoning tokens in output · 1/);
  assert.doesNotMatch(root.innerHTML, /role="tablist"/);
  assert.match(root.innerHTML, /aria-label="Execution timeline/);
  for (const [kind, count] of [["tokens", 3], ["timing", 2], ["context", 2]]) {
    const metric = sessionMetric(root, kind);
    const chart = metric.match(/<svg class="session-pie"[^>]*>([\s\S]*?)<\/svg>/);
    assert.ok(chart, `${kind} has a pie`);
    assert.equal((chart[1].match(/<path\b[^>]*data-slice=/g) ?? []).length, count);
    assert.doesNotMatch(chart[1], /<text\b/);
    assert.match(metric, /<\/svg>[\s\S]*class="session-pie-tip" role="tooltip" hidden>[\s\S]*class="session-parts"/);
  }
  assert.match(sessionMetric(root, "tokens"), /aria-label="Cache reads · 2 tokens · 50%"/);
  const context = sessionMetric(root, "context");
  assert.doesNotMatch(context, /<meter\b/);
  assert.match(context, /10 \/ 100 Token/);
  assert.match(context, /aria-label="Used · 10 tokens · 10%"/);
  assert.match(context, /aria-label="Remaining · 90 tokens · 90%"/);
  assert.match(root.innerHTML, /Message history/);
  assert.ok(root.innerHTML.indexOf("Token breakdown</h3>") < root.innerHTML.indexOf("Recorded time</h3>"));
  assert.ok(root.innerHTML.indexOf("Recorded time</h3>") < root.innerHTML.indexOf("Context usage</h3>"));
  view.close();
  assert.deepEqual(state, [true, false]);
  assert.doesNotMatch(root.innerHTML, /data-session-detail=/);
  assert.match(root.innerHTML, /data-session-id="second &amp;"/);
  view.destroy();
  assert.equal(root.innerHTML, "");
});

test("session sort and facet changes reuse the scoped rows and carry selections into a new scope", async () => {
  const { createSessionView } = await import("../dashboard/public/session-view.mjs");
  const root = sessionRoot();
  const calls = [];
  const rows = [
    { id: "recent", agentId: "two", agentName: "Agent 2", model: "Model 1",
      lastActive: Date.parse("2026-12-15T00:20:00Z"), costUSD: null, totalTokens: 200, durationMs: 72_000,
      inputTokens: 10, cache: { input: 3, read: 6, write: 1 } },
    { id: "expensive", agentId: "ten", agentName: "Agent 10", model: "Model 10",
      lastActive: Date.parse("2026-12-14T12:50:00Z"), costUSD: 4, costPartial: true, totalTokens: 50,
      inputTokens: 50, cache: { input: 10, read: 40, write: 0 } },
    { id: "early", agentId: "two", agentName: "Agent 2", model: "Model 2",
      lastActive: Date.parse("2026-12-14T00:30:00Z"), costUSD: 1, totalTokens: 300_000,
      inputTokens: 100, cache: { input: 80, read: 10, write: 10 } },
  ];
  const view = createSessionView(root, {
    locale: () => "en", timezone: () => "America/Los_Angeles",
    fetcher: path => { calls.push(path); return { sessions: rows }; },
  });
  const renderedIds = () => Array.from(root.innerHTML.matchAll(/data-session-id="([^"]+)"/g), match => match[1]);
  const sortInputs = () => Array.from(root.innerHTML.matchAll(/<input\b[^>]*data-session-control="sort"[^>]*>/g),
    ([input]) => input);
  const checkedSort = () => sortInputs().filter(input => /\schecked\b/.test(input))
    .map(input => input.match(/\bvalue="([^"]+)"/)[1]);
  const scope = { from: "2026-12-13", to: "2026-12-15" };
  await view.load(scope, { selectFirst: false });
  const totals = listSummary(root);
  assert.match(totals, /3 sessions/);
  assert.match(totals, /Token <strong title="300,250">300K<\/strong>/);
  assert.match(totals, /Est\. cost <strong title="Some session costs are unavailable">\$5\.00\*<\/strong>/);
  assert.match(totals, /Cache reads <strong title="56">56<\/strong>/);
  assert.match(totals, /Hit rate <strong>35%<\/strong>/);
  assert.deepEqual(renderedIds(), ["recent", "expensive", "early"]);
  assert.equal((root.innerHTML.match(/class="session-day"/g) ?? []).length, 2);
  assert.match(root.innerHTML, /16:20.*Agent 2/);
  assert.match(root.innerHTML, /Hit rate 60%/);
  assert.match(root.innerHTML, /1 min 12 s/);
  assert.ok(root.innerHTML.indexOf('value="two"') < root.innerHTML.indexOf('value="ten"'));
  assert.ok(sortInputs().every(input => /\btype="radio"/.test(input)));
  assert.deepEqual(sortInputs().map(input => input.match(/\bvalue="([^"]+)"/)[1]), ["latest", "cost", "tokens"]);
  assert.deepEqual(checkedSort(), ["latest"]);

  await root.change("sort", "cost", true);
  assert.deepEqual(checkedSort(), ["cost"]);
  assert.deepEqual(renderedIds(), ["expensive", "early", "recent"]);
  assert.equal(listSummary(root), totals);
  assert.doesNotMatch(root.innerHTML, /class="session-day"/);
  assert.match(root.innerHTML, /Dec 14/);
  await root.change("sort", "tokens", true);
  assert.deepEqual(checkedSort(), ["tokens"]);
  assert.equal(listSummary(root), totals);
  assert.deepEqual(renderedIds(), ["early", "recent", "expensive"]);
  await root.change("agent", "two");
  await root.change("model", "Model 2");
  assert.deepEqual(renderedIds(), ["early"]);
  assert.match(listSummary(root), /1 session<\/strong>/);
  assert.match(listSummary(root), /Est\. cost <strong>\$1\.00<\/strong>/);
  assert.match(listSummary(root), /Hit rate <strong>10%<\/strong>/);
  assert.equal(calls.length, 1);
  await view.load({ ...scope, device: "new" }, { selectFirst: false });
  assert.deepEqual(renderedIds(), ["early"]);
  assert.deepEqual(checkedSort(), ["tokens"]);
  assert.equal(calls.length, 2);
  await root.change("agent", "");
  await root.change("model", "");
  assert.deepEqual(renderedIds(), ["early", "recent", "expensive"]);
  await view.load({ ...scope, device: "new", agent: "ten" }, { selectFirst: false, resetFilters: true });
  assert.deepEqual(renderedIds(), ["expensive"]);
  assert.equal(calls.length, 2);
});

test("session detail omits breakdowns that have no data and allows clearing an unavailable prefilter", async () => {
  const { createSessionView } = await import("../dashboard/public/session-view.mjs");
  const root = sessionRoot();
  const row = { id: "one", model: "Known model", lastActive: 123, body: "PRIVATE TRANSCRIPT" };
  let cleared = 0;
  const view = createSessionView(root, {
    locale: () => "zh-CN", mode: "mobile", onClearFilter: () => cleared++,
    fetcher: path => path.includes("id=") ? { session: row } : { sessions: [row] },
  });
  await view.load({ from: "2026-12-15", to: "2026-12-15", model: "missing", label: "旧模型" });
  assert.match(root.innerHTML, /value="missing" selected>旧模型/);
  assert.match(root.innerHTML, /没有匹配的会话/);
  assert.match(listSummary(root), /合计 <strong>0 个会话<\/strong>/);
  assert.doesNotMatch(listSummary(root), /Token|费用估算|命中率/);
  await root.change("model", "");
  assert.equal(cleared, 1);
  await root.click({ sessionId: "one" });
  assert.match(root.innerHTML, /<h2 class="session-title">Known model<\/h2>/);
  assert.doesNotMatch(root.innerHTML, /<h3>Token 构成|<h3>已记录耗时|<h3>上下文占用|PRIVATE TRANSCRIPT/);
});

test("session context without a limit charts only known contents", async () => {
  const { createSessionView } = await import("../dashboard/public/session-view.mjs");
  const root = sessionRoot();
  const rows = [
    { id: "used", context: { used: 12 } },
    { id: "parts", context: { used: 12, parts: { history: 6, tool: 2 } } },
  ];
  const view = createSessionView(root, {
    mode: "mobile", locale: () => "en",
    fetcher: path => {
      const id = new URL(path, "http://localhost").searchParams.get("id");
      return id ? { session: rows.find(row => row.id === id) } : { sessions: rows };
    },
  });
  await view.load({ from: "2026-12-15", to: "2026-12-15" });
  await root.click({ sessionId: "used" });
  const used = sessionMetric(root, "context");
  assert.match(used, /12 Token/);
  assert.match(used, /Window limit unavailable/);
  assert.doesNotMatch(used, /session-pie|Remaining|%/);
  await root.click({ sessionId: "parts" });
  const parts = sessionMetric(root, "context");
  assert.match(parts, /Context breakdown \(estimated\)/);
  assert.match(parts, /Window limit unavailable/);
  assert.match(parts, /data-slice="context-history"/);
  assert.match(parts, /aria-label="Message history · 6 tokens · 75%"/);
  assert.match(parts, /aria-label="Tool results · 2 tokens · 25%"/);
});

test("context window endpoints use a whole circle and never invent negative capacity", async () => {
  const { createSessionView } = await import("../dashboard/public/session-view.mjs");
  const root = sessionRoot();
  const rows = [0, 100, 105].map(used => ({ id: String(used), context: { used, limit: 100 } }));
  const view = createSessionView(root, {
    mode: "mobile", locale: () => "en",
    fetcher: path => {
      const id = new URL(path, "http://localhost").searchParams.get("id");
      return id ? { session: rows.find(row => row.id === id) } : { sessions: rows };
    },
  });
  await view.load({ from: "2026-12-15", to: "2026-12-15" });
  for (const [sessionId, label] of [["0", "Remaining"], ["100", "Used"]]) {
    await root.click({ sessionId });
    const html = sessionMetric(root, "context");
    assert.equal((html.match(/<circle /g) ?? []).length, 1);
    assert.ok(html.includes(label + " · 100 tokens · 100%"));
  }
  await root.click({ sessionId: "105" });
  const over = sessionMetric(root, "context");
  assert.match(over, /105 \/ 100 Token · 105%/);
  assert.doesNotMatch(over, /session-pie|Remaining/);
});

test("mobile totals preserve known cache savings while marking missing device or hour coverage", async () => {
  const { mobileUsage } = await import("../dashboard/public/mobile-usage.mjs");
  const today = "2026-12-15";
  const cache = { input: 10, read: 90, write: 0, savedUSD: 0.04, partial: false };
  const hours = Array.from({ length: 24 }, (_, i) => i === 23
    ? { totalTokens: 110, costUSD: 0.02, costPartial: false, cache, tools: [] }
    : { totalTokens: 0, costUSD: 0, costPartial: false, tools: [] });
  const current = { id: "ready", name: "Ready", daily: [], hourly: hours };
  const legacy = { id: "legacy", name: "Legacy", daily: [],
    hourly: [...hours.slice(0, 23), { totalTokens: 20, costUSD: 0.01, costPartial: false, tools: [] }] };
  const report = { today, timezone: "UTC", sources: [current, legacy] };
  assert.deepEqual(mobileUsage(report, "24h", "ready").total.cache, cache);
  assert.deepEqual(mobileUsage(report, "24h").total.cache, { ...cache, partial: true });

  current.hourly = hours.slice(1);
  assert.deepEqual(mobileUsage(report, "24h", "ready").total.cache, { ...cache, partial: true });

  current.daily = [{ date: "2026-12-14", totalTokens: 110, costUSD: 0.02, cache, tools: [] }];
  current.lastSync = "2026-12-14T23:59:00Z";
  assert.deepEqual(mobileUsage(report, 7, "ready").total.cache, { ...cache, partial: true });
});
