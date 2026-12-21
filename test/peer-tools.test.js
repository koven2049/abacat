"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, existsSync, readFileSync, rmSync, statSync, unlinkSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createHash } = require("node:crypto");
const { toolSnapshot, checkPeerTools, storePeerTools, readPeerTools } = require("../lib/peer-tools.js");
const { initToolSchema, readLocalTools } = require("../lib/tool-history.js");
const { initSkillsSchema } = require("../lib/skills-ledger.js");
const { sessionId } = require("../lib/session-report.js");

const receiverId = "f07311fb-752a-4b9e-bbe4-17467f8aaba7";
const senderId = "8fc85c6c-a9dd-4f52-bfe7-966dabf35ffd";
const sender = "sender@host";
const localTime = (day, time = "12:00:00") => Date.parse(`${day}T${time}`);
const to = "2026-12-20";
const from = "2026-09-22";
const report = { ledger_id: senderId, revision: 21, lastSync: new Date(localTime(to)).toISOString() };
const peerReport = { peer: sender, deviceId: senderId, lastSync: report.lastSync, revision: report.revision };
const rawSession = "/private/raw-session-identifier";
const hashed = sessionId(senderId, "codex", rawSession);
const publicKey = sessionId(senderId, "codex", hashed);
const workflowLabel = "Read>mcp:safe-server/list";
const workflowSig = createHash("sha256").update(workflowLabel).digest("hex").slice(0, 16) + "|" + workflowLabel;

function identity(db, id) {
  db.exec("CREATE TABLE identity (ledger_id TEXT NOT NULL)");
  db.prepare("INSERT INTO identity VALUES (?)").run(id);
}

function receiver(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "abacat-peer-tools-"));
  const file = path.join(dir, "ledger.sqlite3");
  const previous = process.env.AIUSAGE_LEDGER_DB;
  process.env.AIUSAGE_LEDGER_DB = file;
  const db = new DatabaseSync(file);
  identity(db, receiverId);
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, file, key: path.join(dir, "peer-tools", "push-secret.key") };
}

function sourceFixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  identity(db, senderId);
  initToolSchema(db);
  initSkillsSchema(db);
  const session = db.prepare(`INSERT INTO tool_sessions VALUES
    (?,'codex',?,?,?,?,?,3,1,1,100,0,4,2,?)`);
  session.run("private/log1.jsonl", rawSession, localTime(from), localTime(to), 300, 500, workflowSig);
  session.run("private/log2.jsonl", rawSession, localTime(from) + 1, localTime(to), 400, 700, null);
  const calls = db.prepare(`INSERT INTO tool_calls VALUES
    (?,'codex',?,?,'mcp','safe-server',?,?,1,1,2,1,60,100,0,1,1,1000,2000,3000,4000,?)`);
  const sizes = JSON.stringify({ hist: [[30, 3]], top5: [30, 20], s: [30, 30, 30], prompt: "private-text" });
  calls.run("private/log1.jsonl", rawSession, to, "safe-server/list", 3, sizes);
  calls.run("private/log2.jsonl", rawSession, to, "safe-server/list", 3, sizes);
  calls.run("private/log1.jsonl", rawSession, from, "safe-server/list", 3, sizes);
  calls.run("private/log1.jsonl", rawSession, "2026-09-21", "safe-server/list", 3, sizes);
  calls.run("private/log1.jsonl", rawSession, "2026-12-21", "safe-server/list", 3, sizes);
  calls.run("private/log1.jsonl", rawSession, to, "safe-server/Users/private", 3, sizes);
  const skill = db.prepare("INSERT INTO skill_events VALUES ('codex',?,?,?,?,?,'private-turn',7)");
  skill.run("explicit", "private-event-1", localTime(from), "代码-review", rawSession);
  skill.run("explicit", "private-event-2", localTime(to), "代码-review", rawSession);
  skill.run("inferred", "private-event-3", localTime(to), "代码-review", "");
  skill.run("inferred", "private-event-4", localTime(to) + 1, "future-skill", rawSession);
  skill.run("inferred", "private-event-5", localTime(to), "/private/recipe.md", rawSession);
  return db;
}

test("peer tools join ordinary task session keys and keep recent daily totals without transmitting raw fields", (t) => {
  const source = sourceFixture(t);
  const payload = toolSnapshot(source, report);
  const wire = JSON.stringify(payload);
  assert.match(wire, new RegExp(hashed));
  assert.doesNotMatch(wire, /private|prompt|future-skill/);
  assert.throws(() => toolSnapshot(source, { ...report, ledger_id: receiverId }), /Invalid private tool statistics/);
  const { db } = receiver(t);
  storePeerTools(db, sender, report, JSON.parse(wire));
  const actual = readPeerTools(db, peerReport, { from: to, to });
  assert.deepEqual(actual.sessions.get(publicKey), readLocalTools(source, senderId).sessions.get(publicKey));
  const [call] = actual.calls;
  assert.deepEqual(actual.calls, [{ sessionKey: publicKey, source: "codex", deviceId: senderId, day: to,
    kind: "mcp", server: "safe-server", name: "safe-server/list", calls: 6, errors: 2, retryStreaks: 2,
    retryCalls: 4, dupReads: 2, dupBytes: 120, resultBytes: 200, imageCount: 0, schemaLoads: 2,
    assocRequests: 2, assocInput: 2000, assocCacheRead: 4000, assocCacheWrite: 6000, assocOutput: 8000,
    sizes: { s: [], hist: [[30, 6]], top5: [30, 30, 20, 20] } }]);
  const skill = { deviceId: senderId, source: "codex", name: "代码-review" };
  assert.deepEqual(actual.skillEvents.sort((a, b) => Number(a.inferred) - Number(b.inferred)), [
    { ...skill, inferred: false, count: 1, sessionKey: publicKey },
    { ...skill, inferred: true, count: 1, sessionKey: null },
  ]);
  const all = readPeerTools(db, peerReport);
  assert.deepEqual(all.calls.map((row) => row.day).sort(), [from, to]);
  const explicit = all.skillEvents.find((event) => !event.inferred);
  assert.equal(explicit.count, 2);
  assert.equal(call.sessionKey, explicit.sessionKey);
  assert.deepEqual(readPeerTools(db, peerReport, { from: "2026-09-21", to: "2026-09-21" }).calls, []);
});

test("peer tool validation rejects extra fields, unsafe identifiers, forged date buckets, and duplicate rows", (t) => {
  const payload = toolSnapshot(sourceFixture(t), report);
  const cases = [
    (p) => p.push({ metadata: "private command" }),
    (p) => { p[1] = "2026-12-30"; },
    (p) => { p[2][0][1] = rawSession; },
    (p) => { p[2][0][13] = "0123456789abcdef|mcp:https://private.example"; },
    (p) => p[2].push(p[2][0]),
    (p) => { p[3][0][2] = "2026-09-21"; },
    (p) => { p[3][0][2] = "2026-11-31"; },
    (p) => { p[3][0][4] = "safe-server/hidden/path"; },
    (p) => { p[3][0][5] = -1; },
    (p) => { p[3][0][19][0].push({ source: "hidden" }); },
    (p) => { p[3][0][19] = [[30, 1], [30, 1]]; },
    (p) => { p[3][0][19] = Array.from({ length: 4097 }, (_, i) => [i, 1]); },
    (p) => p[3].push(p[3][0]),
    (p) => { p[4][0][4] = "Bash rm"; },
    (p) => p[4].push(p[4][0]),
  ];
  for (const mutate of cases) {
    const broken = structuredClone(payload);
    mutate(broken);
    assert.throws(() => checkPeerTools(broken, report), /Invalid private tool statistics/);
  }
});

test("peer tool statistics are encrypted and bound to the recipient, peer and snapshot version", (t) => {
  const payload = toolSnapshot(sourceFixture(t), report);
  const { db, file, key } = receiver(t);
  assert.equal(readPeerTools(db, peerReport), null);
  assert.equal(existsSync(key), false);
  db.exec("BEGIN IMMEDIATE");
  storePeerTools(db, sender, report, payload);
  assert.ok(readPeerTools(db, peerReport));
  db.exec("ROLLBACK");
  assert.equal(readPeerTools(db, peerReport), null);
  storePeerTools(db, sender, report, payload);
  const readRow = () => db.prepare("SELECT stats FROM peer_tools WHERE peer=?").get(sender).stats;
  const original = readRow();
  assert.match(original, /^enc:v1:/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /safe-server|代码-review|raw-session/);
  if (process.platform !== "win32") {
    assert.equal(statSync(path.dirname(key)).mode & 0o777, 0o700);
    assert.equal(statSync(key).mode & 0o777, 0o600);
  }
  storePeerTools(db, sender, report, payload);
  assert.notEqual(readRow(), original);
  for (const changed of [{ revision: report.revision + 1 }, { deviceId: receiverId },
    { lastSync: new Date(Date.parse(report.lastSync) + 1).toISOString() }]) {
    assert.equal(readPeerTools(db, { ...peerReport, ...changed }), null);
  }

  db.prepare("UPDATE identity SET ledger_id=?").run("17c01e76-d9bb-4d68-b49f-be468d8f2734");
  assert.equal(readPeerTools(db, peerReport), null);
  db.prepare("UPDATE identity SET ledger_id=?").run(receiverId);
  db.prepare("INSERT INTO peer_tools VALUES (?,?)").run("other@host", original);
  assert.equal(readPeerTools(db, { ...peerReport, peer: "other@host" }), null);
  const parts = original.split(":");
  parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
  db.prepare("UPDATE peer_tools SET stats=? WHERE peer=?").run(parts.join(":"), sender);
  assert.equal(readPeerTools(db, peerReport), null);
  db.prepare("UPDATE peer_tools SET stats=? WHERE peer=?").run(original, sender);
  assert.ok(readPeerTools(db, peerReport));
  unlinkSync(key);
  assert.equal(readPeerTools(db, peerReport), null);
  assert.equal(existsSync(key), false);
  storePeerTools(db, sender, report, undefined);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM peer_tools").get().n, 1);
  storePeerTools(db, "other@host", report, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM peer_tools").get().n, 0);
});

test("90 days of 1,000 calls per day fit by transmitting daily buckets", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  identity(db, senderId);
  initToolSchema(db);
  const insert = db.prepare(`INSERT INTO tool_calls VALUES
    ('synthetic','codex',?,?,'builtin',NULL,?,10,0,0,0,0,0,1000,0,0,10,1000,0,0,0,?)`);
  for (let offset = 0; offset < 90; offset++) {
    const date = new Date(Date.parse(from) + offset * 86_400_000).toISOString().slice(0, 10);
    for (let index = 0; index < 100; index++) {
      insert.run(`session-${index % 10}`, date, `tool-${index}`, '{"hist":[[100,10]],"top5":[100,100,100,100,100]}');
    }
  }
  const payload = toolSnapshot(db, report);
  assert.equal(payload[3].length, 9000);
  assert.equal(payload[3].reduce((total, row) => total + row[5], 0), 90_000);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 1_300_000);

  const [row] = payload[3];
  const histogram = Array.from({ length: 4096 }, (_, size) => [size, 1]);
  const oversized = Array.from({ length: 200 }, (_, index) =>
    [...row.slice(0, 4), `tool-${index}`, ...row.slice(5, 19), histogram, row[20]]);
  assert.throws(() => checkPeerTools([1, to, [], oversized, []], report), /snapshot budget/);
});
