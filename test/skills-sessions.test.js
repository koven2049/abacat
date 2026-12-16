"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const zlib = require("node:zlib");
const { scan } = require("../lib/skills-sessions");
const { readTool } = require("../lib/skills-read");

function fixture(t, source, file, rows, compressed = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-sessions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = "AIUSAGE_" + source.toUpperCase() + "_DIR",
    before = process.env[key];
  process.env[key] = dir;
  t.after(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });
  const bytes = rows.map((r) => Buffer.from(JSON.stringify(r) + "\n"));
  fs.writeFileSync(
    path.join(dir, file),
    Buffer.concat(
      compressed ? bytes.map((b) => zlib.zstdCompressSync(b)) : bytes,
    ),
  );
  return dir;
}

async function collect(source, includeInferred) {
  const events = [],
    gaps = new Set();
  let parsed = false;
  await scan(source, {
    includeInferred,
    readTool,
    event: (e) => events.push(e),
    parsed: () => {
      parsed = true;
    },
    gap: (s) => gaps.add(s),
  });
  return { events, parsed, gaps };
}

test("pi v3 exposes read evidence only in inferred mode", async (t) => {
  const file = "~/.pi/agent/skills/example/SKILL.md";
  fixture(t, "pi", "session.jsonl", [
    { type: "session", version: 3, id: "parent" },
    { type: "message", id: "user", message: { role: "user", content: [] } },
    {
      type: "message",
      timestamp: "2026-11-12T10:00:00Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "read-1",
            name: "read",
            arguments: { path: file },
          },
        ],
      },
    },
  ]);
  assert.equal((await collect("pi", false)).parsed, false);
  const result = await collect("pi", true);
  assert.equal(result.parsed, true);
  assert.deepEqual(
    result.events.map((e) => [e.id, e.name, e.kind]),
    [["read-1", "example", "inferred"]],
  );
});

test(
  "DSH skips seeded history and counts the subagent's own skill call",
  {
    skip: !zlib.zstdCompressSync,
  },
  async (t) => {
    const call = (id, name) => ({
      type: "tool/call",
      time: 20,
      data: {
        turn: 1,
        callId: id,
        name: "skill",
        arguments: JSON.stringify({ name }),
      },
    });
    fixture(
      t,
      "dsh",
      "session.v4.jsonl.zstd",
      [
        { type: "session", version: 4, id: "child", isSeeded: true },
        call("old", "parent-only"),
        { type: "session/end-seed" },
        call("new", "child-only"),
        { type: "turn/start", data: { turn: 2 } },
        {
          type: "user/message",
          time: 21,
          data: {
            id: "manual",
            source: {
              kind: "skill-invocation",
              form: "instructions",
              name: "manual-skill",
            },
          },
        },
        {
          type: "user/message",
          time: 22,
          data: {
            id: "listing",
            source: {
              kind: "skill-catalog",
              name: "listed",
            },
          },
        },
      ],
      true,
    );
    const result = await collect("dsh", false);
    assert.equal(result.parsed, true);
    assert.deepEqual(
      result.events.map((e) => [e.id, e.name]),
      [
        ["new", "child-only"],
        ["manual", "manual-skill"],
      ],
    );
  },
);

test("Kimi activation mirrors share an invocation and manual activations are independent", async (t) => {
  const origin = {
    kind: "skill_activation",
    trigger: "model-tool",
    activationId: "load",
    skillName: "example",
  };
  fixture(t, "kimi", "wire.jsonl", [
    {
      type: "context.append_loop_event",
      time: 10,
      event: {
        type: "tool.call",
        turnId: 0,
        name: "Skill",
        args: { skill: "example" },
        toolCallId: "call",
      },
    },
    { type: "context.append_message", time: 11, message: { origin } },
    { type: "turn.steer", time: 11, turnId: 0, origin },
    {
      type: "turn.prompt",
      time: 12,
      origin: { ...origin, trigger: "user", activationId: "manual" },
    },
  ]);
  const result = await collect("kimi", false);
  assert.equal(result.parsed, true);
  assert.deepEqual(
    result.events.map((e) => [e.id, e.name]),
    [
      ["call", "example"],
      ["manual", "example"],
    ],
  );
});

test("legacy Kimi attributes interleaved fragments and requires a successful result", async (t) => {
  const pathArgs = JSON.stringify({
    path: "~/.agents/skills/example/SKILL.md",
  });
  const call = (id, args) => ({
    timestamp: 11,
    message: {
      type: "ToolCall",
      payload: { id, function: { name: "ReadFile", arguments: args } },
    },
  });
  const part = (args) => ({
    timestamp: 12,
    message: { type: "ToolCallPart", payload: { arguments_part: args } },
  });
  const result = (id, failed = false) => ({
    timestamp: 13,
    message: {
      type: "ToolResult",
      payload: { tool_call_id: id, return_value: { is_error: failed } },
    },
  });
  fixture(t, "kimi", "wire.jsonl", [
    call("unrelated", '{"path":"README.md"}'),
    call("loaded", ""),
    result("unrelated"),
    part(pathArgs.slice(0, 8)),
    part(pathArgs.slice(8)),
    result("loaded"),
    call("failed", pathArgs),
    result("failed", true),
    call("unfinished", pathArgs),
    call("candidate1", ""),
    call("candidate2", ""),
    part(pathArgs),
    result("candidate1"),
    part(pathArgs),
    result("candidate2"),
  ]);
  const report = await collect("kimi", true);
  assert.deepEqual(
    report.events.map((e) => [e.id, e.name, e.time]),
    [["loaded", "example", 11000]],
  );
});

test("Kimi counts successful built-in skill reads outside background summaries", async (t) => {
  const args = {
    file_path:
      "~/Library/Application Support/kimi-desktop/daimon-share/daimon/skills/demo/SKILL.md",
  };
  const call = (id) => ({
    type: "tool.call",
    toolCallId: id,
    turnId: 1,
    name: "Read",
    args,
  });
  const result = (id, isError) => ({
    type: "tool.result",
    toolCallId: id,
    result: { isError },
  });
  const rows = [
    call("ok"),
    result("ok", false),
    call("bad"),
    result("bad", true),
    call("unfinished"),
  ].map((event, time) => ({ type: "context.append_loop_event", time, event }));
  const dir = fixture(t, "kimi", "wire.jsonl", rows);
  const before = process.env.AIUSAGE_KIMI_DIR;
  process.env.AIUSAGE_KIMI_DIR = dir;
  t.after(() => {
    if (before === undefined) delete process.env.AIUSAGE_KIMI_DIR;
    else process.env.AIUSAGE_KIMI_DIR = before;
  });
  assert.deepEqual(
    (await collect("kimi", true)).events.map((e) => e.id),
    ["ok"],
  );
  fs.writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({ custom: { sessionKind: "skill-summary" } }),
  );
  assert.deepEqual((await collect("kimi", true)).events, []);
});


test("standalone session reports use IDs in place of transcript or projection titles", (t) => {
  const timestamp = "2026-11-12T10:00:00Z";
  const now = Date.parse(timestamp);
  const privateText = "private-text-fixture";
  const pi = fixture(t, "pi", "session.jsonl", [
    { type: "session", id: "pi-id", cwd: "/project/pi" },
    { type: "message", message: { role: "user", content: privateText } },
    { type: "message", timestamp, message: { role: "assistant", model: "fixture",
      usage: { input: 2, output: 3, totalTokens: 5, cost: { total: 0.01 } } } },
  ]);
  const dsh = fixture(t, "dsh", "session.v4.jsonl.zstd", [
    { type: "session", id: "dsh-id", cwd: "/project/dsh" },
    { type: "user/message", time: now, data: { content: privateText } },
    { type: "session/title", data: { title: privateText } },
    { type: "assistant/message", seq: 3, time: now, data: { usage: { inputTokens: 2, outputTokens: 3 },
      message: { source: { model: "fixture" } } } },
  ], true);
  const projection = path.join(dsh, "projection");
  fs.mkdirSync(projection);
  fs.writeFileSync(path.join(projection, "stored-id.json"), JSON.stringify({ record: {
    identity: { createdAt: now, cwd: "/project/stored" },
    rows: { title: { val: privateText }, tokenUsage: { val: { totals: { uncachedInputTokens: 2 } } } },
  } }));
  const { execFileSync } = require("node:child_process");
  for (const [source, dir, expected] of [
    ["pi", pi, [["pi-id", "pi", 5]]],
    ["dsh", dsh, [["dsh-id", "dsh", 5], ["stored-id", "stored", 2]]],
  ]) {
    const bytes = execFileSync(process.execPath, [path.join(__dirname, "../lib", source + "-usage.js"),
      "session", "--dir", dir], { encoding: "utf8", env: { ...process.env,
      AIUSAGE_DSH_PROJCACHE: projection, AIUSAGE_PRICING_CACHE: path.join(pi, "prices.json") } });
    assert.ok(!bytes.includes(privateText));
    assert.deepEqual(JSON.parse(bytes).map(({ title, directory, totalTokens }) =>
      [title, directory, totalTokens]), expected);
  }
});
