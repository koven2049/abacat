"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");
const { readFile, readJsonSources } = require("../lib/ledger-json.js");
const { getProvider, readProvider } = require("../providers");

test("oversized Kimi lines are skipped without shifting later positions or copied-prefix IDs", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-jsonl-limit-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "wire.jsonl");
  const limit = 32 * 1024 * 1024;
  const first = '{"type":"turn.begin"}';
  const usage = '{"type":"usage.record","time":1800000000000,"model":"kimi","usage":{"inputOther":5}}';
  const long = Buffer.alloc(limit + 5, 97);
  // Force a UTF-8 code point to cross a filesystem stream chunk boundary.
  long.write("中文", 65536 - Buffer.byteLength(first + "\r\n") - 1);
  fs.writeFileSync(file, first + "\r\n");
  fs.appendFileSync(file, long);
  fs.appendFileSync(file, "\r\n" + usage + "\n");
  const issues = [], rows = [];
  let checkpoint;
  for await (const row of readFile({ file, origin: file }, {
    provider: getProvider("kimi"),
    completed: (_origin, _signature, cursor) => { checkpoint = cursor; },
    issue: ({ code, count }) => issues.push([code, count]),
  })) rows.push(row);
  const prefix = (previous, line) => createHash("sha256").update(previous + "\n").update(line).digest("hex");
  const expectedId = prefix(prefix(prefix("", first), long), usage);
  assert.deepEqual(rows.map((row) => [row.position, row.eventId, row.usage.input]), [[3, expectedId, 5]]);
  assert.deepEqual(issues, [["line-too-large", 1]]);
  assert.equal(checkpoint.lineTooLarge, 1);
  assert.equal(checkpoint.offset, fs.statSync(file).size);
});

test("DSH keeps valid frame and line positions before a frame that exceeds the decode limit", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-dsh-limit-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "s.jsonl.zstd");
  const frame = (value) => zlib.zstdCompressSync(value);
  const limit = 32 * 1024 * 1024;
  const skippable = Buffer.alloc(8);
  skippable.writeUInt32LE(0x184d2a50, 0);
  skippable.writeUInt32LE(128 * 1024, 4);
  fs.writeFileSync(file, Buffer.concat([
    frame('{"id":1}\n'), skippable, Buffer.alloc(128 * 1024),
    frame(Buffer.alloc(limit / 2, 97)), frame(Buffer.alloc(limit / 2 + 1, 98)), frame('\n{"id":2}\n'),
    frame(Buffer.alloc(limit + 1, 99)), frame('{"id":3}\n'),
  ]));
  const issues = [];
  const rows = [...getProvider("dsh").readEvents(file, (code) => issues.push(code))];
  assert.deepEqual(rows, [{ event: { id: 1 }, position: 1 }, { event: { id: 2 }, position: 3 }]);
  assert.deepEqual(issues, ["line-too-large", "frame-too-large"]);
});

test("Pi keeps line positions and resumes scanning after an oversized log record", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-pi-limit-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "s.jsonl");
  fs.writeFileSync(file, '{"type":"session","id":"sample"}\r\n');
  fs.appendFileSync(file, Buffer.alloc(32 * 1024 * 1024 + 1, 97));
  fs.appendFileSync(file, "\r" + JSON.stringify({
    type: "message", id: "usage", timestamp: "2026-01-01T00:00:00Z",
    message: { role: "assistant", model: "example", usage: { input: 1 } },
  }));
  const issues = [], rows = [];
  let checkpoint;
  const provider = { ...getProvider("pi"), async *discover() { yield { file, origin: file }; } };
  for await (const row of readProvider(provider, {
    completed: (_origin, _signature, cursor) => { checkpoint = cursor; },
    issue: ({ code, count }) => issues.push([code, count]),
  })) rows.push(row);
  assert.deepEqual(rows.map((row) => [row.position, row.session, row.eventId, row.usage.input]), [[3, "sample", "usage", 1]]);
  assert.deepEqual(issues, [["line-too-large", 1]]);
  assert.deepEqual(checkpoint, { lineTooLarge: 1 });
});

test("archive billing evidence across clients and preserve replay identities", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-evidence-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const name of [
    "HOME",
    "USERPROFILE",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "AIUSAGE_KIMI_DIR",
    "AIUSAGE_QODER_DIR",
    "AIUSAGE_WORKBUDDY_DIR",
    "XDG_CONFIG_HOME",
  ]) {
    const old = process.env[name];
    t.after(() => {
      if (old == null) delete process.env[name];
      else process.env[name] = old;
    });
    delete process.env[name];
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const time = 1800000000000;
  const secretBody = "test-only-private-conversation";
  const write = (file, events) => {
    const filename = path.join(home, file);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, events.map((e) => JSON.stringify(e)).join("\n"));
  };

  write(".claude/projects/a/s.jsonl", [
    {
      type: "assistant",
      sessionId: "s",
      uuid: "row",
      timestamp: new Date(time).toISOString(),
      costUSD: 0.07,
      message: {
        id: "msg_1",
        model: "opus",
        content: secretBody,
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_creation_input_tokens: 3,
          cache_creation: { ephemeral_1h_input_tokens: 3 },
        },
      },
    },
  ]);
  const counts = {
    input_tokens: 20,
    output_tokens: 2,
    cache_write_input_tokens: 5,
    cached_input_tokens: 10,
  };
  const codex = [
    { type: "session_meta", payload: { id: "c" } },
    { type: "turn_context", payload: { model: "earlier-model" } },
    {
      timestamp: time,
      type: "event_msg",
      payload: {
        type: "token_count",
        metadata: { model: "sol" },
        info: {
          last_token_usage: counts,
          total_token_usage: counts,
        },
      },
    },
    {
      timestamp: time,
      type: "event_msg",
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: 9 } } },
    },
  ];
  write(".codex/archived_sessions/archived.jsonl", codex);
  write(".codex/sessions/current.jsonl", codex);

  write(".workbuddy/projects/sample/w.jsonl", [
    {
      id: "w",
      timestamp: time,
      type: "function_call",
      arguments: secretBody,
      message: { usage: { input_tokens: 400, output_tokens: 5, cache_read_input_tokens: 200 } },
      providerData: {
        model: "glm",
        messageId: "wb-msg",
        rawUsage: { credit: 0.8 },
        reasoning: secretBody,
      },
    },
  ]);
  write(".qoder-cn/projects/q/q.jsonl", [
    {
      timestamp: time,
      type: "assistant",
      message: {
        model: "q",
        content: secretBody,
        usage: { credits: 2.75, billable: true, request_id: "rq" },
      },
    },
  ]);
  const history = [
    { type: "turn.begin", text: secretBody },
    {
      type: "usage.record",
      time,
      model: "kimi",
      usage: { inputOther: 10, output: 4, inputCacheRead: 2, inputCacheCreation: 1 },
    },
  ];
  write(".kimi-code/sessions/session_a/agents/main/wire.jsonl", history);
  write(".kimi-code/sessions/session_b/agents/main/wire.jsonl", [
    ...history,
    { ...history[1], time: time + 1 },
  ]);
  write(".kimi/sessions/legacy/wire.jsonl", [
    {
      timestamp: time / 1000,
      message: { type: "StatusUpdate", payload: { token_usage: { input_other: 8, output: 2 } } },
    },
  ]);

  const rows = [],
    signatures = new Map();
  for await (const row of readJsonSources({
    unchanged(origin, signature) {
      signatures.set(origin, signature);
      return false;
    },
  }))
    rows.push(row);
  assert.equal(rows.length, 11);
  assert.equal(JSON.stringify(rows).includes(secretBody), false);
  assert.equal(rows.find((r) => r.source === "workbuddy").usage.credits, 0.8);
  assert.equal(rows.find((r) => r.source === "qoder").usage.provider, "qoder-cn");
  assert.equal(rows.find((r) => r.source === "claude").usage.cacheWrite1h, 3);
  const codexRows = rows.filter((r) => r.source === "codex");
  assert.deepEqual([...new Set(codexRows.map((r) => r.model))], ["sol"]);
  const [archived, live] = codexRows.filter((r) => r.usage.cumulative);
  assert.equal(live.eventId, archived.eventId);
  assert.equal(live.usage.cumulative.cacheWrite, 5);
  const kimi = rows.filter((r) => r.source === "kimi");
  assert.equal(new Set(kimi.map((r) => r.eventId)).size, 3);
  assert.equal(kimi.find((r) => r.usage.format === "legacy").time, time);
  assert.equal(kimi.find((r) => r.usage.format === "legacy").model, "unknown");
  const skipped = [];
  for await (const row of readJsonSources({ unchanged: (o, s) => signatures.get(o) === s }))
    skipped.push(row);
  assert.deepEqual(skipped, []);
});

test("qoder resolves runtime-config models and tags token-plan evidence", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-qoder-ledger-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const saved = {};
  for (const name of ["HOME", "USERPROFILE", "AIUSAGE_QODER_DIR"]) {
    saved[name] = process.env[name];
    t.after(() => {
      if (saved[name] == null) delete process.env[name];
      else process.env[name] = saved[name];
    });
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.AIUSAGE_QODER_DIR;

  const uuid = "29cb55a5-1b44-4859-9ea4-9e0ded32f1bb";
  const t0 = Date.parse("2026-11-20T02:00:00.000Z");
  const rc = (model, off) => ({ type: "runtime-config", model, timestamp: t0 + off });
  const anchor = (model, rid, off) => ({
    type: "assistant",
    timestamp: new Date(t0 + off).toISOString(),
    sessionId: "s",
    requestTokenAnchor: { requestId: rid },
    message: { model, content: [{ type: "thinking", thinking: "x" }] },
  });
  const usage = (model, rid, off, credits) => ({
    type: "assistant",
    timestamp: new Date(t0 + off).toISOString(),
    sessionId: "s",
    requestTokenAnchor: { requestId: rid },
    message: {
      model,
      content: [{ type: "text", text: "x" }],
      usage: { input_tokens: 0, output_tokens: 0, credits, billable: true, request_id: rid },
    },
  });
  const file = path.join(home, ".qoder-cn/projects/q/task.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      rc("qmodel_latest", 0),
      anchor("auto", "r1", 1000),
      anchor("auto", "r1", 2000),
      rc(uuid, 3000),
      anchor("auto", "r2", 4000),
      anchor(uuid, "r3", 5000),
      rc("qmodel_latest", 6000),
      anchor("auto", "r4", 6500),
      usage("qmodel_latest", "r4", 7000, 2.5),
    ]
      .map((e) => JSON.stringify(e))
      .join("\n"),
  );

  const rows = [];
  for await (const row of readJsonSources({ only: ["qoder"] })) rows.push(row);
  assert.equal(rows.length, 4); // r1 订阅降级 + r2/r3 Token Plan + r4 订阅 usage
  assert.deepEqual([...new Set(rows.map((r) => r.model))].sort(), [uuid, "qmodel_latest"].sort());
  const sub = rows.filter((r) => r.usage.plan === "subscription");
  const tp = rows.filter((r) => r.usage.plan === "token-plan");
  assert.equal(sub.length, 2);
  assert.equal(tp.length, 2);
  assert.ok(tp.every((r) => r.model === uuid && r.usage.degraded === true));
  assert.equal(sub.find((r) => r.usage.credits === 2.5).model, "qmodel_latest");
  assert.equal(sub.find((r) => r.usage.degraded === true).model, "qmodel_latest");
});
