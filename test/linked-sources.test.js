"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { configuredProviders, configPath, previewSource, saveSource } = require("../lib/source-config.js");
const { openLedger, sync } = require("../lib/ledger-store.js");
const { linkFile } = require("../lib/source-link-store.js");
const { authorizeSource, inspectSources, withLinkedSources } = require("../lib/linked-sources.js");
const { getProvider, readProvider } = require("../providers");
const { stockPaths } = require("../lib/source-registry.js");

const time = "2026-12-14T04:53:00Z";
const claude = { type: "assistant", timestamp: time, message: { role: "assistant", usage: { input_tokens: 4 } } };
const codex = { timestamp: time, type: "event_msg", payload: { type: "token_count",
  info: { last_token_usage: { input_tokens: 4 } } } };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "abacat-link-source-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const keys = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AIUSAGE_DSH_DIR", "AIUSAGE_DSH_PROJCACHE",
    "AIUSAGE_WORKBUDDY_DIR", "AIUSAGE_KIMI_DIR", "AIUSAGE_QODER_DIR", "AIUSAGE_ZCODE_DB",
    "AIUSAGE_PI_DIR", "AIUSAGE_ANTIGRAVITY_DIR", "AIUSAGE_OPENCODE_DB", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
    "KIMI_CODE_HOME", "KIMI_SHARE_DIR", "APPDATA"];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, ".cache") });
  t.after(() => {
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function write(relative, contents, base = home) {
    const file = path.join(base, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents) + "\n");
    return file;
  }
  return { dir, home, write };
}

function provider(id) {
  return configuredProviders().find((p) => p.id === id);
}

async function rows(id, context = {}) {
  const list = [];
  for await (const row of readProvider(provider(id), { issue() {}, ...context })) list.push(row);
  return list;
}

function source(id, status) {
  return { id, status };
}

function makeOpenCode(file, used) {
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE message(id TEXT PRIMARY KEY, session_id, time_created, data)");
    if (used) db.prepare("INSERT INTO message VALUES(?, 'session', ?, ?)")
      .run("reply", Date.parse(time), JSON.stringify({ role: "assistant", modelID: "safe", tokens: { input: 3 } }));
  } finally { db.close(); }
}

test("built-ins are inspected as readable, empty or blocked, missing and custom entries are omitted", async (t) => {
  const { home, write } = setup(t);
  assert.deepEqual(await inspectSources({ remember: true }), []);
  assert.equal(fs.existsSync(path.dirname(linkFile())), false);
  write(".codex/sessions/run.jsonl", codex);
  write(".claude/projects/new.jsonl", { type: "user", message: { role: "user" } });
  write(".workbuddy/projects/invalid.jsonl", { type: "unknown-format", message: "mismatched fixture data" });
  write(".kimi/sessions/example/wire.jsonl", "private fixture text");
  const denied = path.join(home, ".kimi", "sessions");
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file, options) => {
    if (file === denied) throw Object.assign(new Error("private filesystem information"), { code: "EACCES" });
    return lstat(file, options);
  });
  saveSource({ format: "claude", name: "Different source", paths: ["~/custom"] });
  write("custom/run.jsonl", claude);
  const result = await inspectSources({ remember: true });
  assert.deepEqual(result, [source("claude", "empty"), source("codex", "ok"),
    source("workbuddy", "blocked"), source("kimi", "blocked")]);
  assert.equal(fs.existsSync(linkFile()), false);
});

test("successful environment discoveries survive a clean process and leave standard discovery enabled", async (t) => {
  const { home, write } = setup(t);
  const first = write("local-codex/sessions/run.jsonl", codex);
  write("local-codex/archived_sessions/other.jsonl", "malformed content");
  write("local-workbuddy/not-usage.jsonl", "malformed content");
  makeOpenCode(write("local-opencode/usage.db", ""), true);
  makeOpenCode(write(".local/share/opencode/opencode.db", ""), false);
  Object.assign(process.env, { CODEX_HOME: path.join(home, "local-codex"),
    AIUSAGE_WORKBUDDY_DIR: path.join(home, "local-workbuddy"),
    AIUSAGE_OPENCODE_DB: path.join(home, "local-opencode", "usage.db") });
  assert.deepEqual(await inspectSources(), [source("codex", "ok"), source("workbuddy", "blocked"),
    source("opencode", "ok")]);
  assert.equal(fs.existsSync(linkFile()), false);
  assert.deepEqual(await inspectSources({ remember: true }), [source("codex", "ok"),
    source("workbuddy", "blocked"), source("opencode", "ok")]);
  if (process.platform !== "win32") assert.equal(fs.statSync(linkFile()).mode & 0o777, 0o600);
  for (const key of ["CODEX_HOME", "AIUSAGE_WORKBUDDY_DIR", "AIUSAGE_OPENCODE_DB"]) delete process.env[key];
  assert.deepEqual(provider("codex").paths, ["~/.codex/sessions", "~/.codex/archived_sessions", "~/local-codex/sessions"]);
  assert.equal(await rows("codex").then((list) => list.length), 1);
  const code = `
    const { inspectSources } = require(process.argv[1]);
    inspectSources({ remember: true }).then((status) => process.stdout.write(JSON.stringify(status)));
  `;
  const child = JSON.parse(execFileSync(process.execPath, ["-e", code, require.resolve("../lib/linked-sources.js")], {
    encoding: "utf8", env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
  }));
  assert.deepEqual(child, [source("codex", "ok"), source("opencode", "ok")]);
  assert.equal(await rows("opencode").then((list) => list.length), 1);
  write(".workbuddy/projects/run.jsonl", claude);
  write(".codex/sessions/default.jsonl", codex);
  assert.deepEqual(await inspectSources({ remember: true }), [source("codex", "ok"), source("workbuddy", "ok"),
    source("opencode", "ok")]);
  fs.unlinkSync(first);
  assert.equal(await rows("codex").then((list) => list.length), 1);
  assert.deepEqual(provider("workbuddy").paths, ["~/.workbuddy/projects"]);
});

test("Kimi desktop uses platform paths and a verified Kimi Code home is remembered", async (t) => {
  const { home, write } = setup(t);
  const { paths } = getProvider("kimi");
  assert.deepEqual(stockPaths(getProvider("kimi"), "darwin"), paths);
  assert.deepEqual(stockPaths(getProvider("kimi"), "win32"), [paths[0],
    "~/AppData/Roaming/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home/sessions", paths[2]]);
  process.env.KIMI_CODE_HOME = path.join(home, "portable-kimi");
  write("portable-kimi/sessions/project/conversation/agents/main/wire.jsonl",
    { type: "usage.record", time, usage: { inputOther: 4 } });
  assert.deepEqual(await inspectSources({ remember: true }), [source("kimi", "ok")]);
  delete process.env.KIMI_CODE_HOME;
  assert.equal(await withLinkedSources(() => rows("kimi")).then((list) => list.length), 1);
});

test("existing manual source settings win even when a new discovery or existing local link has usage", async (t) => {
  const { home, write } = setup(t);
  const first = write("other/logs/run.jsonl", claude);
  assert.deepEqual(await authorizeSource("claude", path.dirname(first)), source("claude", "ok"));
  write("manual/nothing.jsonl", "");
  saveSource({ id: "claude", paths: ["~/manual"] });
  write("different/projects/run.jsonl", claude);
  process.env.CLAUDE_CONFIG_DIR = path.join(home, "different");
  const old = fs.readFileSync(configPath());
  assert.deepEqual(await inspectSources({ remember: true }), [source("claude", "empty")]);
  await assert.rejects(authorizeSource("claude", path.dirname(first)), { code: "SOURCE_CONFIGURED" });
  assert.deepEqual(await rows("claude"), []);
  assert.deepEqual(fs.readFileSync(configPath()), old);
});

test("only local authorization enables an external directory in connected collection", async (t) => {
  const { dir, home, write } = setup(t);
  const file = write("private-agent/projects/run.jsonl", claude, dir);
  const target = path.dirname(file);
  process.env.CLAUDE_CONFIG_DIR = path.dirname(target);
  assert.deepEqual(await inspectSources({ remember: true }), [source("claude", "blocked")]);
  assert.equal(fs.existsSync(linkFile()), false);
  assert.equal(await rows("claude").then((list) => list.length), 1);
  assert.deepEqual(await withLinkedSources(() => rows("claude")), []);
  const db = openLedger(path.join(home, "test-ledger.db"));
  const collect = () => withLinkedSources(() => sync(db));
  t.after(() => db.close());
  assert.deepEqual((await collect()).observationsChanged, {});
  for (const change of [previewSource, saveSource])
    assert.throws(() => change({ id: "claude", paths: [target] }), { code: "INVALID_PATH" });
  await assert.rejects(authorizeSource("claude", "relative-agent"), { code: "INVALID_PATH" });
  for (const name of [".ssh", ".abacat-device-link", ".abacat-device-secrets"]) {
    const privateFile = write(name + "/nested/log.jsonl", claude);
    await assert.rejects(authorizeSource("claude", path.dirname(privateFile)), { code: "INVALID_PATH" });
    assert.throws(() => saveSource({ id: "claude", paths: ["~/" + name + "/nested"] }), { code: "INVALID_PATH" });
    const externalPrivate = write(name + "/nested/run.jsonl", claude, dir);
    await assert.rejects(authorizeSource("claude", path.dirname(externalPrivate)), { code: "INVALID_PATH" });
  }
  const wrong = path.dirname(write("private-wrong/log.jsonl", claude, dir));
  await assert.rejects(authorizeSource("codex", wrong), (error) => {
    assert.equal(error.code, "INVALID_FORMAT");
    assert.doesNotMatch(error.message + error.stack, /private-wrong/);
    return true;
  });
  assert.deepEqual(await authorizeSource("claude", target), source("claude", "ok"));
  delete process.env.CLAUDE_CONFIG_DIR;
  const status = await inspectSources({ remember: true });
  assert.deepEqual(status, [source("claude", "ok")]);
  assert.doesNotMatch(JSON.stringify([status, provider("claude")]), /private-agent/);
  assert.deepEqual(provider("claude").paths, []);
  assert.equal(await withLinkedSources(() => rows("claude")).then((list) => list.length), 1);
  assert.deepEqual((await collect()).observationsChanged, { claude: 1 });
  await assert.rejects(authorizeSource("codex", target), { code: "OVERLAPPING_PATH" });
  await assert.rejects(authorizeSource("workbuddy", path.join(home, ".codex", "sessions")),
    { code: "OVERLAPPING_PATH" });
  const aliasTarget = path.dirname(write("other-projects/log.jsonl", claude, dir));
  fs.renameSync(target, target + "-original");
  fs.symlinkSync(aliasTarget, target, "junction");
  assert.deepEqual(await inspectSources(), [source("claude", "blocked")]);
  assert.deepEqual(await withLinkedSources(() => rows("claude")), []);
  await assert.rejects(authorizeSource("claude", target), { code: "INVALID_PATH" });
});

test("legacy macOS environment paths accept only the fixed system aliases", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { write } = setup(t);
  const dir = fs.mkdtempSync("/tmp/abacat-source-alias-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = write("projects/example/log.jsonl", claude, dir);
  process.env.CLAUDE_CONFIG_DIR = dir;
  assert.equal((await rows("claude")).length, 1);
  assert.deepEqual(await withLinkedSources(() => rows("claude")), []);
  assert.deepEqual(await inspectSources({ remember: true }), [source("claude", "blocked")]);
  await assert.rejects(authorizeSource("claude", path.dirname(file)), { code: "INVALID_PATH" });

  const alternate = fs.realpathSync(path.join(dir, "projects"));
  fs.mkdirSync(path.join(dir, "alternate"));
  fs.symlinkSync(alternate, path.join(dir, "alternate", "projects"));
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, "alternate");
  assert.deepEqual(await rows("claude"), []);
});

test("a local SQLite grant is read at collection and SQLite sidecar links are refused", async (t) => {
  const { dir, write } = setup(t);
  const file = write("external/database.db", "", dir);
  makeOpenCode(file, true);
  await assert.rejects(authorizeSource("opencode", path.dirname(file)), { code: "INVALID_PATH" });
  assert.deepEqual(await authorizeSource("opencode", file), source("opencode", "ok"));
  assert.equal(await withLinkedSources(() => rows("opencode")).then((list) => list.length), 1);
  assert.deepEqual(provider("opencode").paths, []);
  if (process.platform === "win32") return;
  const sidecar = write("external/private-sidecar", "synthetic only", dir);
  fs.symlinkSync(sidecar, file + "-wal", "file");
  assert.deepEqual(await inspectSources(), [source("opencode", "blocked")]);
  assert.deepEqual(await withLinkedSources(() => rows("opencode")), []);
});

test("collection revalidates an authorized directory after discovery before opening a file", async (t) => {
  const { dir, write } = setup(t);
  const file = write("external/logs/run.jsonl", claude, dir);
  const substitute = path.dirname(write("synthetic-substitute/log.jsonl", claude, dir));
  const target = path.dirname(file);
  await authorizeSource("claude", target);
  const problems = [];
  assert.deepEqual(await withLinkedSources(() => rows("claude", {
    found() {
      fs.renameSync(target, target + "-old");
      fs.symlinkSync(substitute, target, "junction");
    },
    issue(issue) { problems.push(issue.code); },
  })), []);
  assert.deepEqual(problems, ["invalid-path"]);
});

test("external XDG hints do not replace or invalidate standard in-home sources", async (t) => {
  const { dir, write } = setup(t);
  process.env.XDG_CONFIG_HOME = path.join(dir, "external-config");
  process.env.XDG_DATA_HOME = path.join(dir, "external-data");
  write("external-config/claude/projects/remote.jsonl", claude, dir);
  makeOpenCode(write("external-data/opencode/opencode.db", "", dir), true);
  assert.deepEqual(await inspectSources({ remember: true }), []);
  write(".claude/projects/run.jsonl", claude);
  assert.deepEqual(await inspectSources({ remember: true }), [source("claude", "ok")]);
  assert.equal(fs.existsSync(linkFile()), false);
});
