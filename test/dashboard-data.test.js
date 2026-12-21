"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createCollection } = require("../dashboard/collection.js");
const { readSourceDirectory, readUsage } = require("../dashboard/data.js");
const { openLedger, put, revision } = require("../lib/ledger-store.js");
const { writePeerConfig } = require("../lib/ledger-peer.js");
const { widgetLeaders } = require("../dashboard/public/mobile-usage.mjs");
const { readSessions, readCache } = require("../dashboard/sessions.js");
const { querySessions, sessionId } = require("../lib/session-report.js");

const date = "2026-12-10";
const lastSync = "2026-12-10T08:01:00.000Z";
const receivedAt = "2026-12-10T08:02:00.000Z";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-dashboard-data-"));
  const file = path.join(root, "ledger.sqlite3");
  const previous = process.env.AIUSAGE_LEDGER_DB;
  process.env.AIUSAGE_LEDGER_DB = file;
  const originalUmask = process.umask();
  t.after(() => {
    if (previous === undefined) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = previous;
    process.umask(originalUmask);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return file;
}

function createLedger(write) {
  const db = openLedger(true);
  try {
    const { ledger_id } = db.prepare("SELECT ledger_id FROM identity").get();
    write(db, ledger_id);
    return ledger_id;
  } finally {
    db.close();
  }
}

test("dashboard kills an overdue collection worker and allows a retry after the ledger lock releases", {
  timeout: 10_000,
}, async (t) => {
  const file = fixture(t);
  createLedger(() => {});
  const home = path.dirname(file);
  const stalled = path.join(home, "stalled.cjs");
  fs.writeFileSync(stalled, `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.env.AIUSAGE_LEDGER_DB);
    db.exec("BEGIN IMMEDIATE");
    process.on("SIGTERM", () => {});
    process.send({ ok: true });
    setInterval(() => {}, 1000);
  `);
  const workers = [];
  const fork = childProcess.fork;
  t.mock.method(childProcess, "fork", (entry, args, options) => {
    const worker = fork(workers.length ? entry : stalled, args, { ...options,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, AIUSAGE_LEDGER_DB: file } });
    workers.push(worker);
    return worker;
  });
  t.after(() => workers.forEach((worker) => worker.kill("SIGKILL")));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const collection = createCollection();
  assert.equal(collection.start("collect").status, "running");
  await once(workers[0], "message");
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.equal(collection.start("collect").status, "running");
  assert.throws(() => collection.start("reprice"), { statusCode: 409 });
  const firstClose = once(workers[0], "close");
  t.mock.timers.tick(1);
  assert.deepEqual(await firstClose, [null, "SIGKILL"]);
  assert.equal(collection.status().status, "failed");
  assert.match(collection.status().error, /^Ledger operation timed out\./);
  assert.throws(() => collection.start("collect"), { statusCode: 429, retryAfter: 5 });
  t.mock.timers.tick(5000);
  assert.equal(collection.start("collect").status, "running");
  assert.deepEqual(await once(workers[1], "close"), [0, null]);
  assert.equal(collection.status().status, "succeeded");
});

function insertFacts(db, facts) {
  const rev = revision(db, "fixture", {}, "fixture");
  const insert = db.prepare("INSERT INTO facts(source,key,since_rev,payload) VALUES (?,?,?,?)");
  facts.forEach(({ source, total, day = 10, ...values }, index) => {
    const time = new Date(2026, 11, day, 0, 30).getTime();
    insert.run(source, `fixture-${index}`, rev, JSON.stringify({
      source, time, total, input: total, output: 0, write: 0, read: 0, model: "fixture", ...values,
    }));
  });
  put(db, "last_sync", Date.parse(lastSync));
}

function insertPeer(db, peer, report) {
  db.exec(`CREATE TABLE IF NOT EXISTS peer_reports (
    peer TEXT PRIMARY KEY, last_sync INTEGER NOT NULL,
    received_at INTEGER NOT NULL, report TEXT NOT NULL
  )`);
  db.prepare("INSERT INTO peer_reports VALUES (?,?,?,?)")
    .run(peer, Date.parse(report.lastSync), Date.parse(receivedAt), JSON.stringify(report));
}

const daily = (source, totalTokens, extra) => ({
  date, source, totalTokens, costUSD: 0, unknownPriceRequests: 0, requests: 1, models: [], ...extra,
});

test("cross-platform agents only show matched tokens in the selected device and date range", t => {
  fixture(t);
  const { renderUsagePanel } = require("../dashboard/usage-panel.js");
  const { desktopSessionFilters } = require("../dashboard/public/usage-view.mjs");
  const native = "11111111-2222-7333-8444-555555555555";
  const range = { from: "2026-12-09", to: date };
  const local = createLedger((db, device) => {
    insertFacts(db, [
      { source: "codex", session: native, total: 15, day: 9 },
      { source: "codex", session: native, total: 5, model: "beta" },
      { source: "codex", session: "direct", total: 8 },
      { source: "antigravity", session: native, total: 2 },
    ]);
    db.exec("CREATE TABLE orca_sessions (source TEXT, session_key TEXT)");
    db.prepare("INSERT INTO orca_sessions VALUES ('codex', ?)").run(sessionId(device, "codex", native));
  });
  const db = openLedger(false);
  const { report } = querySessions(db, { dateRange: range });
  db.close();
  assert.doesNotMatch(JSON.stringify(report), /11111111-2222|direct/);
  const remote = "0cdf79d1-8758-4e06-8d49-431b9661f42c";
  const incoming = [{ ...report, ledger_id: remote }];
  const options = { ...range, panel: true, cacheCountsOnly: true, incoming };
  const usage = readUsage(options);
  for (const device of usage.sources) {
    assert.equal(device.totalTokens, 30);
    assert.equal(device.tools.find(tool => tool.id === "codex").platformTokens.orca, 20);
    assert.equal(device.tools.find(tool => tool.id === "antigravity").platformTokens, undefined);
  }
  const render = (data, device) => renderUsagePanel(data, { language: "zh-CN", device }).markup;
  const panel = (data, device) => render(data, device).match(/<section id="platform-comparison"[^>]*>[\s\S]*?<\/section>/)[0];
  const all = render(usage);
  assert.match(all, /id="total-tokens">60</);
  assert.doesNotMatch(all, /使用入口|其他或未识别|data-session-entry="other"/);
  assert.match(panel(usage), /<h2[^>]*>跨平台 Agent<\/h2>[\s\S]*?>Orca<\/h3>/);
  assert.match(panel(usage), /Codex<\/span><span class="rank-value">40 Token</);
  assert.doesNotMatch(panel(usage), /Antigravity|合计/);
  assert.match(panel(usage, remote), /Codex<\/span><span class="rank-value">20 Token</);
  assert.match(panel(readUsage({ ...options, prefs: { [remote]: { hidden: true } } })),
    /Codex<\/span><span class="rank-value">20 Token</);
  assert.match(panel(readUsage({ ...options, from: date }), local), /Codex<\/span><span class="rank-value">5 Token</);
  assert.match(panel(readUsage({ date, incoming, panel: true }), remote), /Codex<\/span><span class="rank-value">5 Token</);
  for (const flags of [{ panel: false }, { external: true }]) {
    assert.doesNotMatch(JSON.stringify(readUsage({ ...options, ...flags })), /platformTokens|entryPoint/);
  }
  const platform = { sessionEntry: "platform", sessionPlatform: "orca" };
  const filters = desktopSessionFilters({ ...range, activeDevice: remote }, { ...platform, sessionId: "codex" });
  assert.deepEqual(filters, { ...range, device: remote, agent: "codex", entryPoint: "orca" });
  const { sessions } = readSessions(new URLSearchParams(range), { incoming, cacheCountsOnly: true });
  assert.deepEqual(sessions.filter(s => s.entryPoint).map(s => [s.agentId, s.totalTokens, s.requests]),
    [["codex", 20, 2], ["codex", 20, 2]]);
  assert.equal(sessions.length, 6);
  assert.equal(render(readUsage(options)), render(usage));
  const old = structuredClone(incoming);
  for (const row of old[0].rows) for (const entry of row.sessionUsage) delete entry.entryPoint;
  const unmarked = panel(readUsage({ ...options, incoming: old }), remote);
  assert.match(unmarked, /^<section [^>]* hidden>/);
  assert.doesNotMatch(unmarked, /Orca|data-session-entry/);
  const mixed = structuredClone(incoming);
  mixed[0].rows.find(row => row.source === "antigravity").sessionUsage[0].entryPoint = "orca";
  const markup = panel(readUsage({ ...options, incoming: mixed }), remote);
  assert.match(markup, /Orca<\/span><span class="rank-value">22 Token</);
  assert.match(markup, /Antigravity<\/span><span class="rank-value">2 Token</);
  assert.deepEqual(desktopSessionFilters(range, { ...platform, sessionId: "" }),
    { ...range, entryPoint: "orca" });
});

test("a second platform can share an agent without counting a session twice", t => {
  fixture(t);
  const { platformCollectors } = require("../lib/agent-platforms.js");
  const { platformNames } = require("../dashboard/public/session-format.mjs");
  const { renderUsagePanel } = require("../dashboard/usage-panel.js");
  assert.deepEqual(new Set(platformCollectors.keys()), new Set(platformNames.keys()));
  const device = createLedger((db, id) => {
    insertFacts(db, [
      { source: "codex", session: "orca", total: 75_000 },
      { source: "codex", session: "second", total: 12_345 },
      { source: "codex", session: "direct", total: 42_000_000_000 },
    ]);
    db.exec("CREATE TABLE orca_sessions (source TEXT, session_key TEXT)");
    db.prepare("INSERT INTO orca_sessions VALUES ('codex', ?)").run(sessionId(id, "codex", "orca"));
  });
  const keys = new Set(["second", "orca"].map(session => sessionId(device, "codex", session)));
  platformCollectors.set("second", { read: () => new Map([["codex", keys]]) });
  platformNames.set("second", "Second & Co");
  t.after(() => {
    platformCollectors.delete("second");
    platformNames.delete("second");
  });
  const range = { from: date, to: date };
  const usage = readUsage({ ...range, panel: true });
  assert.equal(usage.sources[0].totalTokens, 42_000_087_345);
  assert.deepEqual(usage.sources[0].tools[0].platformTokens, { orca: 75_000, second: 12_345 });
  const { markup } = renderUsagePanel(usage);
  const panel = markup.match(/<section id="platform-comparison"[^>]*>[\s\S]*?<\/section>/)[0];
  assert.match(panel, /Orca<\/h3>.*data-session-platform="orca".*?>75,000 Token</);
  assert.match(panel, /Second &amp; Co<\/h3>.*data-session-platform="second".*?>12,345 Token</);
  assert.doesNotMatch(panel, /42,000,000,000|Other or unknown|Entry points/);
  const { sessions } = readSessions(new URLSearchParams(range));
  assert.equal(sessions.find(row => row.entryPoint === "second").totalTokens, 12_345);
  assert.equal(sessions.filter(row => row.entryPoint).length, 2);
});

test("sessions keep device, agent and model filters, strip private fields and handle old peers", (t) => {
  fixture(t);
  const from = "2026-12-09", to = "2026-12-10";
  const now = new Date(2026, 11, 10, 9, 30).valueOf();
  const localId = createLedger(db => {
    const common = { source: "codex", session: "/private/local-conversation", agent: "private-agent",
      directory: "/private/home", title: "private-title", cost: 1 };
    insertFacts(db, [
      { ...common, total: 8, input: 3, read: 5, day: 9, model: "alpha" },
      { ...common, total: 7, input: 3, read: 3, output: 1, model: "beta" },
      { ...common, total: 6, source: "claude", model: "/private/path" },
    ]);
    put(db, "last_sync", now);
  });
  const db = openLedger(false);
  const report = querySessions(db, { dateRange: { from, to } }).report;
  db.close();
  assert.doesNotMatch(JSON.stringify(report), /private/);
  const remote = "0cdf79d1-8758-4e06-8d49-431b9661f42c";
  const incoming = [{ ...report, ledger_id: remote, name: "Second" }];
  const list = (filter = {}, opts = {}) =>
    readSessions(new URLSearchParams({ from, to, ...filter }), { incoming, now, ...opts });
  const all = list();
  assert.equal(all.partial, false);
  assert.doesNotMatch(JSON.stringify(all), /private/);
  assert.equal(new Set(all.sessions.map(s => s.id)).size, 4);
  assert.equal(list({ model: "alpha" }).sessions.length, 2);
  assert.equal(list({ agent: "claude", device: remote }).sessions.length, 1);
  const [item] = list({ device: localId, agent: "codex" }).sessions;
  assert.deepEqual([item.models, item.totalTokens, item.inputTokens, item.outputTokens, item.cache.read],
    [["alpha", "beta"], 15, 14, 1, 8]);
  assert.deepEqual(list({ id: item.id }).session, item);
  assert.throws(() => list({ id: item.id, device: remote }), { statusCode: 404 });
  assert.throws(() => list({ id: item.id }, { prefs: { local: { hidden: true } } }), { statusCode: 404 });
  assert.equal(list({ device: localId, agent: "codex", rolling: "1" }).sessions[0].totalTokens, 7);
  assert.equal(list({}, { incoming: [{ ...incoming[0], rows: [daily("codex", 25)] }] }).partial, true);
  const refreshedScope = list({ device: localId }, { includeScope: true, staleAfterSeconds: 1,
    prefs: { [localId]: { name: "Current" }, [remote]: { hidden: true } }, now: now + 2000 });
  assert.deepEqual(refreshedScope.scope, { from, to, today: to,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    devices: [{ id: localId, name: "Current", hidden: false, stale: true }] });
  assert.ok(refreshedScope.sessions.every(item => item.deviceName === "Current"));
  assert.throws(() => list({ from: "2025-01-01" }), { statusCode: 400 });
});

test("cache analysis attributes each request to its own model and agent across devices", t => {
  fixture(t);
  const now = new Date(2026, 11, 10, 10, 30).valueOf();
  const from = "2026-12-09", to = "2026-12-10";
  const common = { source: "codex", model: "alpha", session: "private-session", cost: 0.15 };
  const local = createLedger(db => {
    insertFacts(db, [
      { ...common, total: 105, read: 100, input: 4, write: 1, day: 9 },
      { ...common, total: 20, read: 15, input: 3, output: 2, model: "beta" },
      { ...common, total: 10, read: 7, input: 3, source: "claude" },
      { ...common, total: 2, read: 1, input: 1, model: "/private/secret" },
    ]);
    put(db, "last_sync", now);
  });
  const db = openLedger(false);
  const { report } = querySessions(db, { dateRange: { from, to } });
  db.close();
  const remote = "0cdf79d1-8758-4e06-8d49-431b9661f42c";
  const incoming = [{ ...report, ledger_id: remote, name: "Remote" }];
  const list = (filter = {}, options = {}) => readCache(new URLSearchParams({ from, to, ...filter }),
    { now, incoming, ...options });
  const counts = result => result.rows.map(r => [r.agent, r.model, r.cache.read]).sort();
  const all = list();
  assert.equal(all.partial, false);
  assert.deepEqual(counts(all), [["claude", "alpha", 14], ["codex", null, 2],
    ["codex", "alpha", 200], ["codex", "beta", 30]].sort());
  assert.equal(all.rows.reduce((n, r) => n + r.cache.read, 0), 246);
  assert.ok(all.rows.every(r => r.cache.partial && r.cache.savedUSD === null));
  assert.doesNotMatch(JSON.stringify(all), /private|secret|lastActive|session|deviceId/);
  assert.deepEqual(counts(list({ device: remote })), counts(list({}, { prefs: { [local]: { hidden: true } } })));
  assert.equal(list({ device: local, rolling: "1" }).rows.reduce((n, r) => n + r.cache.read, 0), 23);
  const legacy = { ...incoming[0], rows: [{ ...daily("codex", 30), inputTokens: 8,
    cacheReadTokens: 20, cacheCreationTokens: 2 }] };
  const old = list({ device: remote }, { incoming: [legacy] });
  assert.equal(old.partial, true);
  assert.deepEqual(counts(old), [["codex", null, 20]]);
  assert.throws(() => list({ id: "a".repeat(32) }), { statusCode: 400 });
});

test("counts-only panels reuse unfiltered session totals and skip pricing queries", t => {
  fixture(t);
  const now = new Date(2026, 11, 10, 10, 30).valueOf();
  t.mock.timers.enable({ apis: ["Date"], now });
  createLedger(db => insertFacts(db, [
    { source: "codex", total: 10, input: 2, read: 8, session: "a", cost: 1 },
    { source: "codex", total: 7, day: 9, model: "another", session: "b", cost: 2 },
  ]));
  const { DatabaseSync } = require("node:sqlite");
  const { prepare } = DatabaseSync.prototype;
  const queries = [];
  t.mock.method(DatabaseSync.prototype, "prepare", function(sql) {
    queries.push(sql);
    return prepare.call(this, sql);
  });
  const range = { from: "2026-12-09", to: date };
  const options = { cacheCountsOnly: true };
  const panel = { panel: true, ...range, ...options };
  const filtered = readSessions(new URLSearchParams({ ...range, model: "fixture" }), options);
  assert.equal(filtered.sessions.length, 1);
  assert.match(queries.join("\n"), /JOIN evidence/);
  assert.doesNotMatch(queries.join("\n"), /FROM catalog/);
  queries.length = 0;
  const [source] = readUsage(panel).sources;
  assert.equal(source.totalTokens, 17);
  assert.equal(source.costUSD, 3);
  assert.equal(source.cache.read, 8);
  assert.doesNotMatch(JSON.stringify(source), /sessionUsage|sessionMetrics/);
  assert.equal(readCache(new URLSearchParams(range), options).rows.length, 2);
  assert.doesNotMatch(queries.join("\n"), /FROM facts\b/);
  const today = readUsage({ ...panel, from: date }).sources[0];
  assert.equal(today.hourly.reduce((n, hour) => n + (hour?.totalTokens ?? 0), 0), 10);
  assert.match(queries.join("\n"), /FROM facts\b/);
  assert.doesNotMatch(queries.join("\n"), /JOIN evidence|FROM catalog/);
  readUsage({ ...panel, cacheCountsOnly: false });
  assert.match(queries.join("\n"), /FROM catalog/);
});

test("cached range accounting refreshes on WAL commits and ledger replacement", t => {
  const file = fixture(t);
  const now = new Date(2026, 11, 10, 10, 30).valueOf();
  const params = new URLSearchParams({ from: date, to: date });
  const remote = "0cdf79d1-8758-4e06-8d49-431b9661f42c";
  const peerReport = tokens => ({ ledger_id: remote, lastSync, revision: 1, rows: [daily("codex", tokens)] });
  const setPeer = (db, tokens) => db.prepare("UPDATE peer_reports SET report=?").run(JSON.stringify(peerReport(tokens)));
  const insert = { source: "codex", model: "fixture", session: "s1", read: 8, input: 2, total: 10, cost: 1 };
  createLedger(db => {
    insertFacts(db, [insert, { ...insert, session: undefined, read: 3, input: 2, total: 5 }]);
    insertPeer(db, "air@ssh", peerReport(7));
    put(db, "last_sync", now);
  });
  t.mock.timers.enable({ apis: ["Date"], now });
  const usage = () => readUsage({ panel: true, from: date, to: date });
  const cache = () => readCache(params, { now }).rows.find(row => row.model === "fixture").cache;
  const sessions = () => readSessions(params, { now }).sessions;
  const { sources: [local, ssh] } = usage();
  assert.equal(local.totalTokens, 15);
  assert.equal(ssh.totalTokens, 7);
  const reportedHour = local.hourly.find(hour => hour?.totalTokens);
  reportedHour.totalTokens = 99;
  assert.equal(usage().sources[0].hourly.find(hour => hour?.start === reportedHour.start).totalTokens, 15);
  assert.equal(cache().read, 11);
  const [first] = sessions();
  assert.equal(first.totalTokens, 10);
  const details = new URLSearchParams({ from: date, to: date, id: first.id });
  assert.equal(readSessions(details, { now }).session.totalTokens, 10);

  const writer = openLedger(true);
  try {
    const next = revision(writer, "correction", {}, "fixture");
    const delta = { ...insert, time: new Date(2026, 11, 10, 0, 30).getTime(), output: 0,
      read: -2, input: 0, write: 0, total: -2, requests: 0, cost: -0.25 };
    writer.prepare("INSERT INTO adjustments VALUES(?,?,?,?,?,NULL)").run(
      next, "codex", null, JSON.stringify(delta), "correction");
    assert.equal(readSessions(details, { now }).session.costUSD, 0.75);
    assert.equal(usage().sources[0].totalTokens, 13);
    assert.equal(cache().read, 9);
    writer.exec("UPDATE adjustments SET payload=json_set(payload,'$.cost',-0.5)");
    assert.equal(readSessions(details, { now }).session.costUSD, 0.5);
    setPeer(writer, 9);
    assert.equal(usage().sources[1].totalTokens, 9);
  } finally {
    writer.close();
  }

  const replacement = file + ".replacement";
  fs.copyFileSync(file, replacement);
  process.env.AIUSAGE_LEDGER_DB = replacement;
  try {
    createLedger(db => {
      db.exec("DELETE FROM adjustments");
      setPeer(db, 11);
    });
  } finally {
    process.env.AIUSAGE_LEDGER_DB = file;
  }
  fs.renameSync(replacement, file);
  assert.equal(readSessions(details, { now }).session.costUSD, 1);
  assert.equal(usage().sources[1].totalTokens, 11);
  assert.equal(cache().read, 11);
});

test("cached details reselect origin evidence without retaining session diagnostics", t => {
  fixture(t);
  const previous = process.env.TZ;
  process.env.TZ = "UTC";
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const now = Date.parse("2026-12-10T15:30Z");
  const local = createLedger(db => {
    const fact = { source: "codex", model: "fixture", session: "s1", total: 5 };
    insertFacts(db, [1, 2, 3].map(selectedEvidenceId => ({ ...fact, selectedEvidenceId })));
    const addEvidence = db.prepare("INSERT INTO evidence VALUES(?,?,?,?,?,1)");
    addEvidence.run(1, "codex", "1", "1", JSON.stringify({ session: "s1", origin: "current-origin" }));
    addEvidence.run(2, "codex", "2", "2", JSON.stringify({ session: "other", origin: "private-other" }));
    addEvidence.run(3, "claude", "3", "3", JSON.stringify({ session: "s1", origin: "private-agent" }));
    put(db, "last_sync", now);
  });
  const metrics = t.mock.method(require("../lib/session-metrics.js"), "enrichSession", arg => ({
    durationMs: 1000 * metrics.mock.callCount(),
    context: { at: arg.from, used: 1, limit: 10 },
  }));
  const params = new URLSearchParams({ from: date, to: date });
  const { sessions: [item] } = readSessions(params, { now });
  assert.equal(item.durationMs, undefined);
  assert.equal(item.context, undefined);
  params.set("id", item.id);
  const first = readSessions(params, { now }).session;
  const second = readSessions(params, { now }).session;
  assert.notEqual(second.durationMs, first.durationMs);
  assert.deepEqual(metrics.mock.calls.map(({ arguments: [args] }) => [args.source, args.session, args.origins]), [
    ["codex", "s1", ["current-origin"]], ["codex", "s1", ["current-origin"]],
  ]);
  assert.doesNotMatch(JSON.stringify(second), /current-origin|private/);
  assert.throws(() => readSessions(params, { now, prefs: { [local]: { hidden: true } } }), { statusCode: 404 });
  assert.equal(metrics.mock.callCount(), 2);
  process.env.TZ = "America/Los_Angeles";
  assert.throws(() => readSessions(params, { now }), { statusCode: 404 });
  params.delete("id");
  assert.equal(readSessions(params, { now }).sessions.length, 0);
});

test("session totals include signed corrections and rolling windows cut across sender hours", t => {
  fixture(t);
  const previous = process.env.TZ;
  process.env.TZ = "Asia/Kathmandu";
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const day = "2026-12-14";
  const common = { source: "codex", model: "fixture", session: "original" };
  createLedger(db => {
    insertFacts(db, [
      { ...common, time: Date.parse(day + "T00:58Z"), total: 10, cost: 0.5 },
      { ...common, time: Date.parse(day + "T01:02Z"), total: 100, cost: 1 },
    ]);
    const rev = revision(db, "correction", {}, "fixture");
    const delta = { ...common, time: Date.parse(day + "T03:30Z"), total: -20, input: -20,
      read: 0, write: 0, output: 0, requests: 0, cost: -0.3 };
    db.prepare("INSERT INTO adjustments VALUES(?,?,?,?,?,NULL)").run(
      rev, common.source, null, JSON.stringify(delta), "correction");
    put(db, "last_sync", Date.parse(day + "T05:30Z"));
  });
  const db = openLedger(false);
  const { report } = querySessions(db);
  db.close();
  process.env.TZ = "UTC";
  const device = "0cdf79d1-8758-4e06-8d49-431b9661f42c";
  const opts = { now: Date.parse("2026-12-15T00:30Z"), incoming: [{ ...report, ledger_id: device }] };
  const filters = new URLSearchParams({ from: day, to: day, device });
  const daily = readSessions(filters, opts);
  assert.equal(daily.partial, false);
  assert.equal(daily.sessions[0].totalTokens, 90);
  filters.set("rolling", "1");
  const [session] = readSessions(filters, opts).sessions;
  assert.deepEqual([session.totalTokens, session.cache.input, session.costUSD, session.requests], [80, 80, 0.7, 1]);
});

test("synced diagnostics count each day once across models and respect time and device boundaries", t => {
  fixture(t);
  const key = "a".repeat(32);
  const now = Date.parse("2026-12-15T05:20Z");
  const device = "0cdf79d1-8758-4e06-8d49-431b9661f42c";
  const rows = ["2026-12-14", "2026-12-15"].map((date, i) => {
    const dayStart = Date.parse(date);
    const lastActive = dayStart + 3_600_000;
    return daily("codex", 20, { date, requests: 2, sessionUsage: ["alpha", "beta"].map(model => ({
      key, lastActive, model, requests: 1, totalTokens: 10, outputTokens: 1, costUSD: 1, costPartial: false,
      cache: { input: 2, read: 7, write: 0, partial: false, savedUSD: 2 },
    })), sessionMetrics: [{
      key, dayStart, dayEnd: dayStart + 86_400_000, durationMs: 1000 + i, waitMs: 200,
      startMs: lastActive - 2000, endMs: lastActive, decodeMs: 500, decodeTokens: 20,
      phases: { tool: 300, wait: 200, other: 500 + i }, context: { at: lastActive, used: 50 + i, limit: 90 },
    }] });
  });
  const incoming = [{ ledger_id: device, name: "Fixture", lastSync: new Date(now).toISOString(), rows }];
  const params = new URLSearchParams({ device, from: rows[0].date, to: rows[1].date });
  const list = () => readSessions(params, { incoming, now: Math.max(now, new Date(2026, 11, 15).valueOf()) });
  const [item] = list().sessions;
  assert.equal(item.durationMs, 2001);
  assert.equal(item.context, undefined);
  params.set("id", item.id);
  const { session } = list();
  assert.deepEqual([session.durationMs, session.waitMs, session.speed, session.context.used], [2001, 400, 40, 51]);
  assert.deepEqual(session.phases, { tool: 600, wait: 400, other: 1001 });
  assert.equal(session.decodeMs, undefined);
  assert.equal(session.timingPartial, undefined);
  const all = new URLSearchParams({ from: rows[0].date, to: rows[1].date });
  assert.equal(readSessions(all, { incoming, now }).partial, false);
  assert.equal(readCache(all, { incoming, now }).partial, false);
  const [first] = rows[0].sessionMetrics;
  const [second] = rows[1].sessionMetrics;
  second.startMs = second.dayStart;
  assert.equal(list().session.timingPartial, true);
  first.endMs = first.dayEnd;
  assert.equal(list().session.timingPartial, undefined);
  params.set("rolling", "1");
  assert.equal(list().session.durationMs, 1001);
  assert.equal(list().session.context.used, 51);
  rows[0].sessionUsage[0].lastActive += 12 * 3_600_000;
  assert.equal(list().session.timingPartial, true);
  rows[1].sessionMetrics[0].text = "private";
  assert.equal(list().session.context, undefined);
  assert.equal(list().session.durationMs, undefined);
});

test("remote sessions follow sender calendar labels but use absolute rolling hours", t => {
  fixture(t);
  const now = Date.parse("2026-12-15T00:20:00Z");
  const key = "a".repeat(32);
  const row = (date, lastActive) => daily("codex", 9, { date, sessionUsage: [{
    key, lastActive: Date.parse(lastActive), model: "alpha", requests: 1, totalTokens: 9, outputTokens: 1,
    costUSD: 1, costPartial: false, cache: { input: 2, read: 6, write: 0, partial: false, savedUSD: 2 },
  }] });
  const rows = [row("2026-12-13", "2026-12-14T03:00:00Z"), row("2026-12-14", "2026-12-15T00:10:00Z")];
  const device = "0cdf79d1-8758-4e06-8d49-431b9661f42c";
  function count(rolling) {
    const params = new URLSearchParams({ from: "2026-12-14", to: "2026-12-14", device });
    if (rolling) params.set("rolling", "1");
    return readSessions(params, { now, incoming: ({ from, to }) => [{
      ledger_id: device, lastSync: new Date(now).toISOString(),
      rows: rows.filter(row => row.date >= from && row.date <= to),
    }] }).sessions[0].totalTokens;
  }
  assert.equal(count(false), 9);
  assert.equal(count(true), 18);
});

test("single-day panels use dashboard midnights, including yesterday outside the rolling window", (t) => {
  fixture(t);
  const zone = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const sync = Date.parse("2026-12-10T05:45:00Z");
  const midnight = Date.parse("2026-12-09T16:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: sync });
  createLedger(db => {
    insertFacts(db, [
      { source: "codex", time: midnight - 86400001, total: 900, cost: 90 },
      { source: "codex", time: midnight - 86400000, total: 8, cost: 0.2 },
      { source: "codex", time: midnight - 1, total: 10, cost: 0.3 },
      { source: "codex", time: midnight, total: 15, cost: 1 },
      { source: "codex", time: sync, total: 25, cost: 2 },
    ]);
    put(db, "last_sync", sync);
  });
  const today = readUsage({ panel: true, preset: "today" });
  const yesterday = readUsage({ panel: true, preset: "yesterday" });
  assert.equal(today.hourStarts.length, 24);
  assert.equal(today.hourStarts[0], "2026-12-09T16:00:00.000Z");
  assert.equal(yesterday.hourStarts.at(-1), "2026-12-09T15:00:00.000Z");
  assert.deepEqual(today.sources[0].hourly.map(h => h?.totalTokens ?? null),
    [15, ...Array(12).fill(0), 25, ...Array(10).fill(null)]);
  assert.deepEqual(yesterday.sources[0].hourly.map(h => h?.totalTokens), [8, ...Array(22).fill(0), 10]);
  assert.equal(yesterday.sources[0].totalTokens, 18);
  const older = { ledger_id: "0cdf79d1-8758-4e06-8d49-431b9661f42c", rows: [],
    lastSync: new Date(sync).toISOString(), revision: 1,
    hourly: [...yesterday.sources[0].hourly.slice(14), ...today.sources[0].hourly.slice(0, 14)] };
  const peerDay = report => readUsage({ panel: true, preset: "yesterday", incoming: [report] }).sources[1];
  assert.deepEqual(peerDay(older).hourly.map(h => h?.totalTokens ?? null),
    [...Array(14).fill(null), ...Array(9).fill(0), 10]);
  assert.ok(peerDay({ ...older, historyStart: midnight }).hourly.every(h => h === null));
  assert.deepEqual(readUsage({ panel: true, from: yesterday.from, to: yesterday.to }), yesterday);
  for (const opts of [{ preset: "today" }, { panel: true, preset: "7d" },
    { panel: true, from: "2026-12-08", to: "2026-12-08" }, { panel: true, preset: "today", external: true }]) {
    const result = readUsage(opts);
    assert.ok(!("hourStarts" in result) && !("hourly" in result.sources[0]));
  }
});

test("local panel hours start at midnight even when daylight saving changes by half an hour", t => {
  fixture(t);
  const zone = process.env.TZ;
  process.env.TZ = "Australia/Lord_Howe";
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const sync = Date.parse("2026-10-04T12:45:00+11:00");
  t.mock.timers.enable({ apis: ["Date"], now: sync });
  createLedger(db => {
    insertFacts(db, [
      { source: "codex", time: Date.parse("2026-10-04T00:15:00+10:30"), total: 3, cost: 1 },
      { source: "codex", time: sync, total: 7, cost: 2 },
    ]);
    put(db, "last_sync", sync);
  });
  const panel = readUsage({ panel: true, preset: "today" });
  assert.equal(panel.elapsedHours, 13);
  assert.equal(panel.sources[0].hourly[0].totalTokens, 3);
  assert.equal(panel.sources[0].hourly[12].totalTokens, 7);
  assert.equal(panel.sources[0].hourly[13], null);
});

test("mobile reads 60 local dates and aligns hourly devices across midnight without leaking either view", (t) => {
  fixture(t);
  const zone = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const sync = Date.parse("2026-12-09T17:17:00Z"); // 01:17 on the dashboard
  t.mock.timers.enable({ apis: ["Date"], now: sync });
  const hour = 3_600_000;
  const current = Date.parse("2026-12-09T17:00:00Z");
  const remote = Array.from({ length: 24 }, (_, index) => ({
    start: new Date(current + (index - 24) * hour).toISOString(),
    totalTokens: index === 22 ? 11 : 0, costUSD: index === 22 ? 0.01 : 0, costPartial: false,
  }));
  const hourlyTools = remote.map(({ totalTokens, costUSD, costPartial }) => totalTokens
    ? [{ source: "kimi", totalTokens, costUSD, costPartial, modelTokens: { remote: totalTokens } }] : []);
  createLedger((db) => {
    insertFacts(db, [
      { source: "codex", total: 1, cost: 0, time: current - 23 * hour - 1 },
      { source: "codex", total: 2, cost: 0, time: current - 23 * hour },
      { source: "codex", total: 3, cost: 0.00000017, time: current - hour - 1 },
      { source: "qoder", total: 4, cost: null, time: current - 2 * hour },
      { source: "kimi", total: 5, cost: null, time: current - hour },
      { source: "codex", total: 6, cost: 0, time: current },
      { source: "codex", total: 7, cost: null, time: current + 1, model: "unknown",
        session: "private-session", directory: "/private/project", agent: "private-agent" },
      { source: "claude", total: 8, cost: 1, time: Date.parse("2026-10-11T16:00:00Z") },
      { source: "claude", total: 99, cost: 1, time: Date.parse("2026-10-11T15:59:59Z") },
    ]);
    put(db, "last_sync", sync);
    insertPeer(db, "air@ssh", {
      ledger_id: "9dec80ed-ec83-4235-a83a-70ab79743966", lastSync: new Date(sync - hour).toISOString(),
      revision: 1, rows: [daily("kimi", 11, { date: "2026-12-09", costUSD: 0.01 })], hourly: remote, hourlyTools,
    });
  });
  const incoming = [{ ledger_id: "0cdf79d1-8758-4e06-8d49-431b9661f42c", lastSync,
    revision: 1, rows: [daily("codex", 21)] }];
  const options = { preset: "7d", incoming };
  const standard = readUsage(options);
  const mobile = readUsage({ ...options, mobile: true, hourly: true });
  assert.deepEqual([mobile.from, mobile.to, mobile.today], ["2026-10-12", date, date]);
  const [local, peer, legacy] = mobile.sources;
  assert.equal(local.totalTokens, 36);
  const today = local.daily.at(-1).tools;
  assert.deepEqual(today.map(({ modelCosts, cache, ...tool }) => tool), readUsage({ date }).sources[0].tools);
  assert.deepEqual(local.daily.at(-1).cache, { input: 18, read: 0, write: 0, savedUSD: null, partial: true });
  assert.deepEqual(local.hourly.at(-1).cache, { input: 13, read: 0, write: 0, savedUSD: null, partial: true });
  assert.deepEqual(today.find(tool => tool.id === "codex").modelCosts, { fixture: { costUSD: 0, costPartial: false } });
  assert.doesNotMatch(JSON.stringify(standard), /modelCosts/);
  assert.doesNotMatch(JSON.stringify(local.tools), /modelCosts/);
  assert.equal(legacy.hourly, null);
  assert.deepEqual(legacy.daily[0].tools, legacy.tools);
  assert.equal(local.hourly.length, 24);
  assert.equal(peer.hourly.length, 24);
  for (const [index, entry] of local.hourly.entries()) {
    assert.equal(entry.start, new Date(current + (index - 23) * hour).toISOString());
    assert.equal(peer.hourly[index].start, entry.start);
  }
  const values = ({ totalTokens, costUSD, costPartial }) => [totalTokens, costUSD, costPartial];
  assert.deepEqual(local.hourly.slice(0, 2).map(values), [[2, 0, false], [0, 0, false]]);
  assert.deepEqual(local.hourly.slice(-3).map(values), [
    [7, 0.00000017, true], [5, null, true], [13, 0, true],
  ]);
  assert.deepEqual(values(peer.hourly.at(-1)), [null, null, true]);
  assert.equal(Object.hasOwn(peer.hourly.at(-1), "tools"), false);
  assert.deepEqual(peer.hourly.at(-3).tools, [
    { id: "kimi", name: peer.tools[0].name, totalTokens: 11, costUSD: 0.01,
      costPartial: false, modelTokens: { remote: 11 } },
  ]);
  assert.deepEqual(local.hourly[1].tools, []);
  assert.deepEqual(local.hourly.at(-3).tools.map((tool) => [tool.id, ...values(tool)]),
    [["codex", 3, 0.00000017, false], ["qoder", 4, null, true]]);
  assert.deepEqual(local.hourly.at(-1).tools, [
    { id: "codex", name: local.tools.find((tool) => tool.id === "codex").name,
      totalTokens: 13, costUSD: 0, costPartial: true, modelTokens: { fixture: 6 },
      modelCosts: { fixture: { costUSD: 0, costPartial: false } } },
  ]);
  assert.doesNotMatch(JSON.stringify(mobile), /hourlyTools|private-session|private-agent|private\/project/);
  const old = { ...incoming[0], lastSync: peer.lastSync, hourly: remote };
  const withoutTools = (hours) => hours.map(({ tools, cache, ...totals }) => totals);
  for (const report of [old, { ...old, hourlyTools: hourlyTools.with(22, []) }]) {
    const remoteView = readUsage({ mobile: true, hourly: true, incoming: [report] }).sources[2];
    assert.deepEqual(remoteView.hourly, withoutTools(peer.hourly));
  }
  assert.equal(local.hourly.at(-3).totalTokens + peer.hourly.at(-3).totalTokens, 18);
  for (const args of [options, { date }, { preset: "today" }]) {
    const currentView = readUsage({ ...args, hourly: true });
    assert.deepEqual(currentView.sources[0].hourly, withoutTools(local.hourly));
    assert.deepEqual(currentView.sources[1].hourly, withoutTools(peer.hourly));
  }
  assert.equal(standard.sources.some((source) => "hourly" in source), false);
  assert.equal(standard.sources[0].daily.some((day) => "tools" in day), false);
  assert.deepEqual(readUsage({ ...options, external: true, mobile: true, hourly: true }),
    readUsage({ ...options, external: true }));
});

test("hourly distinguishes waiting ledgers from known zero and preserves both fall-back hours", (t) => {
  fixture(t);
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const sync = Date.parse("2026-11-01T06:45:00Z");
  const options = { preset: "7d", hourly: true };
  t.mock.timers.enable({ apis: ["Date"], now: sync });
  assert.equal(readUsage(options).sources[0].hourly, null);
  createLedger((db) => {
    insertFacts(db, []);
    put(db, "last_sync", sync);
  });
  assert.ok(readUsage(options).sources[0].hourly.every((entry) =>
    entry.totalTokens === 0 && entry.costUSD === 0 && !entry.costPartial));
  createLedger((db) => {
    insertFacts(db, [
      { source: "codex", total: 8, cost: 0.3, time: Date.parse("2026-11-01T05:10:00Z") },
      { source: "codex", total: 9, cost: 0.4, time: Date.parse("2026-11-01T06:10:00Z") },
    ]);
    const rev = revision(db, "fixture correction", {}, "fixture");
    db.prepare("INSERT INTO adjustments VALUES (?, 'codex', NULL, ?, 'fixture correction', NULL)")
      .run(rev, JSON.stringify({ source: "codex", time: sync, input: -2, output: 0,
        read: 0, write: 0, total: -2, cost: -0.1 }));
    put(db, "last_sync", sync);
  });
  assert.deepEqual(readUsage(options).sources[0].hourly.slice(-2), [
    { start: "2026-11-01T05:00:00.000Z", totalTokens: 8, costUSD: 0.3, costPartial: false },
    { start: "2026-11-01T06:00:00.000Z", totalTokens: 7, costUSD: 0.4 - 0.1, costPartial: false },
  ]);
  const panel = readUsage({ panel: true, preset: "today" });
  assert.equal(panel.hourStarts.length, 25);
  assert.deepEqual(panel.sources[0].hourly.slice(0, 4).map(h => h?.totalTokens ?? null), [0, 8, 7, null]);
  const tools = readUsage({ ...options, mobile: true }).sources[0].hourly.slice(-2).map((h) => h.tools[0]);
  assert.deepEqual(tools.map((tool) => [tool.totalTokens, tool.modelTokens]), [[8, { fixture: 8 }], [7, { fixture: 9 }]]);
});

test("mobile retains custom tool names and the correct hourly phase in fractional time zones", (t) => {
  const home = path.dirname(fixture(t));
  const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TZ: process.env.TZ };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, TZ: "Asia/Kathmandu" });
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const source = "custom-codex-012345abcdef";
  const name = "Other Codex";
  const config = path.join(home, ".ai", "aiusage");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, "sources.json"), JSON.stringify({
    version: 1, sources: [{ id: source, name, format: "codex", paths: ["~/second"] }],
  }));
  const sync = Date.parse("2026-12-10T07:25:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: sync });
  createLedger((db) => {
    insertFacts(db, [{ source, time: sync, total: 5, cost: 0.04 }]);
    put(db, "last_sync", sync);
  });
  const [local] = readUsage({ mobile: true, hourly: true }).sources;
  assert.equal(local.tools[0].name, name);
  assert.equal(local.daily[0].tools[0].name, name);
  assert.deepEqual(local.hourly.at(-1), {
    start: "2026-12-10T07:15:00.000Z", totalTokens: 5, costUSD: 0.04, costPartial: false,
    cache: { input: 5, read: 0, write: 0, savedUSD: null, partial: true },
    tools: [{ id: source, name, totalTokens: 5, costUSD: 0.04, costPartial: false, modelTokens: { fixture: 5 },
      modelCosts: { fixture: { costUSD: 0.04, costPartial: false } } }],
  });
  process.env.TZ = "UTC";
  const incoming = [{ ledger_id: "9dec80ed-ec83-4235-a83a-70ab79743966", lastSync: local.lastSync,
    revision: 1, rows: [daily(source, 5)], hourly: local.hourly.map(({ tools, cache, ...hour }) => hour) }];
  const [, remote] = readUsage({ mobile: true, hourly: true, incoming }).sources;
  assert.equal(remote.hourly, null);
  assert.equal(remote.daily[0].tools[0].name, name);
  assert.equal(remote.totalTokens, 5);
});

test("reads exactly the selected local day and reports partial and unavailable USD separately", (t) => {
  fixture(t);
  t.mock.method(Date, "now", () => Date.parse(lastSync) + 3 * 3_600_000);
  const id = createLedger((db) => insertFacts(db, [
    { source: "claude", total: 31, cost: 1.25 },
    { source: "claude", total: 10, cost: null },
    { source: "claude", total: 100, cost: 12, day: 11 },
    { source: "codex", total: 20, cost: 0 },
    { source: "codex", total: 21, cost: null },
    { source: "kimi", total: 1, cost: null },
    { source: "qoder", total: 0, cost: null, plan: "token-plan" },
    { source: "workbuddy", total: 8, cost: null, credits: 1.5 },
    { source: "zcode", total: 9, cost: 0 },
  ]));

  assert.deepEqual(readUsage({ date, prefs: { [id]: { name: "Mini", hidden: true } } }), {
    date, lastSync, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    staleAfterSeconds: 7200, autoRefreshSeconds: 0,
    sources: [{
      id, name: "Mini", hidden: true, kind: "local", lastSync, stale: true, receivedAt: null, state: "ready",
      totalTokens: 100, costUSD: 1.25, costPartial: true,
      tools: [
        { id: "claude", name: "Claude Code", totalTokens: 41, costUSD: 1.25, costPartial: true,
          modelTokens: { fixture: 41 }, requests: 2, credits: null, tokenPlanRequests: null },
        { id: "codex", name: "Codex", totalTokens: 41, costUSD: 0, costPartial: true,
          modelTokens: { fixture: 41 }, requests: 2, credits: null, tokenPlanRequests: null },
        { id: "kimi", name: "Kimi Work", totalTokens: 1, costUSD: null, costPartial: true,
          modelTokens: { fixture: 1 }, requests: 1, credits: null, tokenPlanRequests: null },
        { id: "qoder", name: "Qoder", totalTokens: 0, costUSD: null, costPartial: true,
          modelTokens: { fixture: 0 }, requests: 1, credits: null, tokenPlanRequests: 1 },
        { id: "workbuddy", name: "WorkBuddy", totalTokens: 8, costUSD: null, costPartial: true,
          modelTokens: { fixture: 8 }, requests: 1, credits: 1.5, tokenPlanRequests: null },
        { id: "zcode", name: "ZCode", totalTokens: 9, costUSD: 0, costPartial: false,
          modelTokens: { fixture: 9 }, requests: 1, credits: null, tokenPlanRequests: null },
      ],
    }],
  });

  const [empty] = readUsage({ date: "2026-12-09" }).sources;
  assert.equal(empty.state, "no_usage");
  assert.equal(empty.totalTokens, 0);
  assert.equal(empty.costUSD, 0);
  assert.equal(empty.stale, true);
  assert.equal(empty.costPartial, false);
});

test("selected day preserves active corrections and matches CLI storage order across a DST day", (t) => {
  fixture(t);
  const oldZone = process.env.TZ;
  process.env.TZ = "America/New_York";
  t.after(() => {
    if (oldZone === undefined) delete process.env.TZ;
    else process.env.TZ = oldZone;
  });
  const { query } = require("../lib/ledger-query.js");
  const day = "2026-11-01";
  createLedger((db) => {
    insertFacts(db, [
      { source: "codex", total: 60, cost: 0.6, time: Date.parse("2026-11-01T03:59:59Z") },
      { source: "codex", total: 12, cost: 0.1, time: Date.parse("2026-11-01T04:00:00Z") },
      { source: "codex", total: 15, cost: 0.2, time: Date.parse("2026-11-02T04:59:59Z") },
      { source: "codex", total: 30, cost: 0.3, time: Date.parse("2026-11-02T05:00:00Z") },
      { source: "codex", total: 70, cost: 0.7, time: Date.parse("2026-11-03T05:00:00Z") },
    ]);
    const adjustment = revision(db, "fixture correction", {}, "fixture");
    db.prepare("INSERT INTO adjustments VALUES (?, 'codex', NULL, ?, 'fixture correction', NULL)")
      .run(adjustment, JSON.stringify({ source: "codex", time: Date.parse("2026-11-01T07:00:00Z"),
        input: -2, output: 0, read: 0, write: 0, total: -2, cost: -0.03 }));
    assert.deepEqual(query(db, { day }).rows, query(db).rows.filter((row) => row.date === day));
    const dateRange = { from: day, to: "2026-11-02" };
    assert.deepEqual(query(db, { dateRange }).rows,
      query(db).rows.filter((row) => row.date >= dateRange.from && row.date <= dateRange.to));
  });
  assert.equal(readUsage({ date: day }).sources[0].totalTokens, 25);
});

test("aggregates a sparse range and retains known zero and unavailable prices per day and tool", (t) => {
  fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 10, 12) });
  createLedger((db) => insertFacts(db, [
    { source: "codex", total: 20, cost: null, day: 7 },
    { source: "dsh", total: 6, cost: null, day: 7 },
    { source: "zcode", total: 5, cost: 1.25, day: 8 },
    { source: "codex", total: 21, cost: 0 },
    { source: "claude", total: 0, cost: 0 },
    { source: "claude", total: 12, cost: 10, day: 11 },
  ]));

  const response = readUsage({ from: "2026-12-07", to: date });
  assert.deepEqual([response.from, response.to, response.today], ["2026-12-07", date, date]);
  const [local] = response.sources;
  assert.deepEqual([local.state, local.totalTokens, local.costUSD, local.costPartial], ["ready", 52, 1.25, true]);
  assert.deepEqual(local.daily, [
    { date: "2026-12-07", totalTokens: 26, costUSD: null, costPartial: true },
    { date: "2026-12-08", totalTokens: 5, costUSD: 1.25, costPartial: false },
    { date, totalTokens: 21, costUSD: 0, costPartial: false },
  ]);
  assert.deepEqual(local.tools.map(({ id, totalTokens, costUSD, costPartial }) => (
    [id, totalTokens, costUSD, costPartial]
  )).sort(), [
    ["claude", 0, 0, false],
    ["codex", 41, 0, true],
    ["dsh", 6, null, true],
    ["zcode", 5, 1.25, false],
  ]);
  const codex = local.tools.find(({ id }) => id === "codex");
  assert.deepEqual([codex.requests, codex.modelTokens, codex.credits], [2, { fixture: 41 }, null]);
  for (const { date } of local.daily) {
    const [{ daily, ...rangeSource }] = readUsage({ from: date, to: date }).sources;
    assert.deepEqual(rangeSource, readUsage({ date }).sources[0]);
    const { totalTokens, costUSD, costPartial } = rangeSource;
    assert.deepEqual(daily, [{ date, totalTokens, costUSD, costPartial }]);
  }
  const [empty] = readUsage({ preset: "yesterday" }).sources;
  assert.deepEqual([empty.state, empty.costUSD, empty.daily], ["no_usage", 0, []]);
});

test("key-bound HTTPS usage wins a UUID collision and retains its own names and preferences", (t) => {
  fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 10, 12) });
  writePeerConfig({ id: "local@mini", receiveFrom: ["air@ssh", "waiting@ssh"] });
  const airId = "9dec80ed-ec83-4235-a83a-70ab79743966";
  const olderId = "0cdf79d1-8758-4e06-8d49-431b9661f42c";
  const recentId = "4c7a4ebe-1a57-40de-b006-58751b131e87";
  const localId = createLedger((db) => {
    insertFacts(db, [{ source: "codex", total: 6, cost: 0 }]);
    insertPeer(db, "air@ssh", {
      ledger_id: airId, hostName: "air-host.local", lastSync: "2026-12-10T09:01:00.000Z", revision: 999,
      rows: [daily("claude", 12), daily("codex", 70, { date: "2026-12-11" })],
    });
    insertPeer(db, "no-longer-listed@ssh", {
      ledger_id: olderId, lastSync, revision: 11, rows: [daily("kimi", 4)],
    });
  });
  const incoming = [
    { ledger_id: localId, lastSync, receivedAt, revision: 11, rows: [daily("claude", 99)] },
    {
      ledger_id: airId, lastSync, receivedAt, revision: 12, name: "Signed Air",
      rows: [
        { date, source: "zcode", totalTokens: 22, costUSD: 0, costPartial: true },
        { date: "2026-12-08", source: "zcode", totalTokens: 13, costUSD: null, costPartial: true },
      ],
    },
    {
      ledger_id: airId, lastSync: "2026-12-10T08:00:00.000Z", receivedAt, revision: 13,
      rows: [daily("zcode", 99)],
    },
    {
      ledger_id: recentId, lastSync, receivedAt, revision: 5, name: "Work Laptop",
      rows: [{ date, source: "kimi", totalTokens: 54, costUSD: null, costPartial: true }],
    },
  ];
  const response = readUsage({ date, incoming, prefs: { "peer:air@ssh": { name: "SSH claimant", hidden: true } } });
  assert.deepEqual(response.sources.map(({ id, name, kind, totalTokens, state }) => (
    [id, name, kind, totalTokens, state]
  )), [
    [localId, os.hostname(), "local", 6, "ready"],
    [airId, "Signed Air", "https", 22, "ready"],
    [olderId, "ssh", "peer", 4, "ready"],
    [recentId, "Work Laptop", "https", 54, "ready"],
    ["peer:waiting@ssh", "ssh", "peer", 0, "waiting"],
  ]);
  assert.equal(response.sources[1].receivedAt, receivedAt);
  assert.equal(response.sources[1].hidden, false);
  assert.equal(response.sources[1].costUSD, 0);
  assert.equal(response.sources[1].costPartial, true);
  assert.equal(response.sources[3].costUSD, null);
  assert.equal(response.sources[3].costPartial, true);
  const ranged = readUsage({ preset: "7d", incoming, prefs: { [airId]: { name: "Air", hidden: true } } });
  const [, rangedAir] = ranged.sources;
  assert.deepEqual([rangedAir.name, rangedAir.hidden, rangedAir.kind, rangedAir.totalTokens], ["Air", true, "https", 35]);
  assert.deepEqual(rangedAir.daily, [
    { date: "2026-12-08", totalTokens: 13, costUSD: null, costPartial: true },
    { date, totalTokens: 22, costUSD: 0, costPartial: true },
  ]);
  assert.deepEqual(ranged.sources.at(-1).daily, []);
  const [, ssh] = readUsage({ date }).sources;
  assert.equal(ssh.kind, "peer");
  assert.equal(ssh.name, "air-host.local");
  const directory = readSourceDirectory().sources.find((source) => source.id === "claude");
  assert.deepEqual(directory.devices.map(({ name }) => name), [os.hostname(), "air-host.local"]);
  for (const response of [readUsage({ date, external: true }), readSourceDirectory({ external: true })]) {
    assert.doesNotMatch(JSON.stringify(response), /air-host\.local/);
  }
  assert.equal(ssh.totalTokens, 12);
  const [, revoked] = readUsage({ date, incoming: [{ ...incoming[1], signedAuthorized: false }] }).sources;
  assert.equal(revoked.kind, "peer");
  assert.equal(revoked.totalTokens, 12);
  const retained = readUsage({ date, incoming: [{ ...incoming[3], signedAuthorized: false }] }).sources
    .find(({ id }) => id === recentId);
  assert.equal(retained.kind, "https");
  assert.equal(retained.totalTokens, 54);
  const [renamedLocal, renamedAir] = readUsage({
    date,
    prefs: {
      local: { name: "Local workstation" },
      [localId]: { hidden: true },
      "peer:air@ssh": { name: "Air", hidden: true },
      [airId]: { name: "Air", hidden: false },
    },
  }).sources;
  assert.deepEqual([renamedLocal.name, renamedLocal.hidden], ["Local workstation", true]);
  assert.deepEqual([renamedAir.name, renamedAir.hidden], ["Air", false]);
});

test("shows waiting sources without opening or creating a missing ledger", (t) => {
  const ledger = fixture(t);
  writePeerConfig({ id: "local@mini", receiveFrom: ["air@ssh"] });
  const result = readUsage({ date });
  assert.deepEqual(result.sources.map(({ id, state, costUSD, lastSync }) => [id, state, costUSD, lastSync]), [
    ["local", "waiting", null, null],
    ["peer:air@ssh", "waiting", null, null],
  ]);
  assert.equal(fs.existsSync(ledger), false);

  const id = createLedger(() => {});
  assert.equal(readUsage({ date }).sources[0].id, id);
  assert.equal(readUsage({ date }).sources[0].state, "waiting");
});

test("source directory distinguishes missing logs, partial evidence and stale devices", (t) => {
  fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-10T10:30:00.000Z") });
  createLedger((db) => {
    const save = db.prepare("INSERT INTO collector_sources VALUES (?,?,?,?)");
    save.run("codex", Date.parse(lastSync), "ready", "{}");
    save.run("qoder", Date.parse(lastSync), "partial", '{"incomplete-file":1}');
    save.run("pi", null, "missing", "{}");
  });
  const incoming = [{
    ledger_id: "7e71291e-6e4a-4442-aff1-958a17f4f1fe", lastSync: "2026-12-10T10:15:00.000Z",
    revision: 1, name: "Remote device", rows: [daily("codex", 8), daily("opencode", 12)],
  }];
  const { sources } = readSourceDirectory({ incoming });
  assert.equal(sources.length, 10);
  const byId = new Map(sources.map((source) => [source.id, source]));
  assert.deepEqual(byId.get("codex").devices.map(({ status }) => status), ["stale", "ready"]);
  assert.equal(byId.get("codex").status, "ready");
  assert.equal(byId.get("qoder").status, "partial");
  assert.deepEqual(byId.get("qoder").issues, { "incomplete-file": 1 });
  assert.equal(byId.get("pi").status, "missing");
  assert.equal(byId.get("claude").status, "waiting");
  const openCode = byId.get("opencode");
  assert.equal(openCode.name, "OpenCode");
  assert.deepEqual(openCode.versions, ["OpenCode SQLite v1 / v2"]);
  assert.equal(openCode.status, "ready");
  assert.deepEqual(openCode.devices.map(({ kind, status }) => [kind, status]), [["local", "waiting"], ["https", "ready"]]);
  const [, remote] = readUsage({ date, incoming }).sources;
  assert.deepEqual(widgetLeaders(remote.tools).topAgent, { name: "OpenCode", totalTokens: 12 });
  assert.match(byId.get("codex").paths[0], /^~\//);
});

test("defaults to the process-local calendar day and validates explicit dates", (t) => {
  fixture(t);
  const previousTimezone = process.env.TZ;
  process.env.TZ = "Asia/Singapore";
  t.after(() => {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  });
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T16:30:00Z") });
  assert.equal(readUsage().date, date);
  assert.equal(readUsage({ date: "2028-02-29" }).date, "2028-02-29");
  assert.throws(() => readUsage({ date: "2026-02-29" }), RangeError);
  assert.throws(() => readUsage({ date: "20261210" }), RangeError);
  for (const [preset, from, to] of [
    ["today", date, date],
    ["yesterday", "2026-12-09", "2026-12-09"],
    ["7d", "2026-12-04", date],
    ["30d", "2026-11-11", date],
    ["90d", "2026-09-12", date],
  ]) {
    const range = readUsage({ preset });
    assert.deepEqual([range.from, range.to, range.today], [from, to, date]);
  }
});
