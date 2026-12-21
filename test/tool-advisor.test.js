"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildRankings, buildRecommendations, evaluateImpacts } = require("../lib/tool-advisor.js");
const { readToolActions, setToolAction } = require("../dashboard/tools-store.js");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCallRow(overrides = {}) {
  return {
    sessionKey: "s1",
    source: "claude",
    deviceId: "local",
    day: "2026-12-15",
    kind: "mcp",
    server: "browseros-neo",
    name: "browseros-neo/run",
    calls: 1,
    errors: 0,
    retryStreaks: 0,
    retryCalls: 0,
    dupReads: 0,
    dupBytes: 0,
    resultBytes: 0,
    imageCount: 0,
    schemaLoads: 0,
    assocRequests: 1,
    assocInput: 1000,
    assocCacheRead: 40000,
    assocCacheWrite: 0,
    assocOutput: 500,
    sizes: { s: [], top5: [] },
    ...overrides,
  };
}

test("BrowserOS concentration generates P0 large-tool-output card and preserves overlapping slice semantics", () => {
  const sizes = [...Array(22).fill(500), 10000, 11000, 12000, 13000, 14000];
  const totalBytes = sizes.reduce((sum, n) => sum + n, 0);
  const top5 = [14000, 13000, 12000, 11000, 10000];
  const callRows = [
    makeCallRow({
      sessionKey: "s1",
      calls: 27,
      resultBytes: totalBytes,
      assocRequests: 27,
      sizes: { s: sizes, top5 },
    }),
    // Same single request also associated with Skill and Bash (Invariant A)
    makeCallRow({
      sessionKey: "s1",
      kind: "skill",
      server: null,
      name: "demo-skill",
      calls: 1,
      resultBytes: 2000,
      assocRequests: 1,
      sizes: { s: [2000], top5: [2000] },
    }),
  ];
  const rankings = buildRankings(callRows, []);
  assert.equal(rankings.mcpServers.length, 1);
  assert.ok(rankings.mcpServers[0].top5Share > 0.8);
  assert.equal(rankings.skills[0].name, "demo-skill");

  const recs = buildRecommendations({
    toolSessions: [],
    callRows,
    rankings,
    ledgerSessions: [{ id: "s1", requests: 27, totalTokens: 500000, outputTokens: 10000, costUSD: 1.5 }],
    taskMeta: new Map(),
    actions: new Map(),
  });
  assert.equal(recs.top.length, 1);
  assert.equal(recs.top[0].ruleId, "large-tool-output");
  assert.equal(recs.top[0].group, "mcp");
  assert.equal(recs.top[0].priority, "P0");
  assert.match(recs.top[0].observation.zh, /最大 5 次占 84\.5%/);
});

test("extract-skill fires for >=3 distinctive project workflows and ignores generic Read>Edit>Bash", () => {
  const mkSession = (key, sig) => ({
    key, source: "claude", deviceId: "local", firstAt: 1000, lastAt: 2000,
    turn1Input: 10000, maxInput: 20000, requests: 10, compactDrops: 0,
    cacheRebuilds: 0, cacheRebuildTokens: 0, modelSwitches: 0, preEditSearchTurns: 2,
    subagentCalls: 0, workflowSig: sig,
  });
  const genericSig = "1111111111111111|Bash>Edit>Read";
  const distinctSig = "2222222222222222|Bash>Edit>Read>mcp:firecrawl/scrape";
  const taskMeta = new Map([
    ["g1", { project: "p1", projectName: "abacat", category: 1 }],
    ["g2", { project: "p1", projectName: "abacat", category: 1 }],
    ["g3", { project: "p1", projectName: "abacat", category: 1 }],
    ["d1", { project: "p1", projectName: "abacat", category: 1 }],
    ["d2", { project: "p1", projectName: "abacat", category: 1 }],
    ["d3", { project: "p1", projectName: "abacat", category: 1 }],
  ]);
  const toolSessions = [
    mkSession("g1", genericSig), mkSession("g2", genericSig), mkSession("g3", genericSig),
    mkSession("d1", distinctSig), mkSession("d2", distinctSig), mkSession("d3", distinctSig),
  ];
  const rankings = buildRankings([], []);
  const recs = buildRecommendations({
    toolSessions,
    callRows: [],
    rankings,
    ledgerSessions: toolSessions.map((session) => ({ id: session.key, deviceId: "local", agentId: "claude" })),
    taskMeta,
    actions: new Map(),
  });
  const all = [...recs.top, ...recs.additional];
  assert.equal(all.filter((r) => r.ruleId === "extract-skill").length, 1);
  assert.equal(all[0].projectName, "abacat");
  assert.deepEqual(all[0].sessionKeys, ["d1", "d2", "d3"]);
  assert.deepEqual(all[0].cohort, { deviceId: "local", projectKey: "p1", agent: "claude", category: 1 });

  const suppressed = buildRecommendations({
    toolSessions,
    callRows: [],
    rankings,
    ledgerSessions: [],
    taskMeta,
    skillEvents: [{ name: "demo", source: "claude", count: 1, sessionKey: "d1" }],
    actions: new Map(),
  });
  assert.ok(![...suppressed.top, ...suppressed.additional].some((rec) => rec.ruleId === "extract-skill"));
});

test("duplicate reads, MCP retries, cache rebuild, and permanent dismiss rules work and ignore built-in dev-loop retries", () => {
  const now = Date.parse("2026-12-20T00:00:00.000Z");
  const recent = now - 3_600_000;
  const old = now - 14 * 86_400_000;
  const callRows = [
    makeCallRow({
      sessionKey: "s1",
      kind: "mcp", server: "browseros-neo", name: "browseros-neo/read",
      calls: 10, dupReads: 4, dupBytes: 20000,
      errors: 0, retryCalls: 0, resultBytes: 30000, sizes: { s: [3000, 3000], top5: [3000] },
    }),
    // Built-in Bash retries must NOT fire failure-retries (normal TDD loop)
    makeCallRow({
      sessionKey: "s1",
      kind: "builtin", server: null, name: "Bash", calls: 20, errors: 8, retryStreaks: 6, retryCalls: 7,
      resultBytes: 5000, sizes: { s: [500], top5: [500] },
    }),
    // MCP retries above threshold (errors >= 5, retryCalls >= 4, rate >= 15%) DO fire
    makeCallRow({
      sessionKey: "s1",
      kind: "mcp", server: "firecrawl", name: "firecrawl/scrape", calls: 20, errors: 6, retryStreaks: 4, retryCalls: 5,
      resultBytes: 5000, sizes: { s: [500], top5: [500] },
    }),
    // Old-only MCP issue (>7d ago when recent activity exists) must be skipped as stale
    makeCallRow({
      sessionKey: "s-old",
      kind: "mcp", server: "legacy-mcp", name: "legacy-mcp/dump", calls: 10,
      resultBytes: 120000, sizes: { s: [12000, 14000], top5: [14000, 12000] },
    }),
  ];
  const toolSessions = [
    { key: "s1", source: "claude", lastAt: recent, turn1Input: 42000, maxInput: 90000, requests: 20, compactDrops: 0,
      cacheRebuilds: 3, cacheRebuildTokens: 120000, modelSwitches: 1, preEditSearchTurns: 3, subagentCalls: 0, workflowSig: null },
    { key: "s-old", source: "claude", lastAt: old, turn1Input: 20000, maxInput: 30000, requests: 5, compactDrops: 0,
      cacheRebuilds: 0, cacheRebuildTokens: 0, modelSwitches: 0, preEditSearchTurns: 1, subagentCalls: 0, workflowSig: null },
  ];
  const rankings = buildRankings(callRows, []);
  const actions = new Map([
    ["failure-retries:firecrawl/scrape", { key: "failure-retries:firecrawl/scrape", ruleId: "failure-retries", status: "dismissed", markedAt: now - 1000 }],
  ]);
  const recs = buildRecommendations({ toolSessions, callRows, rankings, ledgerSessions: [], taskMeta: new Map(), actions, now });
  const active = [...recs.top, ...recs.additional];
  assert.equal(recs.dismissed.length, 1);
  assert.equal(recs.dismissed[0].ruleId, "failure-retries");
  assert.ok(!active.some((r) => r.targetName === "Bash"));
  assert.ok(!active.some((r) => r.targetName === "legacy-mcp/dump"));
  assert.ok(active.some((r) => r.ruleId === "duplicate-reads"));
  assert.ok(active.some((r) => r.ruleId === "cache-rebuild"));
  assert.equal(active[0].check, undefined);
});

test("tools-store persists actions and evaluateImpacts enforces Invariant D (mixed when retries rise)", () => {
  const dir = tempDir("abacat-tools-store-");
  try {
    const markedAt = Date.parse("2026-12-10T00:00:00.000Z");
    const day = 86_400_000;
    setToolAction(dir, {
      key: "large-tool-output:browseros-neo/run",
      ruleId: "large-tool-output",
      status: "optimized",
      targetName: "browseros-neo/run",
      agent: "claude",
    }, markedAt);
    const actions = readToolActions(dir);
    assert.equal(actions.size, 1);
    assert.equal(actions.values().next().value.scopeTracked, false);

    const ledgerSessions = [
      { id: "b1", deviceId: "local", agent: "claude", requests: 10, inputTokens: 100000, costUSD: 2.0, lastActive: markedAt - 2 * day },
      { id: "a1", deviceId: "local", agent: "claude", requests: 10, inputTokens: 70000, costUSD: 1.4, lastActive: markedAt + 1 * day },
      { id: "a2", deviceId: "local", agent: "claude", requests: 10, inputTokens: 65000, costUSD: 1.3, lastActive: markedAt + 2 * day },
    ];
    const toolSessionMap = new Map([
      ["b1", { firstAt: markedAt - 3 * day, lastAt: markedAt - 2 * day, turn1Input: 40000, cacheRebuilds: 0, cacheRebuildTokens: 0 }],
      ["a1", { firstAt: markedAt + 1 * day, lastAt: markedAt + 1 * day + 1000, turn1Input: 40000, cacheRebuilds: 0, cacheRebuildTokens: 0 }],
      ["a2", { firstAt: markedAt + 2 * day, lastAt: markedAt + 2 * day + 1000, turn1Input: 40000, cacheRebuilds: 0, cacheRebuildTokens: 0 }],
    ]);

    const taskMeta = new Map(ledgerSessions.map((session) => [session.id, { project: "p1", category: 1 }]));
    // Case 1: smaller P90 bytes AND retries stay 0 => "improved"
    const goodCalls = [
      makeCallRow({ sessionKey: "b1", calls: 10, retryCalls: 0, sizes: { s: [12000, 14000], top5: [14000] } }),
      makeCallRow({ sessionKey: "a1", calls: 10, retryCalls: 0, sizes: { s: [2000, 2200], top5: [2200] } }),
      makeCallRow({ sessionKey: "a2", calls: 10, retryCalls: 0, sizes: { s: [1800, 2100], top5: [2100] } }),
    ];
    const [good] = evaluateImpacts({ actions, ledgerSessions, toolSessionMap, callRows: goodCalls, taskMeta });
    assert.equal(good.verdict, "improved");

    // Case 2 (Invariant D): smaller P90 bytes BUT retries jump => MUST be "mixed"!
    const worseCalls = [
      makeCallRow({ sessionKey: "b1", calls: 10, retryCalls: 0, sizes: { s: [12000, 14000], top5: [14000] } }),
      makeCallRow({ sessionKey: "a1", calls: 10, retryCalls: 2, sizes: { s: [2000, 2200], top5: [2200] } }),
      makeCallRow({ sessionKey: "a2", calls: 10, retryCalls: 1, sizes: { s: [1800, 2100], top5: [2100] } }),
    ];
    const [mixed] = evaluateImpacts({ actions, ledgerSessions, toolSessionMap, callRows: worseCalls, taskMeta });
    assert.equal(mixed.verdict, "mixed");

    // Resetting removes the stored action.
    setToolAction(dir, { key: "large-tool-output:browseros-neo/run", ruleId: "large-tool-output", status: "active" }, markedAt + 3 * day);
    assert.equal(readToolActions(dir).size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P90 merges all size buckets by observed frequency independently of their order", () => {
  const large = Array.from({ length: 10 }, (_, index) => makeCallRow({
    sessionKey: `old-${index}`, calls: 64, resultBytes: 640000,
    sizes: { s: Array(64).fill(10000), top5: Array(5).fill(10000) },
  }));
  const tiny = makeCallRow({
    sessionKey: "new", calls: 6400, resultBytes: 64000,
    sizes: { s: [10], top5: [10], hist: [[10, 6400]] },
  });
  for (const callRows of [[...large, tiny], [tiny, ...large]]) {
    const rankings = buildRankings(callRows);
    assert.equal(rankings.mcpServers[0].p90Bytes, 10);
    assert.equal(rankings.mcpTools[0].p90Bytes, 10);
    const recs = buildRecommendations({
      toolSessions: [], callRows, rankings, ledgerSessions: [], taskMeta: new Map(), actions: new Map(),
    });
    assert.ok(![...recs.top, ...recs.additional].some((rec) => rec.ruleId === "large-tool-output"));
  }
});

test("Skill counts reconcile per session and keep unobserved associations distinct from measured zero", () => {
  const skillRow = (name, sessionKey, assocRequests = 0) => makeCallRow({
    name, sessionKey, kind: "skill", server: null, source: "codex", assocRequests,
    assocInput: 0, assocCacheRead: 0, assocCacheWrite: 0, assocOutput: 0,
  });
  const rows = [skillRow("mixed", "known", 1), skillRow("mixed", "legacy"), skillRow("unknown", "unmatched")];
  const events = [{ name: "mixed", source: "codex", sessionKey: "known", count: 1 }];
  const { skills: [mixed, unknown] } = buildRankings(rows, events);
  assert.equal(mixed.explicitCalls, 2);
  assert.equal(mixed.totalCalls, 2);
  assert.equal(mixed.assocTokens, 0);
  assert.equal(mixed.assocRequests, 1);
  assert.equal(unknown.totalCalls, 1);
  assert.equal(unknown.assocTokens, null);
  assert.equal(unknown.assocRequests, null);
});

test("MCP definitions alone produce a low-use recommendation with navigable evidence", () => {
  const callRows = [
    makeCallRow({ kind: "builtin", server: null, name: "ToolSearch", schemaLoads: 1 }),
    makeCallRow({ calls: 0, schemaLoads: 1 }),
    makeCallRow({ sessionKey: "orphaned", calls: 0, schemaLoads: 1 }),
  ];
  const rankings = buildRankings(callRows);
  const recs = buildRecommendations({
    toolSessions: [], callRows, rankings, ledgerSessions: [{ id: "s1", deviceId: "local", agentId: "claude" }],
    taskMeta: new Map([["s1", { project: "p1", category: 0 }]]), actions: new Map(),
  });
  assert.equal(rankings.mcpServers[0].calls, 0);
  assert.equal(rankings.mcpServers[0].schemaLoads, 2);
  assert.match(recs.top[0].actionKey, /^low-use-mcp:browseros-neo:[0-9a-f]{16}$/);
  assert.equal(recs.top[0].targetKind, "server");
  assert.deepEqual(recs.top[0].sessionKeys, ["s1"]);
  assert.equal(recs.top[0].cohort.category, 0);
});

test("navigation keeps all matching evidence and the same tool can be tracked independently per device or project", () => {
  const keys = Array.from({ length: 15 }, (_, i) => "session-" + i);
  function recommendation(deviceId, project, actions = new Map()) {
    const callRows = keys.map(sessionKey => makeCallRow({ sessionKey, deviceId, resultBytes: 10_000,
      sizes: { s: [10_000], top5: [10_000] } }));
    const rankings = buildRankings(callRows);
    assert.deepEqual(rankings.mcpServers[0].sessionKeys, keys);
    return buildRecommendations({ callRows, rankings, toolSessions: [], actions,
      ledgerSessions: keys.map(id => ({ id, deviceId, agentId: "claude" })),
      taskMeta: new Map(keys.map(key => [key, { project, category: 0 }])),
    }).top[0];
  }
  const first = recommendation("d1", "p1");
  assert.deepEqual(first.sessionKeys, keys);
  const actions = new Map([[first.actionKey, { key: first.actionKey, status: "optimized" }]]);
  assert.equal(recommendation("d1", "p1", actions), undefined);
  assert.notEqual(recommendation("d1", "p2", actions).actionKey, first.actionKey);
  assert.notEqual(recommendation("d2", "p1", actions).actionKey, first.actionKey);
});

test("old tool action storage migrates in place and new actions require a measurable mechanism in their cohort", () => {
  const { openPrivateStore } = require("../dashboard/private-store.js");
  const dir = tempDir("abacat-tools-cohort-");
  try {
    const db = openPrivateStore(dir, "tools.sqlite3");
    try {
      db.exec(`CREATE TABLE tool_actions (action_key TEXT PRIMARY KEY, rule_id TEXT NOT NULL, status TEXT NOT NULL,
        project_key TEXT, agent TEXT, target_name TEXT, marked_at INTEGER NOT NULL, snooze_until INTEGER, updated_at INTEGER NOT NULL);
        INSERT INTO tool_actions VALUES ('trim-startup:global', 'trim-startup', 'optimized', NULL, NULL, NULL, 1, NULL, 1)`);
    } finally {
      db.close();
    }
    assert.equal(readToolActions(dir).get("trim-startup:global").scopeTracked, false);
    setToolAction(dir, { key: "trim-startup:global", ruleId: "trim-startup", status: "active" });
    const markedAt = Date.parse("2026-12-10T00:00:00Z");
    const cohort = { deviceId: "local", projectKey: "p1", agent: "claude", category: 0 };
    const key = "large-tool-output:browseros-neo/run";
    const payload = { key, ruleId: "large-tool-output", targetName: "browseros-neo/run", targetKind: "mcp",
      status: "optimized", ...cohort, cohort };
    setToolAction(dir, payload, markedAt);
    const actions = readToolActions(dir);
    assert.deepEqual(actions.get(key).cohort, cohort);

    const ledgerSessions = [
      ["before", -1000, 100000, "local"], ["after-one", 1000, 2500, "local"], ["after-two", 2000, 2500, "local"],
      ["other-category", 3000, 2000, "local"], ["other-device", 4000, 1000, "remote"], ["missing-log", 5000, 500, "local"],
    ].map(([id, offset, inputTokens, deviceId]) => ({
      id, agentId: "claude", deviceId, lastActive: markedAt + offset, requests: 1, inputTokens,
    }));
    const taskMeta = new Map(ledgerSessions.map((session) => [session.id, {
      project: "p1", category: session.id === "other-category" ? 1 : 0,
    }]));
    const toolSessionMap = new Map(ledgerSessions.filter((session) => session.id !== "missing-log")
      .map((session) => [session.id, { firstAt: session.lastActive, lastAt: session.lastActive }]));
    const measured = (sessionKey, size, extra = {}) => makeCallRow({ sessionKey, sizes: { s: [size] }, ...extra });
    const callRows = [
      measured("before", 14000), measured("after-one", 1200, { kind: "builtin" }),
      measured("after-two", 1200, { name: "unrelated" }),
      measured("other-category", 1000), measured("other-device", 1000),
      measured("missing-log", 1000),
    ];
    const run = () => evaluateImpacts({ actions, ledgerSessions, toolSessionMap, callRows, taskMeta })[0];
    const missing = run();
    assert.equal(missing.verdict, "collecting");
    assert.equal(missing.after.tasks, 0);
    assert.equal(missing.mechanism.after, null);

    callRows.push(measured("after-one", 14000), measured("after-two", 14000));
    const unchanged = run();
    assert.equal(unchanged.verdict, "unchanged");
    assert.equal(unchanged.after.tasks, 2);
    assert.equal(unchanged.after.medianInputTokens, 2500);

    setToolAction(dir, { ...payload, cohort: null }, markedAt);
    const [unclassified] = evaluateImpacts({ actions: readToolActions(dir), ledgerSessions, toolSessionMap, callRows, taskMeta });
    assert.equal(unclassified.verdict, "collecting");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tools API allows guest rankings, protects diagnostics and writes, and reports missing logs", async (t) => {
  const { randomBytes } = require("node:crypto");
  const { once } = require("node:events");
  const { setPassword } = require("../dashboard/auth.js");
  const { createServer } = require("../dashboard/server.js");
  const { openLedger, put, revision } = require("../lib/ledger-store.js");
  const { toolsReport } = require("../dashboard/tools.js");

  const dir = tempDir("abacat-tools-api-");
  const prevHome = process.env.HOME;
  const prevLedger = process.env.AIUSAGE_LEDGER_DB;
  let server;
  t.after(async () => {
    if (server) {
      await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
      server.closeAllConnections?.();
    }
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevLedger === undefined) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = prevLedger;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const dataDir = path.join(dir, "ui");
  const ledgerFile = path.join(dir, "ledger.sqlite3");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  process.env.HOME = dir;
  process.env.AIUSAGE_LEDGER_DB = ledgerFile;

  const db = openLedger(true);
  const now = Date.now();
  try {
    put(db, "last_sync", String(now));
    const rev = revision(db, "seed", {}, "r1");
    // Ledger session WITHOUT any local transcript => Invariant B (missingLogSessions === 1)
    db.prepare(`INSERT INTO facts (source, key, since_rev, until_rev, payload) VALUES (?,?,?,?,?)`).run(
      "claude", "missing-fact-1", rev, null,
      JSON.stringify({
        source: "claude",
        time: now - 1000,
        session: "missing-log-session",
        model: "claude-sonnet-4",
        input: 500, read: 1000, write: 0, output: 100, total: 1600, requests: 1,
      }),
    );
  } finally {
    db.close();
  }

  const report = toolsReport(new URLSearchParams({ preset: "30d" }), { dataDir, now, incoming: [] });
  assert.equal(report.coverage.ledgerSessions, 1);
  assert.equal(report.coverage.missingLogSessions, 1);
  assert.equal(report.coverage.analyzedSessions, 0);

  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  server = createServer({ dataDir, allowAnonymous: true });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const toolsUrl = `${origin}/api/v1/tools?preset=30d`;
  const mobileToolsUrl = `${toolsUrl}&format=mobile`;

  // Bundle imports cleanly with bundled tasks-public helpers.
  const bundle = await (await fetch(`${origin}/desktop-tools.mjs`)).text();
  const mod = await import("data:text/javascript;base64," + Buffer.from(bundle).toString("base64"));
  assert.equal(typeof mod.createDesktopTools, "function");

  // Unauthenticated => 401
  for (const url of [toolsUrl, mobileToolsUrl]) assert.equal((await fetch(url)).status, 401);

  // Both desktop and mobile guests get only the compact rankings.
  const guestLogin = await fetch(`${origin}/api/v1/login/anonymous`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: "{}",
  });
  const guestCookie = (guestLogin.headers.getSetCookie?.() || [guestLogin.headers.get("set-cookie")])
    .map((v) => v.split(";")[0]).join("; ");
  const guestHeaders = { Cookie: guestCookie, Origin: origin, "Content-Type": "application/json" };
  for (const url of [toolsUrl, mobileToolsUrl]) {
    const result = await fetch(url, { headers: guestHeaders });
    assert.equal(result.status, 200);
    const guest = await result.json();
    assert.deepEqual(Object.keys(guest).sort(), ["coverage", "filters", "range", "rankings", "summary"]);
    assert.deepEqual(Object.keys(guest.filters).sort(), ["agents", "devices"]);
    assert.equal(guest.coverage.missingLogSessions, 1);
    for (const query of ["diagnose=1", "project=0123456789abcdef"]) {
      assert.equal((await fetch(`${url}&${query}`, { headers: guestHeaders })).status, 403);
    }
  }
  const denied = await fetch(`${origin}/api/v1/tools/actions`, {
    method: "PUT", headers: guestHeaders,
    body: JSON.stringify({ key: "cache-rebuild:global", ruleId: "cache-rebuild", status: "dismissed" }),
  });
  assert.equal(denied.status, 403);
  assert.equal(readToolActions(dataDir).size, 0);
  const guestHtml = await (await fetch(`${origin}/`, { headers: { Cookie: guestCookie } })).text();
  assert.ok(guestHtml.includes('href="#tools"'));
  assert.ok(guestHtml.includes('id="tools"'));

  // Admin => 200 GET, CSRF-protected PUT
  const adminLogin = await fetch(`${origin}/api/v1/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ password }),
  });
  const adminCookie = (adminLogin.headers.getSetCookie?.() || [adminLogin.headers.get("set-cookie")])
    .map((v) => v.split(";")[0]).join("; ");
  const adminHtml = await (await fetch(`${origin}/`, { headers: { Cookie: adminCookie } })).text();
  assert.ok(adminHtml.includes('href="#tools"'));
  assert.ok(adminHtml.includes('id="tools"'));

  const okGet = await fetch(toolsUrl, { headers: { Cookie: adminCookie } });
  assert.equal(okGet.status, 200);
  const payload = await okGet.json();
  assert.equal(payload.coverage.missingLogSessions, 1);
  assert.equal(payload.diagnosed, false);
  assert.equal(payload.recommendations, null);

  const okMobile = await fetch(mobileToolsUrl, { headers: { Cookie: adminCookie } });
  assert.equal(okMobile.status, 200);
  const { range: { lastSync, ...range }, coverage, summary, rankings, filters: { devices, agents } } = payload;
  assert.equal(lastSync, new Date(now).toISOString());
  assert.deepEqual(await okMobile.json(), { range, coverage, summary, rankings, filters: { devices, agents } });
  for (const invalid of ["format=", "format=desktop", "format=mobile&format=mobile",
    "format=mobile&diagnose=1", "format=mobile&project=0123456789abcdef"]) {
    assert.equal((await fetch(`${toolsUrl}&${invalid}`, { headers: { Cookie: adminCookie } })).status, 400, invalid);
  }

  const okDiag = await fetch(`${toolsUrl}&diagnose=1`, { headers: { Cookie: adminCookie } });
  assert.equal(okDiag.status, 200);
  const diagPayload = await okDiag.json();
  assert.equal(diagPayload.diagnosed, true);
  assert.ok(Array.isArray(diagPayload.recommendations.top));

  const csrfRejected = await fetch(`${origin}/api/v1/tools/actions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example", Cookie: adminCookie },
    body: JSON.stringify({ key: "cache-rebuild:global", ruleId: "cache-rebuild", status: "dismissed" }),
  });
  assert.equal(csrfRejected.status, 403);

  const okPut = await fetch(`${origin}/api/v1/tools/actions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin", Cookie: adminCookie },
    body: JSON.stringify({ key: "cache-rebuild:global", ruleId: "cache-rebuild", status: "dismissed" }),
  });
  assert.equal(okPut.status, 200);
});
