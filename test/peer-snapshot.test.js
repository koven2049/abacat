"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createPublicKey, randomBytes, randomUUID, verify } = require("node:crypto");
const { once } = require("node:events");
const { gunzipSync } = require("node:zlib");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { put, openLedger, revision } = require("../lib/ledger-store.js");
const { listPeerReports, queryPeerReport, writePeerConfig } = require("../lib/ledger-peer.js");
const { query } = require("../lib/ledger-query.js");
const { sessionId, recentTaskCoverage } = require("../lib/session-report.js");
const { acceptSnapshot, snapshotPayload, validateSnapshot } = require("../lib/snapshot.js");
const { setPassword } = require("../dashboard/auth.js");
const { createServer } = require("../dashboard/server.js");
const { adminReport, publicSummary } = require("../dashboard/tasks.js");

const syncAt = "2024-08-01T12:00:00.000Z";
const directory = path.resolve(__dirname, "..");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-snapshot-"));
  const file = path.join(home, "ledger.sqlite3");
  const previous = process.env.AIUSAGE_LEDGER_DB;
  process.env.AIUSAGE_LEDGER_DB = file;
  t.after(() => {
    if (previous === undefined) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, file };
}

function insertFact(db, rev, date, model = "fixture", key = date) {
  const row = { source: "codex", model, time: Date.parse(date + "T12:00:00Z"),
    total: 12, input: 12, output: 0, write: 0, read: 0, cost: 0.125 };
  db.prepare("INSERT INTO facts VALUES (?,?,?,NULL,?)").run("codex", key, rev, JSON.stringify(row));
}

const encode = (report, version, window, part) => Buffer.from(JSON.stringify({ version, report, window, part }));
const compactPayload = (db, previous, limit) => snapshotPayload(db, previous, encode, 2, limit, undefined, { compact: true });
const sentCheckpoint = ({ report, checkpoint }) => ({
  revision: report.revision, lastSync: report.lastSync, fullAt: Date.now(), checkpoint,
});

function insertTaskFixture(db) {
  const { schema } = require("../lib/task-history.js");
  schema(db);
  const now = Date.now();
  db.prepare(`INSERT INTO task_sessions (file_id,source,session,title,first_at,last_at)
    VALUES ('fixture','codex','private-session-0','private title',?,?)`).run(now, now);
}

test("daily and hourly models omit private labels without dropping totals", (t) => {
  fixture(t);
  const db = openLedger(true);
  try {
    const rev = revision(db, "fixture", {}, "fixture");
    put(db, "last_sync", Date.parse(syncAt));
    const models = ["provider/model", "unknown", "<synthetic>", "/private/project", "~/folder",
      "C:\\private\\work", "https://user:password@example.test/private", "private\nentry",
      "private\u202eentry", "models/private.gguf", "x".repeat(257)];
    const insert = db.prepare("INSERT INTO facts VALUES ('codex',?,?,NULL,?)");
    for (const [index, model] of models.entries()) {
      insert.run(String(index), rev, JSON.stringify({ source: "codex", model, time: Date.parse(syncAt),
        total: 1, input: 1, output: 0, write: 0, read: 0, cost: 0, session: "private-session" }));
    }
    const { report } = snapshotPayload(db, {}, encode);
    assert.deepEqual(report.rows[0].models, ["<synthetic>", "provider/model", "unknown"]);
    assert.deepEqual(report.rows[0].modelTokens, { "provider/model": 1 });
    assert.deepEqual(report.rows[0].modelCosts, { "provider/model": { costUSD: 0, costPartial: false } });
    assert.equal(report.rows[0].totalTokens, models.length);
    assert.equal(report.rows[0].requests, models.length);
    assert.equal(report.rows[0].costUSD, 0);
    assert.equal(report.hourly.at(-1).totalTokens, models.length);
    assert.deepEqual(report.hourlyTools.at(-1), [{ source: "codex", totalTokens: models.length,
      costUSD: 0, costPartial: false, modelTokens: { "provider/model": 1 } }]);
    assert.deepEqual(report.hourlyModelCosts.at(-1), { codex: { "provider/model": { costUSD: 0, costPartial: false } } });
    validateSnapshot({ ...report, window: null }, { version: 2, ssh: true });
    const [row] = report.rows;
    for (const model of models.slice(3)) {
      for (const invalid of [
        { models: [model] },
        { modelTokens: { [model]: 1 }, modelCosts: { [model]: { costUSD: 0, costPartial: false } } },
        { modelCosts: { [model]: { costUSD: 0, costPartial: false } } },
      ]) {
        for (const ssh of [false, true])
          assert.throws(() => validateSnapshot({ ...report, window: null, rows: [{ ...row, ...invalid }] },
            { version: 2, ssh }), /Invalid daily snapshot/);
      }
    }
  } finally { db.close(); }
});

test("a large day drops optional sessions before giving up daily totals", t => {
  fixture(t);
  const db = openLedger(true);
  t.after(() => db.close());
  const rev = revision(db, "fixture", {}, "fixture");
  put(db, "last_sync", Date.parse(syncAt));
  const insert = db.prepare("INSERT INTO facts VALUES ('codex',?,?,NULL,?)");
  for (let i = 0; i < 25; i++) {
    insert.run(String(i), rev, JSON.stringify({ source: "codex", model: "fixture", time: Date.parse(syncAt),
      session: "private-session-" + i, total: 1, input: 1, output: 0, write: 0, read: 0, cost: 0 }));
  }
  const full = snapshotPayload(db, {}, encode);
  assert.equal(full.report.rows[0].sessionUsage.length, 25);
  assert.doesNotMatch(full.parts[0].body.toString(), /private-session/);
  const compact = snapshotPayload(db, {}, encode, 2, 1500);
  assert.ok(compact.parts[0].body.length <= 1500);
  const [row] = compact.report.rows;
  assert.equal(row.totalTokens, 25);
  assert.equal(row.cache.input, 25);
  assert.equal(row.sessionUsage, undefined);
  validateSnapshot({ ...compact.report, window: null }, { version: 2, ssh: true });
  const legacy = snapshotPayload(db, {}, encode, 1);
  assert.equal(legacy.report.rows[0].sessionUsage, undefined);
  assert.equal(legacy.report.rows[0].cache, undefined);
  assert.equal(legacy.report.hourlyCache, undefined);
});

test("reading a saved legacy snapshot removes private model names", (t) => {
  fixture(t);
  const db = openLedger(true);
  try {
    const amounts = { totalTokens: 5, costUSD: 0.25, costPartial: false };
    const modelTokens = { "provider/model": 2, "/private/model.gguf": 3 };
    const modelCosts = Object.fromEntries(Object.keys(modelTokens).map((name) =>
      [name, { costUSD: 0.125, costPartial: false }]));
    const old = {
      rows: [{ source: "codex", date: "2024-08-01", ...amounts,
        models: Object.keys(modelTokens), modelTokens, modelCosts }],
      hourlyTools: [[{ source: "codex", ...amounts, modelTokens }]],
      hourlyModelCosts: [{ codex: modelCosts }],
    };
    db.exec("CREATE TABLE peer_reports(peer TEXT PRIMARY KEY, last_sync INTEGER, received_at INTEGER, report TEXT)");
    const time = Date.parse(syncAt);
    db.prepare("INSERT INTO peer_reports VALUES (?,?,?,?)").run("legacy", time, time, JSON.stringify(old));
    const report = queryPeerReport(db, { peer: "legacy", hourly: true });
    const [day] = report.rows;
    assert.equal(day.totalTokens, amounts.totalTokens);
    assert.equal(day.costUSD, amounts.costUSD);
    assert.deepEqual(day.models, ["provider/model"]);
    assert.deepEqual(day.modelTokens, { "provider/model": 2 });
    assert.deepEqual(report.hourlyTools[0][0].modelTokens, day.modelTokens);
    assert.deepEqual(report.hourlyModelCosts[0].codex, day.modelCosts);
    assert.ok(!JSON.stringify(report).includes("/private/"));
    assert.equal(db.prepare("SELECT report FROM peer_reports").get().report, JSON.stringify(old));
  } finally { db.close(); }
});

test("backfilling an older session refreshes the snapshot without a billing revision", t => {
  fixture(t);
  const db = openLedger(true);
  try {
    const rev = revision(db, "fixture", {}, "fixture");
    insertFact(db, rev, "2024-01-01");
    put(db, "last_sync", Date.parse(syncAt) + 100);
    const previous = { revision: rev, lastSync: syncAt, fullAt: Date.now() };
    db.exec("CREATE TABLE session_history_changes(date TEXT PRIMARY KEY, updated_at INTEGER NOT NULL)");
    const mark = db.prepare("INSERT INTO session_history_changes VALUES (?,?)");
    mark.run("2024-07-31", Date.parse(syncAt) + 1);
    assert.equal(snapshotPayload(db, previous, encode).full, false);
    mark.run("2024-01-01", Date.parse(syncAt) + 1);
    assert.equal(snapshotPayload(db, previous, encode).full, true);
    previous.lastSync = new Date(Date.parse(syncAt) + 100).toISOString();
    assert.equal(snapshotPayload(db, previous, encode).full, false);
  } finally { db.close(); }
});

test("compact snapshots replace only changed days, including deletions, and keep the hourly report", t => {
  fixture(t);
  const db = openLedger(true);
  t.after(() => db.close());
  const rev = revision(db, "fixture", {}, "fixture");
  const now = Date.parse(syncAt);
  put(db, "last_sync", now);
  for (const date of ["2024-01-01", "2024-07-21", "2024-07-25", "2024-07-28", "2024-07-31"])
    insertFact(db, rev, date);
  const full = compactPayload(db, {});
  const previous = sentCheckpoint(full);
  assert.equal(full.full, true);
  assert.equal(Object.keys(full.checkpoint.days).length, 90);
  assert.doesNotMatch(JSON.stringify(full.checkpoint), /fixture|codex/);
  assert.doesNotMatch(full.parts[0].body.toString(), /checkpoint/);

  const quiet = compactPayload(db, previous);
  const quietWindow = JSON.parse(quiet.parts[0].body).window;
  assert.equal(quietWindow.from, quietWindow.to);
  assert.deepEqual(quiet.report.rows, []);
  assert.deepEqual(quiet.checkpoint, full.checkpoint);
  for (const key of ["hourly", "hourlyTools", "hourlyModelCosts", "hourlyCache", "earlierHourly"])
    assert.deepEqual(quiet.report[key], full.report[key]);

  db.prepare("UPDATE facts SET payload=json_set(payload,'$.model','corrected') WHERE key='2024-07-21'").run();
  const corrected = compactPayload(db, previous);
  const correctedDate = corrected.report.rows[0].date;
  assert.equal(corrected.report.revision, previous.revision);
  assert.equal(corrected.report.lastSync, previous.lastSync);
  assert.deepEqual(corrected.report.rows.map(row => row.models), [["corrected"]]);
  assert.deepEqual(JSON.parse(corrected.parts[0].body).window, { from: correctedDate, to: correctedDate });

  const deletion = revision(db, "fixture correction", {}, "fixture");
  const removedDate = full.report.rows.find(row => row.date > "2024-07-26" && row.date < "2024-07-30").date;
  db.prepare("UPDATE facts SET until_rev=? WHERE key='2024-07-28'").run(deletion);
  put(db, "last_sync", now + 1_000);
  const changed = compactPayload(db, previous);
  const { window } = JSON.parse(changed.parts[0].body);
  assert.deepEqual(window, { from: correctedDate, to: removedDate });
  assert.equal(changed.checkpoint.days[removedDate], null);
  const { report: merged } = acceptSnapshot(full.report, null, changed.report, { window });
  assert.deepEqual(merged.rows.map(({ date, models }) => ({ date, models })),
    full.report.rows.filter(row => row.date !== removedDate).map(({ date, models }) =>
      ({ date, models: date === correctedDate ? ["corrected"] : models })));

  const damaged = structuredClone(previous);
  delete damaged.checkpoint.days[removedDate];
  const fallback = compactPayload(db, damaged);
  assert.deepEqual(fallback.report.rows, snapshotPayload(db, previous, encode).report.rows);
  assert.equal(Object.keys(fallback.checkpoint.days).length, 90);

  const backfill = revision(db, "fixture backfill", {}, "fixture");
  insertFact(db, backfill, "2024-01-02");
  assert.equal(compactPayload(db, previous).full, true);
  assert.equal(compactPayload(db, { ...previous, fullAt: Date.now() - 7 * 86_400_000 }).full, true);
});

test("compact checkpoints only acknowledge details included after size fitting", t => {
  fixture(t);
  const db = openLedger(true);
  t.after(() => db.close());
  const rev = revision(db, "fixture", {}, "fixture");
  put(db, "last_sync", Date.parse(syncAt));
  const insert = db.prepare("INSERT INTO facts VALUES ('codex',?,?,NULL,?)");
  for (let i = 0; i < 25; i++) {
    insert.run(String(i), rev, JSON.stringify({ source: "codex", model: "fixture", time: Date.parse(syncAt),
      session: "private-session-" + i, total: 1, input: 1, output: 0, write: 0, read: 0, cost: 0 }));
  }
  insertTaskFixture(db);
  const fitted = compactPayload(db, {}, 1500);
  assert.ok(fitted.parts[0].body.length <= 1500);
  assert.equal(fitted.report.rows[0].sessionUsage, undefined);
  assert.equal(fitted.report.taskSessions, undefined);
  assert.equal(fitted.checkpoint.taskSessions, null);

  const restored = compactPayload(db, sentCheckpoint(fitted));
  assert.equal(restored.report.rows[0].sessionUsage.length, 25);
  assert.equal(restored.report.taskSessions.length, 1);
  assert.match(restored.checkpoint.taskSessions, /^[a-f0-9]{64}$/);
  const quiet = compactPayload(db, sentCheckpoint(restored));
  assert.equal(quiet.report.taskSessions, undefined);
  assert.deepEqual(quiet.checkpoint, restored.checkpoint);

  db.prepare("UPDATE task_sessions SET category=1").run();
  const changed = compactPayload(db, sentCheckpoint(restored));
  assert.equal(changed.report.taskSessions[0].category, 1);
  assert.notEqual(changed.checkpoint.taskSessions, restored.checkpoint.taskSessions);
});

test("snapshot planning detects a concurrent backdated revision and includes the correction", (t) => {
  fixture(t);
  const writer = openLedger(true);
  const original = revision(writer, "fixture", {}, "fixture");
  insertFact(writer, original, "2024-01-01");
  insertFact(writer, original, "2024-07-31");
  put(writer, "last_sync", Date.parse(syncAt));
  const reader = openLedger();
  try {
    const previous = { revision: original, lastSync: syncAt, fullAt: Date.now() };
    const incremental = snapshotPayload(reader, previous, encode);
    assert.equal(incremental.full, false);
    assert.equal(incremental.report.hourly.length, 24);
    assert.equal(incremental.report.hourly.every((row) => row.totalTokens === 0 && row.costUSD === 0), true);
    assert.deepEqual(incremental.report.hourlyTools, Array.from({ length: 24 }, () => []));
    assert.deepEqual(incremental.report.hourlyModelCosts, Array.from({ length: 24 }, () => ({})));
    const { earlierHourly } = incremental.report;
    assert.equal(earlierHourly.length, 25);
    const first = Date.parse(incremental.report.hourly[0].start);
    assert.deepEqual(earlierHourly.map(({ start }) => Date.parse(start)),
      Array.from({ length: 25 }, (_, index) => first + (index - 25) * 3_600_000));
    assert.deepEqual(earlierHourly.at(-1), { start: new Date(first - 3_600_000).toISOString(),
      totalTokens: 12, costUSD: 0.125, costPartial: false });
    const day = new Date(Date.parse(syncAt)).toLocaleDateString("sv-SE");
    const dayReport = query(reader, { hourly: true, earlierHourly: true, day });
    assert.deepEqual(dayReport.earlierHourly, earlierHourly);
    assert.deepEqual(dayReport.hourly, incremental.report.hourly);
    assert.deepEqual(dayReport.rows, []);
    assert.equal(Object.hasOwn(query(reader, { hourly: true, day }), "earlierHourly"), false);
    assert.doesNotMatch(snapshotPayload(reader, previous, encode, 1).parts[0].body.toString(), /"hourly|"earlierHourly/);
    assert.deepEqual(incremental.report.rows.map(({ date }) => date), ["2024-07-31"]);

    let corrected = false;
    const race = {
      prepare: reader.prepare.bind(reader),
      exec(sql) {
        if (sql === "BEGIN" && !corrected) {
          corrected = true;
          writer.exec("BEGIN IMMEDIATE");
          const rev = revision(writer, "Backdated correction", {}, "fixture");
          writer.prepare("UPDATE facts SET until_rev=? WHERE key=?").run(rev, "2024-01-01");
          insertFact(writer, rev, "2024-01-02");
          writer.exec("COMMIT");
        }
        return reader.exec(sql);
      },
    };
    const correctedPayload = snapshotPayload(race, previous, encode);
    assert.equal(correctedPayload.full, true);
    assert.equal(correctedPayload.report.revision, original + 1);
    assert.deepEqual(correctedPayload.report.rows.map(({ date }) => date), ["2024-01-02", "2024-07-31"]);
  } finally {
    reader.close();
    writer.close();
  }
});

test("oversized full snapshots partition complete sorted days under the wire limit", (t) => {
  fixture(t);
  const db = openLedger(true);
  try {
    const rev = revision(db, "fixture", {}, "fixture");
    put(db, "last_sync", Date.parse(syncAt));
    for (const date of ["2024-01-01", "2024-01-03", "2024-04-21", "2024-07-31"]) {
      insertFact(db, rev, date, "m".repeat(256));
    }
    const limit = 1850;
    const plan = snapshotPayload(db, {}, encode, 2, limit);
    assert.equal(plan.version, 3);
    assert.equal(plan.full, true);
    assert.ok(plan.parts.length >= 2);
    const collected = [];
    for (const [index, { body }] of plan.parts.entries()) {
      assert.ok(body.length <= limit);
      const { version, report, window, part } = JSON.parse(body);
      assert.equal(version, 3);
      assert.deepEqual(part, { index, count: plan.parts.length });
      assert.equal(window.from, report.rows[0].date);
      assert.equal(window.to, report.rows.at(-1).date);
      assert.equal(report.revision, rev);
      collected.push(...report.rows);
    }
    assert.deepEqual(collected, plan.report.rows);
    assert.throws(() => snapshotPayload(db, {}, encode, 1, limit), /legacy receiver/);
    assert.throws(() => snapshotPayload(db, {}, encode, 2, 600), /single snapshot day/);
  } finally {
    db.close();
  }
});

test("multipart snapshots drop tool detail first when only hourly totals fit in the last part", (t) => {
  fixture(t);
  const db = openLedger(true);
  try {
    const rev = revision(db, "fixture", {}, "fixture");
    put(db, "last_sync", Date.parse(syncAt));
    for (const letter of "abcdef") insertFact(db, rev, "2024-01-01", letter.repeat(256), letter);
    insertFact(db, rev, "2024-08-01", "d".repeat(256));
    insertTaskFixture(db);
    const { hourlyTools, hourlyModelCosts, taskSessions, ...totals } = snapshotPayload(db, {}, encode).report;
    const last = totals.rows.at(-1);
    const limit = encode({ ...totals, rows: [last] }, 3, { from: last.date, to: last.date },
      { index: 1, count: 2 }).length;
    const plan = compactPayload(db, {}, limit);
    assert.equal(plan.version, 3);
    assert.equal(plan.parts.length, 2);
    const [first, second] = plan.parts.map(({ body }) => JSON.parse(body).report);
    assert.equal(first.hourly, undefined);
    assert.equal(first.earlierHourly, undefined);
    assert.equal(first.hourlyTools, undefined);
    assert.equal(first.hourlyModelCosts, undefined);
    assert.deepEqual(second.hourly, totals.hourly);
    assert.deepEqual(second.earlierHourly, totals.earlierHourly);
    assert.equal(second.hourlyTools, undefined);
    assert.equal(second.hourlyModelCosts, undefined);
    assert.equal(taskSessions.length, 1);
    assert.equal(second.taskSessions, undefined);
    assert.equal(plan.checkpoint.taskSessions, null);
    assert.deepEqual([...first.rows, ...second.rows], totals.rows);
  } finally { db.close(); }
});

test("HTTPS drops hourly extensions in order and retries old receivers with daily rows", async (t) => {
  const { home } = fixture(t);
  const { keypair, pushSnapshot } = require("../dashboard/transfer.js");
  const key = path.join(home, "fixture.aiusage-signing.pem");
  const passphrase = "synthetic compatibility test";
  keypair(key, passphrase);
  const db = openLedger(true);
  try {
    const rev = revision(db, "fixture", {}, "fixture");
    put(db, "last_sync", Date.parse(syncAt));
    insertFact(db, rev, "2024-08-01");
    const full = snapshotPayload(db, {}, encode);
    const { hourlyModelCosts, ...counts } = full.report;
    const countsOnly = snapshotPayload(db, {}, encode, 2, encode(counts, 2, null).length);
    assert.deepEqual(countsOnly.report.hourlyTools, counts.hourlyTools);
    assert.equal(countsOnly.report.hourlyModelCosts, undefined);
    const { hourlyTools, ...totals } = counts;
    const limit = encode(totals, 2, null).length;
    const smaller = snapshotPayload(db, {}, encode, 2, limit);
    assert.equal(smaller.version, 2);
    assert.equal(smaller.parts[0].body.length, limit);
    assert.deepEqual(JSON.parse(smaller.parts[0].body).report.hourly, totals.hourly);
    assert.equal(Object.hasOwn(smaller.report, "hourlyTools"), false);
    assert.deepEqual(smaller.report.earlierHourly, totals.earlierHourly);
    const { earlierHourly, ...recent } = totals;
    const recentOnly = snapshotPayload(db, {}, encode, 2, encode(recent, 2, null).length);
    assert.deepEqual(recentOnly.report.hourly, recent.hourly);
    assert.equal(Object.hasOwn(recentOnly.report, "earlierHourly"), false);
    const compact = snapshotPayload(db, {}, encode, 2, 1500);
    assert.equal(compact.version, 2);
    assert.equal(Object.hasOwn(JSON.parse(compact.parts[0].body).report, "hourly"), false);
  } finally {
    db.close();
  }
  const versions = [];
  t.mock.method(globalThis, "fetch", (_url, { body }) => {
    const { version, hourly, earlierHourly, hourlyTools, hourlyModelCosts, rows } = JSON.parse(body);
    versions.push(version);
    assert.equal(rows[0].totalTokens, 12);
    assert.deepEqual(rows[0].modelCosts, { fixture: { costUSD: 0.125, costPartial: false } });
    if (version === 2) {
      assert.equal(hourly.length, 24);
      assert.equal(earlierHourly.length, 25);
      const { start, ...amounts } = hourly.at(-1);
      assert.ok(Date.parse(start) <= Date.parse(syncAt) && Date.parse(syncAt) < Date.parse(start) + 3_600_000);
      assert.deepEqual(amounts, { totalTokens: 12, costUSD: 0.125, costPartial: false });
      assert.doesNotMatch(JSON.stringify(hourly), /fixture|codex/);
      assert.equal(hourlyTools.length, 24);
      assert.deepEqual(hourlyTools.at(-1), [{ source: "codex", ...amounts, modelTokens: { fixture: 12 } }]);
      assert.deepEqual(hourlyModelCosts.at(-1), { codex: rows[0].modelCosts });
      return new Response(null, { status: 400 });
    }
    assert.equal(hourly, undefined);
    assert.equal(earlierHourly, undefined);
    assert.equal(hourlyTools, undefined);
    assert.equal(hourlyModelCosts, undefined);
    return Response.json({ updated: true });
  });
  assert.deepEqual(await pushSnapshot("https://synthetic-receiver.example.test", key, passphrase), { updated: true });
  assert.deepEqual(versions, [2, 1]);
});

test("SSH validates ledger ownership and publishes multipart rows only when complete", (t) => {
  const { home, file } = fixture(t);
  const db = openLedger(true);
  const localId = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  db.close();
  writePeerConfig({ id: "receiver", receiveFrom: ["sender", "other"] });
  const env = { ...process.env, HOME: home, USERPROFILE: home, AIUSAGE_LEDGER_DB: file };
  function receive(peer, version, report, error) {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", `
      const { receivePeerReport } = require("./lib/ledger-peer.js");
      receivePeerReport(process.argv[1]).then((receipt) => console.log(JSON.stringify(receipt)), (e) => {
        console.error(e.message);
        process.exitCode = 1;
      });
    `, peer], { cwd: directory, env, input: JSON.stringify({ version, report }), encoding: "utf8" });
    if (error) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, error);
    } else {
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      return JSON.parse(result.stdout);
    }
  }
  const read = () => {
    const stored = openLedger();
    try { return queryPeerReport(stored, { peer: "sender" }); }
    finally { stored.close(); }
  };
  const row = { date: "2024-01-01", source: "codex", totalTokens: 12, costUSD: 0.125, models: ["fixture"] };
  const base = { ledger_id: randomUUID(), tenant_id: randomUUID(), revision: 1, lastSync: syncAt,
    granularity: "daily", since: null, rows: [row] };
  receive("sender", 1, { ...base, ledger_id: localId }, /Invalid daily snapshot/);
  receive("sender", 1, { ...base, rows: [{ ...row, source: "unlisted" }] }, /Invalid daily snapshot row/);
  for (const hostName of [null, " ", "invalid\nname", "a".repeat(256)]) {
    receive("sender", 1, { ...base, hostName }, /Invalid daily snapshot/);
  }
  assert.equal(receive("sender", 1, base).updated, true);
  assert.equal(Object.hasOwn(read(), "hostName"), false);
  receive("other", 1, base, /ledger ID is already assigned/);
  receive("sender", 1, { ...base, ledger_id: randomUUID() }, /ledger ID is already assigned/);

  const hostName = "workstation.local";
  const chunk = (index, from) => ({ ...base, hostName, revision: 2, rows: [{ ...row, date: from, totalTokens: 18 }],
    window: { from, to: from }, part: { index, count: 2 } });
  const first = chunk(0, "2024-01-02");
  const safeFirst = first.rows[0];
  first.rows[0] = { ...safeFirst, models: ["fixture", "/private/staged.gguf"] };
  const second = chunk(1, "2024-01-10");
  receive("sender", 3, second, /does not match the current upload/);
  const partial = receive("sender", 3, first);
  assert.equal(partial.complete, false);
  assert.equal(partial.accepted, true);
  assert.equal(partial.updated, false);
  assert.deepEqual(read().rows, [row]);
  const stored = openLedger(true);
  try {
    const stage = JSON.parse(stored.prepare("SELECT stage FROM peer_snapshot_staging WHERE peer='sender'").get().stage);
    assert.deepEqual(stage.rows, [safeFirst]);
    // Older receivers kept the wire labels in staging. The original digest must still match a retry.
    const oldStage = { ...stage, rows: first.rows };
    stored.prepare("UPDATE peer_snapshot_staging SET stage=? WHERE peer='sender'").run(JSON.stringify(oldStage));
    assert.deepEqual(receive("sender", 3, first), partial);
    assert.equal(receive("sender", 3, second).complete, true);
    assert.deepEqual(read().rows, [safeFirst, ...second.rows]);
    const saved = JSON.parse(stored.prepare("SELECT report FROM peer_reports WHERE peer='sender'").get().report);
    assert.deepEqual(saved.rows, [safeFirst, ...second.rows]);
    assert.equal(read().hostName, hostName);
    for (const metadataOnly of [false, true]) {
      const [entry] = listPeerReports(stored, { metadataOnly });
      assert.equal(entry.hostName, hostName);
      assert.equal(entry.peer, "sender");
    }
  } finally { stored.close(); }
  const status = spawnSync(process.execPath, ["lib/peers.js"], { cwd: directory, env, encoding: "utf8" });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /workstation\.local \(sender\)/);
  assert.match(status.stdout, /abacat --peer sender/);
  assert.equal(Object.hasOwn(read(), "_snapshot"), false);
  const finalReceipt = receive("sender", 3, first);
  assert.match(finalReceipt.priceVersion, /^[0-9a-f]{64}$/);
  delete finalReceipt.priceVersion;
  assert.deepEqual(finalReceipt, { ...partial, complete: true });

  const hourly = Array.from({ length: 24 }, (_, index) => ({
    start: new Date(Date.parse(syncAt) + (index - 23) * 3_600_000).toISOString(),
    totalTokens: index === 23 ? 10 : 0, costUSD: index === 23 ? 0.000000003 : 0, costPartial: false,
  }));
  const earlierHourly = Array.from({ length: 25 }, (_, index) => ({
    start: new Date(Date.parse(hourly[0].start) + (index - 25) * 3_600_000).toISOString(),
    totalTokens: 1, costUSD: 0, costPartial: false,
  }));
  const tool = { source: "codex", totalTokens: 10, costUSD: 0.000000003, costPartial: false, modelTokens: { m: 10 } };
  const hourlyTools = hourly.map((hour) => hour.totalTokens ? [tool] : []);
  const extended = { ...base, revision: 3, window: null, hourly, earlierHourly, hourlyTools };
  receive("sender", 2, { ...extended, hourly: hourly.with(0, { ...hourly[0], session: "x" }) }, /Invalid hourly/);
  receive("sender", 2, { ...extended, hourlyTools: hourlyTools.with(-1, [{ ...tool, agent: "x" }]) }, /Invalid hourly/);
  assert.equal(receive("sender", 2, extended).updated, true);
  assert.equal(Object.hasOwn(read(), "hourly"), false);
  assert.equal(Object.hasOwn(read(), "earlierHourly"), false);
  assert.equal(Object.hasOwn(read(), "hourlyTools"), false);
  const current = openLedger();
  try {
    assert.deepEqual(queryPeerReport(current, { peer: "sender", hourly: true }).hourly, hourly);
    assert.deepEqual(queryPeerReport(current, { peer: "sender", hourly: true }).earlierHourly, earlierHourly);
    assert.deepEqual(queryPeerReport(current, { peer: "sender", hourly: true }).hourlyTools, hourlyTools);
    assert.equal(Object.hasOwn(queryPeerReport(current, { peer: "sender" }), "hourly"), false);
    const hourlyModelCosts = hourlyTools.map(tools => tools.length
      ? { codex: { m: { costUSD: tool.costUSD, costPartial: false } } } : {});
    assert.equal(receive("sender", 2, { ...extended, revision: 4, hourlyModelCosts }).updated, true);
    assert.deepEqual(queryPeerReport(current, { peer: "sender", hourly: true }).hourlyModelCosts, hourlyModelCosts);
    assert.equal(Object.hasOwn(read(), "hourlyModelCosts"), false);
    assert.equal(receive("sender", 2, { ...base, window: null, revision: 5, hourly }).updated, true);
    const legacy = queryPeerReport(current, { peer: "sender", hourly: true });
    assert.deepEqual(legacy.hourly, hourly);
    assert.equal(Object.hasOwn(legacy, "earlierHourly"), false);
    assert.equal(Object.hasOwn(legacy, "hourlyTools"), false);
    assert.equal(Object.hasOwn(legacy, "hourlyModelCosts"), false);
    assert.equal(receive("sender", 2, { ...base, window: null, revision: 6 }).updated, true);
    assert.equal(Object.hasOwn(queryPeerReport(current, { peer: "sender", hourly: true }), "hourly"), false);
  } finally { current.close(); }

  const pathModel = "/private/model.gguf";
  const privateRow = {
    ...row,
    models: ["fixture", pathModel],
    modelTokens: { fixture: 5, [pathModel]: 7 },
    modelCosts: { fixture: { costUSD: 0.025, costPartial: false },
      [pathModel]: { costUSD: 0.1, costPartial: false } },
  };
  const oldSender = { ...base, revision: 7, rows: [privateRow] };
  assert.throws(() => validateSnapshot(oldSender, { version: 1, ssh: true }), /Invalid daily snapshot/);
  for (const broken of [
    { models: ["fixture", 1] },
    { modelTokens: { ...privateRow.modelTokens, [pathModel]: "7" } },
    { modelCosts: { ...privateRow.modelCosts, [pathModel]: { costUSD: "0.1", costPartial: false } } },
    { modelCosts: { fixture: privateRow.modelCosts.fixture,
      "/other/model.gguf": privateRow.modelCosts[pathModel] } },
    { requests: "1" },
    { inputTokens: 0.5 },
    { costUSD: false },
    { costUSD: null, costPartial: false },
  ]) {
    receive("sender", 1, { ...oldSender, rows: [{ ...privateRow, ...broken }] }, /Invalid daily snapshot/);
  }
  receive("sender", 2, {
    ...oldSender, window: null, hourly,
    hourlyTools: hourlyTools.with(-1, [{ ...tool, modelTokens: { [pathModel]: 10 } }]),
  }, /Invalid hourly snapshot/);
  assert.equal(receive("sender", 1, oldSender).updated, true);
  const safeRow = { ...row, modelTokens: { fixture: 5 }, modelCosts: { fixture: privateRow.modelCosts.fixture } };
  const check = openLedger(true);
  try {
    const stored = () => JSON.parse(check.prepare("SELECT report FROM peer_reports WHERE peer='sender'").get().report);
    assert.deepEqual(stored().rows, [safeRow]);

    // Simulate a stored report accepted by a receiver before model-name filtering.
    check.prepare("UPDATE peer_reports SET report=? WHERE peer='sender'").run(JSON.stringify(oldSender));
    const newerDay = "2024-02-01";
    const newerRow = { ...row, date: newerDay, totalTokens: 30 };
    const revised = { ...base, revision: 8, window: { from: newerDay, to: newerDay }, rows: [newerRow] };
    assert.equal(receive("sender", 2, revised).updated, true);
    assert.deepEqual(stored().rows, [safeRow, newerRow]);
  } finally { check.close(); }
});

function taskPeerFixture(t) {
  const { home, file } = fixture(t);
  for (const key of ["HOME", "USERPROFILE"]) {
    const previous = process.env[key];
    process.env[key] = home;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  writePeerConfig({ id: "receiver", receiveFrom: ["sender"] });
  const runCli = (args, input) => spawnSync(process.execPath,
    ["--disable-warning=ExperimentalWarning", "bin/abacat.js", ...args],
    { cwd: directory, input, encoding: "utf8", timeout: 5000 });
  const ledgerId = randomUUID();
  const date = "2024-08-01";
  const at = Date.parse(syncAt);
  const entryKey = "a".repeat(32);
  const key = sessionId(ledgerId, "codex", entryKey);
  const project = "b".repeat(16);
  const projectName = "Synthetic private project name";
  const title = "Synthetic private session title";
  const names = { projects: { [project]: projectName }, titles: { [key]: title } };
  const amounts = { totalTokens: 12, costUSD: 0.125, costPartial: false };
  const taskSessions = [{ key, source: "codex", project, projectKind: "git", category: 0, parent: null,
    firstAt: at, lastAt: at, turnsKnown: true, turns: { [date]: 2 } }];
  const sessionUsage = [{ key: entryKey, model: "fixture", lastActive: at, outputTokens: 0, requests: 1,
    cache: { input: 12, read: 0, write: 0, savedUSD: null, partial: false }, ...amounts }];
  const report = { ledger_id: ledgerId, tenant_id: randomUUID(), revision: 2, lastSync: syncAt,
    granularity: "daily", since: null, window: null, taskSessions,
    rows: [{ date, source: "codex", requests: 1, models: ["fixture"], sessionUsage, ...amounts }] };
  const params = new URLSearchParams({ from: date, to: date });
  const options = { now: Date.parse("2024-08-02T12:00:00Z"), dataDir: home };
  const receive = (payload = {}) => runCli(["ledger", "receive-peer", "sender"],
    JSON.stringify({ version: 2, report, ...payload }));
  function push(payload) {
    const result = receive(payload);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assertPrivateNamesAbsent(result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  }
  function assertPrivateNamesAbsent(value) {
    for (const name of [projectName, title]) {
      assert.equal(Buffer.from(value).includes(name), false, "private task name leaked");
    }
  }
  return { file, runCli, receive, push, report, params, options, key, project, projectName, title, names,
    assertPrivateNamesAbsent };
}

test("recent task coverage separates missing tasks from ungrouped usage without leaking names", t => {
  const f = taskPeerFixture(t);
  const { sessionUsage, ...daily } = f.report.rows[0];
  const row = { ...daily, sessionUsage: [sessionUsage[0], { ...sessionUsage[0], key: "c".repeat(32) }],
    totalTokens: 24, requests: 2 };
  f.push({ report: { ...f.report, rows: [row, { ...daily, date: "2024-07-31" }] }, taskNames: f.names });
  const db = openLedger();
  try {
    const now = new Date(2024, 7, 2, 12).getTime();
    const coverage = recentTaskCoverage(db, now);
    f.assertPrivateNamesAbsent(JSON.stringify(coverage));
    assert.deepEqual(coverage.gaps, [{ peer: "sender", source: "codex", missingSessions: 1,
      missingTokens: 12, ungroupedTokens: 12 }]);
    assert.deepEqual(recentTaskCoverage(db, now + 3 * 86400000).gaps, []);
  } finally { db.close(); }
});

test("SSH retains anonymous tasks on partial re-indexing and withdrawal of names", t => {
  const f = taskPeerFixture(t);
  f.push({ taskNames: f.names });
  const newer = { ...f.report, revision: 3, taskSessions: [] };
  f.push({ report: newer, taskNames: null });
  const read = () => adminReport(f.params, f.options);
  assert.equal(read().summary.sessionCount, 1);
  assert.equal(read().sessions[0].title, null);
  assert.equal(read().sessions[0].rounds, 2);
  assert.equal(read().summary.tokens, 12);
  const changed = { ...f.report.taskSessions[0], category: 1, turns: { "2024-08-01": 3 } };
  f.push({ report: { ...newer, revision: 4, taskSessions: [changed] } });
  assert.equal(read().sessions[0].rounds, 3);
  assert.equal(read().sessions[0].category, 1);
  f.push({ report: { ...newer, revision: 5, rows: [] } });
  const db = openLedger();
  try {
    const stored = JSON.parse(db.prepare("SELECT report FROM peer_reports").get().report);
    assert.deepEqual(stored.taskSessions, []);
  } finally { db.close(); }
});

test("SSH tool stats stay private and follow the visible device, snapshot revision and independent revocation", t => {
  const f = taskPeerFixture(t);
  const { toolsReport } = require("../dashboard/tools.js");
  const { validateReceivedSnapshot } = require("../lib/snapshot.js");
  const report = f.report;
  const key = report.rows[0].sessionUsage[0].key;
  const at = Date.parse(report.lastSync);
  const day = report.rows[0].date;
  const tools = [1, day,
    [["codex", key, at, at, 12, 12, 1, 0, 0, 0, 0, 0, 0, null]],
    [["codex", key, day, 1, "synthetic/private_read", 3, 1, 0, 0, 0, 0, 600, 0, 0, 1, 12, 0, 0, 0,
      [[200, 3]], [200, 200, 200]]],
    [["codex", key, day, 0, "private_skill", 1]]];
  const selected = new URLSearchParams(f.params);
  selected.set("device", report.ledger_id);
  const read = () => toolsReport(selected, f.options);
  const sent = f.push({ toolStats: tools, taskNames: f.names });
  assert.equal(sent.toolStats, true);
  const first = read();
  assert.equal(first.coverage.analyzedSessions, 1);
  assert.equal(first.coverage.localToolSessions, 0);
  assert.equal(first.coverage.remoteSessionsWithoutToolLogs, 0);
  assert.equal(first.summary.totalToolCalls, 3);
  assert.equal(first.rankings.skills[0].explicitCalls, 1);
  assert.equal(first.rankings.mcpServers[0].calls, 3);
  const hidden = toolsReport(f.params, { ...f.options, prefs: { [report.ledger_id]: { hidden: true } } });
  assert.equal(hidden.summary.totalToolCalls, 0);
  const db = openLedger();
  try {
    for (const value of [sent, queryPeerReport(db, { peer: "sender" }), listPeerReports(db),
      db.prepare("SELECT report FROM peer_reports").get(), db.prepare("SELECT stats FROM peer_tools").get(),
      publicSummary(f.params, f.options), hidden]) {
      assert.doesNotMatch(JSON.stringify(value), /private_read|private_skill|toolStats":\[/);
    }
  } finally { db.close(); }
  assert.throws(() => validateReceivedSnapshot({ ...report, toolStats: tools }, { version: 2 }), /private/);
  for (const bad of [{ version: 1, toolStats: tools }, { report: { ...report, toolStats: tools } },
    { toolStats: [...tools, "private_read"] }]) {
    const result = f.receive(bad);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /private_read/);
  }
  f.push({ taskNames: null });
  assert.equal(read().summary.totalToolCalls, 3);
  assert.equal(f.push({ report: { ...report, revision: 1 }, toolStats: null }).toolStats, undefined);
  assert.equal(read().summary.totalToolCalls, 3);
  f.push({ taskNames: f.names });
  assert.equal(f.push({ toolStats: null }).toolStats, false);
  assert.equal(adminReport(f.params, f.options).sessions[0].title, f.title);
  assert.equal(read().summary.totalToolCalls, 0);
  assert.equal(read().coverage.remoteSessionsWithoutToolLogs, 1);
  assert.equal(f.push({ toolStats: tools }).toolStats, true);
  f.push({ report: { ...report, revision: 3 } });
  assert.equal(read().summary.totalToolCalls, 0);
});

test("SSH private task names stay in the administrator report and encrypted storage", async (t) => {
  const f = taskPeerFixture(t);
  assert.equal(f.push().updated, true);
  const baseline = publicSummary(f.params, f.options);
  assert.equal(baseline.sessionCount, 1);
  assert.equal(baseline.projectCount, 1);
  assert.equal(adminReport(f.params, f.options).sessions[0].title, null);

  f.push({ taskNames: f.names });
  assert.deepEqual(publicSummary(f.params, f.options), baseline);

  const db = openLedger();
  try {
    const stored = db.prepare("SELECT report FROM peer_reports WHERE peer=?").get("sender").report;
    const report = queryPeerReport(db, { peer: "sender" });
    for (const candidate of [JSON.parse(stored), report]) {
      assert.deepEqual(candidate.taskSessions, f.report.taskSessions);
      assert.equal(Object.hasOwn(candidate, "taskNames"), false);
      f.assertPrivateNamesAbsent(JSON.stringify(candidate));
    }
    const encrypted = db.prepare("SELECT names FROM peer_task_names WHERE peer=?").get("sender").names;
    assert.match(encrypted, /^enc:v1:/);
    f.assertPrivateNamesAbsent(encrypted);
    for (const file of [f.file, `${f.file}-wal`]) {
      if (fs.existsSync(file)) f.assertPrivateNamesAbsent(fs.readFileSync(file));
    }
  } finally { db.close(); }

  const cli = f.runCli(["--peer", "sender", "--since", "all", "--json"]);
  assert.equal(cli.status, 0, cli.stderr || cli.error?.message);
  assert.equal(JSON.parse(cli.stdout).rows[0].totalTokens, 12);
  f.assertPrivateNamesAbsent(cli.stdout);

  await setPassword(f.options.dataDir, randomBytes(24).toString("base64url"));
  const server = createServer({ dataDir: f.options.dataDir, allowAnonymous: true });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = `${origin}/api/v1`;
  try {
    const summary = await fetch(`${api}/tasks/summary?${f.params}`);
    assert.equal(summary.status, 200);
    const summaryText = await summary.text();
    assert.equal(JSON.parse(summaryText).sessionCount, 1);
    f.assertPrivateNamesAbsent(summaryText);

    const login = await fetch(`${api}/login/anonymous`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: "{}",
    });
    assert.equal(login.status, 200);
    const headers = { Cookie: login.headers.get("set-cookie").split(";")[0] };
    for (const [endpoint, status] of [["usage/sessions", 200], ["tasks", 403]]) {
      const response = await fetch(`${api}/${endpoint}?${f.params}`, { headers });
      assert.equal(response.status, status);
      const body = await response.text();
      if (endpoint === "usage/sessions") assert.equal(JSON.parse(body).sessions[0].id, f.key);
      f.assertPrivateNamesAbsent(body);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const admin = adminReport(f.params, f.options);
  assert.deepEqual(admin.sessions.map(({ id, projectName, title, rounds }) => ({ id, projectName, title, rounds })), [
    { id: f.key, projectName: f.projectName, title: f.title, rounds: 2 },
  ]);
  assert.equal(admin.projects[0].name, f.projectName);
});

test("SSH names use a private local key, fresh nonces and authenticated ciphertext", (t) => {
  const f = taskPeerFixture(t);
  f.push({ taskNames: f.names });
  const keyFile = path.join(path.dirname(f.file), "peer-task-names", "push-secret.key");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.dirname(keyFile)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  }
  const db = openLedger(true);
  t.after(() => db.close());
  const read = () => db.prepare("SELECT names FROM peer_task_names WHERE peer='sender'").get().names;
  const original = read();
  f.push({ taskNames: f.names });
  assert.notEqual(read(), original);
  assert.equal(adminReport(f.params, f.options).sessions[0].title, f.title);
  const fields = read().split(":");
  fields[3] = (fields[3][0] === "A" ? "B" : "A") + fields[3].slice(1);
  db.prepare("UPDATE peer_task_names SET names=?").run(fields.join(":"));
  assert.equal(adminReport(f.params, f.options).sessions[0].title, null);
  db.prepare("UPDATE peer_task_names SET names=?").run(original);
  fs.unlinkSync(keyFile);
  assert.equal(adminReport(f.params, f.options).sessions[0].title, null);
  assert.equal(fs.existsSync(keyFile), false, "a read never recreates a lost key");
  assert.equal(publicSummary(f.params, f.options).sessionCount, 1);
});

test("SSH task names can be withdrawn and reject stale or malformed replacements", (t) => {
  const f = taskPeerFixture(t);
  const readTitle = () => adminReport(f.params, f.options).sessions[0].title;
  f.push({ taskNames: f.names });
  assert.equal(readTitle(), f.title);
  const stale = { ...f.report, revision: f.report.revision - 1 };
  for (const taskNames of [null, { ...f.names, titles: { [f.key]: "Older synthetic title" } }]) {
    assert.equal(f.push({ report: stale, taskNames }).updated, false);
    assert.equal(readTitle(), f.title);
  }

  const newer = { ...f.report, revision: f.report.revision + 1 };
  const [session] = newer.taskSessions;
  for (const payload of [
    { version: 1, taskNames: f.names },
    { taskNames: [] },
    { taskNames: { ...f.names, extra: {} } },
    { taskNames: { ...f.names, projects: { ["c".repeat(16)]: f.projectName } } },
    { taskNames: { ...f.names, titles: { ["c".repeat(32)]: f.title } } },
    { taskNames: { ...f.names, titles: { [f.key]: `${f.title}\ninvalid` } } },
    { report: { ...newer, taskNames: f.names } },
    { report: { ...newer, taskSessions: [{ ...session, title: f.title }] } },
  ]) {
    const result = f.receive({ report: newer, ...payload });
    assert.equal(result.status, 1, `malformed snapshot was accepted: ${JSON.stringify(payload)}`);
    f.assertPrivateNamesAbsent(result.stderr);
    assert.equal(readTitle(), f.title);
    const db = openLedger();
    try { assert.equal(queryPeerReport(db, { peer: "sender" }).revision, f.report.revision); }
    finally { db.close(); }
  }

  f.push({ taskNames: null });
  assert.equal(readTitle(), null);
  assert.equal(adminReport(f.params, f.options).projects[0].name, `项目 ${f.project.slice(0, 6)}`);
  f.push({ taskNames: f.names });
  assert.equal(readTitle(), f.title);
  assert.equal(f.push({ report: newer }).updated, true);
  assert.equal(readTitle(), null);
  const db = openLedger();
  try { assert.equal(db.prepare("SELECT names FROM peer_task_names WHERE peer=?").get("sender"), undefined); }
  finally { db.close(); }
});

test("HTTPS sender advances the full checkpoint only after every oversized part is acknowledged", {
  timeout: 15_000,
}, async (t) => {
  const { home } = fixture(t);
  const { keypair, pushSnapshot } = require("../dashboard/transfer.js");
  const dir = path.join(home, "sent-snapshots");
  const keyFile = path.join(home, "fixture.aiusage-signing.pem");
  writePeerConfig({ id: "fixture" });
  const passphrase = "synthetic multipart test";
  keypair(keyFile, passphrase);
  const publicKey = createPublicKey(fs.readFileSync(keyFile + ".pub"));
  const db = openLedger(true);
  const rev = revision(db, "fixture", {}, "fixture");
  try {
    put(db, "last_sync", Date.parse(syncAt));
    // Exercise the real wire limit with individually valid model identifiers.
    const insert = db.prepare("INSERT INTO facts VALUES ('codex',?,?,NULL,?)");
    db.exec("BEGIN");
    for (const day of ["01", "02", "03", "04", "05"]) {
      const time = Date.parse("2024-01-" + day + "T12:00:00Z");
      for (let index = 0; index < 6_800; index++) {
        const model = "x".repeat(252) + String(index).padStart(4, "0");
        insert.run(day + ":" + index, rev, JSON.stringify({
          source: "codex", time, model, total: 12, input: 12, output: 0, write: 0, read: 0, cost: 0.125,
        }));
      }
    }
    insertFact(db, rev, "2024-08-01");
    db.exec("COMMIT");
  } finally {
    db.close();
  }

  let failSecond = true;
  const seen = [];
  const fetch = t.mock.method(globalThis, "fetch", (_url, { body, headers }) => {
    assert.equal(headers["Content-Encoding"], "gzip");
    const plain = gunzipSync(body);
    assert.ok(plain.length <= 16 * 1024 * 1024);
    const { version, ledger_id, revision, part, name, hourly, earlierHourly, hourlyTools, hourlyModelCosts } = JSON.parse(plain);
    const signed = Buffer.concat([Buffer.from(`aiusage-daily-snapshot-v1\n${ledger_id}\n`), body]);
    assert.equal(verify(null, signed, publicKey, Buffer.from(headers["X-Aiusage-Signature"], "base64url")), true);
    assert.equal(name, os.hostname().slice(0, 100));
    assert.equal(version, 3);
    assert.equal(revision, rev);
    seen.push(part.index);
    if (failSecond && part.index === 1) return new Response(null, { status: 502 });
    const complete = part.index === part.count - 1;
    if (complete) {
      assert.equal(hourly.length, 24);
      assert.equal(earlierHourly.length, 25);
      assert.deepEqual(hourlyTools.at(-1)[0].modelTokens, { fixture: 12 });
      assert.deepEqual(hourlyModelCosts.at(-1), { codex: { fixture: { costUSD: 0.125, costPartial: false } } });
    } else {
      assert.equal(hourly, undefined);
      assert.equal(earlierHourly, undefined);
      assert.equal(hourlyTools, undefined);
      assert.equal(hourlyModelCosts, undefined);
    }
    return Response.json({ accepted: true, complete, updated: complete }, { headers: { "X-Aiusage-Snapshot": "compact-v1" } });
  });
  const origin = "https://synthetic-receiver.example.test";
  await assert.rejects(pushSnapshot(origin, keyFile, passphrase), /HTTP 502/);
  assert.deepEqual(seen, [0, 1]);
  assert.equal(fs.existsSync(dir), false);
  fetch.mock.resetCalls();
  seen.length = 0;
  failSecond = false;
  assert.deepEqual(await pushSnapshot(origin, keyFile, passphrase), { updated: true });
  assert.deepEqual(seen, [0, 1]);
  const checkpointFile = fs.readdirSync(dir).find((file) => file.endsWith(".json"));
  const checkpoint = JSON.parse(fs.readFileSync(path.join(dir, checkpointFile), "utf8"));
  assert.equal(checkpoint.protocol, 3);
  assert.equal(checkpoint.revision, rev);
  assert.equal(checkpoint.lastSync, syncAt);
  assert.ok(Number.isFinite(checkpoint.fullAt));
  assert.equal(Object.keys(checkpoint.checkpoint.days).length, 90);
  assert.equal(checkpoint.checkpoint.taskSessions, null);
});
