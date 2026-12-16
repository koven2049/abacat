"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { collectorLog, schedule } = require("../lib/ledger-schedule.js");

test("install summary checks the registration and path of the ledger LaunchAgent", {
  skip: process.platform !== "darwin" && "The install summary only shows a schedule on macOS",
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-schedule-summary-"));
  const env = process.env;
  process.env = {};
  t.mock.method(os, "homedir", () => home);
  t.after(() => {
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const { formatInstallSummary } = require("../lib/install-summary.js");
  const label = "com.personal.aiusage.ledger";
  const file = path.join(home, "Library", "LaunchAgents", label + ".plist");
  const calls = [];
  let status = 113;
  let registeredPath = file;
  t.mock.method(childProcess, "execFileSync", (cmd, args) => {
    calls.push([cmd, ...args]);
    if (status) throw Object.assign(Error("private launchctl diagnostic"), { status });
    const registered = registeredPath ? `  path = ${registeredPath}\n` : "";
    return Buffer.from(registered + "  state = not running\n");
  });
  const summary = (columns = 100, pathStatus = "ready") => formatInstallSummary({
    color: false, columns, pathStatus, wrapper: "/User's Tools/abacat",
  });

  assert.match(await summary(), /Schedule\s+│ ○ Not installed/);
  assert.deepEqual(calls, []);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "fixture");

  for (const columns of [100, 72, 50, 37]) {
    const output = await summary(columns);
    assert.match(output, /Schedule\s+│ ! Not loaded|! Not loaded\s+Schedule/);
    assert.match(output, /Run: abacat ledger install-schedule/);
    assert.doesNotMatch(output, /✓ LaunchAgent\s+Schedule|Schedule\s+│ ✓ LaunchAgent/);
    assert.doesNotMatch(output, /private launchctl diagnostic/);
  }
  for (const pathStatus of ["missing", "shadowed", "unchanged"]) {
    const output = await summary(50, pathStatus);
    assert.ok(output.includes("Run: '/User'\\''s Tools/abacat' ledger install-schedule"));
    assert.doesNotMatch(output, /Run: abacat ledger install-schedule/);
  }
  status = 112;
  const failed = await summary();
  assert.match(failed, /Schedule\s+│ ! Check failed/);
  assert.doesNotMatch(failed, /private launchctl diagnostic|Run: abacat ledger install-schedule/);
  status = 0;
  registeredPath = null;
  assert.match(await summary(), /Schedule\s+│ ! Check failed/);
  registeredPath = path.join(home, "Other", label + ".plist");
  assert.match(await summary(), /Schedule\s+│ ! Path mismatch/);
  registeredPath = file;
  assert.match(await summary(), /Schedule\s+│ ✓ LaunchAgent/);
  assert.deepEqual(calls, Array.from({ length: 11 }, () =>
    ["/bin/launchctl", "print", `gui/${process.getuid()}/${label}`]));
  assert.equal(fs.readFileSync(file, "utf8"), "fixture");
});

test("collector log rotation retains a bounded copy and the open log inode", {
  skip: !process.getuid && "The collector log uses Unix file ownership and launchd descriptors",
}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-log-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "collector.err");
  const sample = JSON.stringify({ component: "ledger", code: "invalid-json", count: 1 }) + "\n";
  fs.writeFileSync(file, sample.repeat(8192));
  const writer = fs.openSync(file, "a");
  try {
    const original = fs.fstatSync(writer).ino;
    collectorLog(path.join(root, "ledger.db"));
    assert.equal(fs.statSync(file).ino, original);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(file).size, 0);
    const rotated = file + ".1";
    assert.ok(fs.statSync(rotated).size <= 256 * 1024);
    assert.deepEqual(JSON.parse(fs.readFileSync(rotated, "utf8").trim().split("\n")[0]), JSON.parse(sample));
    fs.writeSync(writer, sample);
    assert.equal(fs.readFileSync(file, "utf8"), sample);
  } finally {
    fs.closeSync(writer);
  }
});

test("schedule refuses a foreign plist and restores a known plist if bootstrap fails", {
  skip: process.platform !== "darwin" && "This fixture uses macOS plutil with a stubbed launchctl",
}, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "abacat-schedule-")));
  const home = process.env.HOME;
  const originalPath = process.env.PATH;
  process.env.HOME = root;
  t.after(() => {
    if (home == null) delete process.env.HOME;
    else process.env.HOME = home;
    if (originalPath == null) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  });
  let loaded = false, bootstrapFailures = 0, foreignService = false;
  const native = childProcess.execFileSync;
  const calls = [];
  const bootstraps = [];
  const job = () => JSON.parse(native("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]));
  t.mock.method(childProcess, "execFileSync", (cmd, args, options) => {
    if (cmd !== "/bin/launchctl") return native(cmd, args, options);
    calls.push(args[0]);
    if (args[0] === "print" && !loaded) throw Error("not loaded in fixture");
    if (args[0] === "bootout") loaded = false;
    if (args[0] === "bootstrap") {
      assert.equal(args[2], file);
      bootstraps.push(job());
      if (bootstrapFailures > 0) {
        bootstrapFailures--;
        throw Error("fixture bootstrap failed");
      }
      loaded = true;
    }
    return Buffer.from(`\tpath = ${foreignService ? "/other.plist" : file}\n`);
  });
  const folder = path.join(root, "Library", "LaunchAgents");
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "com.personal.aiusage.ledger.plist");
  const ledger = process.env.AIUSAGE_LEDGER_DB || path.join(root, ".ai", "aiusage", "ledger.sqlite3");
  const foreign = '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>foreign</string></dict></plist>';
  fs.writeFileSync(file, foreign);
  assert.throws(() => schedule(ledger), /unrelated LaunchAgent/);
  assert.equal(fs.readFileSync(file, "utf8"), foreign);
  assert.deepEqual(calls, []);

  fs.unlinkSync(file);
  assert.equal(schedule(ledger).intervalSeconds, 900);
  const accepted = fs.readFileSync(file);
  assert.equal(bootstraps[0].RunAtLoad, true);
  assert.equal(bootstraps[0].Umask, 0o077);
  assert.equal(job().ProgramArguments[0], process.execPath);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(calls, ["print", "bootstrap"]);

  process.env.PATH += ":/synthetic/path";
  bootstrapFailures = 1;
  assert.throws(() => schedule(ledger), /fixture bootstrap failed/);
  assert.deepEqual(calls.slice(2), ["print", "bootout", "bootstrap", "bootstrap"]);
  assert.deepEqual(fs.readFileSync(file), accepted);
  const backup = fs.readdirSync(folder).find((name) => name.endsWith(".bak"));
  assert.deepEqual(fs.readFileSync(path.join(folder, backup)), accepted);

  const bin = path.join(root, ".local/share/mise/installs/node/24/bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  schedule(ledger);
  assert.equal(job().ProgramArguments[0], path.join(bin, "node"));
  assert.equal(job().EnvironmentVariables.PATH.split(":")[0], bin);
  assert.ok(!job().EnvironmentVariables.PATH.includes("/synthetic/path"));
  schedule(ledger);
  assert.equal(calls.at(-1), "print");

  const previous = path.join(root, "aiusage");
  const moved = path.join(root, "abacat");
  fs.mkdirSync(path.join(moved, "lib"), { recursive: true });
  const modulePath = path.join(moved, "lib", "ledger-schedule.js");
  fs.copyFileSync(require.resolve("../lib/ledger-schedule.js"), modulePath);
  const { schedule: install, repairMovedSchedule: repair } = require(modulePath);
  const originalJob = job();
  originalJob.ProgramArguments[2] = path.join(previous, "ledger.js");
  originalJob.StartInterval = 1800;
  originalJob.EnvironmentVariables.EXTRA = "preserve";
  const legacy = native("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "--", "-"],
    { input: JSON.stringify(originalJob) });
  fs.unlinkSync(file);
  calls.length = 0;
  assert.equal(repair(), false);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, "not a plist");
  assert.equal(repair(), false);
  fs.writeFileSync(file, foreign);
  assert.equal(repair(), false);
  fs.writeFileSync(file, legacy);
  fs.chmodSync(file, 0o666);
  assert.equal(repair(), false);
  fs.chmodSync(file, 0o640);
  assert.deepEqual(job().ProgramArguments, originalJob.ProgramArguments);
  fs.mkdirSync(previous);
  assert.equal(repair(), false);
  assert.throws(() => install(ledger), /unrelated LaunchAgent/);
  fs.rmdirSync(previous);
  fs.symlinkSync(path.join(root, "absent"), previous);
  assert.equal(repair(), false);
  assert.throws(() => install(ledger), /unrelated LaunchAgent/);
  fs.unlinkSync(previous);
  assert.equal(repair({ dryRun: true }), true);
  assert.deepEqual(fs.readFileSync(file), legacy);
  assert.deepEqual(calls, []);
  foreignService = true;
  assert.equal(repair(), false);
  assert.deepEqual(calls, ["print"]);
  assert.deepEqual(fs.readFileSync(file), legacy);
  foreignService = false;
  const expected = structuredClone(originalJob);
  expected.ProgramArguments[2] = path.join(moved, "ledger.js");
  bootstraps.length = 0;
  bootstrapFailures = 1;
  assert.throws(() => repair(), /fixture bootstrap failed/);
  assert.deepEqual(bootstraps, [
    { ...expected, RunAtLoad: false },
    { ...originalJob, RunAtLoad: false },
  ]);
  assert.deepEqual(fs.readFileSync(file), legacy);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  bootstrapFailures = 2;
  assert.throws(() => repair(), /fixture bootstrap failed/);
  assert.deepEqual(bootstraps.slice(-2), bootstraps.slice(0, 2));
  assert.deepEqual(fs.readFileSync(file), legacy);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  loaded = true;
  calls.length = 0;
  assert.equal(repair(), true);
  assert.deepEqual(calls, ["print", "bootout", "bootstrap"]);
  assert.deepEqual(bootstraps.at(-1), { ...expected, RunAtLoad: false });
  assert.deepEqual(job(), expected);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  calls.length = 0;
  assert.equal(repair(), false);
  assert.deepEqual(calls, []);
  fs.writeFileSync(file, native("/usr/bin/plutil",
    ["-replace", "RunAtLoad", "-bool", "NO", "-o", "-", "--", "-"], { input: legacy }));
  assert.equal(repair(), true);
  assert.deepEqual(job(), { ...expected, RunAtLoad: false });
  assert.deepEqual(bootstraps.at(-1), job());
  calls.length = 0;
  loaded = false;
  fs.writeFileSync(file, legacy);
  assert.equal(repair(), true);
  assert.deepEqual(calls, ["print"]);
  assert.deepEqual(job(), expected);
  fs.writeFileSync(file, legacy);
  install(ledger);
  assert.equal(job().ProgramArguments.at(-2), path.join(moved, "ledger.js"));
  assert.equal(job().Label, "com.personal.aiusage.ledger");
});
