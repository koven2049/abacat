"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { scan } = require("../lib/skills-clients");

async function readFixture(t, source, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-skill-client-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(require("node:os"), "homedir", () => dir);
  const logs = path.join(
    dir,
    source === "workbuddy" ? ".workbuddy" : ".qoder-cn",
    "projects",
  );
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(
    path.join(logs, "task.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n"),
  );
  const events = [];
  let parsed = false;
  await scan(source, {
    parsed() {
      parsed = true;
    },
    gap(message) {
      assert.fail(message);
    },
    event(e) {
      events.push(e);
    },
  });
  assert.ok(parsed);
  return events;
}

test("WorkBuddy counts call arguments and tagged preloads, skipping results and ordinary messages", async (t) => {
  const call = {
    type: "function_call",
    callId: "call",
    timestamp: 42000,
    name: "Skill",
    arguments: '{"command":"demo"}',
  };
  const preload = {
    id: "meta",
    type: "message",
    role: "user",
    timestamp: 43000,
    providerData: { isMeta: true, skipRun: true },
    content: [
      {
        type: "input_text",
        text: '<skill-preloaded name="guide">\nBase directory for this skill: /skills/guide\nbody\n</skill-preloaded>',
      },
    ],
  };
  const events = await readFixture(t, "workbuddy", [
    call,
    { ...call, type: "function_call_result" },
    preload,
    { ...preload, providerData: {} },
  ]);
  assert.deepEqual(
    events.map((e) => [e.id, e.name]),
    [
      ["call", "demo"],
      ["meta:0", "guide"],
    ],
  );
});

test("WorkBuddy skips a view in place of its deleted-session index", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-workbuddy-index-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const root = path.join(dir, ".workbuddy");
  fs.mkdirSync(path.join(root, "projects"), { recursive: true });
  const db = new DatabaseSync(path.join(root, "workbuddy.db"));
  try {
    db.exec(`CREATE TABLE fixture(id, created_at, updated_at, deleted_at);
      INSERT INTO fixture VALUES ('fixture', 1, 2, 3);
      CREATE VIEW sessions AS SELECT * FROM fixture;`);
  } finally {
    db.close();
  }
  const gaps = [];
  await scan("workbuddy", {
    gap: (message) => gaps.push(message),
    gapDuring: () => assert.fail("A view must not supply a deleted session"),
  });
  assert.ok(gaps.includes("无法核对 WorkBuddy 已删除会话索引"));
});

test("Qoder correlates a manual trigger by prompt ID and ignores automatic context restoration", async (t) => {
  const timestamp = "2026-01-01T00:00:00Z";
  const user = (content, extra = {}) => ({
    type: "user",
    timestamp,
    promptId: "prompt",
    message: { role: "user", content },
    ...extra,
  });
  const body = user("Base directory for this skill: /skills/manual\nbody", {
    isMeta: true,
  });
  const events = await readFixture(t, "qoder", [
    body,
    user(
      "<command-message>manual</command-message>\n<command-name>/manual</command-name>",
    ),
    user("$demo", { origin: { kind: "human" } }),
    {
      type: "assistant",
      timestamp,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            name: "Skill",
            id: "tool-1",
            input: { skill: "pkg:guide" },
          },
          { type: "tool_use", name: "Skill", id: "tool-2", input: {} },
        ],
      },
    },
    { ...body, promptId: undefined },
    {
      type: "attachment",
      attachment: { type: "invoked_skills", skills: [{ name: "guide" }] },
    },
  ]);
  assert.deepEqual(
    events.map((e) => [e.id, e.name]),
    [
      ["prompt", "manual"],
      ["tool-1", "pkg:guide"],
      ["tool-2", null],
    ],
  );
});
