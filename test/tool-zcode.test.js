"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { parseZcodeTools } = require("../lib/tool-history.js");

const at = Date.UTC(2026, 11, 1, 12);

function fixture(t, schema, populate) {
  const dir = mkdtempSync(path.join(tmpdir(), "abacat-zcode-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "fixture.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(schema);
    populate?.(db);
  } finally {
    db.close();
  }
  return file;
}

function tool(callID, name, state) {
  return JSON.stringify({ type: "tool", tool: name, callID, state });
}

test("ZCode pairs usage and parts, measures text and images, and excludes unfinished calls", (t) => {
  const file = fixture(t, `
    CREATE TABLE tool_usage (session_id, tool_call_id, tool_name, status, started_at, exit_code, output_bytes);
    CREATE TABLE part (id, session_id, message_id, time_created, data);
  `, (db) => {
    const use = db.prepare("INSERT INTO tool_usage VALUES ('current', ?, ?, ?, ?, ?, ?)");
    const part = db.prepare("INSERT INTO part VALUES (?, 'current', 'm', ?, ?)");
    use.run("mcp", "mcp__reader__fetch", "running", at, null, 0);
    use.run("mcp", "mcp__reader__fetch", "completed", at, null, 9001);
    use.run("shell-error", "Bash", "completed", at + 1, 3, 37);
    use.run("shell-ok", "Bash", "completed", at + 2, 0, 13);
    use.run("skill", "Skill", "completed", at + 3, null, 0);
    use.run("waiting", "Edit", "running", at + 4, null, 200);
    use.run("unsafe", "/probe/private-arguments", "completed", at + 5, null, 1024);
    use.run("bad-time", "Write", "completed", null, null, 100);
    const output = "私有返回 privacy-sentinel";
    const attachments = [
      { type: "file", mime: "image/png", url: "data:image/png;base64,privacy-sentinel" },
      { type: "file", mime: "text/plain", url: "https://example.invalid/privacy-sentinel" },
      "privacy-sentinel",
    ];
    const mcp = tool("mcp", "mcp__reader__fetch", {
      status: "completed", output, attachments, input: { query: "privacy-sentinel" },
    });
    part.run("mp", at, mcp);
    part.run("duplicate-part", at, mcp);
    part.run("skill", at + 3, tool("skill", "Skill", { status: "completed", input: { skill: "review" } }));
    part.run("waiting", at + 4, tool("waiting", "Edit", { status: "pending" }));
    part.run("broken-json", at + 5, "malformed privacy-sentinel");
    part.run("old-skill", at + 6, tool("old-skill", "skill", {
      status: "completed", input: { name: "https://example.invalid/privacy-sentinel" },
    }));
    part.run("old-read", at + 7, tool("old-read", "Read", { status: "completed", output: "可读" }));
  });

  const [session] = parseZcodeTools(file);
  assert.equal(session.session, "current");
  assert.equal(session.requests, 0);
  assert.equal(session.turn1Input, null);
  const buckets = new Map(session.buckets.map((bucket) => [bucket.name, bucket]));
  assert.deepEqual([...buckets.keys()], ["reader/fetch", "Bash", "review", "unknown", "Read"]);
  const mcp = buckets.get("reader/fetch");
  assert.equal(mcp.kind, "mcp");
  assert.equal(mcp.server, "reader");
  assert.equal(mcp.calls, 1);
  assert.equal(mcp.resultBytes, Buffer.byteLength("私有返回 privacy-sentinel"));
  assert.equal(mcp.imageCount, 1);
  const shell = buckets.get("Bash");
  assert.equal(shell.calls, 2);
  assert.equal(shell.errors, 1);
  assert.equal(shell.retryCalls, 0);
  assert.equal(shell.resultBytes, 50);
  assert.equal(buckets.get("review").kind, "skill");
  assert.equal(buckets.get("Read").resultBytes, 6);
  assert.ok(session.buckets.every((bucket) => bucket.assocRequests === 0 && bucket.assocInput === 0));
  assert.doesNotMatch(JSON.stringify(session), /privacy-sentinel|private-arguments/);
});

test("ZCode supports usage-only databases with unavailable byte counts", (t) => {
  const file = fixture(t, `
    CREATE TABLE tool_usage (session_id, tool_call_id, tool_name, status, started_at);
    CREATE VIEW part AS SELECT 1 AS id;
  `, (db) => {
    const use = db.prepare("INSERT INTO tool_usage VALUES ('legacy', ?, ?, ?, ?)");
    use.run("skill", "Skill", "completed", at);
    use.run("edit", "Edit", "error", at + 1);
    use.run("running", "Read", "running", at + 2);
    use.run(null, "Grep", "completed", at + 3);
  });
  const [session] = parseZcodeTools(file);
  assert.deepEqual(session.buckets.map(({ name, calls, errors, resultBytes }) =>
    [name, calls, errors, resultBytes]), [["unknown", 1, 0, 0], ["Edit", 1, 1, 0]]);
  assert.ok(session.buckets.every(({ sizesJson }) => JSON.parse(sizesJson).s.length === 0));
});

test("ZCode supports parts-only databases without message links or sequence", (t) => {
  const file = fixture(t, `
    CREATE TABLE part (id, session_id, time_created, data);
  `, (db) => {
    const part = db.prepare("INSERT INTO part VALUES (?, 'old', ?, ?)");
    part.run("a", at, tool(null, "Bash", { status: "completed", output: "hello" }));
    part.run("b", at + 1, tool(null, "Read", { status: "failed" }));
    part.run("c", at + 2, tool(null, "Edit", { status: "running", output: "still going" }));
  });
  const [session] = parseZcodeTools(file);
  assert.deepEqual(session.buckets.map(({ name, calls, errors, resultBytes }) =>
    [name, calls, errors, resultBytes]), [["Bash", 1, 0, 5], ["Read", 1, 1, 0]]);
});

test("ZCode deduplicates fork chains and only recovers positions with original evidence", (t) => {
  const file = fixture(t, `
    CREATE TABLE message (id PRIMARY KEY, session_id, data);
    CREATE TABLE part (id PRIMARY KEY, message_id, session_id, sequence, time_created, data);
    CREATE TABLE tool_usage (session_id, tool_call_id, tool_name, status, started_at);
  `, (db) => {
    const message = db.prepare("INSERT INTO message VALUES(?,?,?)");
    const part = db.prepare("INSERT INTO part VALUES(?,?,?,?,?,?)");
    const use = db.prepare("INSERT INTO tool_usage VALUES (?,?,?,'completed',?)");
    message.run("original", "root", "{}");
    for (const [session, fromSession, fromMessage] of [
      ["child", "root", "original"],
      ["grandchild", "child", "child-message"],
    ]) {
      const id = `${session}-message`;
      message.run(id, session, JSON.stringify({
        metadata: { forkOrigin: { sessionId: fromSession, messageId: fromMessage } },
      }));
      for (const [sequence, name] of [[1, "Read"], [2, "Grep"], [3, "Grep"], [4, "Write"], [null, "Edit"]]) {
        const call = `${session}-${sequence}`;
        part.run(call, id, session, sequence, at + 10_000,
          tool(call, name, { status: "completed", time: { start: at + (sequence || 5) }, output: "copy" }));
        use.run(session, call, name, at + 10_000);
      }
    }
    part.run("kept", "original", "root", 1, at,
      tool("kept", "Read", { status: "completed", output: "original" }));
    use.run("root", "old-id", "Write", at + 4);
  });
  const sessions = parseZcodeTools(file);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].session, "root");
  assert.equal(sessions[0].firstAt, at);
  assert.equal(sessions[0].lastAt, at + 4);
  assert.deepEqual(sessions[0].buckets.map(({ name, calls, resultBytes }) =>
    [name, calls, resultBytes]), [["Read", 1, 8], ["Grep", 2, 8], ["Write", 1, 0]]);
});

test("ZCode marks coverage for an explicit zero and for readable unfinished calls", (t) => {
  const file = fixture(t, `
    CREATE TABLE model_usage (session_id, assistant_message_id, started_at, tool_call_count);
    CREATE TABLE message (id, session_id, data);
    CREATE TABLE part (id, message_id, session_id, time_created, data);
    CREATE TABLE tool_usage (session_id, tool_call_id, tool_name, status, started_at);
  `, (db) => {
    const model = db.prepare("INSERT INTO model_usage VALUES (?, ?, ?, ?)");
    const message = db.prepare("INSERT INTO message VALUES (?, ?, ?)");
    const part = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)");
    for (const [session, toolCount] of [
      ["zero", 0], ["running", 2], ["erased", 0], ["fork", 0], ["partial", 0], ["malformed", 0],
    ]) {
      const id = `msg-${session}`;
      model.run(session, id, at, toolCount);
      if (session !== "erased") {
        message.run(id, session, session === "fork"
          ? '{"role":"assistant","metadata":{"forkOrigin":{"sessionId":"zero","messageId":"msg-zero"}}}'
          : '{"role":"assistant"}');
      }
      if (session === "running") {
        for (const status of ["running", "pending"]) {
          part.run(status, id, session, at, tool(status, "Read", { status }));
        }
      } else {
        part.run(session, id, session, at, session === "malformed" ? '{"type":' : '{"type":"text"}');
      }
    }
    model.run("zero", "zero-later", at + 10, 0);
    message.run("zero-later", "zero", '{"role":"assistant"}');
    part.run("second", "zero-later", "zero", at + 10, '{"type":"text"}');
    model.run("partial", "lost-tools", at + 11, 1);
    message.run("lost-tools", "partial", '{"role":"assistant"}');
    part.run("only-text", "lost-tools", "partial", at + 11, '{"type":"text"}');
    db.prepare("INSERT INTO tool_usage VALUES ('running', 'running', 'Read', 'running', ?)").run(at);
    db.prepare("INSERT INTO tool_usage VALUES ('tool-only', 'known', 'Bash', 'completed', ?)").run(at + 100);
  });

  const initial = new Map(parseZcodeTools(file).map((session) => [session.session, session]));
  assert.deepEqual([...initial.keys()].sort(), ["running", "tool-only", "zero"]);
  for (const name of ["zero", "running"]) {
    assert.deepEqual(initial.get(name).buckets, []);
    assert.equal(initial.get(name).firstAt, at);
    assert.equal(initial.get(name).requests, 0);
  }
  assert.equal(initial.get("zero").lastAt, at + 10);
  assert.equal(initial.get("tool-only").buckets[0].calls, 1);
  assert.equal(initial.get("tool-only").firstAt, at + 100);

  const editable = new DatabaseSync(file);
  try {
    editable.exec("DELETE FROM message WHERE session_id='zero'");
  } finally {
    editable.close();
  }
  assert.deepEqual(parseZcodeTools(file).map(({ session }) => session).sort(), ["running", "tool-only"]);
});

test("ZCode keeps tool activity when older or unsupported schemas cannot prove an empty session", (t) => {
  const file = fixture(t, `
    CREATE TABLE model_usage (session_id, started_at, tool_call_count);
    CREATE TABLE saved (id, session_id, data);
    CREATE VIEW message AS SELECT * FROM saved;
    CREATE TABLE part (id, message_id, session_id, time_created, data);
  `, (db) => {
    db.prepare("INSERT INTO model_usage VALUES ('zero', ?, 0)").run(at);
    db.prepare("INSERT INTO saved VALUES ('m', 'zero', ?)").run('{"role":"assistant"}');
    const part = db.prepare("INSERT INTO part VALUES (?, 'm', ?, ?, ?)");
    part.run("only-text", "zero", at, '{"type":"text"}');
    part.run("observed", "tool-only", at, tool("observed", "Read", { status: "completed" }));
  });
  const [result] = parseZcodeTools(file);
  assert.equal(result.session, "tool-only");
  assert.equal(result.buckets[0].calls, 1);
  assert.equal(parseZcodeTools(file).length, 1);
});

test("ZCode rejects unsupported databases instead of treating them as an empty snapshot", (t) => {
  const file = fixture(t, "CREATE VIEW tool_usage AS SELECT 1 AS session_id");
  assert.throws(() => parseZcodeTools(file), { code: "ERR_AIUSAGE_SCHEMA" });
});
