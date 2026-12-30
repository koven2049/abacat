"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { zstdCompressSync } = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");
const { openLedger, put, revision } = require("../lib/ledger-store.js");
const { syncTaskHistory, readLocalTasks, taskSnapshot, taskNames, validTaskName, projectInfo } = require("../lib/task-history.js");
const { recentTaskCoverage, sessionId } = require("../lib/session-report.js");
const { snapshotPayload, validateSnapshot } = require("../lib/snapshot.js");
const { adminReport, publicSummary } = require("../dashboard/tasks.js");
const { classifyTask, mergeCategory } = require("../lib/task-category.js");
const { filterHistory } = require("../dashboard/link-policy.js");
const { schema: taskSchema } = require("../lib/task-history.js");
const { setCategoryOverride, readTaskOverrides } = require("../dashboard/tasks-store.js");
const { setPassword } = require("../dashboard/auth.js");
const { createServer } = require("../dashboard/server.js");

const localDay = (at) => {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
};
const iso = (at) => new Date(at).toISOString();
const taskKey = (device, source, session) => sessionId(device, source, sessionId(device, source, session));

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value) + "\n");
}

function writeLines(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

const alphaUrl = "git@github.com:example/alpha.git";
const alphaHttps = "https://github.com/example/alpha.git";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-tasks-"));
  const env = {
    HOME: root, USERPROFILE: root,
    AIUSAGE_LEDGER_DB: path.join(root, "ledger.sqlite3"),
    CODEX_HOME: path.join(root, "codex"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    AIUSAGE_QODER_DIR: path.join(root, "qoder"),
    AIUSAGE_KIMI_DIR: path.join(root, "kimi"),
    AIUSAGE_WORKBUDDY_DIR: path.join(root, "workbuddy"),
    AIUSAGE_PI_DIR: path.join(root, "pi"),
    AIUSAGE_DSH_DIR: path.join(root, "dsh"),
    AIUSAGE_DSH_PROJCACHE: path.join(root, "dsh-cache"),
    AIUSAGE_ZCODE_DB: path.join(root, "zcode.sqlite"),
    AIUSAGE_ANTIGRAVITY_DIR: path.join(root, "antigravity"),
    AIUSAGE_UI_DATA_DIR: path.join(root, "ui"),
    TZ: "UTC",
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const db = openLedger(true);
  put(db, "catalog_locked", "1");
  const device = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  const rev = revision(db, "Tasks fixture", {}, "tasks");
  const insert = db.prepare("INSERT INTO facts VALUES (?,?,?,NULL,?)");
  const insertEvidence = db.prepare("INSERT INTO evidence (source,locator,digest,payload,first_rev) VALUES (?,?,?,?,?)");
  let seq = 0;
  function fact({ source, session, time, total = 100, input = total, output = 0, read = 0, write = 0, requests = 1, cost = 0 }) {
    seq++;
    const evidence = Number(insertEvidence.run(source, "loc-" + seq, "dig-" + seq,
      JSON.stringify({ usage: { input, output, cacheRead: read, cacheWrite: write } }), rev).lastInsertRowid);
    insert.run(source, String(seq), rev, JSON.stringify({
      key: String(seq), source, time, model: "test-model", session, kind: "request",
      input, output, read, write, total, cost, requests, selectedEvidenceId: evidence,
    }));
  }
  put(db, "last_sync", Date.now());
  t.after(() => {
    db.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, env, db, device, fact, dataDir: env.AIUSAGE_UI_DATA_DIR };
}

function seedSessions(t, f) {
  // The preceding hour must still be inside the fixture's UTC day.
  const now = new Date().setUTCHours(12, 0, 0, 0);
  put(f.db, "last_sync", now);
  const at = now - 3600_000;
  const alphaLocal = path.join(f.root, "alpha-local");
  const alphaRemote = path.join(f.root, "alpha-remote");
  // Codex main session, one child session, and a ledger-only session.
  writeLines(path.join(f.env.CODEX_HOME, "sessions", "2026", "12", "18", "rollout-main.jsonl"), [
    { timestamp: iso(at - 60_000), type: "session_meta", payload: { id: "s-main", cwd: alphaLocal,
      git: { repository_url: "git@github.com:example/alpha.git" } } },
    { timestamp: iso(at), type: "event_msg", payload: { type: "item_completed",
      item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "修复登录页面报错" }] } } },
    { timestamp: iso(at + 30_000), type: "event_msg", payload: { type: "item_completed",
      item: { type: "UserMessage", id: "u2", content: [{ type: "text", text: "顺便补一个回归测试" }] } } },
  ]);
  writeLines(path.join(f.env.CODEX_HOME, "sessions", "2026", "12", "18", "rollout-child.jsonl"), [
    { timestamp: iso(at - 60_000), type: "session_meta", payload: { id: "s-child", parent_thread_id: "s-main",
      cwd: alphaLocal, git: { repository_url: "git@github.com:example/alpha.git" } } },
    { timestamp: iso(at + 10_000), type: "event_msg", payload: { type: "token_count" } },
  ]);
  // Codex thread title that is just the first prompt must not be shown as a title.
  const stateDb = new DatabaseSync(path.join(f.env.CODEX_HOME, "state_5.sqlite"));
  stateDb.exec("CREATE TABLE threads (id TEXT, title TEXT)");
  stateDb.prepare("INSERT INTO threads VALUES (?,?)").run("s-main", "修复登录页面报错");
  stateDb.close();
  // Claude Code session in the same project, independent title.
  writeLines(path.join(f.env.CLAUDE_CONFIG_DIR, "projects", "-alpha", "s-claude.jsonl"), [
    { type: "user", uuid: "c1", sessionId: "s-claude", cwd: alphaLocal, timestamp: iso(at),
      message: { role: "user", content: [{ type: "text", text: "排查构建失败原因" }] } },
    { type: "user", uuid: "c2", isSidechain: true, sessionId: "s-claude", cwd: alphaLocal, timestamp: iso(at + 1_000),
      message: { role: "user", content: [{ type: "text", text: "sidechain prompt" }] } },
    { type: "custom-title", customTitle: "修复流水线构建失败", sessionId: "s-claude" },
  ]);
  // Qoder has no token counters; the request still counts as a session.
  writeLines(path.join(f.env.AIUSAGE_QODER_DIR, "projects", "-alpha", "s-qoder.jsonl"), [
    { type: "workspace-directories", sessionId: "s-qoder", directories: [alphaLocal] },
    { type: "user", uuid: "q1", sessionId: "s-qoder", timestamp: iso(at),
      message: { role: "user", content: [{ type: "text", text: "整理需求文档" }] } },
  ]);
  f.fact({ source: "codex", session: "s-main", time: at, total: 1000, cost: 0.25 });
  f.fact({ source: "codex", session: "s-child", time: at + 10_000, total: 500, cost: 0.125 });
  f.fact({ source: "claude", session: "s-claude", time: at, total: 300 });
  f.fact({ source: "qoder", session: "s-qoder", time: at, total: 0, requests: 1, cost: null });
  f.fact({ source: "codex", session: "s-missing", time: at, total: 700 });
  return { now, at, alphaLocal, alphaRemote };
}

function paramsFor(now, extra = {}) {
  const day = localDay(now);
  return new URLSearchParams({ from: day, to: day, ...extra });
}

test("collector derives projects, trusted titles, rounds, child merging and categories", async (t) => {
  const f = fixture(t);
  const { now, at, alphaLocal, alphaRemote } = seedSessions(t, f);
  await syncTaskHistory(f.db, { now });
  const before = {
    sessions: f.db.prepare("SELECT COUNT(*) AS n FROM task_sessions").get().n,
    turns: f.db.prepare("SELECT COUNT(*) AS n FROM task_turns").get().n,
  };
  await syncTaskHistory(f.db, { now });
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM task_sessions").get().n, before.sessions);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM task_turns").get().n, before.turns);

  assert.deepEqual(recentTaskCoverage(f.db, now).gaps, [
    { peer: null, source: "codex", missingSessions: 1, missingTokens: 700, ungroupedTokens: 0 },
  ]);
  const { dayBounds } = require("../lib/ledger-query.js");
  const bounds = dayBounds({ from: localDay(now), to: localDay(now) });
  const local = readLocalTasks(f.db, f.device, bounds);
  const main = local.get(taskKey(f.device, "codex", "s-main"));
  assert.ok(main);
  assert.equal(main.project, projectInfo(alphaLocal, alphaUrl).key);
  assert.equal(main.project, projectInfo(alphaRemote, alphaHttps).key, "same git remote merges two machines");
  assert.equal(main.title, null, "first-prompt Codex title is not trusted");
  assert.equal(main.turns, 2);
  assert.equal(main.category, 1);
  const claude = local.get(taskKey(f.device, "claude", "s-claude"));
  assert.equal(claude.title, "修复流水线构建失败");
  assert.equal(claude.turns, 1, "sidechain user rows are excluded");
  assert.equal(claude.category, 1);
  const qoder = local.get(taskKey(f.device, "qoder", "s-qoder"));
  assert.equal(qoder.turns, 1);

  // Cross-day: a turn outside the requested day is not counted.
  const otherDay = readLocalTasks(f.db, f.device, { start: bounds.end + 1, end: bounds.end + 86_400_000 });
  assert.equal(otherDay.get(taskKey(f.device, "codex", "s-main")).turns, 0);

  const report = adminReport(paramsFor(now), { dataDir: f.dataDir, incoming: [], prefs: {}, now });
  assert.equal(report.summary.projectCount, 1);
  assert.equal(report.summary.sessionCount, 3, "main + claude + qoder; child merged, missing excluded");
  assert.equal(report.summary.tokens, 2500);
  assert.equal(report.summary.rounds, 4);
  assert.equal(report.categories.reduce((sum, row) => sum + row.tokens, 0), 2500);
  assert.equal(report.categories.find((row) => row.id === 7).tokens, 700);
  assert.equal(report.categories.find((row) => row.id === 7).sessions, 0);
  const mainRow = report.sessions.find((row) => row.id === taskKey(f.device, "codex", "s-main"));
  assert.equal(mainRow.tokens, 1500, "child usage merges into the main session");
  assert.equal(mainRow.rawCount, 2);
  assert.equal(report.sessions.length, 3, "missing-log rows are not listed as sessions");
  assert.equal(report.projects.find((project) => project.id === main.project).sessions, 3);

  const qoderReport = adminReport(paramsFor(now, { agent: "qoder" }), { dataDir: f.dataDir, incoming: [], prefs: {}, now });
  assert.equal(qoderReport.tokenKnown, false);
  assert.equal(qoderReport.summary.sessionCount, 1);

  // Manual category override wins and persists.
  setCategoryOverride(f.dataDir, mainRow.id, 4);
  assert.equal(readTaskOverrides(f.dataDir).categories.get(mainRow.id), 4);
  const overridden = adminReport(paramsFor(now), { dataDir: f.dataDir, incoming: [], prefs: {}, now });
  assert.equal(overridden.sessions.find((row) => row.id === mainRow.id).category, 4);
  assert.equal(overridden.categories.find((row) => row.id === 1).sessions, 1);
});

test("old transcripts backfill annual calls and turns without widening signed history or shared names", async (t) => {
  const f = fixture(t);
  const { syncToolHistory } = require("../lib/tool-history.js");
  const { readYearTools } = require("../dashboard/year-tools.js");
  const { readYearReview } = require("../dashboard/year-review.js");
  const now = Date.parse("2026-12-31T20:00:00Z");
  put(f.db, "last_sync", now);
  const addSession = (session, date) => {
    const file = path.join(f.env.CLAUDE_CONFIG_DIR, "projects", "-alpha", session + ".jsonl");
    const timestamp = date + "T12:00:00Z";
    const time = Date.parse(timestamp);
    writeLines(file, [
      { type: "user", sessionId: session, timestamp, uuid: session, cwd: path.join(f.root, "alpha"),
        message: { role: "user", content: "Review the code" } },
      { type: "custom-title", sessionId: session, customTitle: "Release preparation" },
      { type: "assistant", sessionId: session, timestamp, message: { content:
        ["Read", "mcp__github__list", "Task"].map(name => ({ type: "tool_use", name, id: session + name })) } },
    ]);
    fs.utimesSync(file, new Date(time), new Date(time));
    f.fact({ source: "claude", session, time });
  };
  const sync = async () => {
    await syncTaskHistory(f.db, { sources: ["claude"], now });
    await syncToolHistory(f.db, { sources: ["claude"] });
  };
  addSession("prior", "2025-12-31");
  addSession("winter", "2026-01-01");
  await sync();
  const review = () => readYearReview({ incoming: [] });
  assert.equal(review().rounds, 1);
  assert.equal(readYearTools().builtin, 1);

  addSession("spring", "2026-04-01");
  await sync();
  f.db.exec("UPDATE task_files SET checked_at=0");
  await sync();
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM task_files WHERE checked_at=0").get().n, 3);
  const annual = review();
  assert.deepEqual([annual.rounds, annual.roundsPartial, annual.totalTokens], [2, false, 200]);
  const tools = readYearTools();
  assert.deepEqual([tools.builtin, tools.mcp, tools.subagents], [2, 2, 2]);
  const encode = (report, version, window) => Buffer.from(JSON.stringify({ ...report, window }));
  const { report } = snapshotPayload(f.db, {}, encode);
  assert.equal(report.taskSessions.length, 3);
  const old = report.taskSessions.find(item => item.key === taskKey(f.device, "claude", "winter"));
  assert.deepEqual(old.turns, { "2026-01-01": 1 });
  assert.deepEqual(taskNames(f.db, report.taskSessions), { projects: {}, titles: {} });
  assert.doesNotMatch(JSON.stringify(report.taskSessions), /Release preparation|Review the code|alpha|winter/);
  const range = { since: "2026-04-01", start: Date.parse("2026-04-01T00:00:00Z") };
  const restricted = snapshotPayload(f.db, {}, encode, 2, undefined, report => filterHistory(report, range));
  assert.deepEqual(restricted.report.taskSessions.map(item => item.turns), [{ "2026-04-01": 1 }]);
});

test("task collection retains missing paths and archives without double-counting turns or sharing stale names", async (t) => {
  const f = fixture(t);
  const { now, at, alphaLocal } = seedSessions(t, f);
  await syncTaskHistory(f.db, { now });
  const snapshot = taskSnapshot(f.db, { now });
  // Simulate an existing ledger from before the shareability flags.
  f.db.exec("ALTER TABLE task_sessions DROP COLUMN name_flags");
  const codex = path.join(f.env.CODEX_HOME, "sessions", "2026", "12", "18");
  const archive = path.join(f.env.CODEX_HOME, "archived_sessions");
  fs.mkdirSync(archive);
  fs.renameSync(path.join(codex, "rollout-main.jsonl"), path.join(archive, "rollout-main.jsonl"));
  const hiddenClaude = path.join(f.root, "hidden-claude");
  fs.renameSync(f.env.CLAUDE_CONFIG_DIR, hiddenClaude);
  await syncTaskHistory(f.db, { now });

  assert.deepEqual(taskSnapshot(f.db, { now }).sort((a, b) => a.key.localeCompare(b.key)),
    snapshot.sort((a, b) => a.key.localeCompare(b.key)));
  const report = adminReport(paramsFor(at), { dataDir: f.dataDir, incoming: [], prefs: {}, now });
  assert.equal(report.summary.rounds, 4);
  assert.equal(report.sessions.find((row) => row.agentId === "claude").tokens, 300);
  assert.equal(report.categories.find((row) => row.id === 7).tokens, 700);
  const claude = taskKey(f.device, "claude", "s-claude");
  const claudeEntry = snapshot.filter((row) => row.key === claude);
  const claudeTitle = "修复流水线构建失败";
  assert.equal(readLocalTasks(f.db, f.device).get(claude).title, claudeTitle);
  assert.deepEqual(taskNames(f.db, claudeEntry), { projects: {}, titles: {} });

  // An old checkpoint is reprocessed for the selected source only.
  f.db.exec(`UPDATE task_files SET signature='prior-parser' WHERE source='codex';
    UPDATE task_sessions SET category=6 WHERE source='codex'`);
  put(f.db, "task_rule", "prior-rule");
  await syncTaskHistory(f.db, { now, sources: ["codex"] });
  const local = readLocalTasks(f.db, f.device);
  const main = local.get(taskKey(f.device, "codex", "s-main"));
  assert.equal(main.category, 1);
  assert.equal(main.project, projectInfo(alphaLocal, alphaUrl).key);
  assert.equal(main.turns, 2);
  assert.ok(local.has(claude));

  fs.renameSync(hiddenClaude, f.env.CLAUDE_CONFIG_DIR);
  await syncTaskHistory(f.db, { now, sources: ["claude"] });
  assert.equal(taskNames(f.db, claudeEntry).titles[claude], claudeTitle);
  const oldMtime = new Date(now - 100 * 86_400_000);
  const claudeFile = path.join(f.env.CLAUDE_CONFIG_DIR, "projects", "-alpha", "s-claude.jsonl");
  fs.utimesSync(claudeFile, oldMtime, oldMtime);
  await syncTaskHistory(f.db, { now, sources: ["claude"] });
  assert.equal(readLocalTasks(f.db, f.device).get(claude).turns, 1);
  assert.deepEqual(taskNames(f.db, claudeEntry), { projects: {}, titles: {} });
});

test("ZCode task collection reads recent WAL changes and preserves sessions across partial and unreadable databases", async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const file = f.env.AIUSAGE_ZCODE_DB;
  const source = new DatabaseSync(file);
  source.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    PRAGMA wal_checkpoint(TRUNCATE)`);
  const oldMtime = new Date(now - 100 * 86_400_000);
  fs.utimesSync(file, oldMtime, oldMtime);
  try {
    const insertSession = source.prepare("INSERT INTO session VALUES (?, NULL, ?, NULL, ?)");
    const insertTurn = source.prepare("INSERT INTO message VALUES (?,?,?)");
    insertSession.run("kept", path.join(f.root, "work"), now - 2000);
    insertSession.run("removed", path.join(f.root, "work"), now - 1000);
    for (const [id, session, time] of [
      ["t1", "kept", now - 2000], ["t2", "kept", now - 1000], ["t3", "removed", now - 1000],
    ]) {
      insertTurn.run(id, session, JSON.stringify({ time: { created: time },
        semantics: { origin: "real_user", kind: "user_prompt" },
        metadata: { inputIntent: { text: "Fix the build" } } }));
    }
    assert.equal(Math.round(fs.statSync(file).mtimeMs), oldMtime.getTime());
    await syncTaskHistory(f.db, { now, sources: ["zcode"] });
    const kept = taskKey(f.device, "zcode", "kept");
    const removed = taskKey(f.device, "zcode", "removed");
    const check = () => {
      const tasks = readLocalTasks(f.db, f.device);
      assert.equal(tasks.get(kept)?.turns, 2);
      assert.equal(tasks.get(removed)?.turns, 1);
    };
    check();
    source.exec("DELETE FROM message WHERE id != 't2'; DELETE FROM session WHERE id='removed'");
    await syncTaskHistory(f.db, { now, sources: ["zcode"] });
    check();
    assert.equal(readLocalTasks(f.db, f.device).get(kept).category, 1);
  } finally { source.close(); }
  fs.writeFileSync(file, "temporarily invalid");
  await syncTaskHistory(f.db, { now, sources: ["zcode"] });
  assert.equal(readLocalTasks(f.db, f.device).get(taskKey(f.device, "zcode", "removed"))?.turns, 1);
});

test("WorkBuddy uses the usage-row session ID when metadata and title rows are absent", async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const file = path.join(f.env.AIUSAGE_WORKBUDDY_DIR, "project", "transcript.jsonl");
  writeLines(file, [
    { type: "message", role: "user", timestamp: iso(now - 1000), id: "turn-1", content: "Fix the build" },
    { type: "message", role: "assistant", timestamp: iso(now), sessionId: "actual-session",
      message: { usage: { input_tokens: 100, output_tokens: 10 } } },
  ]);
  f.fact({ source: "workbuddy", session: "actual-session", time: now, total: 110 });
  await syncTaskHistory(f.db, { now, sources: ["workbuddy"] });
  const task = readLocalTasks(f.db, f.device).get(taskKey(f.device, "workbuddy", "actual-session"));
  assert.equal(task?.turns, 1);
  const report = adminReport(paramsFor(now), { dataDir: f.dataDir, incoming: [], prefs: {}, now });
  assert.equal(report.sessions.find((row) => row.id === task.key)?.tokens, 110);
});

test("Claude standalone AI titles are backfilled without exposing the first prompt or replacing a rename", async (t) => {
  const f = fixture(t);
  const now = Date.now();
  for (const [id, title, manual] of [
    ["auto", "Release checklist"], ["copy", "Please prepare a release"],
    ["manual", "Other title", "My checklist"], ["path", "Read /private/file"],
  ]) {
    writeLines(path.join(f.env.CLAUDE_CONFIG_DIR, "projects", "demo", id + ".jsonl"), [
      { type: "user", sessionId: id, timestamp: iso(now), message: { content: "Please prepare a release today" } },
      ...(manual ? [{ type: "custom-title", customTitle: manual }] : []),
      { type: "ai-title", aiTitle: title },
    ]);
  }
  await syncTaskHistory(f.db, { now, sources: ["claude"] });
  f.db.exec("UPDATE task_files SET signature=substr(signature,11); UPDATE task_sessions SET title=NULL");
  await syncTaskHistory(f.db, { now, sources: ["claude"] });
  const supplied = taskNames(f.db, taskSnapshot(f.db, { now }));
  assert.deepEqual(supplied.titles, {
    [taskKey(f.device, "claude", "auto")]: "Release checklist",
    [taskKey(f.device, "claude", "manual")]: "My checklist",
  });
});

test("collection, reports and both snapshot paths never probe Git metadata", async (t) => {
  const f = fixture(t);
  const { now, at, alphaLocal } = seedSessions(t, f);
  const root = path.join(f.env.CLAUDE_CONFIG_DIR, "projects");
  for (const name of [".git", ".GiT"]) fs.mkdirSync(path.join(root, name), { recursive: true });
  const attempts = [];
  for (const [api, keys] of [[fs, ["statSync", "lstatSync", "readFileSync", "openSync", "existsSync", "readdirSync"]],
    [fs.promises, ["stat", "lstat", "open", "readFile", "readdir", "opendir"]]]) {
    for (const key of keys) {
      const original = api[key];
      t.mock.method(api, key, function (file, ...args) {
        if (typeof file === "string" && file.split(path.sep).some(part => part.toLowerCase() === ".git")) {
          attempts.push(key);
          throw Error("Unexpected Git metadata access");
        }
        return original.call(this, file, ...args);
      });
    }
  }
  await syncTaskHistory(f.db, { now });
  const { walk } = require("../providers/provider.js");
  for await (const _ of walk(path.join(root, ".git"), () => true)) assert.fail("read a Git directory");
  for (const reader of ["pi", "dsh"]) {
    assert.deepEqual(require("../lib/" + reader + "-usage.js").sessionFiles(root), reader === "pi"
      ? [path.join(root, "-alpha", "s-claude.jsonl")] : []);
  }
  const local = readLocalTasks(f.db, f.device);
  const claude = local.get(taskKey(f.device, "claude", "s-claude"));
  assert.equal(claude.project, projectInfo(alphaLocal, alphaUrl).key);
  const rows = taskSnapshot(f.db, { now });
  assert.equal(rows.find(r => r.key === claude.key).project, claude.project);
  assert.equal(taskNames(f.db, rows).projects[claude.project], "alpha");
  assert(!JSON.stringify(rows).includes(alphaLocal));
  assert(!JSON.stringify(rows).includes("github.com"));
  assert.deepEqual(attempts, []);

  const home = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = path.join(root, ".git");
    await syncTaskHistory(f.db, { now, sources: [] });
    taskNames(f.db, rows);
  } finally {
    process.env.CODEX_HOME = home;
  }
  assert.deepEqual(attempts, []);

  // Conflicting repository hints in one directory must not merge unrelated work.
  f.db.prepare(`INSERT INTO task_sessions
    (file_id, source, session, cwd, git_url, first_at, last_at) VALUES (?,?,?,?,?,?,?)`)
    .run("later", "codex", "other", alphaLocal, "https://example.com/other", at, at);
  const conflict = taskSnapshot(f.db, { now });
  const fallback = conflict.find(r => r.key === claude.key);
  assert.equal(fallback.projectKind, "dir");
  assert.equal(fallback.project, projectInfo(alphaLocal).key);
  assert.equal(conflict.find(r => r.key === taskKey(f.device, "codex", "s-main")).project, claude.project);
  f.db.exec("UPDATE task_sessions SET name_flags=0 WHERE source='codex'");
  const hidden = taskSnapshot(f.db, { now }).find(r => r.key === claude.key);
  assert.equal(hidden.projectKind, "dir");
  const visible = taskNames(f.db, [hidden]);
  assert.equal(visible.projects[hidden.project], "alpha-local");
  assert.equal(visible.titles[claude.key], claude.title);
  assert.deepEqual(attempts, []);
});

test("task names use only matching local snapshot entries and keep ordinary metadata anonymous", async (t) => {
  const f = fixture(t);
  const { now, at, alphaLocal, alphaRemote } = seedSessions(t, f);
  await syncTaskHistory(f.db, { now });
  const insert = f.db.prepare(`INSERT INTO task_sessions
    (file_id, source, session, cwd, git_url, title, parent, first_at, last_at) VALUES (?,?,?,?,?,?,?,?,?)`);
  const remote = "git@example.test:owner/alpha.git";
  insert.run("child", "codex", "s-child", null, null, "Child private work", null, at, at);
  insert.run("copy", "codex", "s-copy", alphaRemote, "git@github.com:example/alpha.git", "Cache cleanup", null, at, at);
  insert.run("other", "codex", "s-other", f.root, remote, "Other private work", null, at, at);
  insert.run("unsafe", "codex", "s-unsafe", alphaLocal, null, "Review /private/example", null, at, at);
  insert.run("raw-id", "codex", "s-raw-id", alphaLocal, null, "Review s-copy", null, at, at);
  const codexState = new DatabaseSync(path.join(f.env.CODEX_HOME, "state_5.sqlite"));
  codexState.exec("ALTER TABLE threads ADD COLUMN first_user_message TEXT");
  const insertThread = codexState.prepare("INSERT INTO threads VALUES (?,?,?)");
  insertThread.run("s-copy", "Cache cleanup", "Could you verify cache behavior?");
  insertThread.run("s-child", "Child private work", "Review the caching helper.");
  insertThread.run("s-other", "Other private work", "Analyze fixture output.");
  insertThread.run("s-raw-id", "Review s-copy", "Analyze fixture output.");
  codexState.close();
  const snapshot = taskSnapshot(f.db, { now });
  const before = JSON.stringify(snapshot);
  const id = (source, session) => taskKey(f.device, source, session);
  const project = projectInfo(alphaLocal, alphaUrl).key;
  const entries = snapshot.filter((row) => row.key !== id("codex", "s-main"));
  const mismatched = entries.find((row) => row.key === id("codex", "s-other"));
  entries.splice(entries.indexOf(mismatched), 1, { ...mismatched, project });
  entries.push({ key: "0".repeat(32), source: "codex", project });
  const expected = {
    projects: { [project]: "alpha" },
    titles: { [id("claude", "s-claude")]: "修复流水线构建失败", [id("codex", "s-copy")]: "Cache cleanup" },
  };
  assert.deepEqual(taskNames(f.db, entries), expected);
  assert.deepEqual(taskNames(f.db, entries.toReversed()), expected);
  assert.deepEqual(taskNames(f.db, []), { projects: {}, titles: {} });
  assert.equal(JSON.stringify(snapshot), before);
  assert.equal(JSON.stringify(taskSnapshot(f.db, { now })), before);
  assert.doesNotMatch(before, /alpha-local|Cache cleanup|s-copy/);
});

test("task name validation rejects paths, addresses, controls, raw identifiers and credential shapes", () => {
  const invalid = [null, 7, "", " leading", "trailing ", "名".repeat(201), "One\tTwo", "One\u0085Two",
    "One\u200bTwo", "One\u2028Two", "One\u2066Two", "One\ufe0fTwo", "/private/example", "C:\\test\\repo",
    "Review src/main", "Review ../repo", "Review ~／repo", "Open %2Fprivate", "https://example.test",
    "Review git@example.test:owner/repo", "Open example.test", "mailto:fixture@example.test", "Check [::1]",
    "Fix api_key=fixture-value", "Bearer fixture-token-1234", "Key sk-TESTfixture00000000",
    "Open 00112233-4455-6677-8899-aabbccddeeff", "Open deadd00ddeadd00ddeadd00ddeadd00d"];
  for (const value of invalid) {
    assert.equal(validTaskName(value, "title"), false, String(value));
    assert.equal(validTaskName(value, "project"), false, String(value));
  }
  assert.equal(validTaskName("QA / Release", "title"), true);
  assert.equal(validTaskName("QA / Release", "project"), false);
  assert.equal(validTaskName("项目计划-二期", "project"), true);
  assert.equal(validTaskName("demo-project-release-notes-fixture", "project"), true);
  assert.equal(validTaskName("Node.js migration", "title"), true);
  assert.equal(validTaskName("修".repeat(200), "title"), true);
});

test("Codex titles require an independent title and first-message evidence", (t) => {
  const f = fixture(t);
  taskSchema(f.db);
  const at = Date.now();
  fs.mkdirSync(f.env.CODEX_HOME, { recursive: true });
  const legacy = new DatabaseSync(path.join(f.env.CODEX_HOME, "state_4.sqlite"));
  legacy.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT)");
  legacy.prepare("INSERT INTO threads VALUES (?,?)").run("cx-legacy", "Legacy title");
  legacy.close();
  const state = new DatabaseSync(path.join(f.env.CODEX_HOME, "state_5.sqlite"));
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, first_user_message TEXT)");
  const insertTask = f.db.prepare(`INSERT INTO task_sessions
    (file_id, source, session, title, first_at, last_at) VALUES (?, 'codex', ?,?,?,?)`);
  for (const [session, title, prompt] of [
    ["cx-good", "Release preparation", "Please run the smoke tests"],
    ["cx-copy", "Please run the smoke tests", "Please run the smoke tests"],
    ["cx-part", "Review: Please run", "Please run the smoke tests"],
    ["cx-legacy", "Legacy title", null],
    ["cx-index", "Index title", null],
  ]) {
    insertTask.run(session, session, title, at, at);
    if (prompt) state.prepare("INSERT INTO threads VALUES (?,?)").run(session, prompt);
  }
  state.close();
  assert.deepEqual(taskNames(f.db, taskSnapshot(f.db, { now: at })), {
    projects: {}, titles: { [taskKey(f.device, "codex", "cx-good")]: "Release preparation" },
  });
});

test("ZCode and Antigravity require local evidence before names can leave the source", (t) => {
  const f = fixture(t);
  taskSchema(f.db);
  const at = Date.now();
  const zcodeFile = new DatabaseSync(f.env.AIUSAGE_ZCODE_DB);
  zcodeFile.exec("CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, title_source TEXT)");
  const insertTask = f.db.prepare(`INSERT INTO task_sessions
    (file_id, source, session, cwd, title, first_at, last_at) VALUES (?,?,?,?,?,?,?)`);
  const key = (source, session) => taskKey(f.device, source, session);
  const zcodeDir = path.join(f.root, "zcode-demo");
  for (const [session, title, origin, current = title] of [
    ["zc-good", "Build diagnostics", "generated"],
    ["zc-custom", "Pinned cleanup", "custom"],
    ["zc-prompt", "Please inspect the service", "first_input"],
    ["zc-stale", "Prior title", "generated", "Current title"],
    ["zc-secret", "Use password=fixture-key", "custom"],
  ]) {
    zcodeFile.prepare("INSERT INTO session VALUES (?,?,?)").run(session, current, origin);
    insertTask.run("zc-db", "zcode", session, zcodeDir, title, at, at);
  }
  zcodeFile.close();

  const summaryFile = new DatabaseSync(path.join(f.root, "conversation_summaries.db"));
  summaryFile.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)");
  for (const [session, title, input] of [
    ["ag-good", "Release preparation", "Please run the test suite before opening a release"],
    ["ag-copy", "Review: Please run the test suite", "Please run the test suite before opening a release"],
    ["ag-no-input", "No transcript evidence", null],
  ]) {
    summaryFile.prepare("INSERT INTO conversation_summaries VALUES (?,?)").run(session, title);
    insertTask.run("ag-db", "antigravity", session, null, title, at, at);
    if (input) writeLines(path.join(f.root, "brain", session, ".system_generated", "logs", "transcript.jsonl"), [
      { type: "USER_INPUT", source: "SYSTEM", content: title },
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: [{ type: "text", text: input }] },
    ]);
  }
  summaryFile.close();
  const entries = taskSnapshot(f.db, { now: at });
  assert.deepEqual(taskNames(f.db, entries), {
    projects: { [projectInfo(zcodeDir).key]: "zcode-demo" },
    titles: {
      [key("zcode", "zc-good")]: "Build diagnostics",
      [key("zcode", "zc-custom")]: "Pinned cleanup",
      [key("antigravity", "ag-good")]: "Release preparation",
    },
  });
});

test("Kimi metadata keeps provider session IDs for workspace and legacy layouts", async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const workspace = path.join(f.env.AIUSAGE_KIMI_DIR, "wd_project", "session_abc-123");
  writeJson(path.join(workspace, "state.json"), { cwd: "/project/alpha", createdAt: iso(now), updatedAt: iso(now) });
  writeLines(path.join(workspace, "agents", "main", "wire.jsonl"), [
    { type: "turn.prompt", time: iso(now), promptId: "p1", input: "调研方案" },
  ]);
  const legacy = path.join(f.env.AIUSAGE_KIMI_DIR, "hash", "uuid-456");
  writeJson(path.join(legacy, "state.json"), { cwd: "/project/beta", createdAt: iso(now), updatedAt: iso(now) });
  writeLines(path.join(legacy, "wire.jsonl"), [
    { type: "turn.prompt", time: iso(now), promptId: "p2", input: "修复构建" },
  ]);
  await syncTaskHistory(f.db, { now });
  const local = readLocalTasks(f.db, f.device, { start: 0, end: now + 60_000 });
  const first = local.get(taskKey(f.device, "kimi", "session_abc-123"));
  assert.ok(first);
  assert.equal(first.turns, 1);
  assert.match(first.projectName, /alpha|project/);
  const second = local.get(taskKey(f.device, "kimi", "uuid-456"));
  assert.ok(second);
  assert.equal(second.turns, 1);
});

test("DSH metadata keeps prefixed parent session IDs linked to the real parent row", async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const parentId = "session-11111111-1111-4111-8111-111111111111";
  const childId = "22222222-2222-4222-8222-222222222222";
  const bareParentId = "33333333-3333-4333-8333-333333333333";
  const bareChildId = "44444444-4444-4444-8444-444444444444";
  const transcript = (directory, session, parentSession) => {
    const file = path.join(f.env.AIUSAGE_DSH_DIR, "project", directory, "session.v4.jsonl.zstd");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const event = { type: "session", id: session, cwd: f.root, time: now, ...(parentSession ? { parentSession } : {}) };
    fs.writeFileSync(file, zstdCompressSync(Buffer.from(JSON.stringify(event) + "\n")));
  };
  transcript(parentId, parentId);
  transcript(childId, childId, parentId);
  transcript(bareParentId, bareParentId);
  transcript(bareChildId, bareChildId, bareParentId);
  await syncTaskHistory(f.db, { sources: ["dsh"], now });
  const local = readLocalTasks(f.db, f.device, { includeNativeIds: true });
  const parent = local.get(taskKey(f.device, "dsh", parentId));
  const child = local.get(taskKey(f.device, "dsh", childId));
  assert.ok(parent);
  assert.ok(child);
  assert.equal(child.parent, parent.key, "prefixed parent links to its actual usage session");
  assert.equal(parent.nativeId, parentId);
  assert.equal(child.nativeId, childId);
  assert.equal(child.parentNativeId, parentId, "native parent ID is available for local display");
  assert.equal(readLocalTasks(f.db, f.device).get(parent.key).nativeId, null, "raw IDs require the admin-view opt-in");
  const bareParent = local.get(taskKey(f.device, "dsh", bareParentId));
  const bareChild = local.get(taskKey(f.device, "dsh", bareChildId));
  assert.ok(bareParent);
  assert.ok(bareChild);
  assert.equal(bareChild.parent, bareParent.key, "unprefixed parent links remain intact");
});

test("local DSH parent IDs survive missing parent logs and custom source names", t => {
  const f = fixture(t);
  const now = Date.now();
  taskSchema(f.db);
  const insert = f.db.prepare("INSERT INTO task_sessions(file_id, source, session, parent) VALUES (?,?,?,?)");
  const sources = ["dsh", "custom-dsh-0123456789ab", "codex"];
  for (const source of sources) {
    insert.run(source, source, "session-child", "session-missing");
    f.fact({ source, session: "session-child", time: now });
  }
  const { namedSessions } = require("../dashboard/session-insights.js");
  const { sessions } = namedSessions(paramsFor(now), { dataDir: f.dataDir });
  for (const source of sources) {
    const { identity } = sessions.find(row => row.id === taskKey(f.device, source, "session-child"));
    assert.equal(identity.nativeId, source === "codex" ? null : "session-child", source);
    assert.equal(identity.parentNativeId, source === "codex" ? null : "session-missing", source);
    assert.equal(identity.parentId, taskKey(f.device, source, "session-missing"));
  }
  assert.doesNotMatch(JSON.stringify(taskSnapshot(f.db)), /session-(child|missing)/);
});

test("task session costs merge selected child usage and preserve zero, partial and unknown amounts", async (t) => {
  const f = fixture(t);
  const { now, at } = seedSessions(t, f);
  f.fact({ source: "codex", session: "s-child", time: at - 86_400_000, cost: 5 });
  await syncTaskHistory(f.db, { now });
  const sessions = () => adminReport(paramsFor(now), { dataDir: f.dataDir, now }).sessions;
  const amounts = sessions().map(({ agentId, costUSD, costPartial }) => [agentId, costUSD, costPartial]);
  assert.deepEqual(amounts.sort(), [
    ["claude", 0, false],
    ["codex", 0.375, false],
    ["qoder", null, true],
  ]);

  f.fact({ source: "codex", session: "s-child", time: at + 60_000, cost: null });
  const main = sessions().find((row) => row.agentId === "codex");
  assert.equal(main.costUSD, 0.375);
  assert.equal(main.costPartial, true);
});

test("public summary is whitelisted and matches the admin totals", async (t) => {
  const f = fixture(t);
  const { now } = seedSessions(t, f);
  await syncTaskHistory(f.db, { now });
  const admin = adminReport(paramsFor(now), { dataDir: f.dataDir, incoming: [], prefs: {}, now });
  const pub = publicSummary(paramsFor(now), { dataDir: f.dataDir, incoming: [], prefs: {}, now });
  assert.equal(pub.projectCount, admin.summary.projectCount);
  assert.equal(pub.sessionCount, admin.summary.sessionCount);
  assert.deepEqual(pub.categories.map(({ id, sessions, tokens }) => ({ id, sessions, tokens })),
    admin.categories.map(({ id, sessions, tokens }) => ({ id, sessions, tokens })));
  assert.deepEqual(Object.keys(pub).sort(),
    ["categories", "from", "projectCount", "sessionCount", "to", "today", "tokenKnown", "timezone"].sort());
  for (const category of pub.categories) assert.deepEqual(Object.keys(category).sort(), ["id", "sessions", "tokens"]);
  const text = JSON.stringify(pub);
  for (const secret of ["alpha", "修复", "s-main", "s-claude", "title", "rounds", "projectId"]) {
    assert.ok(!text.includes(secret), `public summary leaks ${secret}`);
  }
});

test("task date presets include both calendar boundaries and keep sync time private", t => {
  const f = fixture(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  const localSync = Date.parse("2026-12-20T09:00:00Z");
  const remote = "remote-device";
  const remoteSync = "2026-12-20T11:00:00+00:00";
  const incoming = [{ ledger_id: remote, lastSync: remoteSync, rows: [] }];
  put(f.db, "last_sync", localSync);
  for (const [date, total] of [["2026-12-20", 1], ["2026-12-19", 2], ["2026-12-14", 4],
    ["2026-12-13", 8], ["2026-11-21", 16], ["2026-11-20", 32], ["2026-09-22", 64], ["2026-09-21", 128]]) {
    f.fact({ source: "codex", session: date, time: Date.parse(date + "T00:00:00Z"), total });
  }
  const options = { dataDir: f.dataDir, incoming, now };
  const admin = (params, prefs) => adminReport(new URLSearchParams(params), { ...options, prefs });
  for (const [preset, from, to, tokens] of [
    ["today", "2026-12-20", "2026-12-20", 1], ["yesterday", "2026-12-19", "2026-12-19", 2],
    ["7d", "2026-12-14", "2026-12-20", 7], ["30d", "2026-11-21", "2026-12-20", 31],
    ["90d", "2026-09-22", "2026-12-20", 127],
  ]) {
    const result = admin({ preset });
    assert.deepEqual([result.from, result.to, result.today, result.summary.tokens], [from, to, "2026-12-20", tokens]);
    assert.equal(result.lastSync, iso(remoteSync));
    assert.deepEqual(result, admin({ from, to }));
    const summary = publicSummary(new URLSearchParams({ preset }), options);
    assert.equal(summary.categories.reduce((sum, category) => sum + category.tokens, 0), tokens);
    assert.equal(Object.hasOwn(summary, "lastSync"), false);
  }
  assert.equal(admin({ preset: "24h" }).summary.tokens, 1);
  assert.equal(admin({ preset: "today", device: f.device }).lastSync, iso(localSync));
  assert.equal(admin({ preset: "today", device: remote }).lastSync, iso(remoteSync));
  assert.equal(admin({ preset: "today" }, { [remote]: { hidden: true } }).lastSync, iso(localSync));
  assert.equal(admin({ preset: "today", device: remote }, { [remote]: { hidden: true } }).lastSync, null);
  assert.equal(admin({ preset: "today", device: "unknown" }).lastSync, null);
  for (const query of ["", "preset=91d", "preset=today&from=2026-12-20&to=2026-12-20", "preset=today&preset=yesterday",
    "from=2026-12-20", "from=2026-12-20&to=2026-12-21", "from=2026-09-21&to=2026-12-20"]) {
    assert.throws(() => admin(query), { statusCode: 400 });
    assert.throws(() => publicSummary(new URLSearchParams(query), options), { statusCode: 400 });
  }
});

test("task rules match whole English words and merge categories by rule priority", () => {
  assert.equal(classifyTask("investigate login error", ""), 1);
  assert.equal(classifyTask("analyze capital allocation", ""), 2);
  assert.equal(classifyTask("history of the roman empire", ""), 6);
  assert.equal(classifyTask("debug rapid", ""), 1);
  assert.equal(classifyTask("投资组合 review", ""), 3);
  assert.equal(mergeCategory(2, 1), 1);
  assert.equal(mergeCategory(6, 0), 0);
  assert.equal(mergeCategory(null, 4), 4);
});

test("multiple metadata rows for one session merge categories by priority", (t) => {
  const f = fixture(t);
  taskSchema(f.db);
  const insert = f.db.prepare(`INSERT INTO task_sessions
    (file_id, source, session, title, turns_known, category, first_at, last_at) VALUES (?,?,?,?,?,?,?,?)`);
  insert.run("file-1", "antigravity", "conv-1", "调研方案", 0, 2, 1000, 1000);
  insert.run("file-2", "antigravity", "conv-1", null, 1, 1, 1000, 2000);
  const item = readLocalTasks(f.db, f.device, { start: 0, end: 9_999_999_999_999 })
    .get(taskKey(f.device, "antigravity", "conv-1"));
  assert.equal(item.category, 1);
  assert.equal(item.title, "调研方案");
  assert.equal(item.turnsKnown, true);
});

test("large task histories respect v2 bounds without losing local turns or failing sync", t => {
  const f = fixture(t);
  taskSchema(f.db);
  const first = Date.parse("2024-01-01T12:00:00Z");
  f.db.exec(`
    WITH RECURSIVE ids(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ids WHERE n<20000)
    INSERT INTO task_sessions(file_id,source,session,turns_known,first_at,last_at)
      SELECT 'file','codex','session-'||n,1,${first},${first}+CASE WHEN n=400 THEN 400*86400000 ELSE n END FROM ids;
    WITH RECURSIVE days(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM days WHERE n<400)
    INSERT INTO task_turns SELECT 'file','codex','session-400','turn-'||n,${first}+n*86400000 FROM days;
  `);
  const key = taskKey(f.device, "codex", "session-400");
  const encode = (report, version, window) => Buffer.from(JSON.stringify({ ...report, window }));
  const sent = JSON.parse(snapshotPayload(f.db, {}, encode).parts[0].body);
  validateSnapshot(sent, { version: 2, ledgerId: f.device });
  assert.equal(sent.taskSessions.length, 20000);
  assert.equal(sent.taskSessions.some(item => item.key === taskKey(f.device, "codex", "session-0")), false);
  const session = sent.taskSessions.find(item => item.key === key);
  assert.equal(session.turnsKnown, false);
  assert.deepEqual(session.turns, {});
  assert.equal(readLocalTasks(f.db, f.device).get(key).turns, 401);
});

test("signed history limits drop older task metadata before forwarding", () => {
  const start = Date.parse("2026-12-15T00:00:00");
  const range = { since: "2026-12-15", start };
  const report = { rows: [], taskSessions: [
    { key: "a".repeat(32), source: "codex", project: null, projectKind: null, category: 0, parent: null,
      firstAt: start - 3600000, lastAt: start - 1800000, turnsKnown: true, turns: { "2026-12-14": 2 } },
    { key: "b".repeat(32), source: "codex", project: null, projectKind: null, category: 0, parent: "a".repeat(32),
      firstAt: start - 3600000, lastAt: start + 60000, turnsKnown: true,
      turns: { "2026-12-14": 1, "2026-12-15": 2 } },
  ] };
  const filtered = filterHistory(report, range);
  assert.equal(filtered.taskSessions.length, 1);
  assert.equal(filtered.taskSessions[0].firstAt, start);
  assert.equal(filtered.taskSessions[0].parent, null);
  assert.deepEqual(filtered.taskSessions[0].turns, { "2026-12-15": 2 });
  assert.equal(filterHistory(report, null), report);
});

test("task snapshot syncs desensitized metadata, merges projects and stays idempotent", async (t) => {
  const f = fixture(t);
  const { now, at, alphaLocal, alphaRemote } = seedSessions(t, f);
  await syncTaskHistory(f.db, { now });
  const localKey = projectInfo(alphaLocal, alphaUrl).key;
  assert.equal(localKey, projectInfo(alphaRemote, alphaHttps).key);

  // Peer ledger: same git remote, different directory name, local title not sent.
  const peerFile = path.join(f.root, "peer.sqlite3");
  process.env.AIUSAGE_LEDGER_DB = peerFile;
  const peer = openLedger(true);
  put(peer, "catalog_locked", "1");
  const peerDevice = peer.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  const peerRev = revision(peer, "Peer fixture", {}, "tasks");
  const peerEvidence = Number(peer.prepare("INSERT INTO evidence (source,locator,digest,payload,first_rev) VALUES (?,?,?,?,?)")
    .run("codex", "loc-p1", "dig-p1", JSON.stringify({ usage: { input: 400, output: 0, cacheRead: 0, cacheWrite: 0 } }), peerRev).lastInsertRowid);
  peer.prepare("INSERT INTO facts VALUES (?,?,?,NULL,?)").run("codex", "p1", peerRev, JSON.stringify({
    key: "p1", source: "codex", time: at, model: "test-model", session: "s-peer", kind: "request",
    input: 400, output: 0, read: 0, write: 0, total: 400, cost: 0, requests: 1, selectedEvidenceId: peerEvidence,
  }));
  put(peer, "last_sync", now);
  const { schema } = require("../lib/task-history.js");
  schema(peer);
  peer.prepare(`INSERT INTO task_sessions (file_id, source, session, cwd, git_url, title, parent, first_at, last_at, turns_known, category)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run("pf", "codex", "s-peer", alphaRemote, "git@github.com:example/alpha.git",
    "Remote private title", null, at, at, 1, 0);
  peer.prepare("INSERT INTO task_turns VALUES (?,?,?,?,?)").run("pf", "codex", "s-peer", "t1", at);
  peer.prepare("INSERT INTO task_turns VALUES (?,?,?,?,?)").run("pf", "codex", "s-peer", "t2", at + 1000);
  const encode = (report, version, window) => Buffer.from(JSON.stringify({
    version, ledger_id: peerDevice, name: "Peer", lastSync: report.lastSync, revision: report.revision,
    rows: report.rows, hourly: report.hourly, hourlyTools: report.hourlyTools,
    hourlyModelCosts: report.hourlyModelCosts, earlierHourly: report.earlierHourly,
    hourlyCache: report.hourlyCache, taskSessions: report.taskSessions, window,
  }));
  const payload = snapshotPayload(peer, {}, encode, 2);
  const sent = JSON.parse(payload.parts[0].body.toString());
  const serialized = JSON.stringify(sent.taskSessions);
  assert.ok(sent.taskSessions.some((item) => item.key === taskKey(peerDevice, "codex", "s-peer")));
  assert.ok(!serialized.includes("Remote private title"), "titles stay on the source device");
  assert.ok(!serialized.includes("alpha-remote"), "paths and project names stay on the source device");
  validateSnapshot(sent, { version: 2, ledgerId: peerDevice, localId: f.device });
  peer.close();
  process.env.AIUSAGE_LEDGER_DB = f.env.AIUSAGE_LEDGER_DB;

  // Deliver the peer snapshot to the dashboard as an incoming HTTPS report.
  fs.mkdirSync(path.join(f.dataDir, "snapshots"), { recursive: true });
  writeJson(path.join(f.dataDir, "snapshots", peerDevice + ".json"), sent);
  const { readIncoming } = require("../dashboard/transfer.js");
  const options = { dataDir: f.dataDir, incoming: (range) => readIncoming(f.dataDir, range), prefs: {}, now };
  const report = adminReport(paramsFor(now), options);
  assert.equal(report.summary.projectCount, 1, "same git remote from two machines is one project");
  assert.equal(report.summary.sessionCount, 4);
  assert.equal(report.summary.tokens, 2900);
  const peerRow = report.sessions.find((row) => row.id === taskKey(peerDevice, "codex", "s-peer"));
  assert.equal(peerRow.title, null, "remote sessions use anonymous numbering");
  assert.equal(peerRow.rounds, 2);
  assert.equal(peerRow.projectId, localKey);
  assert.equal(peerRow.tokens, 400);
  const repeated = adminReport(paramsFor(now), options);
  assert.equal(repeated.summary.tokens, 2900, "repeated sync does not add tokens");
  assert.equal(repeated.sessions.length, 4);

  // An older device without task metadata still contributes tokens as missing logs.
  const legacy = { ...sent, taskSessions: undefined };
  writeJson(path.join(f.dataDir, "snapshots", peerDevice + ".json"), legacy);
  const legacyReport = adminReport(paramsFor(now), options);
  assert.equal(legacyReport.summary.sessionCount, 3);
  assert.equal(legacyReport.categories.find((row) => row.id === 7).tokens, 700 + 400);
});

test("session analysis links parent titles without merging costs or leaking metadata to the model", async t => {
  const f = fixture(t);
  const { now } = seedSessions(t, f);
  await syncTaskHistory(f.db, { now });
  f.fact({ source: "codex", session: "s-main", time: now - 2 * 3600_000, total: 24, cost: 2.83 });
  f.db.prepare("UPDATE task_sessions SET title = ? WHERE session = ?").run("Independent title", "s-main");
  f.db.prepare("UPDATE task_sessions SET title = ? WHERE session = ?").run("Review code", "s-child");
  f.db.prepare("INSERT INTO task_sessions(file_id, source, session, parent) VALUES (?,?,?,?)")
    .run("nested", "codex", "s-nested", "s-child");
  f.fact({ source: "codex", session: "s-nested", time: now - 5000, total: 18, cost: 0.05 });
  const { namedSessions, diagnosis } = require("../dashboard/session-insights.js");
  const { sessions, taskSessions } = namedSessions(paramsFor(now), { dataDir: f.dataDir });
  assert.equal(taskSessions, undefined);
  const child = sessions.find(row => row.id === taskKey(f.device, "codex", "s-child"));
  const main = sessions.find(row => row.id === taskKey(f.device, "codex", "s-main"));
  const nested = sessions.find(row => row.id === taskKey(f.device, "codex", "s-nested"));
  assert.equal(nested.identity.parentId, child.id);
  assert.equal(nested.identity.parentTitle, "Review code");
  assert.equal(nested.identity.rootTitle, "Independent title");
  assert.equal(nested.identity.projectId, main.identity.projectId);
  assert.equal(child.identity.parentId, main.id);
  assert.equal(child.identity.parentTitle, "Independent title");
  assert.equal(child.identity.projectName, "alpha-local");
  assert.equal(child.costUSD, 0.125);
  assert.equal(main.costUSD, 3.08);
  const mainResult = diagnosis(paramsFor(now, { id: main.id }), {});
  assert.equal(mainResult.summary.activeHours, 2);
  assert.equal(mainResult.summary.peakHourCostUSD, 2.83);
  assert.equal(mainResult.peak.start, now - 2 * 3600_000);
  assert.equal(mainResult.models[0].costUSD, 3.08);
  assert.equal(sessions.find(row => row.totalTokens === 700).identity.title, null);
  assert.doesNotMatch(JSON.stringify(sessions), /github.com|s-child|s-main/);
  const detail = paramsFor(now, { id: child.id });
  const result = diagnosis(detail, {});
  assert.equal(result.models[0].costUSD, 0.125);
  assert.equal(result.summary.totalTokens, 500);
  assert.doesNotMatch(JSON.stringify(result.summary), /alpha|Independent|test-model|codex|[a-f0-9]{32}/);
  assert.throws(() => diagnosis(detail, { prefs: { [f.device]: { hidden: true } } }), { statusCode: 404 });
  assert.throws(() => diagnosis(paramsFor(now), {}), { statusCode: 400 });
});

test("task APIs enforce public, guest and admin access", async (t) => {
  const f = fixture(t);
  const { now } = seedSessions(t, f);
  await syncTaskHistory(f.db, { now });
  const dataDir = f.dataDir;
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  const server = createServer({ dataDir, allowAnonymous: true });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections?.();
  });
  const query = "preset=30d";
  assert.equal((await fetch(`${origin}/api/v1/tasks/summary`)).status, 400);
  const anonymousSummary = await fetch(`${origin}/api/v1/tasks/summary?${query}`);
  assert.equal(anonymousSummary.status, 200);
  const summary = await anonymousSummary.json();
  assert.ok(summary.projectCount >= 1);
  assert.ok(!JSON.stringify(summary).includes("alpha"));
  assert.equal(summary.devices, undefined);
  assert.equal(summary.agents, undefined);
  assert.equal((await fetch(`${origin}/api/v1/tasks?${query}`)).status, 401);
  const signinHtml = await (await fetch(`${origin}/`)).text();
  const embedded = signinHtml.match(/<script id="public-tasks-data" type="application\/json">(.*?)<\/script>/s)?.[1];
  assert.ok(embedded);
  const embeddedSummary = JSON.parse(embedded);
  assert.deepEqual(Object.keys(embeddedSummary).sort(), Object.keys(summary).sort());
  const tasksBundle = await (await fetch(`${origin}/desktop-tasks.mjs`)).text();
  const tasksModule = await import("data:text/javascript;base64," + Buffer.from(tasksBundle).toString("base64"));
  assert.equal(typeof tasksModule.createDesktopTasks, "function");
  const signinBundle = await (await fetch(`${origin}/signin.js`)).text();
  assert.match(signinBundle, /function renderPublicSummary/);

  const guestLogin = await fetch(`${origin}/api/v1/login/anonymous`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" }, body: "{}",
  });
  assert.equal(guestLogin.status, 200);
  const guestCookie = (guestLogin.headers.getSetCookie?.() || [guestLogin.headers.get("set-cookie")])
    .map((value) => value.split(";")[0]).join("; ");
  assert.equal((await fetch(`${origin}/api/v1/tasks/summary?${query}`, { headers: { Cookie: guestCookie } })).status, 200);
  assert.equal((await fetch(`${origin}/api/v1/tasks?${query}`, { headers: { Cookie: guestCookie } })).status, 403);
  const guestPatch = await fetch(`${origin}/api/v1/tasks/session`, {
    method: "PATCH", headers: { "Content-Type": "application/json", Origin: origin, Cookie: guestCookie },
    body: JSON.stringify({ id: "0".repeat(32), category: 1 }),
  });
  assert.equal(guestPatch.status, 403);
  const guestHtml = await (await fetch(`${origin}/`, { headers: { Cookie: guestCookie } })).text();
  assert.match(guestHtml, /href="#tasks"/);

  const adminLogin = await fetch(`${origin}/api/v1/login`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ password }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = (adminLogin.headers.getSetCookie?.() || [adminLogin.headers.get("set-cookie")])
    .map((value) => value.split(";")[0]).join("; ");
  const namedURL = `${origin}/api/v1/usage/sessions?${query}&names=1`;
  const aiURL = `${origin}/api/v1/session-ai`;
  const detailURL = `${origin}/api/v1/usage/session-diagnosis?${paramsFor(now, { id: taskKey(f.device, "codex", "s-main") })}`;
  const headers = { Cookie: adminCookie, Origin: origin, "Content-Type": "application/json" };
  for (const url of [namedURL, aiURL, detailURL]) {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { Cookie: guestCookie } })).status, 403);
    assert.equal((await fetch(url, { headers: { ...headers, "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await fetch(url, { headers })).status, 200);
  }
  const named = await (await fetch(namedURL, { headers })).json();
  assert.ok(named.sessions.some(row => row.identity.title === "修复流水线构建失败"));
  const apiPost = body => fetch(detailURL, { headers, method: "POST", body: JSON.stringify(body) });
  assert.equal((await apiPost({ language: "en" })).status, 400);
  const ai = require("../dashboard/session-ai.js");
  const explain = t.mock.method(ai, "analyzeSession", async (_, summary, language) => {
    assert.equal(summary.costUSD, 0.25);
    assert.equal(language, "en");
    return { model: "demo", text: "Parsed locally.", cached: false, inputTokens: 123, outputTokens: 12 };
  });
  assert.equal((await apiPost({ language: "en", prompt: "untrusted" })).status, 400);
  assert.equal((await apiPost({ language: "en" })).status, 200);
  assert.equal(explain.mock.calls.length, 1);
  assert.equal((await fetch(`${origin}/api/v1/tasks`, { headers: { Cookie: adminCookie } })).status, 400);
  const adminRes = await fetch(`${origin}/api/v1/tasks?${query}`, { headers: { Cookie: adminCookie } });
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.headers.get("cache-control"), "no-store");
  const admin = await adminRes.json();
  assert.ok(Number.isFinite(Date.parse(admin.lastSync)));
  const yesterday = "preset=yesterday";
  const adminYesterday = await fetch(`${origin}/api/v1/tasks?${yesterday}`, { headers: { Cookie: adminCookie } });
  const publicYesterday = await fetch(`${origin}/api/v1/tasks/summary?${yesterday}`);
  assert.equal(adminYesterday.status, 200);
  assert.equal(publicYesterday.status, 200);
  const scoped = await adminYesterday.json();
  const shared = await publicYesterday.json();
  assert.deepEqual([scoped.from, scoped.to], [shared.from, shared.from]);
  assert.equal(scoped.lastSync, admin.lastSync);
  assert.equal(Object.hasOwn(shared, "lastSync"), false);
  const session = admin.sessions[0];
  const patch = await fetch(`${origin}/api/v1/tasks/session`, {
    method: "PATCH", headers: { "Content-Type": "application/json", Origin: origin, Cookie: adminCookie },
    body: JSON.stringify({ id: session.id, category: 2 }),
  });
  assert.equal(patch.status, 200);
  const updated = await (await fetch(`${origin}/api/v1/tasks?${query}`, { headers: { Cookie: adminCookie } })).json();
  assert.equal(updated.sessions.find((row) => row.id === session.id).category, 2);
  const bad = await fetch(`${origin}/api/v1/tasks/session`, {
    method: "PATCH", headers: { "Content-Type": "application/json", Origin: origin, Cookie: adminCookie },
    body: JSON.stringify({ id: session.id, category: 9 }),
  });
  assert.equal(bad.status, 400);
  // The public summary reflects the manual correction without exposing the session.
  const publicAfter = await (await fetch(`${origin}/api/v1/tasks/summary?${query}`)).json();
  assert.equal(publicAfter.categories.find((row) => row.id === 2).sessions,
    updated.categories.find((row) => row.id === 2).sessions);
});
