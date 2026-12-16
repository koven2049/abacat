"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { zstdCompressSync } = require("node:zlib");
const { get, openLedger, put, sync } = require("../lib/ledger-store.js");
const { sessionId } = require("../lib/session-report.js");
const { configuredProviders } = require("../lib/source-config.js");
const { fileSignature } = require("../providers/provider.js");
const { readSessions } = require("../dashboard/sessions.js");
const { snapshotPayload } = require("../lib/snapshot.js");
const {
  backfillSessionHistory, readSessionHistory, sessionHistoryChangedOutside, sessionHistoryInput, syncSessionHistory,
} = require("../lib/session-history.js");

const lines = (...items) => items.map((item) => JSON.stringify(item) + "\n").join("");
const localDay = (at) => {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
};
const priorMidnight = () => {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - 1);
  return date.getTime();
};
const iso = (at) => new Date(at).toISOString();
const codex = (time, type, payload) => ({ timestamp: iso(time), type, payload });
const codexTurn = (time, id, duration_ms, time_to_first_token_ms) =>
  codex(time, "event_msg", { type: "task_complete", turn_id: id, duration_ms, time_to_first_token_ms });
const codexContext = (time, used, limit) => codex(time, "event_msg", { type: "token_count",
  info: { model: "gpt-5", last_token_usage: { input_tokens: used, output_tokens: 8 },
    total_token_usage: { input_tokens: used, output_tokens: 8 }, model_context_window: limit } });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-session-history-"));
  const env = { HOME: root, USERPROFILE: root, AIUSAGE_LEDGER_DB: path.join(root, "ledger.sqlite"),
    CODEX_HOME: path.join(root, "codex"), CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    AIUSAGE_DSH_DIR: path.join(root, "dsh"), AIUSAGE_DSH_PROJCACHE: path.join(root, "cache"),
    AIUSAGE_ZCODE_DB: path.join(root, "zcode.sqlite"), TZ: "America/Los_Angeles" };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const db = openLedger(true);
  put(db, "catalog_locked", "1");
  const device = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  t.after(() => {
    db.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const history = (options = {}) => [...readSessionHistory(db, { from: "2000-01-01", to: "2100-01-01", ...options })];
  function create(name, contents) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  }
  return { db, device, history, create };
}

test("ordinary collection fills old ledger sessions by local date and retains metrics after deletion", async (t) => {
  const { db, device, history, create } = fixture(t);
  const boundary = priorMidnight();
  const first = localDay(boundary - 1), second = localDay(boundary);
  const id = "private-codex-session";
  const file = create("codex/sessions/codex-transcript-private.jsonl", lines(
    codex(boundary - 1000, "session_meta", { id, cwd: "/private/transcript-working-directory" }),
    codex(boundary - 1000, "response_item", { type: "function_call", call_id: "private-tool-id",
      arguments: "private-tool-arguments" }),
    codexContext(boundary - 250, 40, 32000),
    codex(boundary + 500, "response_item", { type: "function_call_output", call_id: "private-tool-id" }),
    codexTurn(boundary + 1000, "private-turn-id", 2400, 1000),
    codexContext(boundary + 1100, 120),
  ));
  const claude = create("claude/projects/p/c.jsonl", lines(
    { type: "assistant", sessionId: "private-claude-session", timestamp: iso(boundary + 50),
      message: { content: [{ type: "tool_use", id: "private-claude-tool", input: "private-body" }],
        usage: { input_tokens: 60, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 8 },
        model: "claude-sonnet", role: "assistant" } },
    { type: "user", sessionId: "private-claude-session", timestamp: iso(boundary + 250),
      message: { content: [{ type: "tool_result", tool_use_id: "private-claude-tool" }] } },
    { type: "system", subtype: "turn_duration", sessionId: "private-claude-session",
      timestamp: iso(boundary + 1000), durationMs: 1000 },
  ));
  assert.deepEqual(history(), []);
  const before = openLedger();
  assert.deepEqual([...readSessionHistory(before, { from: first, to: second })], []);
  before.close();
  const initial = await sync(db);
  assert.equal(initial.rulesPending, false);
  const codexKey = sessionId(device, "codex", id);
  const rows = history();
  assert.deepEqual(rows, [
    { date: first, source: "codex", key: codexKey, dayStart: rows[0]?.dayStart, dayEnd: boundary,
      durationMs: 1400, startMs: boundary - 1400, endMs: boundary,
      waitMs: 1000, phases: { tool: 1000, wait: 400 },
      context: { at: boundary - 250, used: 40, limit: 32000 } },
    { date: second, source: "claude", key: sessionId(device, "claude", "private-claude-session"),
      dayStart: boundary, dayEnd: rows[1]?.dayEnd, startMs: boundary, endMs: boundary + 1000,
      durationMs: 1000, phases: { other: 800, tool: 200 }, context: { at: boundary + 50, used: 85 } },
    { date: second, source: "codex", key: codexKey, dayStart: boundary, dayEnd: rows[1]?.dayEnd,
      durationMs: 1000, startMs: boundary, endMs: boundary + 1000, phases: { tool: 500, other: 500 },
      context: { at: boundary + 1100, used: 120 } },
  ]);
  const details = readSessions(new URLSearchParams({ from: first, to: second,
    agent: "codex", id: sessionId(device, "codex", codexKey) })).session;
  assert.equal(details.context.used, 120);
  assert.equal(details.durationMs, 2400);
  const snapshot = snapshotPayload(db, {}, (value) => Buffer.from(JSON.stringify(value)));
  const codexRows = snapshot.report.rows.filter((row) => row.source === "codex");
  assert.deepEqual(codexRows.map((row) => row.sessionMetrics[0].context.used), [40, 120]);
  assert.doesNotMatch(snapshot.parts[0].body.toString(), /private-|transcript|jsonl|arguments/);
  const stamp = Number(get(db, "last_sync"));
  assert.equal(sessionHistoryChangedOutside(db, { from: second, to: second, since: stamp - 1 }), true);
  assert.equal(sessionHistoryChangedOutside(db, { from: first, to: second, since: stamp - 1 }), false);
  assert.equal(sessionHistoryChangedOutside(db, { from: second, to: second, since: stamp }), false);
  const store = JSON.stringify([
    db.prepare("SELECT * FROM session_history_days").all(),
    db.prepare("SELECT * FROM session_history_files").all(),
  ]);
  assert.doesNotMatch(store, /private-|transcript|jsonl|arguments/);
  const unchanged = await sync(db);
  assert.equal(unchanged.revision, initial.revision);
  assert.deepEqual(history(), rows);
  assert.equal(sessionHistoryChangedOutside(db, { from: second, to: second, since: stamp }), false);
  fs.unlinkSync(file);
  fs.unlinkSync(claude);
  await sync(db);
  assert.deepEqual(history(), rows);
});

test("collection resumes JSONL beyond 272 MiB, handles a torn tail and replaces corrected metrics", async (t) => {
  const { db, history, create } = fixture(t);
  const at = priorMidnight();
  const day = localDay(at);
  const id = "large";
  const file = create("codex/sessions/large.jsonl", lines(codex(at, "session_meta", { id }),
    codexTurn(at + 1000, "before", 1000, 10)));
  const huge = 272 * 1024 * 1024;
  const handle = fs.openSync(file, "r+");
  try { fs.writeSync(handle, "\n" + lines(codexTurn(at + 3000, "after", 900, 200)) + '{"timestamp":', huge); }
  finally { fs.closeSync(handle); }
  const collect = async () => {
    const provider = configuredProviders().find((entry) => entry.id === "codex");
    const pending = sessionHistoryInput();
    pending.add(provider, "codex/sessions/large.jsonl", fileSignature(file));
    await syncSessionHistory(db, pending, { bytes: 96 * 1024 * 1024, batch: 96 * 1024 * 1024, time: 5000 });
    const { progress, complete } = db.prepare("SELECT progress,complete FROM session_history_files").get();
    return { ...JSON.parse(progress), complete: !!complete };
  };
  assert.equal((await collect()).complete, false);
  assert.deepEqual(history(), []);
  const second = await collect();
  assert.equal(second.complete, false);
  assert.ok(second.cursor.offset > huge / 2);
  const third = await collect();
  assert.equal(third.complete, true);
  assert.equal(history({ from: day, to: day })[0]?.durationMs, 1900);
  assert.ok(third.cursor.offset > huge);
  const sample = JSON.stringify(codexContext(at + 4000, 120, 128000));
  fs.appendFileSync(file, sample.slice('{"timestamp":'.length) + "\n");
  const appended = await collect();
  assert.equal(appended.complete, true);
  assert.ok(appended.cursor.offset > third.cursor.offset);
  assert.deepEqual(history()[0]?.context, { used: 120, limit: 128000, at: at + 4000 });
  fs.writeFileSync(file, lines(codex(at, "session_meta", { id }), codexTurn(at + 5000, "corrected", 1100, 20)));
  assert.equal((await collect()).complete, true);
  assert.equal(history()[0]?.durationMs, 1100);
  assert.equal(history()[0]?.context, undefined);
});

test("collection stores DSH and ZCode timing without local transcript estimates", async (t) => {
  const { db, device, history, create } = fixture(t);
  const at = priorMidnight() + 1000;
  create("dsh/dsh-session/events.jsonl.zstd", zstdCompressSync(lines(
    { type: "session", version: 4, id: "dsh-session" },
    { type: "step/start", time: at, seq: 1, data: { step: 1, turn: 1 } },
    { type: "request/context", time: at + 100, seq: 2, data: { contextWindow: 65536 } },
    { type: "assistant/message", time: at + 1000, seq: 3, data: { step: 1, turn: 1,
      usage: { inputTokens: 50, outputTokens: 8, cacheReadTokens: 70 },
      message: { content: [{ type: "text", text: "private-dsh-text" }], source: { model: "deepseek" } },
      stream: [{ type: "text-chunks", index: 0, time0: at + 400, dt: [450], texts: ["private-stream"] }] } },
    { type: "step/end", time: at + 1000, seq: 4, data: { step: 1, turn: 1 } },
  )));
  const zcode = new DatabaseSync(process.env.AIUSAGE_ZCODE_DB);
  try {
    zcode.exec(`CREATE TABLE model_usage (id INTEGER PRIMARY KEY, started_at INTEGER, model_id TEXT,
      session_id TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, completed_at INTEGER, first_token_at INTEGER)`);
    zcode.prepare("INSERT INTO model_usage VALUES(1,?,?,?,100,25,0,0,0,?,?)")
      .run(at, "gpt-5", "zcode-session", at + 700, at + 200);
    zcode.prepare("INSERT INTO model_usage VALUES(?,?,?, ?, 100,25,0,30,10,?,?)")
      .run(2, at + 100, "gpt-5", "zcode-session", null, null);
    const extra = zcode.prepare("INSERT INTO model_usage VALUES(?,?,?, ?, 25,0,0,0,0,?,?)");
    for (let i = 3; i < 25; i++) extra.run(i, at, "gpt-5", "zz-session-" + i, null, null);
  } finally { zcode.close(); }
  await sync(db);
  const [dsh] = history();
  const z = history().find((row) => row.key === sessionId(device, "zcode", "zcode-session"));
  assert.equal(dsh.source, "dsh");
  assert.equal(dsh.durationMs, 1000);
  assert.equal(dsh.waitMs, 400);
  assert.equal(dsh.decodeMs, 450);
  assert.equal(dsh.decodeTokens, 8);
  assert.deepEqual(dsh.context, { at: at + 1000, limit: 65536, used: 120 });
  assert.deepEqual(dsh.phases, { wait: 400, reply: 450, other: 150 });
  assert.equal(z.source, "zcode");
  assert.equal(z.durationMs, 700);
  assert.equal(z.waitMs, 200);
  assert.equal(z.decodeMs, 500);
  assert.equal(z.decodeTokens, 25);
  assert.deepEqual(z.context, { at: at + 100, used: 100 });
  assert.equal(history().filter(({ source }) => source === "zcode").length, 23);
});

test("a damaged DSH update leaves its previous metrics and ordinary collection usable", async (t) => {
  const { db, device, history, create } = fixture(t);
  const at = priorMidnight();
  const dsh = create("dsh/s/events.jsonl.zstd", zstdCompressSync(lines(
    { type: "session", version: 4, id: "s" },
    { type: "step/start", time: at, seq: 1, data: { step: 1, turn: 1 } },
    { type: "assistant/message", time: at + 1000, seq: 2, data: { step: 1, turn: 1,
      usage: { inputTokens: 50, outputTokens: 8 } } },
  )));
  await sync(db);
  const saved = history()[0];
  assert.equal(saved.durationMs, 1000);
  fs.writeFileSync(dsh, zstdCompressSync(lines({ type: "invalid-header" })));
  create("codex/sessions/other.jsonl", lines(codex(at, "session_meta", { id: "other" }),
    codexTurn(at + 2000, "turn", 2000, 300), codexContext(at + 2100, 30)));
  const updated = await sync(db);
  assert.equal(updated.rulesPending, false);
  assert.equal(updated.observationsChanged.codex, 1);
  const [codexRow, dshRow] = history();
  assert.equal(codexRow.key, sessionId(device, "codex", "other"));
  assert.equal(codexRow.durationMs, 2000);
  assert.deepEqual(dshRow, saved);
  const coverage = await backfillSessionHistory(db);
  assert.equal(coverage.unsupported, 1);
  assert.deepEqual(history().find((row) => row.source === "dsh"), saved);
});

test("DSH over the automatic record limit is attempted once and completes in diagnostic maintenance", async (t) => {
  const { db, history, create } = fixture(t);
  const at = priorMidnight() - 40 * 86_400_000;
  const filler = Buffer.from('{"type":"irrelevant"}\n'.repeat(100_000));
  create("dsh/s/events.jsonl.zstd", Buffer.concat([
    zstdCompressSync(lines({ type: "session", version: 4, id: "s" })),
    zstdCompressSync(filler),
    zstdCompressSync(lines(
      { type: "step/start", time: at, seq: 1, data: { step: 1, turn: 1 } },
      { type: "assistant/message", time: at + 1000, seq: 2, data: { step: 1, turn: 1,
        usage: { inputTokens: 50, outputTokens: 8 } } },
    )),
  ]));
  const initial = await sync(db);
  assert.deepEqual(history(), []);
  const first = db.prepare("SELECT * FROM session_history_files").get();
  assert.equal(first.complete, 2);
  await sync(db);
  assert.deepEqual(db.prepare("SELECT * FROM session_history_files").get(), first);
  const syncTime = get(db, "last_sync");
  const coverage = await backfillSessionHistory(db);
  assert.equal(coverage.discovered, 1);
  assert.equal(coverage.completed, 1);
  assert.equal(coverage.pending, 0);
  assert.equal(coverage.coverage[0].sessions, 1);
  assert.equal(history()[0].durationMs, 1000);
  assert.equal(get(db, "last_sync"), syncTime);
  assert.equal(db.prepare("SELECT max(id) AS id FROM revisions").get().id, initial.revision);
  assert.equal(sessionHistoryChangedOutside(db, {
    from: localDay(at + 86_400_000), to: localDay(at + 86_400_000), since: Number(syncTime),
  }), true);
  const previous = { lastSync: iso(Number(syncTime)), revision: initial.revision, fullAt: Date.now() };
  const collected = await sync(db);
  assert.equal(collected.revision, previous.revision);
  const encode = (value) => Buffer.from(JSON.stringify(value));
  const snapshot = snapshotPayload(db, previous, encode);
  assert.equal(snapshot.full, false);
  assert.equal(snapshot.report.rows[0]?.sessionMetrics[0]?.durationMs, 1000);
  assert.ok(Date.parse(snapshot.report.lastSync) > Date.parse(previous.lastSync));
  const current = { ...previous, lastSync: snapshot.report.lastSync };
  assert.equal(snapshotPayload(db, current, encode).full, false);
});

test("device day boundaries recover after a daylight-saving jump at midnight", async (t) => {
  const { db, history, create } = fixture(t);
  process.env.TZ = "America/Santiago";
  const at = +new Date(2026, 8, 6, 12);
  const after = +new Date(2026, 8, 7);
  const file = create("codex/sessions/dst.jsonl", lines(
    codex(after - 1000, "session_meta", { id: "dst" }),
    codexTurn(after + 1000, "turn", 2000, 200),
    codexContext(after + 2000, 100, 32000),
  ));
  const pending = sessionHistoryInput(at + 86_400_000);
  const provider = configuredProviders().find((entry) => entry.id === "codex");
  pending.add(provider, "codex/sessions/dst.jsonl", fileSignature(file));
  await syncSessionHistory(db, pending);
  const [sunday, monday] = history();
  assert.equal(sunday.dayEnd, after);
  assert.equal(sunday.dayEnd - sunday.dayStart, 23 * 3600_000);
  assert.equal(sunday.durationMs, 1000);
  assert.equal(monday.dayStart, after);
  assert.equal(monday.durationMs, 1000);
});
