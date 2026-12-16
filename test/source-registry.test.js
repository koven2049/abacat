"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const zlib = require("node:zlib");
const { createSourceChecks } = require("../dashboard/source-checks.js");
const { configuredProviders, saveSource } = require("../lib/source-config.js");
const { getProvider, providers, readProvider } = require("../providers");
const { buildProvider, defaultPaths, probe } = require("../lib/source-registry.js");

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-sources-"));
  t.mock.method(os, "homedir", () => home);
  const previous = { ...process.env };
  for (const key of ["AIUSAGE_QODER_DIR", "XDG_CACHE_HOME", "CODEX_HOME", "AIUSAGE_DSH_DIR", "AIUSAGE_DSH_PROJCACHE"])
    process.env[key] = path.join(home, key);
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    fs.rmSync(home, { recursive: true, force: true });
  });
  function write(name, data) {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }
  return { home, write };
}

function configured(format, paths = ["~/logs"], custom = true) {
  return buildProvider({ id: custom ? "custom-" + format + "-1234" : format, name: "Test", format, paths });
}

async function status(provider, code) {
  const result = await probe(provider);
  assert.equal(result.code, code, provider.id);
  assert.equal(result.ok, code === "ok");
  assert.equal(new Date(result.checkedAt).toISOString(), result.checkedAt);
  assert.deepEqual(Object.keys(result).sort(), ["checkedAt", "code", "ok"]);
}

async function checkRows(provider, expected = 1) {
  const rows = [];
  for await (const row of readProvider(provider, { issue: (issue) => assert.equal(issue.source, provider.id) }))
    rows.push(row);
  assert.equal(rows.length, expected, provider.id);
  assert.ok(rows.every(({ source }) => source === provider.id));
}

test("default paths resolve environment settings and retain original discovery", (t) => {
  const { home } = setup(t);
  delete process.env.AIUSAGE_OPENCODE_DB;
  delete process.env.XDG_DATA_HOME;
  const opencode = getProvider("opencode");
  assert.deepEqual(defaultPaths(opencode), ["~/.local/share/opencode/opencode.db"]);
  process.env.XDG_DATA_HOME = path.join(home, "data");
  assert.deepEqual(defaultPaths(opencode), ["~/data/opencode/opencode.db"]);
  process.env.AIUSAGE_OPENCODE_DB = path.join(home, "override.db");
  assert.deepEqual(defaultPaths(opencode), ["~/override.db"]);
  assert.deepEqual(defaultPaths(getProvider("codex")), ["~/CODEX_HOME/sessions", "~/CODEX_HOME/archived_sessions"]);
  assert.deepEqual(defaultPaths(getProvider("dsh")), ["~/AIUSAGE_DSH_DIR", "~/AIUSAGE_DSH_PROJCACHE"]);
  for (const base of providers) {
    const provider = buildProvider({ id: base.id, format: base.id, name: "Renamed", paths: defaultPaths(base) });
    assert.equal(provider.label, "Renamed");
    assert.equal(provider.discover, base.discover);
  }
});

const timestamp = "2026-01-01T00:00:00Z";
const request = { type: "assistant", timestamp, message: { role: "assistant", usage: { input_tokens: 4 } } };

test("source checks persist completed scans without retaining draft or outdated results", async (t) => {
  const { home, write } = setup(t);
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  const dataDir = path.join(home, "dashboard");
  const draft = { name: "Demo", format: "claude", paths: ["~/fixture-private"] };
  const good = saveSource(draft);
  const missing = saveSource({ name: "Missing", format: "claude", paths: ["~/fixture-missing"] });
  const log = write("fixture-private/usage.jsonl", JSON.stringify(request));
  let checks = createSourceChecks(dataDir);
  try {
    assert.equal(checks.lookup(good), null);
    assert.equal((await checks.request("test", { ...draft, id: good.id })).code, "ok");
    assert.equal(checks.lookup(good), null);

    await checks.request("scan", { id: good.id });
    assert.equal(checks.lookup(good).ok, true);
    assert.equal(checks.lookup(missing), null);
    await checks.request("scan", {});
    const saved = [checks.lookup(good), checks.lookup(missing)];
    assert.deepEqual(saved.map(({ ok, code }) => [ok, code]), [[true, "ok"], [false, "missing"]]);

    fs.writeFileSync(log, '{"message":"private-fixture-content"}\n');
    assert.equal((await checks.request("test", { ...draft, id: good.id })).code, "invalid-format");
    assert.deepEqual(checks.lookup(good), saved[0]);
    checks.close();

    const reloaded = execFileSync(process.execPath, ["-e", `
      const { createSourceChecks } = require(process.argv[1]);
      const { configuredProviders } = require(process.argv[2]);
      const checks = createSourceChecks(process.argv[3]);
      try {
        const providers = configuredProviders();
        const results = process.argv.slice(4).map((id) => checks.lookup(providers.find((p) => p.id === id)));
        process.stdout.write(JSON.stringify(results));
      } finally {
        checks.close();
      }
    `, require.resolve("../dashboard/source-checks.js"), require.resolve("../lib/source-config.js"),
    dataDir, good.id, missing.id], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(reloaded), saved);
    const file = path.join(home, ".ai", "aiusage", "source-checks.sqlite3");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(file, "latin1"), /fixture-private|fixture-missing|private-fixture-content/);
    const other = createSourceChecks(path.join(home, "other-dashboard"));
    try { assert.equal(other.lookup(good), null); }
    finally { other.close(); }

    checks = createSourceChecks(dataDir);
    assert.equal(checks.lookup({ ...good, format: "codex" }), null);
    const moved = saveSource({ ...draft, id: good.id, paths: ["~/fixture-moved"] });
    assert.equal(checks.lookup(moved), null);
    const disable = { ...draft, id: good.id, disabled: true };
    await checks.request("config", disable);
    assert.equal(checks.lookup({ ...good, disabled: true }), null);
    assert.equal(checks.lookup(good), null);

    const unfinished = checks.request("config", { ...disable, disabled: false });
    checks.close();
    await unfinished;
    checks = createSourceChecks(dataDir);
    assert.equal(checks.lookup(good), null);
    assert.deepEqual(checks.lookup(missing), saved[1]);
  } finally {
    checks.close();
  }
});

test("custom and overridden JSONL providers read compatible rows and skip bad older logs", async (t) => {
  const { home, write } = setup(t);
  for (const [format, event] of Object.entries({
    claude: request,
    workbuddy: { ...request, providerData: { model: "synthetic" } },
    kimi: { type: "usage.record", time: timestamp, usage: { inputOther: 4 } },
    codex: { timestamp, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 4 } } } },
    qoder: { type: "assistant", timestamp, message: {}, requestTokenAnchor: { requestId: "test" } },
    pi: { type: "message", timestamp, message: { role: "assistant", usage: { input: 4 } } },
  })) {
    const name = format === "kimi" ? "wire.jsonl" : "usage.jsonl";
    write(format + "/old/" + name, "oops\n");
    write(format + "/s/" + name, "not json\n" + JSON.stringify(event) + "\n");
    const paths = ["~/missing", path.join(home, format)];
    const custom = configured(format, paths);
    await status(custom, "ok");
    assert.equal(fs.existsSync(process.env.XDG_CACHE_HOME), false);
    await checkRows(custom);
    await checkRows(configured(format, paths, false));
  }
});

test("probes distinguish missing, empty and mismatched files and refuse links or home escapes", async (t) => {
  const { home, write } = setup(t);
  const provider = configured("claude");
  await status(provider, "missing");
  write("logs/a.jsonl", "");
  await status(provider, "empty");
  write("logs/a.jsonl", '{"message":{"usage":{}}}\n');
  await status(provider, "invalid-format");
  for (const usage of [{ total_tokens: 99 }, { input_tokens: 0, output_tokens: 0 }]) {
    write("logs/a.jsonl", JSON.stringify({ message: { usage } }));
    await status(provider, "invalid-format");
  }
  write("other/logs/a.jsonl", JSON.stringify(request));
  fs.symlinkSync(path.join(home, "other"), path.join(home, "alias"), "junction");
  await status(configured("claude", ["~/alias/logs"]), "invalid-path");
  await checkRows(configured("claude", ["~/alias/logs"]), 0);
  await status(configured("claude", [path.dirname(home)]), "invalid-path");
  await status(configured("claude", ["~/logs/a.jsonl"]), "invalid-path");
  await status(configured("kimi", ["~/other"]), "empty");
  write("logs/a.jsonl", "x".repeat(600000) + "\n" + JSON.stringify(request));
  await status(provider, "ok");
});

test("DSH supports concatenated zstd frames and projection-only sources", async (t) => {
  const { write } = setup(t);
  const event = { type: "assistant/message", time: 42, data: { usage: { inputTokens: 2 } } };
  write("logs/session.jsonl.zstd", Buffer.concat([
    zlib.zstdCompressSync('{"type":"session"}\n'),
    zlib.zstdCompressSync(JSON.stringify(event) + "\n"),
  ]));
  write("cache/session.json", JSON.stringify({ record: { rows: { tokenUsage: { val: { totals: { outputTokens: 3 } } } } } }));
  for (const root of ["~/logs", "~/cache"]) {
    await status(configured("dsh", [root]), "ok");
    await checkRows(configured("dsh", [root]));
  }
});

test("SQLite probes require parseable records and leave dormant WAL databases untouched", async (t) => {
  const { home, write } = setup(t);
  const file = write("db.sqlite", "");
  const provider = configured("zcode", ["~/db.sqlite"]);
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE model_usage(id INTEGER PRIMARY KEY, started_at, model_id, session_id, input_tokens,
      output_tokens, reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens);`);
  await status(provider, "empty");
  db.exec("INSERT INTO model_usage VALUES(1, 123, 'test', 's', 5, 6, 0, 0, 0)");
  await status(provider, "ok");
  db.close();
  const before = fs.readdirSync(home);
  await status(provider, "ok");
  assert.deepEqual(fs.readdirSync(home), before);
  await checkRows(provider);
  write("logs/bad.db", "oops");
  const ag = configured("antigravity");
  await status(ag, "invalid-format");
  const agdb = new DatabaseSync(write("logs/session.db", ""));
  agdb.exec(`CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);
    INSERT INTO gen_metadata VALUES (1, x'0A04220210031001');
    INSERT INTO steps VALUES (1, x'0A020801');`);
  agdb.close();
  await status(ag, "ok");
  await checkRows(ag);
});

test("OpenCode tests one SQLite file without changing it or mistaking a user prompt for usage", async (t) => {
  const { home, write } = setup(t);
  const provider = configured("opencode", ["~/client.db"]);
  const file = write("client.db", "");
  assert.throws(() => saveSource({ name: "Extra", format: "opencode", paths: ["~/a", "~/b"] }),
    { code: "SINGLE_DATABASE" });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE message(id TEXT PRIMARY KEY, session_id, time_created, data)");
    await status(provider, "empty");
    const insert = db.prepare("INSERT INTO message VALUES(?, 'session', 123, ?)");
    insert.run("user", JSON.stringify({ role: "user", tokens: { input: 200 } }));
    insert.run("broken", "invalid");
    await status(provider, "invalid-format");
    insert.run("reply", JSON.stringify({ role: "assistant", modelID: "demo", tokens: { input: 5 } }));
    await status(provider, "ok");
  } finally { db.close(); }
  const before = fs.readdirSync(home);
  await status(provider, "ok");
  assert.deepEqual(fs.readdirSync(home), before);
  await checkRows(provider);
  await checkRows(configured("opencode", ["~/client.db"], false));
  await status(configured("opencode", ["~/absent.db"]), "missing");
  await status(configured("zcode", ["~/client.db"]), "invalid-format");
});

test("source checks and imports skip views and virtual tables with expected names", async (t) => {
  const { write } = setup(t);
  for (const [format, table, columns, values] of [
    ["zcode", "model_usage", "id, started_at, model_id, session_id, input_tokens, output_tokens, " +
      "reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens", [1, 123, "demo", "s", 5, 6, 0, 0, 0]],
    ["opencode", "message", "id, session_id, time_created, data",
      ["reply", "s", 123, JSON.stringify({ role: "assistant", modelID: "demo", tokens: { input: 5 } })]],
    ["antigravity", "gen_metadata", "idx, data", [1, Buffer.from("0A04220210031001", "hex")]],
  ]) {
    for (const type of ["table", "view", "virtual"]) {
      const file = `${format}/${type}/fixture.db`;
      const db = new DatabaseSync(write(file, ""));
      try {
        if (type === "virtual" && !db.prepare("PRAGMA module_list").all().some(({ name }) => name === "fts5"))
          continue;
        const storage = type === "view" ? "fixture" : table;
        if (type === "view") {
          db.exec(`CREATE TABLE fixture(${columns});
            CREATE VIEW ${table} AS SELECT * FROM fixture`);
        } else if (type === "virtual") db.exec(`CREATE VIRTUAL TABLE ${table} USING fts5(${columns})`);
        else db.exec(`CREATE TABLE ${table}(${columns})`);
        db.prepare(`INSERT INTO ${storage} VALUES(${values.map(() => "?").join(",")})`).run(...values);
        if (format === "antigravity") db.exec(`CREATE TABLE steps(idx, metadata);
          INSERT INTO steps VALUES (1, x'0A020801')`);
      } finally {
        db.close();
      }
      const root = format === "antigravity" ? path.posix.dirname(file) : file;
      const provider = configured(format, ["~/" + root]);
      await status(provider, type === "table" ? "ok" : "invalid-format");
      await checkRows(provider, Number(type === "table"));
    }
  }
});

test("existing sensitive paths are disabled in isolation and can be replaced", (t) => {
  const { home, write } = setup(t);
  const custom = { id: "custom-claude-012345abcdef", name: "Private", format: "claude",
    paths: ["~/.Cloudflared/session"] };
  write(".ai/aiusage/sources.json", JSON.stringify({ version: 1, sources: [
    { id: "codex", name: "Codex", format: "codex", paths: ["~/.abacat-service/session"] },
    custom, { id: "workbuddy", name: "WorkBuddy", format: "workbuddy", paths: ["~/valid"] },
  ] }));
  const find = (id) => configuredProviders().find((p) => p.id === id);
  assert.equal(find(custom.id).disabled, true);
  assert.equal(find("codex").disabled, true);
  assert.equal(find("workbuddy").disabled, false);
  for (const value of ["~/.cloudflared", "~/.Abacat-Service/session", "~/.config/gcloud/usage", "~/.docker",
    path.join(home, ".docker")]) {
    assert.throws(() => saveSource({ ...custom, paths: [value] }), { code: "INVALID_PATH" });
  }
  assert.equal(saveSource({ id: "codex", paths: null }).disabled, false);
  assert.equal(saveSource({ ...custom, paths: ["~/safe"] }).disabled, false);
  assert.deepEqual(find(custom.id).paths, ["~/safe"]);
});

test("a denied root is red unless another configured path is readable", async (t) => {
  const { home, write } = setup(t);
  write("logs/a.jsonl", JSON.stringify(request));
  const original = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file, ...options) => {
    if (file === path.join(home, "denied"))
      throw Object.assign(new Error("synthetic private data"), { code: "EACCES" });
    return original(file, ...options);
  });
  await status(configured("claude", ["~/denied", "~/missing"]), "permission-denied");
  await status(configured("claude", ["~/denied", "~/logs"]), "ok");
});

test("Skills revalidates saved root and parent components before each scan", async (t) => {
  const { home, write } = setup(t);
  const { roots } = require("../lib/ledger-json.js");
  const safe = path.join(home, "safe");
  for (const dir of ["safe", "swapped", "parent/logs", "other/logs"])
    write(dir + "/a.jsonl", JSON.stringify(request));
  const provider = saveSource({ id: "claude", paths: ["~/safe", "~/swapped", "~/parent/logs"] });
  const skillsRoots = () => roots().filter(({ source }) => source === "claude").map(({ dir }) => dir);
  assert.equal(skillsRoots().length, 3);
  const swap = (name, target) => {
    const original = path.join(home, name);
    fs.renameSync(original, original + "-old");
    fs.symlinkSync(path.join(home, target), original, "junction");
  };
  swap("swapped", "other/logs");
  swap("parent", "other");
  assert.deepEqual(skillsRoots(), [safe]);
  assert.deepEqual(provider.roots().map(({ dir }) => dir), [safe]);
  await checkRows(provider);
});

test("Qoder resolves UUIDs against each configured agent's own segments", async (t) => {
  const { write } = setup(t);
  const uuid = "abcdef12-3456-7890-abcd-ef1234567890";
  const ts = "2026-08-20T00:00:00Z";
  for (const dir of ["first", "second"]) {
    write(dir + "/logs/sessions/segments/a.jsonl", [
      { type: "turn.started", ts, data: { model: uuid } },
      { type: "hook.started", ts, data: { hook_input: { model: dir } } },
    ].map((event) => JSON.stringify(event)).join("\n"));
    write(dir + "/projects/session.jsonl", [
      { type: "assistant", timestamp: ts, message: { model: uuid, usage: { input_tokens: 1 } } },
      { type: "assistant", timestamp: ts, message: { model: uuid }, requestTokenAnchor: { requestId: "anchor" } },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  }
  for (const [index, dir] of ["first", "second", "first"].entries()) {
    const provider = configured("qoder", ["~/" + dir + "/projects"], index === 1);
    const names = [];
    for await (const row of readProvider(provider)) names.push(row.model);
    assert.deepEqual(names, [dir, dir]);
  }
});

test("WorkBuddy probes past small metadata logs while bounding total reads", async (t) => {
  const { home, write } = setup(t);
  const provider = configured("workbuddy");
  const names = Array.from({ length: 54 }, (_, i) => "logs/" + String(i).padStart(3, "0") + ".jsonl");
  for (const name of names) write(name, '{"type":"session"}\n');
  write(names[26], JSON.stringify(request) + "\n");
  t.mock.method(fs.promises, "opendir", async (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)));
  const opened = t.mock.method(fs.promises, "open");
  await status(provider, "ok");
  assert.equal(opened.mock.callCount(), 27);

  for (const name of names.slice(0, 24)) fs.truncateSync(path.join(home, name), 600000);
  opened.mock.resetCalls();
  await status(provider, "invalid-format");
  assert.equal(opened.mock.callCount(), 24);
});
