"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openLedger, put, revision } = require("../lib/ledger-store.js");
const { initToolSchema } = require("../lib/tool-history.js");
const { initSkillsSchema } = require("../lib/skills-ledger.js");
const { storePeerTools } = require("../lib/peer-tools.js");
const { schema: initTaskSchema } = require("../lib/task-history.js");
const { setToolAction } = require("../dashboard/tools-store.js");
const { localDay } = require("../dashboard/data.js");
const { toolsReport } = require("../dashboard/tools.js");

const now = Date.parse("2026-12-20T12:00:00");
const day = 86_400_000;
const remote = "e63715cc-c861-4635-b0f6-261aca75a86a";
const peerDevice = "8fc85c6c-a9dd-4f52-bfe7-966dabf35ffd";

function addPeerWithTools(db) {
  const peer = "fixture@host";
  const sessions = [], calls = [], skills = [], rows = [];
  for (const age of [0, 30]) {
    const time = now - age * day;
    const date = localDay(new Date(time));
    const key = (age === 0 ? "b" : "c").repeat(32);
    rows.push({ date, source: "codex", totalTokens: 300, requests: 1,
      sessionUsage: [{ key, model: null, lastActive: time, totalTokens: 300,
        outputTokens: 50, requests: 1, costUSD: null, costPartial: true,
        cache: { input: 250, read: 0, write: 0, savedUSD: null, partial: false } }] });
    sessions.push(["codex", key, time, time, 250, 250, 1, 0, 0, 0, 0, 0, 0, null]);
    calls.push(["codex", key, date, 0, "exec_command", 2, 1, 0, 0, 0, 0, 600, 0, 0, 1, 250, 0, 0, 50,
      [[300, 2]], [300, 300]]);
    skills.push(["codex", key, date, 1, "peer-skill", 1]);
  }
  const report = { ledger_id: peerDevice, revision: 1, lastSync: new Date(now).toISOString(), rows };
  db.exec(`CREATE TABLE peer_reports (peer TEXT PRIMARY KEY, last_sync INTEGER NOT NULL,
    received_at INTEGER NOT NULL, report TEXT NOT NULL)`);
  db.prepare("INSERT INTO peer_reports VALUES (?,?,?,?)").run(peer, now, now, JSON.stringify(report));
  storePeerTools(db, peer, report, [1, localDay(new Date(now)), sessions, calls, skills]);
}

function fixture(t, { peerTools = false, ages = [0, 10, 89, 90], guest = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-tools-report-"));
  const prior = { HOME: process.env.HOME, AIUSAGE_LEDGER_DB: process.env.AIUSAGE_LEDGER_DB };
  process.env.HOME = dir;
  process.env.AIUSAGE_LEDGER_DB = path.join(dir, "ledger.sqlite3");
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const db = openLedger(true);
  const local = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  try {
    initToolSchema(db);
    initSkillsSchema(db);
    initTaskSchema(db);
    put(db, "last_sync", String(now));
    const rev = revision(db, "seed", {}, "v1");
    for (const age of ages) {
      const session = "local-" + age;
      const time = now - age * day;
      db.prepare("INSERT INTO facts VALUES (?,?,?,NULL,?)").run("claude", session, rev, JSON.stringify({
        source: "claude", time, session, model: "claude-sonnet-4",
        input: 1000, read: 0, write: 0, output: 100, total: 1100, requests: 1,
      }));
      db.prepare("INSERT INTO tool_sessions VALUES(?, 'claude', ?, ?, ?, 1000,1000,1,0,0,0,0,0,0,NULL)")
        .run(session, session, time, time);
      db.prepare(`INSERT INTO tool_calls VALUES(?, 'claude', ?, ?, 'mcp', 'demo', 'demo/read',
        3,0,0,0,0,0,30000,0,0,1,1000,0,0,100,?)`)
        .run(session, session, localDay(new Date(time)), JSON.stringify({ s: [10000,10000,10000], top5: [10000,10000,10000] }));
      db.prepare("INSERT INTO skill_events VALUES('claude','explicit',?,?,'demo-skill',?,NULL,0)")
        .run(session, time, session);
      db.prepare(`INSERT INTO task_sessions (file_id,source,session,cwd,first_at,last_at)
        VALUES (?,'claude',?,'/fixture/private-project',?,?)`).run(session, session, time, time);
    }
    if (peerTools) addPeerWithTools(db);
  } finally { db.close(); }
  const incoming = [{ ledger_id: remote, lastSync: new Date(now - 60_000).toISOString(),
    rows: [{ date: localDay(new Date(now)), source: "codex", totalTokens: 200, requests: 1,
      sessionUsage: [{ key: "a".repeat(32), model: null, lastActive: now, totalTokens: 200,
        outputTokens: 50, requests: 1, costUSD: null, costPartial: true,
        cache: { input: 150, read: 0, write: 0, savedUSD: null, partial: false } }] }] }];
  const report = (params, prefs = {}) => toolsReport(new URLSearchParams(params), { incoming, dataDir: dir, now, prefs, guest });
  return { report, dir, local, incoming };
}

test("tools support 90 inclusive local dates and apply device visibility to all diagnostic streams", t => {
  const { report, local } = fixture(t);
  const all = report({ preset: "90d" });
  assert.equal(all.range.from, "2026-09-22");
  assert.equal(all.range.today, "2026-12-20");
  assert.ok(all.range.timezone);
  assert.equal(all.diagnosed, false);
  assert.equal(all.recommendations, null);
  assert.equal(all.coverage.analyzedSessions, 3);
  assert.equal(all.coverage.remoteSessionsWithoutToolLogs, 1);
  assert.equal(all.summary.totalToolCalls, 9);
  assert.equal(all.rankings.skills[0].explicitCalls, 3);
  const diagnosed = report({ preset: "90d", diagnose: "1" });
  assert.equal(diagnosed.diagnosed, true);
  assert.ok(diagnosed.recommendations.top.length);
  assert.equal(report({ preset: "30d", device: local }).summary.totalToolCalls, 6);
  for (const scoped of [report({ preset: "90d", device: remote, diagnose: "1" }), report({ preset: "90d", diagnose: "1" }, { [local]: { hidden: true } })]) {
    assert.equal(scoped.coverage.ledgerSessions, 1);
    assert.equal(scoped.coverage.remoteSessionsWithoutToolLogs, 1);
    assert.equal(scoped.coverage.localToolSessions, 0);
    assert.equal(scoped.summary.totalToolCalls, 0);
    assert.equal(scoped.summary.totalTokens, 200);
    assert.deepEqual(scoped.rankings, { mcpServers: [], skills: [], builtins: [] });
    assert.deepEqual(scoped.recommendations.top, []);
  }
  assert.throws(() => report({ preset: "91d" }), /工具分析/);
  assert.throws(() => report({ preset: "90d", from: "2026-12-01" }), /工具分析/);
});

test("tools count the selected day and keep optimization comparisons on their own dates", t => {
  const { report, dir, local } = fixture(t, { ages: [0, 1, 10, 89, 90] });
  setToolAction(dir, { key: "large-tool-output:demo/read", ruleId: "large-tool-output",
    targetName: "demo/read", status: "optimized" }, now - 9 * day);

  for (const [preset, date, tokens] of [
    ["today", "2026-12-20", 1300], ["yesterday", "2026-12-19", 1100],
  ]) {
    const result = report({ preset, diagnose: "1" });
    assert.equal(result.range.preset, preset);
    assert.deepEqual([result.range.from, result.range.to], [date, date]);
    assert.equal(result.range.lastSync, new Date(now).toISOString());
    assert.equal(result.summary.totalTokens, tokens);
    assert.equal(result.summary.totalToolCalls, 3);
    assert.equal(result.rankings.skills[0].explicitCalls, 1);
    assert.equal(result.impacts.length, 1);
    const custom = report({ from: date, to: date, diagnose: "1" });
    assert.deepEqual({ ...result, range: { ...result.range, preset: null } }, custom);

    const mobile = report({ preset, format: "mobile" });
    assert.equal(mobile.summary.totalTokens, tokens);
    for (const key of ["diagnosed", "recommendations", "impacts"]) assert.equal(Object.hasOwn(mobile, key), false);
    assert.equal(Object.hasOwn(mobile.range, "lastSync"), false);
  }
  const localSync = new Date(now).toISOString();
  const remoteSync = new Date(now - 60_000).toISOString();
  assert.equal(report({ preset: "yesterday", device: local }).range.lastSync, localSync);
  assert.equal(report({ preset: "yesterday", device: remote }).range.lastSync, remoteSync);
  assert.equal(report({ preset: "yesterday" }, { [local]: { hidden: true } }).range.lastSync, remoteSync);
  assert.equal(report({ preset: "yesterday", device: local }, { [local]: { hidden: true } }).range.lastSync, null);

  assert.deepEqual(report({ from: "2026-09-22", to: "2026-12-20" }).summary, report({ preset: "90d" }).summary);
  for (const params of [{ from: "2026-09-21", to: "2026-12-20" }, { from: "2026-12-20", to: "2026-12-21" },
    { from: "2026-12-20" }, { preset: "today", from: "2026-12-20", to: "2026-12-20" },
    { preset: "today", format: "mobile", diagnose: "1" }]) {
    assert.throws(() => report(params), { statusCode: 400 });
  }
});

test("mobile tools keep desktop stats across local and peer scopes without diagnostic stores or session drilldowns", t => {
  const { report, dir, local } = fixture(t, { peerTools: true });
  const defaultReport = report({ format: "mobile" });
  assert.equal(defaultReport.range.preset, "30d");
  assert.equal(defaultReport.coverage.analyzedSessions, 3);
  assert.equal(defaultReport.coverage.remoteSessionsWithoutToolLogs, 1);
  for (const store of ["tasks.sqlite3", "tools.sqlite3"]) assert.ok(!fs.existsSync(path.join(dir, store)));

  setToolAction(dir, { key: "large-tool-output:demo/read", ruleId: "large-tool-output",
    targetName: "demo/read", status: "optimized" }, now - 160 * day);
  const mobileFields = ({ sessionKeys, agents, ...row }) => row;
  function compare(params, prefs) {
    const mobile = report({ ...params, format: "mobile" }, prefs);
    const { range: { lastSync, ...range }, coverage, summary, filters: { devices, agents }, rankings } = report(params, prefs);
    assert.deepEqual(mobile, { range, coverage, summary, filters: { devices, agents }, rankings: {
      mcpServers: rankings.mcpServers.map(({ tools, ...server }) => ({ ...mobileFields(server), tools: tools.map(mobileFields) })),
      skills: rankings.skills.map(mobileFields),
      builtins: rankings.builtins.map(mobileFields),
    } });
    return mobile;
  }

  for (const [preset, localSessions, peerSessions] of [["7d", 1, 1], ["30d", 2, 1], ["90d", 3, 2]]) {
    const all = compare({ preset });
    assert.equal(all.summary.totalToolCalls, localSessions * 3 + peerSessions * 2);
    assert.equal(all.summary.totalTokens, localSessions * 1100 + peerSessions * 300 + 200);
    assert.equal(all.coverage.analyzedSessions, localSessions + peerSessions);
    const scopedLocal = compare({ preset, device: local, agent: "claude" });
    assert.equal(scopedLocal.summary.totalToolCalls, localSessions * 3);
    const scopedPeer = compare({ preset, device: peerDevice, agent: "codex" });
    assert.equal(scopedPeer.rankings.builtins[0].calls, peerSessions * 2);
    assert.equal(scopedPeer.rankings.skills[0].inferredCalls, peerSessions);
    assert.equal(compare({ preset, agent: "codex" }).coverage.remoteSessionsWithoutToolLogs, 1);
  }
  assert.equal(compare({ preset: "90d" }, { [local]: { hidden: true } }).coverage.localToolSessions, 0);
  assert.equal(compare({ preset: "90d", device: remote }).summary.totalToolCalls, 0);
  assert.equal(compare({ from: "2026-12-10", to: "2026-12-20", diagnose: "0" }).summary.totalToolCalls, 8);
  const desktop = report({ preset: "90d" });
  assert.ok(desktop.filters.projects.some(({ name }) => name === "private-project"));
  assert.equal(desktop.impacts.length, 1);
});

test("guest rankings preserve names and counts without project, session or optimization details", t => {
  const { report, dir, local } = fixture(t, { peerTools: true, guest: true });
  const guest = report({ preset: "7d" });
  assert.deepEqual(guest, report({ preset: "7d", format: "mobile" }));
  assert.equal(guest.summary.totalToolCalls, 5);
  const { mcpServers, builtins, skills } = guest.rankings;
  assert.equal(mcpServers[0].server, "demo");
  assert.equal(mcpServers[0].tools[0].name, "demo/read");
  assert.equal(mcpServers[0].tools[0].calls, 3);
  assert.equal(builtins[0].name, "exec_command");
  assert.deepEqual(skills.map(row => row.name).sort(), ["demo-skill", "peer-skill"]);
  assert.doesNotMatch(JSON.stringify(guest), /sessionKeys|private-project|projects|recommendations|impacts/);
  assert.equal(report({ preset: "30d", agent: "claude", device: local }).summary.totalToolCalls, 6);
  assert.equal(report({ preset: "7d" }, { [local]: { hidden: true } }).rankings.mcpServers.length, 0);
  for (const store of ["tasks.sqlite3", "tools.sqlite3"]) assert.ok(!fs.existsSync(path.join(dir, store)));
});

test("guest ranking source uses a separate HTTPS guest, rechecks visible devices and projects only compact fields", async t => {
  const { createGuestToolsSource } = require("../dashboard/guest-tools.js");
  const { report, incoming, local } = fixture(t, { guest: true, peerTools: true });
  const source = "https://source.example.org";
  for (const bad of ["http://source.example.org", source + "/private", source + "?key=value", "https://a@host"]) {
    assert.throws(() => createGuestToolsSource(bad));
  }
  assert.throws(() => createGuestToolsSource(source, source + "/"));
  let mode = "ok", logins = 0, queries = 0;
  const cookie = () => "__Host-aiusage_session=" + String(logins).repeat(43);
  const query = new URLSearchParams({ from: "2026-12-15", to: "2026-12-20" });
  const request = async (url, options) => {
    assert.equal(options.redirect, "error");
    if (url === source + "/api/v1/login/anonymous") {
      logins++;
      assert.equal(options.headers.Cookie, undefined);
      assert.equal(options.headers.Origin, source);
      return Response.json({ authenticated: true, role: "guest" }, {
        headers: { "Set-Cookie": cookie() + "; Path=/; HttpOnly; Secure" },
      });
    }
    queries++;
    assert.deepEqual(options.headers, { Cookie: cookie() });
    assert.equal(new URL(url).origin, source);
    assert.equal(new URL(url).pathname, "/api/v1/tools");
    const params = new URL(url).searchParams;
    assert.equal(params.get("format"), "mobile");
    if (mode === "expired" && logins === 1) return new Response(null, { status: 401 });
    if (mode === "offline") throw Error(cookie());
    const upstream = report(Object.fromEntries(params));
    upstream.rankings.mcpServers[0].tools[0].sessionKeys = ["private-session"];
    upstream.filters.devices[0].name = "private-alias";
    return Response.json({ ...upstream, projects: [cookie()] });
  };
  const read = createGuestToolsSource(source, null, request);
  const options = { incoming, prefs: {} };
  for (const invalid of ["diagnose=1", "project=0123456789abcdef", "origin=example", "agent=a&agent=b"]) {
    await assert.rejects(read(new URLSearchParams(invalid), options), e => [400, 403].includes(e.statusCode));
  }
  assert.equal(logins, 0);
  const [a, b] = await Promise.all([read(query, options), read(query, options)]);
  assert.deepEqual(a, b);
  assert.equal(queries, 1);
  assert.equal(a.summary.totalToolCalls, 5);
  assert.equal(a.rankings.mcpServers[0].tools[0].name, "demo/read");
  assert.doesNotMatch(JSON.stringify(a), /private-alias|private-session|__Host-|projects/);
  await assert.rejects(read(query, { incoming, prefs: { [local]: { hidden: true } } }), { statusCode: 503 });
  mode = "expired";
  query.set("device", local);
  query.set("agent", "claude");
  assert.equal((await read(query, options)).summary.totalToolCalls, 3);
  assert.equal(logins, 2);
  mode = "offline";
  query.delete("device");
  await assert.rejects(read(query, options), e => e.statusCode === 503 && !e.message.includes(cookie()));
  mode = "ok";
  assert.equal((await read(query, options)).summary.totalToolCalls, 3);
});

test("old markers use independent windows, never widen report totals and can be reset", t => {
  const { report, dir } = fixture(t);
  const action = { key: "large-tool-output:demo/read", ruleId: "large-tool-output", targetName: "demo/read" };
  for (const age of [59, 60, 61, 160]) {
    setToolAction(dir, { ...action, status: "optimized" }, now - age * day);
    for (const [preset, n] of [["7d",1], ["30d",2], ["90d",3]]) {
      const result = report({ preset });
      assert.equal(result.impacts.length, 1);
      assert.equal(result.summary.totalToolCalls, n * 3);
      assert.equal(result.summary.totalTokens, n * 1100 + 200);
      assert.equal(result.rankings.skills[0].explicitCalls, n);
      assert.equal(result.coverage.localToolSessions, n);
    }
  }
  setToolAction(dir, { ...action, status: "active" }, now);
  assert.deepEqual(report({ preset: "7d" }).impacts, []);
});
