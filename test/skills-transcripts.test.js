"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { scan } = require("../lib/skills-transcripts");
const { readTool } = require("../lib/skills-read");

async function logs(t, source, files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiusage-skills-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessions = path.join(
    dir,
    source === "claude" ? "projects" : "sessions",
  );
  await fs.mkdir(sessions);
  for (const [file, events] of Object.entries(files)) {
    await fs.writeFile(
      path.join(sessions, file + ".jsonl"),
      events.map((e) => JSON.stringify(e)).join("\n"),
    );
  }
  const key = source === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const old = process.env[key];
  process.env[key] = dir;
  t.after(() => {
    if (old == null) delete process.env[key];
    else process.env[key] = old;
  });
}

async function events(source, includeInferred) {
  const found = [];
  await scan(source, {
    includeInferred,
    readTool,
    parsed() {},
    gap: assert.fail,
    event: (e) => found.push(e),
  });
  return found;
}

test("Codex skips inherited selections across midnight and counts the child's own selection", async (t) => {
  const yesterday = "2026-01-01T23:59:00+08:00",
    today = "2026-01-02T00:01:00+08:00";
  function selected(id, timestamp) {
    return {
      type: "response_item",
      timestamp,
      payload: {
        type: "message",
        id,
        role: "user",
        content: [
          {
            type: "input_text",
            text: "<skill>\n<name>retired-skill</name>\n</skill>",
          },
        ],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ["skills.selected_skill_instructions"],
        },
      },
    };
  }
  const plain = {
    type: "response_item",
    timestamp: today,
    payload: {
      type: "message",
      role: "user",
      id: "amount",
      content: [{ type: "input_text", text: "$762.91 / qoder 136.51 credits" }],
    },
  };
  await logs(t, "codex", {
    "a-child": [
      {
        type: "session_meta",
        payload: { id: "child", subagent_history_start_ordinal: 3 },
      },
      { ...selected("old", today), ordinal: 1 },
      { ...selected("old", today), metadata: { inherited_user_message: true } },
      { ...selected("new", today), ordinal: 3 },
      plain,
    ],
    "z-parent": [selected("old", yesterday)],
  });
  const found = await events("codex", true);
  assert.equal(found.length, 2);
  assert.deepEqual(
    found
      .filter((e) => e.time >= Date.parse("2026-01-02T00:00:00+08:00"))
      .map((e) => e.id),
    ["new:0"],
  );
  assert.ok(found.every((e) => e.name === "retired-skill"));
});

test("Claude keeps distinct calls, ignores expansions and shell variables, and recognizes a manual load", async (t) => {
  const timestamp = "2026-01-02T10:00:00Z";
  const skill = (id) => ({
    type: "tool_use",
    name: "Skill",
    id,
    input: { skill: "claude-api" },
  });
  const manual = {
    type: "user",
    isMeta: true,
    uuid: "load",
    timestamp,
    promptId: "user-turn",
    message: {
      role: "user",
      content: [
        {
          type: "text",
          text: "Base directory for this skill: /old/.claude/skills/example\n",
        },
      ],
    },
  };
  await logs(t, "claude", {
    session: [
      {
        type: "assistant",
        timestamp,
        message: {
          role: "assistant",
          content: [
            skill("a"),
            skill("b"),
            {
              type: "tool_use",
              name: "Bash",
              id: "c",
              input: { command: "cat ~/.claude/skills/$d/SKILL.md" },
            },
          ],
        },
      },
      { ...manual, sourceToolUseID: "a" },
      manual,
    ],
  });
  for (const mode of [false, true]) {
    assert.deepEqual(
      (await events("claude", mode)).map((e) => [e.id, e.name]),
      [
        ["a", "claude-api"],
        ["b", "claude-api"],
        ["load", "example"],
      ],
    );
  }
});
