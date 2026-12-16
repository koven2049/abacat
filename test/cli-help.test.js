"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const cli = path.resolve(__dirname, "../bin/abacat.js");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-help-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: directory,
    USERPROFILE: directory,
    AIUSAGE_LEDGER_DB: path.join(directory, "ledger", "ledger.sqlite3"),
    AIUSAGE_UI_DATA_DIR: path.join(directory, "dashboard"),
    XDG_CACHE_HOME: path.join(directory, "cache"),
  };
  return {
    directory,
    run: (...args) => spawnSync(process.execPath, [cli, ...args], {
      env, encoding: "utf8", timeout: 8_000,
    }),
  };
}

test("both help flags resolve the selected abacat command without writing state", (t) => {
  const { directory, run } = fixture(t);
  const cases = [
    "", "start", "status", "stop", "autostart", "ledger", "ledger sync", "ledger status", "ledger install-schedule",
    "peers", "peers setup", "peers push", "ui", "ui serve", "ui init", "ui changepw",
    "connect", "enroll", "connect status", "connect sync", "connect pause", "connect resume", "connect disconnect",
    "ui enroll", "ui push", "ui token",
    "codex", "claude", "antigravity", "opencode", "skills", "codex skills",
    "codex daily", "daily", "workbuddy daily",
  ];
  for (const command of cases) {
    const tokens = command ? command.split(" ") : [];
    const short = run(...tokens, "-h");
    const long = run(...tokens, "--help");
    const heading = "Usage: abacat" + (command ? " " + command : "");
    assert.equal(short.status, 0, command + "\n" + short.stderr);
    assert.equal(short.stderr, "", command);
    assert.ok(short.stdout.split("\n")[0].startsWith(heading), short.stdout);
    assert.ok(short.stdout.trimEnd().split("\n").every((line) => line.length <= 80), short.stdout);
    assert.equal(long.status, 0, command + "\n" + long.stderr);
    assert.equal(long.stderr, "", command);
    assert.equal(long.stdout, short.stdout, command);
    assert.doesNotMatch(long.stdout, /(?:^|\s)aiusage\b|Compatibility alias:/m);
  }
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("the native launcher prints its package version without loading vendor commands", (t) => {
  const { directory, run } = fixture(t);
  const result = run("--version");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim(), `abacat ${require("../package.json").version}`);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("help isolates flags by level and accepts options before the help flag", (t) => {
  const { directory, run } = fixture(t);
  const ledger = run("ledger", "-h").stdout;
  assert.doesNotMatch(ledger, /receive-peer|maintain|rebuild|--apply|--as-of/);
  const sync = run("ledger", "sync", "-h").stdout;
  assert.doesNotMatch(sync, /--apply|--source|--as-of/);
  const daily = run("daily", "-h").stdout;
  assert.match(daily, /--peer ID/);
  assert.doesNotMatch(daily, /--apply|--no-offline/);
  assert.match(run("peers", "setup", "--push-to", "", "-h").stdout,
    /^Usage: abacat peers setup/);
  assert.doesNotMatch(run("peers", "push", "-h").stdout, /--receive-from|--remote-cli/);
  assert.match(run("ui", "--port", "8080", "serve", "-h").stdout, /^Usage: abacat ui serve/);
  assert.match(run("ui", "changepw", "-h").stdout, /--stdin/);
  assert.doesNotMatch(run("ui", "changepw", "-h").stdout, /--origin|--port/);
  assert.doesNotMatch(run("ui", "-h").stdout, /allow-upload|keygen|receive/);
  assert.match(run("--since", "7d", "codex", "-h").stdout, /^Usage: abacat codex\b/);
  assert.match(run("workbuddy", "daily", "-h").stdout, /abacat ledger sync/);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("retired operations are rejected before reading or writing local state", (t) => {
  const { directory, run } = fixture(t);
  const retired = [
    ["price"], ["update-price"], ["monthly"], ["hourly"], ["session"], ["days"],
    ["ledger", "report", "daily"], ["ledger", "history"], ["ledger", "entries"],
    ["ledger", "entry"], ["ledger", "rebuild"], ["ledger", "restore"], ["ledger", "adjust"],
    ["ledger", "undo"], ["ledger", "backup"], ["ledger", "maintain"],
    ["ui", "receive"], ["ui", "keygen"], ["ui", "allow-upload"], ["ui", "revoke-upload"],
  ];
  for (const args of retired) {
    for (const suffix of [[], ["-h"]]) {
      const result = run(...args, ...suffix);
      assert.equal(typeof result.status, "number", result.error?.message);
      assert.notEqual(result.status, 0, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assert.match(result.stderr, /abacat|node (?:ledger\.js|dashboard\/cli\.js)/);
    }
  }
  for (const args of [
    ["ledger", "unknown"], ["ledger", "report", "unknown"], ["peers", "unknown"],
    ["ui", "unknown"], ["codex", "unknown"], ["ledger", "receive-peer"],
  ]) {
    const result = run(...args, "-h");
    assert.notEqual(result.status, 0, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.match(result.stderr, /Usage: abacat/);
  }
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("background command usage errors leave local state untouched", (t) => {
  const { directory, run } = fixture(t);
  for (const args of [
    ["start", "--port"], ["start", "--port", "65536"], ["start", "password"],
    ["status", "--port", "8400"], ["stop", "extra"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes("Usage: abacat " + args[0]));
  }
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("connection CLI rejects secrets in arguments and untrusted origins before creating state", (t) => {
  const { directory, run } = fixture(t);
  const secret = "X".repeat(43);
  for (const args of [
    ["enroll", "https://example.test", secret], ["enroll", "http://example.test"],
    ["enroll", "https://example.test/?code=" + secret], ["enroll", "https://" + secret + "@example.test"],
    ["connect", "sync", secret], ["connect", "unknown"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Usage: abacat (connect|enroll)/);
    assert.equal(result.stderr.includes(secret), false);
  }
  assert.deepEqual(fs.readdirSync(directory), []);
});
