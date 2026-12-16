"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { scan } = require("../lib/skills-zcode.js");

test("ZCode joins usage and parts, skips fork copies and retains nameless calls", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "aiusage-zcode-skills-"));
  const file = path.join(dir, "db.sqlite");
  const before = process.env.AIUSAGE_ZCODE_DB;
  process.env.AIUSAGE_ZCODE_DB = file;
  t.after(() => {
    if (before === undefined) delete process.env.AIUSAGE_ZCODE_DB;
    else process.env.AIUSAGE_ZCODE_DB = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const gaps = [];
  await scan("zcode", { parsed: assert.fail, gap: (note) => gaps.push(note) });
  assert.deepEqual(gaps, ["未找到本地 ZCode 数据库"]);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE tool_usage (session_id, tool_call_id, started_at, turn_id, status, tool_name);
    CREATE TABLE message (id, data);
    CREATE TABLE part (id, message_id, session_id, time_created, data);
    INSERT INTO message VALUES ('m','{"parentID":"prompt"}'),
      ('copy','{"metadata":{"forkOrigin":{"sessionId":"original"}}}');
    INSERT INTO tool_usage VALUES
      ('session','both',10,'turn','completed','Skill'),
      ('session','both',11,'turn','running','Skill'),
      ('session','no-part',20,'turn','completed','Skill'),
      ('session','failed',30,'turn','error','Skill');
  `);
  const insert = db.prepare(
    "INSERT INTO part VALUES (?, ?, 'session', 100, ?)",
  );
  for (const [id, message] of [
    ["both", "m"],
    ["old", "m"],
    ["failed", "m"],
    ["copied", "copy"],
  ]) {
    insert.run(
      id,
      message,
      JSON.stringify({
        type: "tool",
        callID: id,
        tool: "Skill",
        state: { status: "completed", input: { skill: "retired-skill" } },
      }),
    );
  }
  insert.run(
    "edit",
    "m",
    JSON.stringify({
      type: "tool",
      callID: "edit",
      tool: "Edit",
      state: {
        status: "completed",
        input: { file_path: "~/.agents/skills/sample/SKILL.md" },
      },
    }),
  );
  db.close();
  const events = [];
  const edits = [];
  await scan("zcode", {
    includeInferred: true,
    parsed() {},
    gap: (note) => gaps.push(note),
    edit: (e) => edits.push(e),
    event: (e) => events.push([e.name, e.time]),
  });
  assert.ok(gaps.includes("部分继承记录无法确认原始调用或时间"));
  assert.deepEqual(edits, [
    { name: "sample", session: "session", turn: "prompt" },
  ]);
  assert.deepEqual(events, [
    ["retired-skill", 10],
    ["retired-skill", 100],
    [null, 20],
  ]);
});

test("ZCode recovers the same positions and original times through fork chains", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "aiusage-fork-"));
  const file = path.join(dir, "test.sqlite");
  const before = process.env.AIUSAGE_ZCODE_DB;
  process.env.AIUSAGE_ZCODE_DB = file;
  let db;
  t.after(() => {
    if (before === undefined) delete process.env.AIUSAGE_ZCODE_DB;
    else process.env.AIUSAGE_ZCODE_DB = before;
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE message (id PRIMARY KEY, session_id, data);
    CREATE TABLE part (id PRIMARY KEY, message_id, session_id, sequence, time_created, data);
    CREATE TABLE tool_usage (session_id, tool_call_id, started_at, turn_id, status, tool_name);
  `);
  const message = db.prepare("INSERT INTO message VALUES(?,?,?)");
  const part = db.prepare("INSERT INTO part VALUES(?,?,?,?,?,?)");
  for (const [session, parent] of [
    ["root", null],
    ["child", "root"],
    ["grand", "child"],
  ]) {
    for (const suffix of ["prompt", "response"]) {
      const metadata = parent
        ? { forkOrigin: { sessionId: parent, messageId: parent + suffix } }
        : {};
      message.run(
        session + suffix,
        session,
        JSON.stringify({ metadata, parentID: session + "prompt" }),
      );
    }
    for (const [seq, tool, input] of [
      [1, "Skill", { skill: "sample" }],
      [2, "Skill", { skill: "sample" }],
      [3, "Read", { file_path: "~/.agents/skills/another/SKILL.md" }],
    ]) {
      part.run(
        session + seq,
        session + "response",
        session,
        seq,
        9999,
        JSON.stringify({
          type: "tool",
          callID: session + seq,
          tool,
          state: { status: "completed", input, time: { start: 10 } },
        }),
      );
    }
  }
  const snapshot = async () => {
    const events = new Map(),
      gaps = new Set();
    await scan("zcode", {
      includeInferred: true,
      parsed() {},
      gap: (s) => gaps.add(s),
      readTool: require("../lib/skills-read").readTool,
      event: (e) => events.set(e.id, e),
    });
    return { events, gaps };
  };
  const originals = await snapshot();
  assert.equal(originals.events.size, 3);
  assert.equal(originals.gaps.size, 0);
  for (const [id, e] of originals.events) {
    assert.equal(e.turn, "rootprompt");
    assert.equal(e.time, 10);
    assert.equal(e.alias, JSON.stringify(["root", "root" + JSON.parse(id)[2]]));
  }
  db.exec(
    "DELETE FROM part WHERE session_id='root'; DELETE FROM message WHERE session_id='root'",
  );
  const recovered = await snapshot();
  assert.deepEqual([...recovered.events.keys()], [...originals.events.keys()]);
  assert.equal(recovered.gaps.size, 0);
  for (const e of recovered.events.values()) {
    assert.equal(e.session, "root");
    assert.equal(e.turn, "rootprompt");
    assert.equal(e.time, 10);
    assert.equal(e.alias, null);
  }
  // The surviving nameless usage cannot be linked to either rewritten copy
  // without its original call ID. Keep the certain count and report the gap.
  db.exec(
    "INSERT INTO tool_usage VALUES('root','orphan',9,'t','completed','Skill')",
  );
  const mixed = await snapshot();
  assert.equal(mixed.events.size, 2);
  assert.ok(mixed.gaps.size);
  assert.equal(
    [...mixed.events.values()].filter((e) => e.name === null).length,
    1,
  );
});
