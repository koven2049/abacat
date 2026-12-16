"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { update, windowsPowerShell } = require("../lib/autostart.js");

test("Windows creates and recognizes a real shortcut in an isolated directory", {
  skip: process.platform !== "win32",
}, async t => {
  // Resolve the Windows known folder without writing to the real Startup directory.
  assert.ok(path.win32.isAbsolute(windowsPowerShell("directory")));
  const { options, entry } = fixture(t, "win32");
  options.node = process.execPath;
  options.cli = path.resolve(__dirname, "../bin/abacat.js");
  options.service.runningSettings = async () => ({ port: 17041, origin: "https://dashboard.example.test:9443" });
  options.windows = (action, ...args) => action === "directory"
    ? path.dirname(entry) : windowsPowerShell(action, ...args);
  assert.match(await update("enable", options), /enabled/);
  assert.match(await update("status", options), /enabled/);
  assert.match(await update("disable", options), /disabled/);
  assert.equal(fs.existsSync(entry), false);
});

function fixture(t, platform = "darwin") {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "abacat-autostart-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const startup = path.join(home, "Redirected Startup");
  const windows = (action, item, node, args) => {
    if (action === "directory") return startup;
    if (action === "write") return fs.writeFileSync(item, JSON.stringify({ node, args }), { flag: "wx" });
    assert.equal(action, "read");
    const contents = fs.readFileSync(item, "utf8");
    return contents.startsWith("{") ? contents : "";
  };
  const options = {
    platform, home, configHome: "", windows,
    node: platform === "win32" ? "C:\\Program Files\\node.exe" : "/opt/Node & <Tools>/bin/node",
    cli: platform === "win32" ? "C:\\My Project & Tools\\bin\\abacat.js" : "/apps/Abacat/bin/abacat.js",
    service: {
      hasCustomConfig: () => false,
      runningSettings: async (settings) => {
        assert.deepEqual(settings, { defaultConfigOnly: true });
        return { port: 17041 };
      },
    },
  };
  const entry = platform === "win32" ? path.join(startup, "Abacat Dashboard.lnk") :
    platform === "darwin" ? path.join(home, "Library", "LaunchAgents", "com.abacat.dashboard.plist") :
      path.join(home, ".config", "autostart", "com.abacat.dashboard.desktop");
  return { options, entry };
}

for (const platform of ["darwin", "linux", "win32"]) {
  test(`${platform} login startup records the active port and is idempotent`, async (t) => {
    const { options, entry } = fixture(t, platform);
    assert.match(await update("status", options), /disabled/);
    assert.match(await update("disable", options), /disabled/);
    assert.deepEqual(fs.readdirSync(options.home), []);
    assert.match(await update("enable", options), /enabled/);
    const original = fs.readFileSync(entry, "utf8");
    assert.match(original, /17041/);
    if (platform === "win32") {
      assert.deepEqual(JSON.parse(original), {
        node: options.node,
        args: `"${options.cli}" start --port 17041 --login`,
      });
    } else if (platform === "darwin") {
      assert.match(original, /<string>\/opt\/Node &amp; &lt;Tools&gt;\/bin\/node<\/string>/);
      assert.match(original, /<string>--login<\/string>/);
      assert.match(original, /<key>RunAtLoad<\/key><true\/>/);
      assert.match(original, /<key>AbandonProcessGroup<\/key><true\/>/);
      if (process.platform === "darwin") {
        const lint = spawnSync("/usr/bin/plutil", ["-lint", "--", entry], { encoding: "utf8" });
        assert.equal(lint.status, 0, lint.stdout + lint.stderr);
      }
    } else {
      assert.match(original, /Exec="\/opt\/Node & <Tools>\/bin\/node" "\/apps\/Abacat\/bin\/abacat\.js" "start" "--port" "17041" "--login"/);
      assert.match(original, /Terminal=false/);
    }
    const first = fs.statSync(entry);
    assert.match(await update("status", options), /enabled/);
    assert.match(await update("enable", options), /enabled/);
    const repeated = fs.statSync(entry);
    assert.equal(repeated.ino, first.ino);
    assert.equal(repeated.mtimeMs, first.mtimeMs);
    assert.equal(fs.readdirSync(path.dirname(entry)).length, 1);

    const origin = "https://dashboard.example.test:9443";
    options.service.runningSettings = async () => ({ port: 17042, origin });
    await update("enable", options);
    const proxied = fs.readFileSync(entry, "utf8");
    assert.match(await update("status", options), /enabled/);
    if (platform === "win32") {
      assert.equal(JSON.parse(proxied).args, `"${options.cli}" start --port 17042 --login --origin ${origin}`);
    } else if (platform === "darwin") {
      assert.ok(proxied.includes(`<string>17042</string>\n    <string>--login</string>\n` +
        `    <string>--origin</string>\n    <string>${origin}</string>`));
    } else {
      assert.ok(proxied.includes(`"17042" "--login" "--origin" "${origin}"`));
    }
    const updated = fs.statSync(entry);
    await update("enable", options);
    assert.equal(fs.statSync(entry).ino, updated.ino);
    assert.equal(fs.statSync(entry).mtimeMs, updated.mtimeMs);
    options.service.runningSettings = async () => ({ port: 17042 });
    await update("enable", options);
    assert.doesNotMatch(fs.readFileSync(entry, "utf8"), /--origin|dashboard\.example\.test/);
    options.service.runningSettings = () => assert.fail("disable must not consult the service");
    assert.match(await update("disable", options), /disabled/);
    assert.match(await update("disable", options), /disabled/);
    assert.equal(fs.existsSync(entry), false);
  });

  test(`${platform} preserves an unrelated item at the expected path`, async (t) => {
    const { options, entry } = fixture(t, platform);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "another startup item");
    for (const command of ["status", "enable", "disable"]) {
      await assert.rejects(update(command, options), /belongs to another app/);
      assert.equal(fs.readFileSync(entry, "utf8"), "another startup item");
    }
  });
}

test("missing or custom service configuration does not create a startup entry", async (t) => {
  const { options } = fixture(t);
  options.service.runningSettings = async () => null;
  await assert.rejects(update("enable", options), /Run abacat start before/);
  options.service.runningSettings = async () => { throw Error("Dashboard uses a custom data configuration."); };
  await assert.rejects(update("enable", options), /custom data configuration/);
  options.service.hasCustomConfig = () => true;
  options.service.runningSettings = () => assert.fail("must reject custom paths before contacting the service");
  await assert.rejects(update("enable", options), /requires the default/);
  assert.deepEqual(fs.readdirSync(options.home), []);
});

test("Linux uses an absolute XDG config folder and escapes desktop Exec arguments", async (t) => {
  const { options } = fixture(t, "linux");
  options.configHome = path.join(options.home, "Desktop Config");
  options.node = '/tools/abacat "$(test)" `test` \\node';
  await update("enable", options);
  const entry = path.join(options.configHome, "autostart", "com.abacat.dashboard.desktop");
  const exec = fs.readFileSync(entry, "utf8").split("\n").find((line) => line.startsWith("Exec="));
  const backslash = "\\";
  assert.equal(exec, 'Exec="/tools/abacat ' + backslash.repeat(2) + '"' +
    backslash.repeat(2) + '$(test)' + backslash.repeat(2) + '" ' +
    backslash.repeat(2) + '`test' + backslash.repeat(2) + '` ' +
    backslash.repeat(4) + 'node" "/apps/Abacat/bin/abacat.js" "start" "--port" "17041" "--login"');
});

test("config injection and unrepresentable paths are rejected before writing", async (t) => {
  const { options } = fixture(t, "linux");
  for (const node of ["relative/node", "/node\nExec=/bin/false", "/path%f/node", "/path=x/node"]) {
    await assert.rejects(update("enable", { ...options, node }), /cannot be represented/);
  }
  const windows = fixture(t, "win32");
  for (const cli of ['C:\\Abacat" & command\\bin\\abacat.js', 'C:\\%TEMP%\\bin\\abacat.js']) {
    await assert.rejects(update("enable", { ...windows.options, cli }), /cannot be represented/);
  }
  assert.deepEqual(fs.readdirSync(options.home), []);
  assert.deepEqual(fs.readdirSync(windows.options.home), []);
});

test("login startup rejects unsafe proxy origins without exposing or storing them", async (t) => {
  for (const platform of ["darwin", "linux", "win32"]) {
    const { options } = fixture(t, platform);
    for (const origin of ["https://secret-origin@example.test", "https://example.test/#secret-origin",
      "https://secret-origin.test\nExec=/bin/false", 'https://secret-origin".test', "https://secret-origin$.test"]) {
      options.service.runningSettings = async () => ({ port: 17041, origin });
      await assert.rejects(update("enable", options), (error) => {
        assert.match(error.message, /Expected an HTTPS origin/);
        assert.doesNotMatch(error.message, /secret-origin/);
        return true;
      });
      assert.deepEqual(fs.readdirSync(options.home), []);
    }
  }
});

test("a symlink or junction in the startup path cannot redirect changes", async (t) => {
  const { options, entry } = fixture(t);
  const elsewhere = path.join(options.home, "Elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(options.home, "Library"), process.platform === "win32" ? "junction" : "dir");
  for (const command of ["status", "enable", "disable"])
    await assert.rejects(update(command, options), /link or a non-directory/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.existsSync(entry), false);
});

test("unsafe permissions in an ancestor prevent startup writes", { skip: process.platform === "win32" }, async (t) => {
  const { options, entry } = fixture(t);
  const ancestor = path.join(options.home, "Library");
  fs.mkdirSync(ancestor);
  fs.chmodSync(ancestor, 0o777);
  await assert.rejects(update("enable", options), /unsafe owner or permissions/);
  assert.equal(fs.existsSync(entry), false);
});

test("startup entry links are rejected without modifying their target", async (t) => {
  const { options, entry } = fixture(t);
  const target = path.join(options.home, "foreign");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(target, "foreign contents");
  fs.linkSync(target, entry);
  for (const command of ["enable", "disable"]) await assert.rejects(update(command, options), /linked, unsafe/);
  fs.unlinkSync(entry);
  if (process.platform !== "win32") {
    fs.symlinkSync(target, entry);
    for (const command of ["enable", "disable"]) await assert.rejects(update(command, options), /linked, unsafe/);
    assert.equal(fs.readlinkSync(entry), target);
  }
  assert.equal(fs.readFileSync(target, "utf8"), "foreign contents");
});

test("CLI help and invalid arguments have no startup side effects", (t) => {
  const { options } = fixture(t);
  const cli = path.resolve(__dirname, "../bin/abacat.js");
  const env = { ...process.env, HOME: options.home, USERPROFILE: options.home, XDG_CONFIG_HOME: options.home };
  for (const args of [["--help"], ["disable", "-h"]]) {
    const help = spawnSync(process.execPath, [cli, "autostart", ...args], { env, encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage: abacat autostart enable\|disable\|status/);
    assert(help.stdout.split("\n").every((line) => line.length <= 80));
  }
  const invalid = spawnSync(process.execPath, [cli, "autostart", "enable", "--unexpected"], { env, encoding: "utf8" });
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /^Usage: abacat autostart enable\|disable\|status/);
  assert.deepEqual(fs.readdirSync(options.home), []);
});
