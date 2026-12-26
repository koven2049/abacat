"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const zlib = require("node:zlib");
const { query, sourceStatus } = require("../lib/ledger-query.js");
const { getProvider } = require("../providers");
const { openLedger, reprice, savedPrices, sync } = require("../lib/ledger-store.js");
const { readBackupConfig, scheduledBackup } = require("../lib/ledger.js");

const rate = (input = 1) => ({ input_cost_per_token: input, output_cost_per_token: input });
const time = Date.UTC(2026, 10, 17, 8);
const model = "fixture-counted";
const line = (data) => JSON.stringify(data) + "\n";
const claude = (uuid, input, name = model) => ({
  uuid, type: "assistant", timestamp: new Date(time).toISOString(), sessionId: "s",
  message: { role: "assistant", model: name, usage: { input_tokens: input } },
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-incremental-"));
  const env = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"),
    AIUSAGE_LEDGER_DB: path.join(home, "ledger.db"),
    AIUSAGE_PRICING_CACHE: path.join(home, "pricing.json"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex"),
    AIUSAGE_KIMI_DIR: path.join(home, ".kimi-code/sessions"), AIUSAGE_PI_DIR: path.join(home, ".pi"),
    AIUSAGE_DSH_DIR: path.join(home, "dsh"), AIUSAGE_DSH_PROJCACHE: path.join(home, "projection"),
    AIUSAGE_WORKBUDDY_DIR: path.join(home, ".workbuddy"), AIUSAGE_QODER_DIR: path.join(home, ".qoder"),
    AIUSAGE_ZCODE_DB: path.join(home, "zcode.sqlite"), AIUSAGE_ANTIGRAVITY_DIR: path.join(home, "antigravity"),
    AIUSAGE_OPENCODE_DB: path.join(home, "opencode.db"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  let db;
  const close = [];
  t.after(() => {
    for (const dispose of close) dispose();
    db?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const write = (file, contents) => {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    return target;
  };
  write("pricing.json", JSON.stringify({ [model]: rate() }));
  t.mock.method(require("../lib/update-price.js"), "refreshPrices", async () => ({ changed: false, fetched: false, unresolved: [] }));
  db = openLedger(true);
  return { db, env, write, close };
}

function facts(db, source) {
  return db.prepare("SELECT payload FROM facts WHERE source=? AND until_rev IS NULL ORDER BY key")
    .all(source).map(({ payload }) => {
      const { selectedEvidenceId, evidenceIds, ...fact } = JSON.parse(payload);
      return fact;
    });
}

function recentSource(db, id) {
  return sourceStatus(db).find((row) => row.id === id);
}

function cursor(db, origin) {
  const row = db.prepare("SELECT cursor FROM file_cursors WHERE origin=?").get(origin);
  return row ? JSON.parse(row.cursor) : null;
}

test("Kimi checkpoints complete oversized lines, retains their warning and retries an oversized tail", async (t) => {
  const { db, write } = fixture(t);
  const usage = (inputOther) => line({ type: "usage.record", time: time + inputOther, model, usage: { inputOther } });
  const origin = ".kimi-code/sessions/original/wire.jsonl";
  const file = write(origin, usage(10));
  const oversized = Buffer.alloc(32 * 1024 * 1024 + 1, 97);
  fs.appendFileSync(file, oversized);
  fs.appendFileSync(file, "\n" + usage(20));
  assert.deepEqual((await sync(db)).sourceIssues.kimi, { "line-too-large": 1 });
  const saved = cursor(db, origin);
  assert.equal(saved.offset, fs.statSync(file).size);
  assert.equal(saved.position, 3);
  assert.equal(saved.lineTooLarge, 1);
  const parse = t.mock.method(getProvider("kimi"), "parse");

  const unchanged = await sync(db);
  assert.deepEqual(unchanged.sourceIssues.kimi, { "line-too-large": 1 });
  assert.deepEqual(unchanged.observationsChanged, {});
  assert.equal(parse.mock.callCount(), 0);
  // oversized lines carry no usage rows: the issue is recorded but the
  // source stays ready instead of degrading the daily report to failed
  assert.equal(recentSource(db, "kimi").status, "ready");

  fs.appendFileSync(file, usage(30));
  assert.deepEqual((await sync(db)).observationsChanged, { kimi: 1 });
  assert.equal(parse.mock.callCount(), 1);
  const afterAppend = cursor(db, origin);
  assert.equal(afterAppend.position, 4);
  assert.equal(afterAppend.lineTooLarge, 1);

  fs.appendFileSync(file, oversized);
  const partial = await sync(db);
  assert.deepEqual(partial.sourceIssues.kimi, { "line-too-large": 2, "incomplete-file": 1 });
  assert.deepEqual(cursor(db, origin), afterAppend);
  fs.appendFileSync(file, "\n" + usage(40));
  assert.deepEqual((await sync(db)).observationsChanged, { kimi: 1 });
  assert.equal(cursor(db, origin).position, 6);
  assert.equal(cursor(db, origin).lineTooLarge, 2);
  const copy = write(".kimi-code/sessions/copied/wire.jsonl", "");
  fs.copyFileSync(file, copy);
  await sync(db);
  assert.deepEqual(facts(db, "kimi").map((fact) => fact.total).sort((a, b) => a - b), [10, 20, 30, 40]);
});

test("JSONL resumes state after a torn append and verifies an edited prefix", async (t) => {
  const { db, write, env } = fixture(t);
  const codex = (input, timestamp, hasLast = true) => ({
    timestamp, type: "event_msg", payload: { type: "token_count", info: {
      ...(hasLast ? { last_token_usage: { input_tokens: input, total_tokens: input } } : {}),
      total_token_usage: { input_tokens: input, total_tokens: input },
    } },
  });
  const events = [
    { type: "session_meta", payload: { id: "copied", model_provider: "test" } },
    { type: "turn_context", payload: { model } },
    codex(12, time),
  ];
  const origin = path.join(".codex", "sessions", "f.jsonl");
  const file = write(origin, events.map(line).join(""));
  write(".claude/projects/p/another.jsonl", line(claude("other", 4)));
  const initial = await sync(db);
  assert.deepEqual(initial.observationsChanged, { claude: 1, codex: 1 });
  const saved = cursor(db, origin);
  assert.ok(saved.offset > 0);
  assert.equal(saved.state.model, model);

  const suffix = line(codex(19, time + 1, false));
  fs.appendFileSync(file, suffix.slice(0, 19));
  fs.appendFileSync(path.join(env.HOME, ".claude/projects/p/another.jsonl"), line(claude("extra", 3)));
  const partial = await sync(db);
  assert.deepEqual(partial.observationsChanged, { claude: 1 });
  assert.deepEqual(partial.sourceIssues.codex, { "incomplete-file": 1 });
  assert.deepEqual(cursor(db, origin), saved);
  assert.equal(recentSource(db, "codex").status, "skipped");

  fs.appendFileSync(file, suffix.slice(19));
  assert.deepEqual((await sync(db)).observationsChanged, { codex: 1 });
  assert.deepEqual(facts(db, "codex").map((row) => [row.model, row.total]), [[model, 12], [model, 7]]);
  assert.ok(cursor(db, origin).offset > saved.offset);
  const edited = [...events.slice(0, 2), codex(13, time), codex(19, time + 1, false)].map(line).join("");
  fs.writeFileSync(file, edited);
  assert.deepEqual((await sync(db)).observationsChanged, { codex: 1 });
  assert.deepEqual(facts(db, "codex").map((row) => row.total), [13, 6]);

  process.env.AIUSAGE_LEDGER_DB = path.join(env.HOME, "full.db");
  const full = openLedger(true);
  try {
    await sync(full);
    assert.deepEqual(facts(db, "codex"), facts(full, "codex"));
  } finally {
    full.close();
  }
});

test("Kimi append keeps the copied-prefix identity computed by a complete scan", async (t) => {
  const { db, env, write } = fixture(t);
  const usage = (offset) => ({ type: "usage.record", time: time + offset, model, usage: { inputOther: 1, output: 1 } });
  const base = [line({ type: "turn.begin" }), line(usage(0))].join("");
  const file = write(".kimi-code/sessions/original/wire.jsonl", base);
  await sync(db);
  fs.appendFileSync(file, line(usage(1)));
  write(".kimi-code/sessions/copy/wire.jsonl", base + line(usage(1)));
  assert.equal((await sync(db)).observationsChanged.kimi, 3);
  assert.equal(facts(db, "kimi").length, 2);
  process.env.AIUSAGE_LEDGER_DB = path.join(env.HOME, "full.db");
  const full = openLedger(true);
  try {
    await sync(full);
    assert.deepEqual(facts(db, "kimi"), facts(full, "kimi"));
  } finally {
    full.close();
  }
});

test("OpenCode tracks WAL corrections, disjoint token categories and explicit zero cost", async (t) => {
  const { db, env, close, write } = fixture(t);
  const client = new DatabaseSync(env.AIUSAGE_OPENCODE_DB);
  close.push(() => client.close());
  client.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id, time_created, data);
    CREATE TABLE part(id, message_id, data);
    CREATE TABLE session(id TEXT PRIMARY KEY, parent_id, tokens_input);
    INSERT INTO session VALUES('child','parent',99999);`);
  const add = client.prepare("INSERT INTO message VALUES(?, 'child', ?, ?)");
  const reply = { role: "assistant", modelID: model, providerID: "demo", time: { created: time },
    tokens: { input: 10, output: 4, reasoning: 3, cache: { read: 7, write: 2 }, total: 26 },
    content: "private transcript", path: { cwd: "private folder" } };
  add.run("a", time, JSON.stringify({ ...reply, cost: 0 }));
  add.run("user", time, JSON.stringify({ ...reply, role: "user" }));
  add.run("empty", time, JSON.stringify({ ...reply, tokens: { input: 0 }, cost: 0 }));
  client.prepare("INSERT INTO part VALUES(1,'a',?)").run(JSON.stringify(reply));
  const first = await sync(db);
  assert.deepEqual(first.observationsChanged, { opencode: 2 });
  assert.equal(facts(db, "opencode").length, 1);
  assert.equal((await sync(db)).revision, first.revision);
  const [fact] = facts(db, "opencode");
  assert.deepEqual([fact.input, fact.output, fact.read, fact.write, fact.total, fact.cost,
    fact.session, fact.parentSession], [10, 7, 7, 2, 26, 0, "child", "parent"]);
  const archived = db.prepare("SELECT payload FROM evidence WHERE source='opencode'").get().payload;
  assert.doesNotMatch(archived, /private|content|cwd/);
  client.prepare("UPDATE message SET data=? WHERE id='a'").run(JSON.stringify({ ...reply, cost: 0.1,
    tokens: { ...reply.tokens, total: 23 } }));
  add.run("b", time, JSON.stringify(reply));
  assert.deepEqual((await sync(db)).observationsChanged, { opencode: 2 });
  assert.deepEqual(facts(db, "opencode").map((f) => [f.total, f.cost]), [[23, 0.1], [26, 26]]);
  write("pricing.json", JSON.stringify({ [model]: rate(), ["demo/" + model]: rate(2) }));
  await sync(db);
  assert.deepEqual(facts(db, "opencode").map((f) => f.cost), [0.1, 52]);
  add.run("broken", time, "{");
  add.run("bad", time, JSON.stringify({ ...reply, tokens: { input: 5, output: -1, reasoning: 3 } }));
  add.run("ok", time, JSON.stringify({ ...reply, cost: 1 }));
  const partial = await sync(db);
  assert.equal(partial.observationsChanged.opencode, 1);
  assert.equal(partial.sourceIssues.opencode["invalid-counters"], 1);
  assert.equal(partial.sourceIssues.opencode["invalid-json"], 1);
  assert.equal(facts(db, "opencode").length, 3);
  client.exec("DELETE FROM message WHERE id IN ('broken', 'bad')");
  assert.deepEqual((await sync(db)).sourceIssues, {});
  assert.equal(recentSource(db, "opencode").status, "ready");
  client.prepare("UPDATE message SET data=? WHERE id='a'").run(JSON.stringify({
    ...reply, tokens: { input: 0, output: 0 }, cost: 0,
  }));
  const corrected = await sync(db);
  assert.equal(corrected.removed, 1);
  assert.equal(corrected.tokensDelta, -23);
  assert.equal(corrected.knownUsdDelta, -0.1);
});

test("OpenCode v2 reports migrated messages once and adds compaction to device snapshots", async (t) => {
  const { snapshotPayload, validateSnapshot } = require("../lib/snapshot.js");
  const { db, env, close } = fixture(t);
  const client = new DatabaseSync(env.AIUSAGE_OPENCODE_DB);
  close.push(() => client.close());
  const now = Date.now() - 1000;
  client.exec(`CREATE TABLE message(id TEXT PRIMARY KEY, session_id, time_created, data);
    CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id, time_created, fork_session_id);
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id, type, time_created, data);
    CREATE TABLE event(id TEXT PRIMARY KEY, aggregate_id, type, created, data);
    INSERT INTO session_v2 VALUES('s', 'parent', ${now}, NULL), ('fork', NULL, ${now}, 's');`);
  const tokens = { input: 5, output: 2, reasoning: 1, cache: { read: 1, write: 1 } };
  const reply = { model: { id: model, providerID: "demo" }, cost: 0.25, tokens, content: ["private"] };
  client.prepare("INSERT INTO message VALUES('a','s',?,?)").run(now, JSON.stringify({
    role: "assistant", modelID: model, tokens, cost: 0.25, providerID: "demo",
  }));
  assert.equal((await sync(db)).observationsChanged.opencode, 1);
  const insert = client.prepare("INSERT INTO session_message VALUES(?,?,?,?,?)");
  insert.run("a", "s", "assistant", now, JSON.stringify(reply));
  insert.run("b", "fork", "assistant", now - 1, JSON.stringify(reply));
  insert.run("c", "fork", "assistant", now, JSON.stringify(reply));
  insert.run("d", "s", "user", now, JSON.stringify(reply));
  insert.run("e", "s", "compaction", now, JSON.stringify(reply));
  const event = client.prepare("INSERT INTO event VALUES(?, 's', ?, ?, ?)");
  event.run("evt1", "session.usage.recorded.1", now, JSON.stringify({ source: "compaction", tokens, cost: 0.125 }));
  event.run("evt2", "session.usage.recorded.1", now, JSON.stringify({ source: "generate", tokens, cost: 1 }));
  event.run("evt3", "session.message.updated.1", now, JSON.stringify(reply));
  assert.deepEqual((await sync(db)).sourceIssues, {});
  assert.equal(facts(db, "opencode").length, 3);
  const sessions = (expand) => require("../lib/ledger-query.js").query(db, { cmd: "session", expand }).rows;
  assert.equal(sessions(false).find((row) => row.session === "parent").totalTokens, 20);
  assert.equal(sessions(true).find((row) => row.session === "s").totalTokens, 20);
  const { report } = snapshotPayload(db, {}, (data) => Buffer.from(JSON.stringify(data)));
  validateSnapshot({ ...report, window: null }, { version: 2, ssh: true });
  assert.equal(report.rows.reduce((sum, r) => sum + r.totalTokens, 0), 30);
  assert.deepEqual(report.hourlyTools.flat(), [{ source: "opencode", totalTokens: 30, costUSD: 0.625,
    costPartial: false, modelTokens: { [model]: 20 } }]);
  assert.deepEqual(report.hourlyModelCosts.filter(hour => hour.opencode),
    [{ opencode: { [model]: { costUSD: 0.5, costPartial: false } } }]);
  assert.doesNotMatch(JSON.stringify(report), /private|evt1|fork/);
  assert.deepEqual((await sync(db)).observationsChanged, {});
  const cli = spawnSync(process.execPath, ["bin/abacat.js", "opencode", "--since", "all", "--json"],
    { cwd: path.resolve(__dirname, ".."), encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).rows, report.rows.map(({ cache, sessionUsage, sessionMetrics, ...row }) => row));
  assert.equal(report.rows[0].cache.partial, true);
  assert.equal(report.rows.flatMap(row => row.sessionUsage).reduce((n, item) => n + item.totalTokens, 0), 30);
  client.exec("DROP TABLE message");
  insert.run("f", "s", "assistant", now, JSON.stringify({ ...reply, model: { id: "/private/local-model" } }));
  assert.deepEqual((await sync(db)).sourceIssues, {});
  const updated = snapshotPayload(db, {}, (data) => Buffer.from(JSON.stringify(data))).report;
  assert.doesNotMatch(JSON.stringify(updated), /private/);
  assert.equal(updated.hourlyTools.flat()[0].totalTokens, 40);
  assert.deepEqual(updated.hourlyModelCosts, report.hourlyModelCosts);
});

test("ZCode tracks WAL append watermarks and still supersedes an edited older row", async (t) => {
  const { db, env, close } = fixture(t);
  const zcode = new DatabaseSync(env.AIUSAGE_ZCODE_DB);
  close.push(() => zcode.close());
  zcode.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE model_usage (id INTEGER PRIMARY KEY, started_at, model_id, session_id,
      input_tokens, output_tokens, reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens);`);
  const add = zcode.prepare("INSERT INTO model_usage VALUES(?,?,?,'session',?,0,0,1,0)");
  add.run(1, time, model, 20);
  assert.equal((await sync(db)).observationsChanged.zcode, 1);
  assert.equal(cursor(db, "~/zcode.sqlite").id, 1);
  assert.deepEqual((await sync(db)).observationsChanged, {});
  add.run(2, time + 1, model, 30);
  assert.equal((await sync(db)).observationsChanged.zcode, 1);
  assert.equal(cursor(db, "~/zcode.sqlite").id, 2);
  zcode.exec("BEGIN; UPDATE model_usage SET input_tokens=40,session_id='corrected' WHERE id=1");
  add.run(3, time + 2, model, 50);
  zcode.exec("COMMIT");
  assert.equal((await sync(db)).observationsChanged.zcode, 2);
  assert.deepEqual(facts(db, "zcode").map((row) => [row.session, row.total]), [
    ["corrected", 40], ["session", 30], ["session", 50],
  ]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM active_evidence WHERE source='zcode'").get().n, 3);
  assert.equal(cursor(db, "~/zcode.sqlite").id, 3);
});

test("DSH torn frames and malformed projections are retried without skipping other files", async (t) => {
  const { db, write } = fixture(t);
  const dsh = (seq, input) => ({ type: "assistant/message", time: time + seq, seq, data: {
    usage: { inputTokens: input, outputTokens: 1 }, message: { source: { model } },
  } });
  const frame = (text) => zlib.zstdCompressSync(Buffer.from(text));
  const whole = frame(line({ type: "session", id: "s" }) + line(dsh(1, 20)));
  const second = frame(line(dsh(2, 50)));
  const file = write("dsh/s/s.jsonl.zstd", Buffer.concat([whole, second.subarray(0, -3)]));
  const projection = write("projection/bad.json", '{"record":');
  write(".claude/projects/p/other.jsonl", line(claude("other", 5)));
  const partial = await sync(db);
  assert.deepEqual(partial.observationsChanged, { claude: 1, dsh: 1 });
  assert.deepEqual(partial.sourceIssues.dsh, { "incomplete-file": 1, "invalid-json": 1 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM files WHERE origin LIKE '~/%s.jsonl.zstd'").get().n, 0);
  fs.appendFileSync(file, second.subarray(-3));
  fs.writeFileSync(projection, JSON.stringify({ record: {} }));
  assert.deepEqual((await sync(db)).observationsChanged, { dsh: 1 });
  assert.deepEqual(facts(db, "dsh").map((row) => row.total), [21, 51]);
  assert.equal(recentSource(db, "dsh").status, "ready");
});

test("new prices revalue matching archived facts and preserve an unrelated scoped override", async (t) => {
  const { db, write } = fixture(t);
  write(".claude/projects/p/f.jsonl", line(claude("new", 7, "unpriced")));
  write(".pi/f.jsonl", line({ type: "message", timestamp: new Date(time).toISOString(), id: "p", message: {
    role: "assistant", model, usage: { input: 5 },
  } }));
  await sync(db);
  const scoped = write("scoped.json", JSON.stringify({ [model]: rate(10) }));
  reprice(db, { prices: scoped, source: "pi", apply: true, reason: "Fixture override" });
  const pi = facts(db, "pi");
  assert.equal(facts(db, "claude")[0].cost, null);
  assert.equal(pi[0].cost, 50);
  const replay = t.mock.method(getProvider("pi"), "price");
  const oldRevision = db.prepare("SELECT MAX(id) AS id FROM revisions").get().id;
  write("pricing.json", JSON.stringify({ [model]: rate(999), unpriced: rate(2), unused: rate(3) }));
  const update = await sync(db);
  assert.equal(update.changed, 1);
  assert.equal(update.knownUsdDelta, 14);
  assert.ok(update.revision > oldRevision);
  assert.equal(facts(db, "claude")[0].cost, 14);
  assert.deepEqual(facts(db, "pi"), pi);
  assert.equal(replay.mock.callCount(), 0);
  assert.equal(savedPrices(db).unused.input_cost_per_token, 3);
  assert.equal((await sync(db)).revision, update.revision);
});

test("maintenance returns committed usage when the backup directory is unusable", (t) => {
  const { db, env, write } = fixture(t);
  write(".claude/projects/p/f.jsonl", line(claude("kept", 5)));
  write("backups", "file rather than a directory\n");
  const run = spawnSync(process.execPath, [path.join(__dirname, "..", "ledger.js"), "maintain"], {
    encoding: "utf8", env: { ...env, PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
  });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.ok(result.backupError);
  assert.equal(result.observationsChanged.claude, 1);
  assert.equal(facts(db, "claude")[0].total, 5);
  assert.equal(run.stderr.includes(env.HOME), false);
});

test("prior ledger schema and snapshot locators migrate without losing identity or history", async (t) => {
  const { db, write } = fixture(t);
  const entry = { type: "usage.record", time, model, usage: { inputOther: 5 } };
  const file = write(".kimi-code/sessions/original/wire.jsonl", line(entry));
  const first = await sync(db);
  const identity = db.prepare("SELECT * FROM identity").get();
  db.exec(`ALTER TABLE rebuilds DROP COLUMN prior_catalog_locked;
    DROP TABLE collector_sources;
    DROP TABLE file_cursors;
    DROP INDEX facts_current_time;
    PRAGMA user_version=0;
    DELETE FROM settings WHERE key='snapshot_locator_v2';
    UPDATE active_evidence SET locator='legacy-locator' WHERE source='kimi';
    UPDATE evidence SET locator='legacy-locator' WHERE source='kimi';`);
  assert.equal(recentSource(db, "kimi").status, "waiting");
  const upgraded = openLedger(true);
  try {
    assert.deepEqual(upgraded.prepare("SELECT * FROM identity").get(), identity);
    assert.equal(upgraded.prepare("PRAGMA user_version").get().user_version, 2);
    assert.equal(upgraded.prepare("PRAGMA table_info(rebuilds)").all().at(-1).name, "prior_catalog_locked");
    assert.equal((await sync(upgraded)).revision, first.revision);
    assert.ok(upgraded.prepare("SELECT locator FROM active_evidence WHERE source='kimi'").get().locator.includes("wire.jsonl"));
    fs.writeFileSync(file, line({ ...entry, usage: { inputOther: 8 } }));
    const corrected = await sync(upgraded);
    assert.ok(corrected.revision > first.revision);
    assert.equal(facts(upgraded, "kimi")[0].total, 8);
    assert.equal(upgraded.prepare("SELECT COUNT(*) AS n FROM active_evidence WHERE source='kimi'").get().n, 1);
  } finally {
    upgraded.close();
  }
});

test("the next writable open indexes current fact times without changing ledger results", (t) => {
  const { db } = fixture(t);
  const oldTime = new Date(2026, 10, 17, 8).getTime();
  const lastSync = new Date(2026, 10, 21, 8).getTime();
  const readVersion = (conn) => conn.prepare("PRAGMA user_version").get().user_version;
  const readIndex = (conn) => conn.prepare("SELECT sql FROM sqlite_schema WHERE name='facts_current_time'").get();
  const snapshot = (conn) => [
    conn.prepare("SELECT * FROM identity").get(),
    conn.prepare("SELECT * FROM revisions ORDER BY id").all(),
    conn.prepare("SELECT rowid,* FROM facts ORDER BY rowid").all(),
  ];
  const report = (conn, opts) => {
    const { generatedAt, ...result } = query(conn, opts);
    return result;
  };
  assert.equal(readVersion(db), 2);
  const index = readIndex(db);
  assert.ok(index);
  db.exec(`DROP INDEX facts_current_time;
    PRAGMA user_version=1;
    INSERT INTO catalog VALUES('fixture','{}');
    INSERT INTO revisions VALUES(1,0,'import','fixture','fixture'),(2,0,'correct','fixture','fixture');
    INSERT INTO settings VALUES('last_sync','${lastSync}');`);
  const insert = db.prepare("INSERT INTO facts VALUES('kimi',?,?,?,?)");
  const payload = (time, total) => JSON.stringify({
    source: "kimi", time, model, total, input: total, output: 0, write: 0, read: 0, cost: total,
  });
  insert.run("recent", 1, null, payload(lastSync, 7));
  insert.run("later", 1, null, payload(oldTime + 3_600_000, 3));
  insert.run("updated", 1, 2, payload(oldTime, 5));
  insert.run("updated", 2, null, payload(oldTime, 11));
  insert.run("invalid-time", 2, null, payload("invalid", 101));

  const cases = [
    { day: "2026-11-17" },
    { day: "2026-11-21", hourly: true },
    { day: "2026-11-17", hourly: true, cache: true },
  ];
  const before = snapshot(db);
  const legacy = openLedger();
  let expected;
  try {
    assert.equal(readVersion(legacy), 1);
    assert.equal(readIndex(legacy), undefined);
    expected = cases.map((opts) => report(legacy, opts));
  } finally {
    legacy.close();
  }
  assert.equal(readIndex(db), undefined);
  assert.deepEqual(expected.map(({ rows }) => rows[0].totalTokens), [14, 7, 14]);
  assert.deepEqual(expected.slice(1).map(({ hourly }) => hourly.reduce((n, hour) => n + hour.totalTokens, 0)), [7, 7]);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const upgraded = openLedger(true);
    try {
      assert.equal(readVersion(upgraded), 2);
      assert.deepEqual(readIndex(upgraded), index);
      assert.deepEqual(snapshot(upgraded), before);
      const prepare = upgraded.prepare.bind(upgraded);
      const plans = [];
      t.mock.method(upgraded, "prepare", (sql) => {
        if (sql.includes("ORDER BY facts.rowid")) {
          const bindings = Array.from(sql.matchAll(/\?/g), () => 0);
          const plan = prepare("EXPLAIN QUERY PLAN " + sql).all(...bindings);
          plans.push(plan.filter(({ detail }) => detail.includes("SEARCH facts USING INDEX facts_current_time")).length);
        }
        return prepare(sql);
      });
      assert.deepEqual(cases.map((opts) => report(upgraded, opts)), expected);
      assert.deepEqual(plans, [1, 1, 2]);
    } finally {
      upgraded.close();
    }
  }
});

test("invalid client counters leave healthy records committed and their files eligible for retry", async (t) => {
  const { db, write } = fixture(t);
  const claudeFile = ".claude/projects/p/mixed.jsonl";
  const piFile = ".pi/mixed.jsonl";
  const codexFile = ".codex/sessions/mixed.jsonl";
  const pi = (id, input, output) => ({ type: "message", timestamp: new Date(time).toISOString(), id,
    message: { role: "assistant", model, usage: { input, output } } });
  const snapshot = (input, cache, offset) => ({ timestamp: time + offset, type: "event_msg", payload: {
    type: "token_count", info: { total_token_usage: {
      input_tokens: input, cached_input_tokens: cache, total_tokens: input,
    } },
  } });
  const writeCodex = (cache) => write(codexFile, [
    { type: "session_meta", payload: { id: "reset" } },
    { type: "turn_context", payload: { model } },
    snapshot(10, 0, 0), snapshot(12, cache, 1), snapshot(4, 0, 2),
  ].map(line).join(""));
  write(claudeFile, line(claude("malformed", -1)) + line(claude("valid", 3)));
  write(piFile, line(pi("malformed", 10, -2)) + line(pi("valid", 2, 0)));
  writeCodex(-1);
  const first = await sync(db);
  assert.deepEqual(first.observationsChanged, { claude: 1, codex: 2, pi: 1 });
  assert.deepEqual(first.sourceIssues, {
    claude: { "invalid-counters": 1 }, codex: { "invalid-counters": 1 }, pi: { "invalid-counters": 1 },
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM files").get().n, 0);
  assert.deepEqual(facts(db, "claude").map((row) => row.total), [3]);
  assert.deepEqual(facts(db, "codex").map((row) => row.total).sort((a, b) => a - b), [4, 10]);
  assert.deepEqual(facts(db, "pi").map((row) => row.total), [2]);
  assert.deepEqual((await sync(db)).sourceIssues, first.sourceIssues);

  write(claudeFile, line(claude("malformed", 5)) + line(claude("valid", 3)));
  write(piFile, line(pi("malformed", 10, 2)) + line(pi("valid", 2, 0)));
  writeCodex(0);
  const repaired = await sync(db);
  assert.deepEqual(repaired.observationsChanged, { claude: 1, codex: 1, pi: 1 });
  assert.deepEqual(repaired.sourceIssues, {});
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM files").get().n, 3);
  assert.deepEqual(facts(db, "codex").map((row) => row.total).sort((a, b) => a - b), [2, 4, 10]);
  assert.deepEqual((await sync(db)).observationsChanged, {});
});

test("scheduled backups default to weekly keeping one copy and support file or env overrides", async (t) => {
  const { db, env, write } = fixture(t);
  write(".claude/projects/p/f.jsonl", line(claude("bk", 5)));
  await sync(db);
  const ledgerPath = env.AIUSAGE_LEDGER_DB;
  const backupsDir = path.join(path.dirname(ledgerPath), "backups");
  const listBackups = () => fs.readdirSync(backupsDir).sort();

  assert.deepEqual(readBackupConfig(ledgerPath, {}), { intervalDays: 7, keep: 1 });

  const day1 = scheduledBackup(db, ledgerPath, { now: new Date("2026-12-01T08:00:00Z"), env: {} });
  assert.equal(path.basename(day1), "2026-12-01.sqlite3");
  assert.deepEqual(listBackups(), ["2026-12-01.sqlite3"]);

  // Extra dated backups older than latest are pruned even when interval has not elapsed.
  fs.writeFileSync(path.join(backupsDir, "2026-11-29.sqlite3"), "old");
  fs.writeFileSync(path.join(backupsDir, "2026-11-30.sqlite3"), "old");
  const day6 = scheduledBackup(db, ledgerPath, { now: new Date("2026-12-07T08:00:00Z"), env: {} });
  assert.equal(path.basename(day6), "2026-12-01.sqlite3");
  assert.deepEqual(listBackups(), ["2026-12-01.sqlite3"]);

  const day8 = scheduledBackup(db, ledgerPath, { now: new Date("2026-12-08T08:00:00Z"), env: {} });
  assert.equal(path.basename(day8), "2026-12-08.sqlite3");
  assert.deepEqual(listBackups(), ["2026-12-08.sqlite3"]);

  // backup.json overrides defaults; env overrides backup.json.
  write("backup.json", JSON.stringify({ intervalDays: 1, keep: 2 }));
  assert.deepEqual(readBackupConfig(ledgerPath, {}), { intervalDays: 1, keep: 2 });
  const day9 = scheduledBackup(db, ledgerPath, { now: new Date("2026-12-09T08:00:00Z"), env: {} });
  assert.equal(path.basename(day9), "2026-12-09.sqlite3");
  assert.deepEqual(listBackups(), ["2026-12-08.sqlite3", "2026-12-09.sqlite3"]);

  const disabled = scheduledBackup(db, ledgerPath, {
    now: new Date("2026-12-10T08:00:00Z"),
    env: { AIUSAGE_BACKUP_INTERVAL_DAYS: "0" },
  });
  assert.equal(disabled, null);
  assert.deepEqual(listBackups(), ["2026-12-08.sqlite3", "2026-12-09.sqlite3"]);

  const envKeep = scheduledBackup(db, ledgerPath, {
    now: new Date("2026-12-10T08:00:00Z"),
    env: { AIUSAGE_BACKUP_INTERVAL_DAYS: "1", AIUSAGE_BACKUP_KEEP: "1" },
  });
  assert.equal(path.basename(envKeep), "2026-12-10.sqlite3");
  assert.deepEqual(listBackups(), ["2026-12-10.sqlite3"]);

  assert.throws(
    () => readBackupConfig(ledgerPath, { AIUSAGE_BACKUP_KEEP: "-1" }),
    (err) => err.code === "ERR_AIUSAGE_BACKUP_CONFIG",
  );
  write("backup.json", "{invalid");
  assert.throws(
    () => readBackupConfig(ledgerPath, {}),
    (err) => err.code === "ERR_AIUSAGE_BACKUP_CONFIG",
  );
});
