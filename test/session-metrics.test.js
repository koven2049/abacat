"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { zstdCompressSync } = require("node:zlib");
const { test } = require("node:test");
const { enrichSession } = require("../lib/session-metrics.js");

const base = Date.parse("2026-12-15T00:00:00Z");
const iso = (offset) => new Date(base + offset).toISOString();
const totals = (object) => Object.values(object).reduce((a, b) => a + b, 0);
const message = (text) => [{ type: "text", text }];
const lines = (events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";

function localSources(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-session-"));
  const directories = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: path.join(root, "codex"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    AIUSAGE_DSH_DIR: path.join(root, "dsh"),
    AIUSAGE_DSH_PROJCACHE: path.join(root, "dsh-cache"),
    AIUSAGE_ZCODE_DB: path.join(root, "zcode.sqlite"),
  };
  const old = Object.fromEntries(Object.keys(directories).map((key) => [key, process.env[key]]));
  Object.assign(process.env, directories);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function write(root, name, bytes) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

function session(source, origins, other = {}) {
  return enrichSession({ source, session: "s1", origins, from: base, to: base + 2000, ...other });
}

test("DSH counts windowed request tokens and reports active phases in stream order", (t) => {
  const root = localSources(t);
  const chunk = (type, index, blockType, offset) => ({ type: "chunk", time: base + offset,
    chunk: { type, index, blockType } });
  const stream = [
    chunk("block-start", 0, "reasoning", 300),
    { type: "reasoning-chunks", index: 0, time0: base + 320, dt: [100, 150], texts: ["a", "b", "c"] },
    chunk("block-end", 0, undefined, 600),
    chunk("block-start", 1, "tool-call", 600),
    chunk("block-end", 1, undefined, 900),
    { type: "text-chunks", index: 2, time0: base + 900, dt: [10, 140], texts: ["a", "b", "c"] },
  ];
  const toolResult = (toolCallId) => ({ message: { toolCallId, content: message("SECRET-synthetic result") } });
  let seq = 0;
  const event = (type, offset, data) => ({ type, time: base + offset, seq: ++seq, data });
  const events = [
    { type: "session", version: 4, id: "s1" },
    event("user/message", -20, { content: message("previous prompt"), source: { kind: "user" } }),
    event("turn/start", 0, { turn: 1 }),
    event("step/start", 100, { turn: 1, step: 1 }),
    event("request/header", 110, { header: { tools: [{ name: "synthetic_tool", description: "a tool" }] } }),
    event("request/context", 120, { contextWindow: 6400 }),
    event("system/message", 130, { message: { content: message("system prompt") } }),
    event("user/message", 140, { content: message("skill instructions"), source: { kind: "skill-invocation" } }),
    event("assistant/message", 1100, { turn: 1, step: 1, stream,
      message: { content: [
        { type: "text", text: "response" },
        { type: "reasoning", text: "reasoning trace" },
        { type: "tool-call", name: "SECRET-synthetic name", arguments: "{}" },
      ] },
      usage: { inputTokens: 40, cacheReadTokens: 50, cacheWriteTokens: 10, outputTokens: 20, reasoningTokens: 5 } }),
    event("tool/call", 1100, { callId: "a" }),
    event("tool/call", 1150, { callId: "b" }),
    event("tool/result", 1500, toolResult("a")),
    event("tool/result", 1600, toolResult("b")),
    event("turn/end", 1800, { turn: 1 }),
    event("assistant/message", 2500, { usage: { inputTokens: 900, outputTokens: 1 } }),
  ];
  write(root, "dsh/s1/events.jsonl.zstd", zstdCompressSync(lines(events)));
  const result = session("dsh", ["~/dsh/s1/events.jsonl.zstd"], { totalTokens: 120 });
  assert.equal(result.durationMs, 1800);
  assert.equal(result.waitMs, 200);
  assert.equal(result.speed, 26.7);
  assert.deepEqual(result.phases, { other: 350, wait: 200, reasoning: 300, arguments: 300, reply: 150, tool: 500 });
  assert.deepEqual(result.timeline, [["other", 100], ["wait", 200], ["reasoning", 300],
    ["arguments", 300], ["reply", 150], ["other", 50], ["tool", 500], ["other", 200]]);
  assert.equal(result.context.used, 100);
  assert.equal(result.context.limit, 6400);
  assert.equal(result.context.at, base + 1100);
  assert.equal(totals(result.context.parts), 100);
  assert.equal(totals(result.parts), 120);
  assert.ok(result.parts.skills > 0);
  assert.ok(result.parts.tools > 0);
  assert.ok(result.parts.system > 0);
  assert.ok(result.parts.user > 0);
  assert.ok(result.parts.tool > 0);
  assert.equal(result.parts.reasoning, 5);
  assert.ok(!JSON.stringify(result).includes("SECRET"));
  assert.equal(session("dsh", ["~/dsh/s1/events.jsonl.zstd"], { totalTokens: 1000 }).parts, undefined);
});

test("DSH projection context has dated coverage and only exposes full-lifetime timers in a covering range", (t) => {
  const root = localSources(t);
  write(root, "dsh-cache/s1.json", JSON.stringify({ record: {
    identity: { createdAt: base - 1000 },
    rows: {
      contextPressure: { seq: 2, val: { contextWindow: 8192, pressureTokens: 110 } },
      contextBreakdown: { seq: 2, val: { breakdown: { systemTokens: 20, toolsTokens: 30, messageTokens: 50 } } },
      timeContext: { seq: 2, val: { lastMessageTime: base + 400 } },
      sessionStats: { seq: 2, val: { llmMs: 600, toolMs: 100, ttftMs: 300, decodeMs: 300, decodeTokens: 12 } },
    },
  } }));
  const origin = ["~/dsh-cache/s1.json"];
  const range = session("dsh", origin);
  assert.deepEqual(range, { context: {
    used: 110, limit: 8192, at: base + 400, parts: { system: 20, tools: 30, history: 50, other: 10 },
  } });
  const full = session("dsh", origin, { from: base - 1000 });
  assert.deepEqual(full, { ...range, durationMs: 700, waitMs: 300, speed: 40 });
  assert.deepEqual(session("dsh", origin, { to: base + 400 }), {});
});

test("Codex pairs tool items, ignores quota duplicates and clips recorded times", (t) => {
  const root = localSources(t);
  function token(offset, input, cumulative) {
    return { type: "event_msg", timestamp: iso(offset), payload: { type: "token_count", info: {
      model_context_window: 8192, last_token_usage: { input_tokens: input },
      total_token_usage: { input_tokens: cumulative, total_tokens: cumulative + 12 },
    } } };
  }
  const tool = (type, call_id, offset) => ({ type: "response_item", timestamp: iso(offset),
    payload: { type, call_id, output: "SECRET-synthetic result" } });
  const file = "codex/sessions/s1.jsonl";
  write(root, file, lines([
    { type: "session_meta", payload: { id: "s1" } },
    token(-1000, 96, 100),
    token(0, 96, 100),
    tool("function_call", "c1", 330),
    tool("custom_tool_call", "c2", 550),
    token(600, 128, 220),
    tool("function_call_output", "c1", 630),
    tool("custom_tool_call_output", "c2", 800),
    tool("function_call_output", "c1", 900),
    tool("function_call", "unresolved", 950),
    { type: "event_msg", timestamp: iso(1000), payload: { type: "task_complete", turn_id: "turn",
      duration_ms: 1200, time_to_first_token_ms: 400 } },
    { type: "event_msg", timestamp: iso(1800), payload: { type: "task_complete", turn_id: "turn",
      duration_ms: 1200, time_to_first_token_ms: 400 } },
    token(2000, 190, 410),
  ]));
  assert.deepEqual(session("codex", [file]), {
    durationMs: 1000, waitMs: 200, context: { used: 128, limit: 8192, at: base + 600 },
    phases: { wait: 200, other: 330, tool: 470 },
    timeline: [["wait", 200], ["other", 130], ["tool", 470], ["other", 200]],
  });
  assert.deepEqual(session("codex", [file], { to: base + 500 }), {
    durationMs: 500, waitMs: 200, phases: { wait: 200, other: 130, tool: 170 },
    timeline: [["wait", 200], ["other", 130], ["tool", 170]],
  });
  write(root, file, lines([
    { type: "session_meta", payload: { id: "s1" } },
    tool("function_call", "c1", 330), tool("function_call_output", "c1", 630),
    { type: "event_msg", timestamp: iso(800), payload: {
      type: "token_count", info: { last_token_usage: { input_tokens: 0 } },
    } },
  ]));
  assert.deepEqual(session("codex", [file]), { phases: { tool: 300 }, context: { at: base + 800, used: 0 } });
});

test("Claude reads recorded root turns once and ignores other sessions and sidechains", (t) => {
  const root = localSources(t);
  const duration = (sessionId, uuid, offset, durationMs, isSidechain = false) => ({
    type: "system", subtype: "turn_duration", sessionId, uuid, timestamp: iso(offset), durationMs, isSidechain,
  });
  const main = duration("s1", "t1", 850, 800);
  const call = (id, offset) => ({ type: "assistant", sessionId: "s1", timestamp: iso(offset),
    message: { content: [{ type: "tool_use", id, input: { value: "SECRET-synthetic input" } }] } });
  const result = (id, offset) => ({ type: "user", sessionId: "s1", timestamp: iso(offset),
    message: { content: [{ type: "tool_result", tool_use_id: id, content: "SECRET-synthetic output" }] } });
  write(root, "claude/projects/p/s1.jsonl", lines([
    call("a", 100), call("b", 200), call("a", 250), result("a", 400), result("b", 650),
    main, main, duration("s2", "t2", 1500, 600), duration("s1", "t3", 1500, 600, true),
    { sessionId: "s1", message: { content: "SECRET-synthetic text" } },
  ]));
  assert.deepEqual(session("claude", ["claude/projects/p/s1.jsonl"]), {
    durationMs: 800, phases: { other: 250, tool: 550 }, timeline: [["other", 50], ["tool", 550], ["other", 200]],
  });
});

test("Codex and Claude retain paired tools outside turns with recorded durations", (t) => {
  const root = localSources(t);
  const codexTool = (type, call_id, offset) => ({ type: "response_item", timestamp: iso(offset),
    payload: { type, call_id } });
  const claudeTool = (type, item, offset) => ({ type, sessionId: "s1", timestamp: iso(offset),
    message: { content: [item] } });
  const codex = "codex/sessions/s1.jsonl";
  const claude = "claude/projects/p/s1.jsonl";
  write(root, codex, lines([
    { type: "session_meta", payload: { id: "s1" } },
    codexTool("function_call", "a", 100), codexTool("function_call_output", "a", 300),
    { type: "event_msg", timestamp: iso(900), payload: { type: "task_complete", duration_ms: 900 } },
    codexTool("function_call", "b", 1100), codexTool("function_call_output", "b", 1600),
  ]));
  write(root, claude, lines([
    claudeTool("assistant", { type: "tool_use", id: "a" }, 100),
    claudeTool("user", { type: "tool_result", tool_use_id: "a" }, 300),
    { type: "system", subtype: "turn_duration", sessionId: "s1", timestamp: iso(900), durationMs: 900 },
    claudeTool("assistant", { type: "tool_use", id: "b" }, 1100),
    claudeTool("user", { type: "tool_result", tool_use_id: "b" }, 1600),
  ]));
  for (const [source, file] of [["codex", codex], ["claude", claude]]) {
    assert.deepEqual(session(source, [file]), {
      durationMs: 1400, phases: { other: 700, tool: 700 },
      timeline: [["other", 100], ["tool", 200], ["other", 600], ["tool", 500]],
    });
    assert.deepEqual(session(source, [file], { from: base + 1000 }), { phases: { tool: 500 } });
  }
});

test("ZCode uses selected session durations and timed assistant parts from read-only SQLite", (t) => {
  const root = localSources(t);
  const file = path.join(root, "zcode.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE model_usage (session_id TEXT, turn_id TEXT, started_at INTEGER,
      completed_at INTEGER, first_token_at INTEGER, output_tokens INTEGER,
      input_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER);
      CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, started_at INTEGER,
      completed_at INTEGER, time_to_first_token_ms INTEGER);
      CREATE TABLE tool_usage (session_id TEXT, started_at INTEGER, duration_ms INTEGER);
      CREATE TABLE message (id TEXT, session_id TEXT, data TEXT);
      CREATE TABLE part (session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);`);
    const model = db.prepare("INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    model.run("s1", "t1", base + 100, base + 1000, base + 300, 35, 90, 70, 5);
    model.run("s2", "t2", base, base + 1800, base + 600, 100_000, 10000, 9000, 100);
    model.run("s1", "uncertain", base + 1500, null, null, null, 120, 85, 13);
    db.prepare("INSERT INTO turn_usage VALUES (?, ?, ?, ?, ?)").run("s1", "t1", base, base + 2000, 300);
    db.prepare("INSERT INTO tool_usage VALUES (?, ?, ?)").run("s1", base + 1000, 300);
    const msg = db.prepare("INSERT INTO message VALUES (?, ?, ?)");
    msg.run("main", "s1", JSON.stringify({ role: "assistant" }));
    msg.run("user", "s1", JSON.stringify({ role: "user" }));
    msg.run("inherited", "s1", JSON.stringify({ role: "assistant", metadata: { forkOrigin: {} } }));
    const part = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)");
    const timed = (type, start, end) => JSON.stringify({ type, time: { start: base + start, end: base + end },
      text: "SECRET-synthetic text" });
    part.run("s1", "main", base + 300, timed("reasoning", 300, 500));
    part.run("s1", "main", base + 500, timed("text", 500, 900));
    part.run("s1", "main", base + 600, "SECRET-malformed JSON");
    part.run("s1", "user", base + 600, timed("text", 600, 1900));
    part.run("s1", "inherited", base + 600, timed("reasoning", 600, 1900));
  } finally {
    db.close();
  }
  const metrics = session("zcode", ["~/zcode.sqlite"]);
  assert.equal(metrics.durationMs, 2000);
  assert.equal(metrics.waitMs, 200);
  assert.equal(metrics.speed, 50);
  assert.deepEqual(metrics.context, { at: base + 1500, used: 120 });
  assert.deepEqual(metrics.phases, { other: 900, wait: 200, reasoning: 200, reply: 400, tool: 300 });
  assert.deepEqual(metrics.timeline, [["other", 100], ["wait", 200], ["reasoning", 200], ["reply", 400],
    ["other", 100], ["tool", 300], ["other", 700]]);
});

test("session diagnostics require an eligible origin and reject out-of-root files, symlinks and mismatched headers", (t) => {
  const root = localSources(t);
  const codex = (id) => lines([
    { type: "session_meta", payload: { id } },
    { type: "event_msg", timestamp: iso(1000), payload: { type: "task_complete", duration_ms: 800 } },
  ]);
  const external = write(root, "elsewhere/secret.jsonl", codex("s1"));
  write(root, "codex/sessions/wrong.jsonl", codex("s2"));
  assert.deepEqual(session("codex", [external, "codex/sessions/wrong.jsonl"]), {});
  if (process.platform !== "win32") {
    fs.symlinkSync(external, path.join(root, "codex/sessions/link.jsonl"));
    fs.symlinkSync(path.dirname(external), path.join(root, "codex/sessions/linked-dir"));
    assert.deepEqual(session("codex", ["codex/sessions/link.jsonl", "codex/sessions/linked-dir/secret.jsonl"]), {});
  }
  assert.deepEqual(session("codex", []), {});
});
