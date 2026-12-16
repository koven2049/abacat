"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { readAntigravity } = require("../lib/antigravity-usage.js");
const { calculate } = require("../lib/ledger-calc.js");
const { getProvider, readProvider } = require("../providers");
const { fileSignature } = require("../providers/provider.js");

function varint(value) {
  const chunks = [];
  while (value >= 128) {
    chunks.push((value % 128) + 128);
    value = Math.floor(value / 128);
  }
  chunks.push(value);
  return Buffer.from(chunks);
}

function field(id, value) {
  return typeof value === "number"
    ? Buffer.concat([varint(id * 8), varint(value)])
    : Buffer.concat([varint(id * 8 + 2), varint(value.length), Buffer.from(value)]);
}

function proto(...fields) {
  return Buffer.concat(fields.map(([id, value]) => field(id, value)));
}

const seconds = 1_795_000_000;
const time = seconds * 1000 + 234;
const timestamp = proto([1, seconds], [2, 234_567_891]);
const usage = proto([1, 1437], [2, 12], [3, 100], [4, 40], [5, 30], [9, 60], [10, 40]);

function generation(idx, { responseId, model, displayName, use = usage, altTime, error } = {}) {
  const counters = responseId ? Buffer.concat([use, field(11, responseId)]) : use;
  const chat = [[4, counters], [1, "synthetic private prompt"]];
  if (altTime) chat.push([9, proto([4, timestamp])]);
  if (model) chat.push([19, model]);
  if (displayName) chat.push([21, displayName]);
  const fields = [[1, proto(...chat)]];
  if (idx != null) fields.push([2, Buffer.concat([varint(idx), varint(idx + 1)])]);
  if (error) fields.push([5, "synthetic private error"]);
  return proto(...fields);
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-antigravity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => root);
  return (app) => {
    const dir = path.join(root, ".gemini", app, "conversations");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
}

function database(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT);
    INSERT INTO trajectory_meta VALUES ('trajectory', 'conversation');
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
  `);
  return db;
}

test("reads a model call once across desktop and CLI copies, and keeps exact counters", (t) => {
  const setupApp = setup(t);
  const desktop = path.join(setupApp("antigravity"), "desktop.db");
  const cli = path.join(setupApp("antigravity-cli"), "cli.db");
  const db = database(desktop);
  db.prepare("INSERT INTO gen_metadata VALUES (9, ?, 0)").run(
    generation(140, { model: "gemini-fixture", displayName: "Gemini Fixture (High)" }),
  );
  db.prepare("INSERT INTO steps VALUES (140, ?), (141, ?)").run(
    proto([1, timestamp], [9, usage]),
    proto([1, proto([1, seconds + 50])]),
  );
  // An error without billed tokens still contains a model enum.
  db.prepare("INSERT INTO gen_metadata VALUES (10, ?, 0)").run(
    generation(null, { use: proto([1, 1437]), error: true }),
  );
  db.close();

  fs.copyFileSync(desktop, cli);
  const mirror = new DatabaseSync(cli);
  mirror.prepare("UPDATE gen_metadata SET data=? WHERE idx=9").run(
    generation(140, { model: "gemini-fixture", responseId: "reply-1" }),
  );
  mirror.close();

  const rows = [...readAntigravity()];
  assert.equal(rows.length, 2);
  assert.equal(rows[0].eventId, rows[1].eventId);
  assert.deepEqual(JSON.parse(rows[0].eventId), ["conversation", 140]);
  assert.equal(rows[0].position, 9);
  assert.equal(rows[0].time, time);
  assert.equal(rows[0].model, "gemini-fixture");
  assert.deepEqual(rows[0].usage, {
    input: 12,
    output: 100,
    cacheRead: 30,
    cacheWrite: 40,
    reasoning: 60,
    raw: {
      modelEnum: 1437,
      inputTokens: 12,
      outputTokens: 100,
      cacheWriteTokens: 40,
      cacheReadTokens: 30,
      thinkingOutputTokens: 60,
      visibleOutputTokens: 40,
      responseModel: "gemini-fixture",
      modelDisplayName: "Gemini Fixture (High)",
      responseId: undefined,
      stepIndices: [140, 141],
      stepCreatedAt: { seconds, nanos: 234_567_891 },
    },
  });
  assert.equal(rows[1].usage.raw.responseId, "reply-1");
  assert.ok(!JSON.stringify(rows).includes("synthetic private"));
  const [fact, duplicate] = calculate(rows, {});
  assert.equal(duplicate, undefined);
  assert.equal(fact.requests, 1);
  assert.equal(fact.total, 182);
  assert.equal(fact.cost, null);
});

test("handles old request timestamps, missing schema and malformed metadata", (t) => {
  const setupApp = setup(t);
  const dir = setupApp("antigravity-cli");
  const foreign = new DatabaseSync(path.join(dir, "foreign.db"));
  foreign.exec("CREATE TABLE unrelated (id INTEGER)");
  foreign.close();
  const stepsOnly = database(path.join(dir, "steps-only.db"));
  stepsOnly.exec("DROP TABLE gen_metadata");
  stepsOnly.close();
  const db = database(path.join(dir, "old.db"));
  db.exec("DROP TABLE steps; DROP TABLE trajectory_meta");
  const insert = db.prepare("INSERT INTO gen_metadata VALUES (?, ?, 0)");
  insert.run(0, Buffer.from([0x0a, 0x02, 0x80]));
  insert.run(1, generation(9, { altTime: true, error: true }));
  insert.run(2, generation(13));
  db.close();
  const diagnostic = t.mock.method(console, "error", () => {});
  const [row, other] = readAntigravity();
  assert.equal(other, undefined);
  assert.equal(row.time, time);
  assert.equal(row.session, "old");
  assert.equal(row.model, "unknown");
  assert.equal(row.usage.raw.hasError, true);
  assert.equal(row.usage.raw.generationTime.seconds, seconds);
  const messages = diagnostic.mock.calls.map((call) => call.arguments);
  assert.equal(messages.length, 2);
  assert.ok(messages.some(([message]) => message.includes("generation metadata unavailable")));
  assert.ok(messages.some(([message, , count]) => message.includes("invalid") && count === 2));
});

test("a read-only SQLite scan can create an empty WAL without invalidating its checkpoint", async (t) => {
  const file = path.join(setup(t)("antigravity"), "readonly.db");
  const db = database(file);
  db.exec("PRAGMA journal_mode=WAL");
  db.prepare("INSERT INTO gen_metadata VALUES (0, ?, 0)").run(generation(4, { altTime: true }));
  db.close();
  const wal = file + "-wal";
  fs.rmSync(wal, { force: true });
  const issues = [], completed = [];
  const scan = readProvider(getProvider("antigravity"), {
    issue: (issue) => issues.push(issue.code),
    completed: (origin) => completed.push(origin),
    checkpoint: () => { fs.writeFileSync(wal, ""); },
  });
  assert.equal((await Array.fromAsync(scan)).length, 1);
  assert.deepEqual(issues, []);
  assert.equal(completed.length, 1);
});

test("SQLite signatures ignore WAL ctime alone but notice WAL replacement", (t) => {
  const file = path.join(setup(t)("antigravity"), "metadata.db");
  const db = database(file);
  db.exec("PRAGMA journal_mode=WAL; INSERT INTO steps VALUES (1, NULL)");
  const wal = file + "-wal";
  const contents = fs.readFileSync(wal);
  db.close();
  fs.writeFileSync(wal, contents);
  const stat = fs.statSync(wal, { bigint: true });
  const native = fs.statSync;
  let ctimeNs = stat.ctimeNs;
  t.mock.method(fs, "statSync", (name, opts) => name === wal
    ? { ...native(name, opts), mtimeNs: stat.mtimeNs, ctimeNs } : native(name, opts));
  const signature = () => ["zcode", "antigravity"].map((id) => getProvider(id).signature({ file }));
  const before = signature();
  const ordinary = fileSignature(wal);
  ctimeNs++;
  assert.notEqual(fileSignature(wal), ordinary);
  assert.deepEqual(signature(), before);
  fs.renameSync(wal, wal + ".old");
  fs.writeFileSync(wal, contents);
  signature().forEach((value, i) => assert.notEqual(value, before[i]));
});

test("tracks WAL-only commits and reads each conversation in a consistent snapshot", (t) => {
  const setupApp = setup(t);
  const file = path.join(setupApp("antigravity"), "wal.db");
  const db = database(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    const insert = db.prepare("INSERT INTO gen_metadata VALUES (?, ?, 0)");
    insert.run(0, generation(4, { altTime: true }));
    const originalDb = fs.readFileSync(file);
    const originalWal = fs.readFileSync(file + "-wal");
    const signatures = new Map();
    const unchanged = (origin, signature) => {
      if (signatures.get(origin) === signature) return true;
      signatures.set(origin, signature);
      return false;
    };
    const started = readAntigravity({ unchanged });
    try {
      assert.equal(started.next().value.position, 0);
      insert.run(1, generation(6, { altTime: true }));
      assert.equal(started.next().done, true);
    } finally {
      started.return();
    }
    assert.deepEqual(fs.readFileSync(file), originalDb);
    assert.deepEqual(fs.readFileSync(file + "-wal").subarray(0, originalWal.length), originalWal);
    assert.deepEqual([...readAntigravity({ unchanged })].map((row) => row.position), [0, 1]);
    assert.deepEqual([...readAntigravity({ unchanged })], []);
  } finally {
    db.close();
  }
});
