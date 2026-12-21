"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { query } = require("../lib/ledger-query.js");
const { openLedger, sync } = require("../lib/ledger-store.js");
const { readOrcaSessions, syncOrcaSessions } = require("../lib/orca.js");
const { querySessions, sessionId } = require("../lib/session-report.js");

const id = (n) => "11111111-1111-7111-8111-" + String(n).padStart(12, "0");
const link = (agent, nativeId, transport, origin = "created") => ({
  origin, linkId: "fixture-orca-link", handle: { agent, nativeId, transport },
});
const record = (provider, handle, location = { executionHostId: "local", wslDistro: null }) => ({
  provider, location, providerHandleChain: [handle],
  title: "fixture-private-title", workspacePath: "/fixture/private/project",
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-orca-"));
  const env = {
    HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex"),
  };
  for (const key of [
    "AIUSAGE_LEDGER_DB", "AIUSAGE_ANTIGRAVITY_DIR", "AIUSAGE_DSH_DIR", "AIUSAGE_DSH_PROJCACHE",
    "AIUSAGE_KIMI_DIR", "AIUSAGE_OPENCODE_DB", "AIUSAGE_PI_DIR", "AIUSAGE_PRICING_CACHE",
    "AIUSAGE_QODER_DIR", "AIUSAGE_WORKBUDDY_DIR", "AIUSAGE_ZCODE_DB", "APPDATA",
    "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME", "KIMI_SHARE_DIR", "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  ]) env[key] = path.join(home, key);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const ledger = openLedger(true);
  t.after(() => {
    ledger.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const directory = path.join(home, "Library", "Application Support", "orca");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "agent-session-domain.db");
  const device = ledger.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  return { ledger, file, home, env, device };
}

function populate(file, records, wal = false) {
  const db = new DatabaseSync(file);
  try {
    if (wal) db.exec("PRAGMA journal_mode=WAL");
    db.exec("CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO agent_session_records VALUES (?, ?)");
    records.forEach((record, i) => insert.run("orca-record-" + i,
      typeof record === "string" ? record : JSON.stringify(record)));
    if (wal) return db;
  } catch (error) {
    db.close();
    throw error;
  }
  db.close();
}

test("ledger sync records exact local Orca membership without duplicating or changing usage", async (t) => {
  const { ledger, file, env, device } = fixture(t);
  const model = "fixture-model";
  fs.writeFileSync(env.AIUSAGE_PRICING_CACHE, JSON.stringify({
    [model]: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
  }));
  fs.mkdirSync(path.join(env.CODEX_HOME, "sessions"), { recursive: true });
  const timestamp = new Date().toISOString();
  const projects = path.join(env.CLAUDE_CONFIG_DIR, "projects", "fixture");
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, id(3) + ".jsonl"), JSON.stringify({
    type: "assistant", timestamp, sessionId: id(3), message: {
      role: "assistant", model, id: "fixture-message", usage: { input_tokens: 8, output_tokens: 2 },
    },
  }) + "\n");
  fs.writeFileSync(path.join(env.CODEX_HOME, "sessions", "fixture.jsonl"), [
    { type: "session_meta", timestamp, payload: { id: id(2) } },
    { type: "turn_context", timestamp, payload: { model } },
    { type: "event_msg", timestamp, payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: 20, output_tokens: 9, cached_input_tokens: 3, total_tokens: 29 },
    } } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.deepEqual(readOrcaSessions(ledger), new Map());
  const baseline = await sync(ledger);
  const beforeUsage = query(ledger).rows;
  const codexKey = querySessions(ledger).report.rows.find((row) => row.source === "codex").sessionUsage[0].key;
  assert.equal(codexKey, sessionId(device, "codex", id(2)));

  const ag = link("antigravity", id(1), "acp");
  const codex = link("codex", id(2), "codex-app-server");
  populate(file, [
    record("antigravity", ag), record("antigravity", ag), record("codex", codex),
    record("claude", link("claude", id(3), "claude-sdk")),
    record("claude", link("claude", id(2), "codex-app-server")),
    record("codex", link("codex", id(4), "codex-app-server"), { executionHostId: "local" }),
    record("antigravity", link("codex", id(5), "acp")),
    record("unknown", link("unknown", id(6), "acp")),
    record("antigravity", link("antigravity", id(7), "acp"), { executionHostId: "remote" }),
    record("antigravity", link("antigravity", id(8), "acp"), { executionHostId: "local", wslDistro: "Ubuntu" }),
    record("antigravity", link("antigravity", id(9), "acp"), {}),
    record("antigravity", link("antigravity", id(10), "ssh")),
    record("antigravity", link("antigravity", id(11), "acp", "imported")),
    record("antigravity", link("antigravity", "/fixture/path/" + id(12), "acp")),
    { ...record("antigravity", link("antigravity", id(13), "acp")), title: "x".repeat(70 * 1024) },
    { ...record("antigravity", ag), providerHandleChain: [] },
    { ...record("antigravity", ag), providerHandleChain: { handle: ag.handle } },
    { ...record("antigravity", ag), providerHandleChain: ["{bad json", null, 1] },
    "{bad json",
  ]);
  const bytes = fs.readFileSync(file);
  const report = await sync(ledger);
  assert.equal(report.revision, baseline.revision);
  const expected = new Map([
    ["antigravity", new Set([sessionId(device, "antigravity", id(1))])],
    ["claude", new Set([sessionId(device, "claude", id(3))])],
    ["codex", new Set([codexKey, sessionId(device, "codex", id(4))])],
  ]);
  assert.deepEqual(readOrcaSessions(ledger), expected);
  assert.deepEqual(query(ledger).rows, beforeUsage);
  const marked = querySessions(ledger).report.rows.flatMap(row =>
    row.sessionUsage.map(part => [row.source, part.entryPoint, part.totalTokens]));
  assert.deepEqual(marked.sort(), [["claude", "orca", 10], ["codex", "orca", 29]]);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);

  await sync(ledger);
  assert.equal(ledger.prepare("SELECT COUNT(*) AS n FROM orca_sessions").get().n, 4);
  const persisted = JSON.stringify(ledger.prepare("SELECT * FROM orca_sessions").all());
  for (const raw of [id(1), id(2), "fixture-orca-link", "fixture-private-title", "/fixture/private/project"])
    assert.ok(!persisted.includes(raw));
  fs.unlinkSync(file);
  await sync(ledger);
  assert.deepEqual(readOrcaSessions(ledger), expected);
});

test("Orca reads active WAL state and rejects symbolic links and untrusted file permissions", (t) => {
  const { ledger, file, home, device } = fixture(t);
  const sessions = [record("antigravity", link("antigravity", id(1), "acp"))];
  const writer = populate(file, sessions, true);
  try {
    const wal = fs.readFileSync(file + "-wal");
    syncOrcaSessions(ledger);
    assert.deepEqual(readOrcaSessions(ledger), new Map([
      ["antigravity", new Set([sessionId(device, "antigravity", id(1))])],
    ]));
    assert.deepEqual(fs.readFileSync(file + "-wal"), wal);
  } finally {
    writer.close();
  }
  if (process.platform === "win32") return;
  fs.chmodSync(file, 0o666);
  assert.throws(() => syncOrcaSessions(ledger), /session index is unavailable/);
  fs.chmodSync(file, 0o600);
  fs.chmodSync(path.dirname(file), 0o777);
  assert.throws(() => syncOrcaSessions(ledger), /session index is unavailable/);
  fs.chmodSync(path.dirname(file), 0o700);
  const alternate = path.join(home, "alternate.db");
  fs.linkSync(file, alternate);
  assert.throws(() => syncOrcaSessions(ledger), /session index is unavailable/);
  fs.unlinkSync(file);
  fs.symlinkSync(alternate, file);
  assert.throws(() => syncOrcaSessions(ledger), /Invalid source path/);
  fs.unlinkSync(file);
  fs.renameSync(alternate, file);
  fs.symlinkSync(file, file + "-shm");
  assert.throws(() => syncOrcaSessions(ledger), /Invalid source path/);
  fs.unlinkSync(file + "-shm");
  const renamed = path.join(home, "moved-orca");
  fs.renameSync(path.dirname(file), renamed);
  fs.symlinkSync(renamed, path.dirname(file));
  assert.throws(() => syncOrcaSessions(ledger), /Invalid source path/);
});

test("Orca mapping degrades safely with views, oversized databases and unreadable sources", async (t) => {
  const { ledger, file } = fixture(t);
  const db = new DatabaseSync(file);
  db.exec(`CREATE VIEW agent_session_records AS
    SELECT 'fake-orca-id' AS session_id, json_extract('not valid JSON', '$') AS record_json`);
  db.close();
  syncOrcaSessions(ledger);
  assert.deepEqual(readOrcaSessions(ledger), new Map());
  fs.truncateSync(file, 65 * 1024 * 1024);
  assert.throws(() => syncOrcaSessions(ledger), /session index is unavailable/);
  fs.writeFileSync(file, "invalid sqlite");
  const stderr = t.mock.method(console, "error", () => {});
  await sync(ledger);
  assert.deepEqual(readOrcaSessions(ledger), new Map());
  assert.deepEqual(stderr.mock.calls.filter((call) => call.arguments[0].includes("orca-sessions-failed"))
    .map((call) => JSON.parse(call.arguments[0])), [
    { component: "ledger", source: "collector", code: "orca-sessions-failed", count: 1 },
  ]);
});
