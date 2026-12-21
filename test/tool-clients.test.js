"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { zstdCompressSync } = require("node:zlib");
const { parseClientTools } = require("../lib/tool-history.js");
const { readEvents } = require("../providers/dsh.js");

const at = Date.UTC(2026, 11, 1, 12);
const iso = new Date(at).toISOString();

function fixture(t, filename, rows, compressed = false) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "abacat-client-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, filename);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = rows.map((row) => JSON.stringify(row) + "\n").join("");
  fs.writeFileSync(file, compressed ? zstdCompressSync(content) : content);
  return file;
}

function summary(sessions, sessionId) {
  assert.equal(sessions.length, 1);
  const [session] = sessions;
  assert.equal(session.session, sessionId);
  assert.equal(session.firstAt, at);
  assert.equal(session.requests, 0);
  assert.ok(session.buckets.every((r) => r.assocRequests === 0 && r.assocInput === 0 && r.retryCalls === 0));
  assert.doesNotMatch(JSON.stringify(session), /private-sentinel|https:\/\//);
  return session.buckets.map(({ kind, name, calls, errors, resultBytes, imageCount }) =>
    [kind, name, calls, errors, resultBytes, imageCount]);
}

test("Kimi pairs modern and legacy results and keeps the parent session ID", async (t) => {
  const loop = (event, time = at) => ({ type: "context.append_loop_event", time, event });
  const call = (id, name, args) => loop({ type: "tool.call", toolCallId: id, name, args });
  const output = (id, value) => loop({ type: "tool.result", toolCallId: id, result: value });
  const legacy = (type, payload, ms = 0) => ({ timestamp: (at + ms) / 1000, message: { type, payload } });
  const file = fixture(t, "conv-fixture/agents/worker/wire.jsonl", [
    call("mcp", "mcp__reader__list", { query: "private-sentinel" }),
    call("mcp", "mcp__reader__list", {}),
    output("mcp", { output: "三" }),
    output("mcp", { output: "duplicate" }),
    call("pending", "Bash"),
    call("invalid", "https://example.invalid/private-sentinel"),
    output("invalid", { output: "complete" }),
    legacy("ToolCall", { id: "legacy", function: { name: "Shell", arguments: "{}" } }, 100),
    legacy("ToolResult", { tool_call_id: "legacy", return_value: { is_error: true } }),
    legacy("ToolCall", { id: "legacy-pending", function: { name: "Grep" } }),
  ]);
  const sessions = await parseClientTools("kimi", file);
  assert.deepEqual(summary(sessions, "conv-fixture"), [
    ["mcp", "reader/list", 1, 0, 3, 0],
    ["builtin", "Shell", 1, 1, 0, 0],
  ]);
  const missing = sessions[0].buckets.find(({ name }) => name === "Shell");
  assert.deepEqual(JSON.parse(missing.sizesJson).s, []);
});

test("DSH v4 ignores seeded transcripts and measures native tool results", async (t) => {
  const call = (callId, name, args) => ({ type: "tool/call", time: at, data: { callId, name, arguments: args } });
  const output = (toolCallId, content, isError = false) =>
    ({ type: "tool/result", time: at, data: { message: { toolCallId, content, isError } } });
  const file = fixture(t, "events.jsonl.zst", [
    { type: "session", version: 4, id: "dsh-session", isSeeded: true },
    call("old", "Read", "{}"),
    output("old", [{ type: "text", text: "private-sentinel" }]),
    { type: "session/end-seed" },
    call("docs", "skill", '{"name":"documentation","path":"/private-sentinel"}'),
    output("docs", [{ type: "image", attachment: { secret: "private-sentinel" } }]),
    call("failed", "Bash", "{}"),
    output("failed", [{ type: "text", text: "failed" }], true),
    output("unmatched", [{ type: "text", text: "private-sentinel" }]),
  ], true);
  assert.deepEqual(summary(await parseClientTools("dsh", file), "dsh-session"), [
    ["skill", "documentation", 1, 0, 0, 1],
    ["builtin", "Bash", 1, 1, 6, 0],
  ]);
});

test("WorkBuddy uses completed or failed function result records in their own session", async (t) => {
  const base = { sessionId: "buddy", timestamp: at };
  const call = (callId, name, args) => ({ ...base, type: "function_call", callId, name, arguments: args });
  const output = (callId, name, status, value) =>
    ({ ...base, type: "function_call_result", callId, name, status, output: value });
  const file = fixture(t, "file-fallback.jsonl", [
    call("skill", "Skill", '{"command":"guide"}'),
    output("skill", "Skill", "completed", "go"),
    call("shell", "Bash", { command: "private-sentinel" }),
    output("shell", "Bash", "error", "failed"),
    call("pending", "Read"),
    output("pending", "Read", "running", "partial"),
    call("other", "Edit"),
    { ...output("other", "Edit", "completed", "other"), sessionId: "other-session" },
  ]);
  assert.deepEqual(summary(await parseClientTools("workbuddy", file), "buddy"), [
    ["skill", "guide", 1, 0, 2, 0],
    ["builtin", "Bash", 1, 1, 6, 0],
  ]);
});

test("Qoder uses tool_use and tool_result IDs to deduplicate replays", async (t) => {
  const row = (role, content, extra = {}) =>
    ({ sessionId: "qoder", timestamp: iso, type: role, message: { role, content }, ...extra });
  const file = fixture(t, "old-name.jsonl", [
    row("assistant", [
      { type: "tool_use", id: "current", name: "Skill", input: { skill: "pkg:guide" } },
      { type: "tool_use", id: "pending", name: "Edit" },
    ]),
    row("user", [{
      type: "tool_result",
      tool_use_id: "current",
      is_error: true,
      content: [{ type: "text", text: "stop" }, { type: "image", source: { type: "base64", data: "private-sentinel" } }],
    }]),
    row("assistant", [
      { type: "tool_use", id: "current", name: "Skill", input: { skill: "pkg:guide" } },
      { type: "tool_use", id: "side", name: "Read" },
    ], { isSidechain: true }),
    row("user", [
      { type: "tool_result", tool_use_id: "current", content: "stop", is_error: true },
      { type: "tool_result", tool_use_id: "side", content: "side" },
    ], { isSidechain: true }),
  ]);
  assert.deepEqual(summary(await parseClientTools("qoder", file), "qoder"), [
    ["skill", "pkg:guide", 1, 1, 4, 1],
    ["builtin", "Read", 1, 0, 4, 0],
  ]);
});

test("pi uses v3 call and result messages and ignores unrecognized versions", async (t) => {
  const rows = [
    { type: "session", id: "pi-v3", version: 3 },
    { type: "message", timestamp: iso, message: { role: "assistant", content: [
      { type: "toolCall", id: "read", name: "read", arguments: { path: "/private-sentinel" } },
      { type: "toolCall", id: "unreturned", name: "edit", arguments: {} },
    ] } },
    { type: "message", timestamp: iso, message: { role: "toolResult", toolCallId: "read",
      toolName: "read", content: [{ type: "text", text: "partial" }], isError: true } },
  ];
  const file = fixture(t, "pi.jsonl", rows);
  assert.deepEqual(summary(await parseClientTools("pi", file), "pi-v3"), [
    ["builtin", "read", 1, 1, 7, 0],
  ]);
  const v2 = fixture(t, "pi-v2.jsonl", [{ ...rows[0], version: 2 }, ...rows.slice(1)]);
  assert.deepEqual(await parseClientTools("pi", v2), []);
});

test("partial JSONL tails abort collection so a prior snapshot can survive", async (t) => {
  const file = fixture(t, "buddy.jsonl", []);
  fs.appendFileSync(file, '{"partial":');
  await assert.rejects(parseClientTools("workbuddy", file), { code: "ERR_AIUSAGE_INCOMPLETE" });
});

test("DSH rejects symlink inputs at the reader boundary", { skip: process.platform === "win32" }, (t) => {
  const target = fixture(t, "original.zst", [{ type: "session", version: 4, id: "dsh" }], true);
  const link = path.join(path.dirname(target), "linked.zst");
  fs.symlinkSync(target, link);
  assert.throws(() => [...readEvents(link)], { code: "ELOOP" });
});
