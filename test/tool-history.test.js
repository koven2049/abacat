"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const {
  classifyToolName,
  initToolSchema,
  parseClaudeTools,
  parseCodexTools,
  readLocalTools,
  syncToolHistory,
} = require("../lib/tool-history.js");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(file, events) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

test("classifyToolName splits MCP, skill, subagent, and builtin names safely", () => {
  assert.deepEqual(classifyToolName("mcp__browseros-neo__run"), {
    kind: "mcp",
    server: "browseros-neo",
    name: "browseros-neo/run",
  });
  assert.deepEqual(classifyToolName("Skill", { skill: "code-review" }), {
    kind: "skill",
    server: null,
    name: "code-review",
  });
  assert.deepEqual(classifyToolName("Skill", { skill: "/secret/path/to/skill" }), {
    kind: "skill",
    server: null,
    name: "unknown",
  });
  assert.deepEqual(classifyToolName("Agent"), {
    kind: "subagent",
    server: null,
    name: "Agent",
  });
  assert.deepEqual(classifyToolName("Bash"), {
    kind: "builtin",
    server: null,
    name: "Bash",
  });
  assert.equal(classifyToolName("bad\nname"), null);
  assert.equal(classifyToolName("a".repeat(161)), null);
});

test("parseClaudeTools tracks MCP, skill, image exclusion, retries, dup reads, warm 1h cache, and multi-tool dedupe", async () => {
  const dir = tempDir("abacat-claude-tools-");
  try {
    const file = path.join(dir, "session.jsonl");
    const secretContent = "SECRET_PROMPT_BODY_SHOULD_NOT_ENTER_SQLITE " + "x".repeat(1200);
    const t0 = Date.parse("2026-12-10T10:00:00.000Z");
    const events = [
      // Request 1: calls Skill + MCP + Read in the SAME request (Invariant A)
      {
        type: "assistant",
        sessionId: "s-1",
        timestamp: new Date(t0).toISOString(),
        message: {
          id: "msg-1",
          model: "claude-sonnet-4",
          usage: { input_tokens: 1000, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0, output_tokens: 500 },
          content: [
            { type: "tool_use", id: "tu-skill", name: "Skill", input: { skill: "my-workflow" } },
            { type: "tool_use", id: "tu-mcp-1", name: "mcp__browseros-neo__run", input: { url: "https://private.example/secret" } },
            { type: "tool_use", id: "tu-read-1", name: "Read", input: { file_path: "/Users/private/secret.txt" } },
          ],
        },
      },
      // Duplicate chunk for same msg-1 must NOT double-count request 1
      {
        type: "assistant",
        sessionId: "s-1",
        timestamp: new Date(t0 + 100).toISOString(),
        message: {
          id: "msg-1",
          model: "claude-sonnet-4",
          usage: { input_tokens: 1000, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0, output_tokens: 600 },
          content: [{ type: "text", text: "ok" }],
        },
      },
      // Tool results: image payload must NOT inflate text bytes; Read returns 1200+ bytes
      {
        type: "user",
        sessionId: "s-1",
        timestamp: new Date(t0 + 2000).toISOString(),
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu-skill", content: "skill loaded" },
            {
              type: "tool_result",
              tool_use_id: "tu-mcp-1",
              is_error: true,
              content: [
                { type: "text", text: "err" },
                { type: "image", source: { type: "base64", data: "A".repeat(10000) } },
              ],
            },
            { type: "tool_result", tool_use_id: "tu-read-1", content: secretContent },
          ],
        },
      },
      // Request 2 (45 min later! Cache read STILL high => Invariant C: NOT a cache rebuild)
      // Also retries mcp__browseros-neo__run after error and re-reads same secret content
      {
        type: "assistant",
        sessionId: "s-1",
        timestamp: new Date(t0 + 45 * 60_000).toISOString(),
        message: {
          id: "msg-2",
          model: "claude-sonnet-4",
          usage: { input_tokens: 800, cache_read_input_tokens: 39000, cache_creation_input_tokens: 1000, output_tokens: 400 },
          content: [
            { type: "tool_use", id: "tu-mcp-2", name: "mcp__browseros-neo__run", input: {} },
            { type: "tool_use", id: "tu-read-2", name: "Read", input: { file_path: "/Users/private/secret.txt" } },
            { type: "tool_use", id: "tu-ts", name: "ToolSearch", input: { query: "select:foo" } },
            { type: "tool_use", id: "tu-agent", name: "Agent", input: { prompt: "secret" } },
          ],
        },
      },
      {
        type: "user",
        sessionId: "s-1",
        timestamp: new Date(t0 + 45 * 60_000 + 1000).toISOString(),
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu-mcp-2", is_error: false, content: "ok" },
            { type: "tool_result", tool_use_id: "tu-read-2", is_error: false, content: secretContent },
            { type: "tool_result", tool_use_id: "tu-ts", is_error: false, content: '{"tools":[]}' },
            { type: "tool_result", tool_use_id: "tu-agent", is_error: false, content: "done" },
          ],
        },
      },
      // Request 3: genuine cache rebuild (1 min after req 2, within 5 min TTL)
      {
        type: "assistant",
        sessionId: "s-1",
        timestamp: new Date(t0 + 46 * 60_000).toISOString(),
        message: {
          id: "msg-3",
          model: "claude-sonnet-4",
          usage: { input_tokens: 2000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 40000, output_tokens: 200 },
          content: [{ type: "tool_use", id: "tu-edit", name: "Edit", input: {} }],
        },
      },
      // Request 4: cache drop after 10 min idle gap (> 5 min TTL expiry) must NOT count as cache rebuild
      {
        type: "assistant",
        sessionId: "s-1",
        timestamp: new Date(t0 + 56 * 60_000).toISOString(),
        message: {
          id: "msg-4",
          model: "claude-sonnet-4",
          usage: { input_tokens: 2000, cache_read_input_tokens: 500, cache_creation_input_tokens: 42000, output_tokens: 200 },
          content: [],
        },
      },
      // Sidechain event must be ignored
      {
        type: "assistant",
        isSidechain: true,
        sessionId: "s-1",
        timestamp: new Date(t0 + 47 * 60_000).toISOString(),
        message: {
          id: "msg-side",
          usage: { input_tokens: 999999, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
          content: [],
        },
      },
    ];
    writeJsonl(file, events);

    const parsed = await parseClaudeTools(file);
    assert.equal(parsed.length, 1);
    const s = parsed[0];
    assert.equal(s.requests, 4);
    assert.equal(s.turn1Input, 41000);
    // Only request 3 counts as a cache rebuild; request 2 (warm cache) and request 4 (>5m TTL expiry) do NOT!
    assert.equal(s.cacheRebuilds, 1);
    assert.equal(s.cacheRebuildTokens, 42000);
    assert.equal(s.subagentCalls, 1);
    assert.ok(s.workflowSig && s.workflowSig.includes("|"));

    const byKey = new Map(s.buckets.map((b) => [`${b.kind}:${b.name}`, b]));
    const mcp = byKey.get("mcp:browseros-neo/run");
    assert.equal(mcp.calls, 2);
    assert.equal(mcp.errors, 1);
    assert.equal(mcp.retryCalls, 1);
    assert.equal(mcp.retryStreaks, 1);
    assert.equal(mcp.imageCount, 1);
    assert.equal(mcp.resultBytes, 5); // "err" (3) + "ok" (2), NOT the 10000-char base64 image!
    // Associated with req1 (invoked), req2 (retried/received), req3 (received tu-mcp-2 result)
    assert.equal(mcp.assocRequests, 3);

    const read = byKey.get("builtin:Read");
    assert.equal(read.calls, 2);
    assert.equal(read.dupReads, 1);
    assert.equal(read.dupBytes, Buffer.byteLength(secretContent, "utf8"));

    const ts = byKey.get("builtin:ToolSearch");
    assert.equal(ts.schemaLoads, 1);

    const skill = byKey.get("skill:my-workflow");
    assert.equal(skill.calls, 1);
    assert.equal(skill.assocRequests, 4); // stays in scope for subsequent requests in same session

    // Ensure no raw prompt/path/URL leaked into serialized buckets.
    const serialized = JSON.stringify(parsed);
    assert.ok(!serialized.includes("SECRET_PROMPT_BODY"));
    assert.ok(!serialized.includes("/Users/private/secret.txt"));
    assert.ok(!serialized.includes("private.example"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseCodexTools pairs function_call outputs, detects non-zero exit codes, and dedupes token_count", async () => {
  const dir = tempDir("abacat-codex-tools-");
  try {
    const file = path.join(dir, "rollout-1.jsonl");
    const t0 = Date.parse("2026-12-11T09:00:00.000Z");
    const events = [
      { type: "session_meta", payload: { id: "codex-s1" } },
      {
        type: "event_msg",
        timestamp: new Date(t0).toISOString(),
        payload: {
          type: "token_count",
          info: {
            model: "gpt-5-codex",
            total_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 10300 },
            last_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 300 },
          },
        },
      },
      // Duplicate snapshot must be skipped.
      {
        type: "event_msg",
        timestamp: new Date(t0 + 100).toISOString(),
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 10300 },
            last_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 300 },
          },
        },
      },
      {
        type: "response_item",
        timestamp: new Date(t0 + 200).toISOString(),
        payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "npm test --secret" }) },
      },
      {
        type: "response_item",
        timestamp: new Date(t0 + 500).toISOString(),
        payload: { type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: "boom", metadata: { exit_code: 1 } }) },
      },
      {
        type: "response_item",
        timestamp: new Date(t0 + 600).toISOString(),
        payload: { type: "function_call", call_id: "c2", name: "exec_command", arguments: "{}" },
      },
      {
        type: "response_item",
        timestamp: new Date(t0 + 900).toISOString(),
        payload: { type: "function_call_output", call_id: "c2", output: "Exit code: 0\nok" },
      },
    ];
    writeJsonl(file, events);

    const parsed = await parseCodexTools(file);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].session, "codex-s1");
    assert.equal(parsed[0].requests, 1);
    assert.equal(parsed[0].turn1Input, 10000);
    const exec = parsed[0].buckets.find((b) => b.name === "exec_command");
    assert.equal(exec.calls, 2);
    assert.equal(exec.errors, 1);
    assert.equal(exec.retryCalls, 1);
    assert.equal(exec.retryStreaks, 1);
    assert.equal(exec.assocInput, 6000); // 10000 - 4000 cached
    assert.equal(exec.assocCacheRead, 4000);
    assert.ok(!JSON.stringify(parsed).includes("npm test --secret"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncToolHistory writes incrementally and readLocalTools returns normalized rows", async () => {
  const dir = tempDir("abacat-sync-tools-");
  const prevHome = process.env.HOME;
  try {
    process.env.HOME = dir;
    const now = Date.now();
    const claudeFile = path.join(dir, ".claude/projects/demo/abc.jsonl");
    writeJsonl(claudeFile, [
      {
        type: "assistant",
        sessionId: "abc",
        timestamp: new Date(now).toISOString(),
        message: {
          id: "m1",
          model: "claude-sonnet-4",
          usage: { input_tokens: 500, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 100 },
          content: [{ type: "tool_use", id: "u1", name: "mcp__firecrawl__scrape", input: { url: "https://example.com/private" } }],
        },
      },
      {
        type: "user",
        sessionId: "abc",
        timestamp: new Date(now + 500).toISOString(),
        message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "x".repeat(400) }] },
      },
    ]);

    const db = new DatabaseSync(path.join(dir, "ledger.sqlite3"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)");
      initToolSchema(db);
      await syncToolHistory(db, { now, sources: ["claude"] });
      const firstCount = db.prepare("SELECT COUNT(*) AS n FROM tool_files").get().n;
      assert.equal(firstCount, 1);

      const loaded = readLocalTools(db, "dev-1");
      assert.equal(loaded.sessions.size, 1);
      assert.equal(loaded.calls.length, 1);
      assert.equal(loaded.calls[0].server, "firecrawl");
      assert.equal(loaded.calls[0].resultBytes, 400);

      // Zero raw URL stored anywhere in tool_calls/tool_sessions
      const rawDump = JSON.stringify([
        db.prepare("SELECT * FROM tool_sessions").all(),
        db.prepare("SELECT * FROM tool_calls").all(),
      ]);
      assert.ok(!rawDump.includes("example.com/private"));

      // Removing file prunes rows on next sync
      fs.unlinkSync(claudeFile);
      await syncToolHistory(db, { now, sources: ["claude"] });
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_files").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_calls").get().n, 0);
    } finally {
      db.close();
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("return sizes preserve the distribution regardless of call order", async (t) => {
  const dir = tempDir("abacat-tools-distribution-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  const timestamp = "2026-12-20T12:00:00Z";
  const values = [...Array(64).fill(10_000), ...Array(640).fill(10)];
  for (const lengths of [values, values.toReversed()]) {
    writeJsonl(file, lengths.flatMap((length, i) => [
      {
        type: "assistant", timestamp,
        message: { content: [{ type: "tool_use", id: String(i), name: "Read" }] },
      },
      {
        type: "user", timestamp,
        message: { content: [{ type: "tool_result", tool_use_id: String(i), content: "x".repeat(length) }] },
      },
    ]));
    const [{ buckets: [bucket] }] = await parseClaudeTools(file);
    const { hist, top5 } = JSON.parse(bucket.sizesJson);
    assert.equal(hist[0][0], 10);
    assert.equal(hist[0][1], 640);
    assert.equal(hist[1][1], 64);
    assert.deepEqual(top5, Array(5).fill(10_000));
  }
});

test("a partially unavailable source is pruned only after a complete scan", async (t) => {
  const dir = tempDir("abacat-incomplete-discovery-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
  const now = Date.now();
  const unavailable = path.join(dir, ".claude/projects/unavailable");
  const removed = path.join(dir, ".claude/projects/removed");
  const sample = [{
    type: "assistant", timestamp: new Date(now).toISOString(),
    message: { content: [{ type: "tool_use", id: "a", name: "Read" }] },
  }];
  const unavailableFile = path.join(unavailable, "sample.jsonl");
  const removedFile = path.join(removed, "other.jsonl");
  writeJsonl(unavailableFile, sample);
  writeJsonl(removedFile, sample);
  await syncToolHistory(db, { now, sources: ["claude"] });
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM tool_files").get().n;
  assert.equal(count(), 2);
  fs.unlinkSync(removedFile);
  const readdir = fs.promises.readdir;
  const readMock = t.mock.method(fs.promises, "readdir", async (value, options) => {
    if (value === unavailable) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
    return readdir(value, options);
  });
  await syncToolHistory(db, { now, sources: ["claude"] });
  assert.equal(count(), 2);
  readMock.mock.restore();
  db.exec("UPDATE tool_files SET signature='old'");
  const oldTime = new Date(now - 100 * 86_400_000);
  fs.utimesSync(unavailableFile, oldTime, oldTime);
  await syncToolHistory(db, { now, sources: ["claude"] });
  assert.equal(count(), 1);
  assert.notEqual(db.prepare("SELECT signature FROM tool_files").get().signature, "old");
});

test("Codex counts structured MCP only once and ties selected skills to the child's own turn", async (t) => {
  const dir = tempDir("abacat-codex-tool-trace-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "child.jsonl");
  const timestamp = "2026-12-20T12:00:00Z";
  const response = (payload) => ({ type: "response_item", timestamp, payload });
  const message = (payload) => ({ type: "event_msg", timestamp, payload });
  const usage = (turn_id, input_tokens) => message({
    type: "token_count", turn_id,
    info: {
      total_token_usage: { input_tokens },
      last_token_usage: { input_tokens, output_tokens: 100 },
    },
  });
  const selected = response({
    type: "message", role: "user", id: "selection",
    internal_chat_message_metadata_passthrough: {
      turn_id: "work", content_item_kinds: ["skills.selected_skill_instructions"],
    },
    content: [{ type: "input_text", text: "<skill>\n<name>review:sample</name>\nSECRET_SKILL_TEXT" }],
  });
  const direct = response({
    type: "function_call", namespace: "mcp__browser", name: "click", call_id: "same-id",
    arguments: '{"path":"/secret"}',
    internal_chat_message_metadata_passthrough: { turn_id: "work" },
  });
  const trace = message({
    type: "item_completed", turn_id: "work",
    item: {
      type: "McpToolCall", id: "same-id", server: "browser", tool: "click", status: "completed",
      result: {
        content: [{ type: "text", text: "result" }, { type: "image", data: "SECRET_IMAGE_DATA" }],
        structuredContent: { copy: "result" },
      },
    },
  });
  writeJsonl(file, [
    { type: "session_meta", payload: { id: "child", subagent_history_start_ordinal: 4 } },
    { ...direct, ordinal: 1 },
    { ...trace, ordinal: 2 },
    { ...usage("old", 99_999), ordinal: 3 },
    { ...selected, metadata: { inherited_user_message: true } },
    usage("before", 250),
    selected,
    selected,
    direct,
    trace,
    trace,
    response({ type: "function_call_output", call_id: "same-id", output: "copy" }),
    message({
      type: "item_completed", turn_id: "work",
      item: { type: "McpToolCall", id: "nested", server: "browser", tool: "click", status: "failed", error: "err" },
    }),
    response({
      type: "custom_tool_call", name: "exec", call_id: "wrapper",
      input: "if (false) await tools.mcp__unexecuted__tool({})",
      internal_chat_message_metadata_passthrough: { turn_id: "work" },
    }),
    response({
      type: "custom_tool_call_output", call_id: "wrapper",
      output: [{ type: "input_text", text: "wrapper" }, { type: "input_image", image_url: "data:SECRET" }],
    }),
    {
      type: "turn_context", timestamp, payload: { turn_id: "work", model: "test-model" },
    },
    usage("work", 5000),
    usage("after", 6000),
  ]);

  const [record] = await parseCodexTools(file);
  assert.equal(record.turn1Input, 250);
  assert.equal(record.requests, 3);
  const rows = new Map(record.buckets.map((bucket) => [bucket.name, bucket]));
  assert.equal(rows.get("browser/click").calls, 2);
  assert.equal(rows.get("browser/click").errors, 1);
  assert.equal(rows.get("browser/click").resultBytes, 9);
  assert.equal(rows.get("browser/click").imageCount, 1);
  assert.equal(rows.get("browser/click").assocRequests, 1);
  assert.equal(rows.get("browser/click").assocInput, 5000);
  assert.equal(rows.get("review:sample").calls, 1);
  assert.equal(rows.get("review:sample").assocRequests, 1);
  assert.equal(rows.get("review:sample").assocInput, 5000);
  assert.equal(rows.get("review:sample").assocOutput, 100);
  assert.equal(rows.get("exec").resultBytes, 7);
  assert.equal(rows.get("exec").imageCount, 1);
  assert.equal(rows.has("unexecuted/tool"), false);
  assert.doesNotMatch(JSON.stringify(record), /SECRET|\/secret/);
});

test("qualified Claude ToolSearch results reach the low-use MCP recommendation", async (t) => {
  const { buildRankings, buildRecommendations } = require("../lib/tool-advisor.js");
  const dir = tempDir("abacat-toolsearch-mcp-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  const base = { sessionId: "mcp-search", timestamp };
  const request = (id, name, input) => ({
    ...base, type: "assistant",
    message: {
      id, usage: { input_tokens: 200 },
      content: [{ type: "tool_use", id, name, input }],
    },
  });
  const result = (...content) => ({ ...base, type: "user", message: { content } });
  const searchResult = { type: "tool_result", tool_use_id: "search", content: [
    { type: "tool_reference", tool_name: "mcp__observed__run" },
    { type: "tool_reference", tool_name: "mcp__observed__run" },
    { type: "text", text: "mcp__only_prose__run" },
    { type: "tool_reference", tool_name: "bare_without_server" },
  ] };
  writeJsonl(path.join(dir, ".claude/projects/demo/mcp.jsonl"), [
    request("search", "ToolSearch", { query: "mcp__unconfirmed__run" }),
    result(searchResult),
    result(searchResult),
    request("call", "mcp__observed__run", {}),
    result({ type: "tool_result", tool_use_id: "call", content: "done" }),
  ]);
  await syncToolHistory(db, { now, sources: ["claude"] });
  const { sessions, calls } = readLocalTools(db, "device");
  const rankings = buildRankings(calls);
  assert.deepEqual(rankings.mcpServers.map((row) => [row.name, row.calls, row.schemaLoads]), [["observed", 1, 1]]);
  const recommendations = buildRecommendations({
    toolSessions: [...sessions.values()], callRows: calls, rankings,
    ledgerSessions: [], taskMeta: new Map(), actions: new Map(), now,
  });
  assert.ok([...recommendations.top, ...recommendations.additional]
    .some((rec) => rec.ruleId === "low-use-mcp" && rec.targetName === "observed"));
});

test("Codex records nested commands and dynamic calls with evidence and deduplicates direct traces", async (t) => {
  const dir = tempDir("abacat-codex-nested-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "child.jsonl");
  const timestamp = "2026-12-20T12:00:00Z";
  const turn_id = "test-turn";
  const message = (item) => ({ type: "event_msg", timestamp, payload: { type: "item_completed", turn_id, item } });
  const call = (payload) => ({
    type: "response_item", timestamp,
    payload: { type: "function_call", ...payload, internal_chat_message_metadata_passthrough: { turn_id } },
  });
  const command = {
    type: "CommandExecution", id: "process-trace", source: "unified_exec_startup",
    command: ["shell", "-c", "private command"], status: "completed", exit_code: 0, aggregated_output: "direct",
  };
  const catalog = {
    type: "response_item", timestamp,
    payload: {
      type: "additional_tools", role: "developer", tools: [
        { type: "namespace", name: "mcp__discovered", tools: [{ type: "function", name: "run" }] },
        { type: "namespace", name: "functions", tools: [{ type: "function", name: "unrelated" }] },
      ],
    },
  };
  writeJsonl(file, [
    call({ name: "exec_command", call_id: "direct", arguments: '{"cmd":"private command"}' }),
    message(command),
    message(command),
    { type: "response_item", timestamp, payload: {
      type: "function_call_output", call_id: "direct", output: "duplicate",
    } },
    message({ ...command, id: "nested", command: ["shell", "-c", "nested"], exit_code: 1, aggregated_output: "bad" }),
    message({ ...command, id: "user", source: "user", aggregated_output: "skip" }),
    message({
      type: "DynamicToolCall", id: "dynamic", namespace: "plugin", tool: "open",
      success: true, content_items: [{ type: "input_text", text: "hello" }],
    }),
    call({ name: "wait_agent", namespace: "collaboration", call_id: "wait-duplicate" }),
    message({ type: "CollabAgentToolCall", tool: "wait", id: "wait-duplicate", status: "completed" }),
    { type: "response_item", timestamp, payload: {
      type: "function_call_output", call_id: "wait-duplicate", output: "rich result",
    } },
    catalog,
    catalog,
  ]);
  const [session] = await parseCodexTools(file);
  const rows = new Map(session.buckets.map((row) => [row.name, row]));
  assert.equal(rows.get("exec_command").calls, 2);
  assert.equal(rows.get("exec_command").resultBytes, 9);
  assert.equal(rows.get("exec_command").errors, 1);
  assert.equal(rows.get("plugin.open").calls, 1);
  assert.equal(rows.get("plugin.open").resultBytes, 5);
  assert.equal(rows.get("wait_agent").kind, "subagent");
  assert.equal(rows.get("wait_agent").calls, 1);
  assert.equal(rows.get("wait_agent").resultBytes, 11);
  assert.equal(session.subagentCalls, 0);
  assert.equal(rows.get("discovered/run").schemaLoads, 1);
  assert.equal(rows.get("discovered/run").calls, 0);
  assert.equal(rows.has("unrelated"), false);
  assert.doesNotMatch(JSON.stringify(session), /private command/);
});

test("Claude retains the child transcript and the explicit slash skill association", async (t) => {
  const dir = tempDir("abacat-claude-child-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "parent", "subagents", "agent-child.jsonl");
  const common = { isSidechain: true, agentId: "child", sessionId: "parent", timestamp: "2026-12-20T12:00:00Z" };
  writeJsonl(file, [
    { ...common, type: "user", uuid: "command", promptId: "turn",
      message: { role: "user", content: "<command-name>/plugin:review</command-name>" } },
    { ...common, type: "user", isMeta: true, uuid: "expanded", parentUuid: "command",
      message: { role: "user", content: "Base directory for this skill: /private/local/skills/review\nSECRET" } },
    { ...common, type: "assistant",
      message: { id: "req", usage: { input_tokens: 0, output_tokens: 0 },
        content: [{ type: "tool_use", id: "child-tool", name: "mcp__readers__list" }] } },
    { ...common, type: "user", message: { content: [{ type: "tool_result", tool_use_id: "child-tool", content: "done" }] } },
  ]);
  const [child] = await parseClaudeTools(file);
  assert.equal(child.session, "parent");
  assert.equal(child.requests, 1);
  const skill = child.buckets.find((row) => row.name === "plugin:review");
  assert.equal(skill.calls, 1);
  assert.equal(skill.assocRequests, 1);
  assert.equal(skill.assocInput, 0);
  assert.equal(child.buckets.find((row) => row.name === "readers/list").resultBytes, 4);
  assert.doesNotMatch(JSON.stringify(child), /SECRET|\/private/);
});

test("configured Codex archives discover compressed files and filter buckets by local day", async (t) => {
  const zlib = require("node:zlib");
  const dir = tempDir("abacat-codex-archive-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(dir, "other-codex-home");
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
  const archive = path.join(process.env.CODEX_HOME, "archived_sessions");
  fs.mkdirSync(archive, { recursive: true });
  const file = path.join(archive, "rollout.jsonl.zst");
  const event = (id, day) => ({
    type: "response_item", timestamp: day + "T12:00:00",
    payload: { type: "function_call", call_id: id, name: "Read" },
  });
  const input = [
    { type: "session_meta", payload: { id: "compressed" } },
    event("a", "2026-12-19"), event("b", "2026-12-20"),
  ].map((row) => JSON.stringify(row)).join("\n");
  fs.writeFileSync(file, zlib.zstdCompressSync(input));
  await syncToolHistory(db, { sources: ["codex"] });
  const rows = readLocalTools(db, "device", { from: "2026-12-20", to: "2026-12-20" }).calls;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].day, "2026-12-20");
  assert.equal(rows[0].calls, 1);
  fs.writeFileSync(file, "not a zstd frame");
  await syncToolHistory(db, { sources: ["codex"] });
  assert.equal(readLocalTools(db, "device").calls.length, 2);
});

test("sync finds ZCode and WorkBuddy with their own parser signatures", async (t) => {
  const dir = tempDir("abacat-tool-adapter-integration-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
  const sourceDbFile = path.join(dir, ".zcode/cli/db/db.sqlite");
  fs.mkdirSync(path.dirname(sourceDbFile), { recursive: true });
  const sourceDb = new DatabaseSync(sourceDbFile);
  try {
    sourceDb.exec("CREATE TABLE tool_usage (session_id, tool_call_id, tool_name, status, started_at, output_bytes)");
    sourceDb.prepare("INSERT INTO tool_usage VALUES ('zcode-session','z-call','Read','completed',?,42)").run(Date.now());
  } finally {
    sourceDb.close();
  }
  const common = { sessionId: "workbuddy-session", callId: "w-call", name: "Read", timestamp: Date.now() };
  writeJsonl(path.join(dir, ".workbuddy/projects/demo/buddy.jsonl"), [
    { ...common, type: "function_call" },
    { ...common, type: "function_call_result", status: "completed", output: "done" },
  ]);
  await syncToolHistory(db, { sources: ["zcode", "workbuddy"] });
  assert.deepEqual(readLocalTools(db, "device").calls
    .map(({ source, calls, resultBytes }) => [source, calls, resultBytes]).sort(), [
    ["workbuddy", 1, 4],
    ["zcode", 1, 42],
  ]);
  const versions = db.prepare("SELECT key FROM settings WHERE key LIKE 'fingerprint:%' ORDER BY key").all();
  assert.deepEqual(versions.map(({ key }) => key), ["fingerprint:tools:clients", "fingerprint:tools:zcode"]);
});
