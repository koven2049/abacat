"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createJobs, intervalMinutes } = require("../lib/linked-jobs.js");

const label = "com.abacat.device-sync";
const unit = "abacat-device-sync";
const node = "/opt/Node & Tools/bin/node";
const runner = "/Applications/Abacat/lib/linked-jobs.js";
const missing = () => Object.assign(Error("Service could not be found"), { status: 113 });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "abacat-jobs-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("macOS creates and loads a current-user LaunchAgent with a 15-minute interval", (t) => {
  const home = fixture(t);
  const file = path.join(home, "Library", "LaunchAgents", label + ".plist");
  const service = "gui/123/" + label;
  const operations = [];
  let loaded;
  const jobs = createJobs({ platform: "darwin", home, node, runner, uid: 123,
    execute(command, args) {
      assert.equal(command, "/bin/launchctl");
      operations.push(args);
      switch (args[0]) {
        case "print":
          if (loaded) return "\tpath = " + loaded + "\n";
          throw missing();
        case "bootstrap":
          assert.deepEqual(args, ["bootstrap", "gui/123", file]);
          loaded = file;
          break;
        case "bootout":
          assert.deepEqual(args, ["bootout", service]);
          loaded = null;
          break;
        case "enable":
          assert.deepEqual(args, ["enable", service]);
          break;
        default: assert.fail("Unexpected launchctl call");
      }
    },
  });
  assert.equal(jobs.status(), false);
  jobs.disable();
  assert.deepEqual(fs.readdirSync(home), []);
  jobs.enable();
  assert.equal(jobs.status(), true);
  const plist = fs.readFileSync(file, "utf8");
  assert.match(plist, /<key>StartInterval<\/key><integer>900<\/integer>/);
  assert.match(plist, /<string>\/opt\/Node &amp; Tools\/bin\/node<\/string>/);
  assert.match(plist, /<string>\/Applications\/Abacat\/lib\/linked-jobs\.js<\/string>/);
  assert.doesNotMatch(plist, /passphrase|secret|https:/i);
  if (process.platform === "darwin") {
    const checked = spawnSync("/usr/bin/plutil", ["-lint", "--", file], { encoding: "utf8" });
    assert.equal(checked.status, 0, checked.stderr + checked.stdout);
  }
  jobs.enable();
  assert.equal(operations.filter(([command]) => command === "bootstrap").length, 1);
  jobs.disable();
  jobs.disable();
  assert.equal(fs.existsSync(file), false);
  assert.equal(jobs.status(), false);
});

test("macOS bootstrap failure leaves the schedule inactive and preserves unrelated jobs", (t) => {
  const home = fixture(t);
  const file = path.join(home, "Library", "LaunchAgents", label + ".plist");
  const jobs = createJobs({ platform: "darwin", home, node, runner, uid: 123,
    execute(command, [action]) {
      if (action === "print") throw missing();
      if (action === "bootstrap") throw Error("Desktop session unavailable");
    },
  });
  assert.throws(() => jobs.enable(), /session unavailable/);
  assert.equal(jobs.status(), false);
  assert.equal(fs.existsSync(file), false);

  fs.writeFileSync(file, "another application", { mode: 0o600 });
  assert.throws(() => jobs.enable(), /Another job/);
  assert.throws(() => jobs.disable(), /Another job/);
  assert.equal(fs.readFileSync(file, "utf8"), "another application");
});

test("Linux installs and activates an ongoing systemd user timer and safely escapes paths", (t) => {
  const home = fixture(t);
  const cfg = path.join(home, "User config");
  const dir = path.join(cfg, "systemd", "user");
  const service = unit + ".service";
  const timer = unit + ".timer";
  const all = [];
  let active = false;
  const jobs = createJobs({ platform: "linux", home, configHome: cfg, runner,
    node: '/opt/a% "$" tool/bin/node',
    execute(command, args) {
      assert.equal(command, "/usr/bin/systemctl");
      assert.equal(args[0], "--user");
      all.push(args.slice(1));
      switch (args[1]) {
        case "show": return fs.existsSync(path.join(dir, args.at(-1))) ? path.join(dir, args.at(-1)) + "\n" : "";
        case "is-enabled": return active ? "enabled\n" : "disabled\n";
        case "is-active": return active ? "active\n" : "inactive\n";
        case "daemon-reload": return "";
        case "enable": active = true; return "";
        case "disable": active = false; return "";
        default: assert.fail("Unexpected systemctl call");
      }
    },
  });
  assert.equal(jobs.status(), false);
  jobs.enable();
  assert.equal(jobs.status(), true);
  assert.ok(all.some((args) => args.join(" ") === "enable --now " + timer));
  const serviceFile = fs.readFileSync(path.join(dir, service), "utf8");
  assert.match(serviceFile, /ExecStart=:"\/opt\/a%% \\"\$\\" tool\/bin\/node" "--disable-warning=ExperimentalWarning" "\/Applications\/Abacat\/lib\/linked-jobs\.js"/);
  assert.doesNotMatch(serviceFile, /passphrase|secret|https:/i);
  const timerFile = fs.readFileSync(path.join(dir, timer), "utf8");
  assert.match(timerFile, /OnCalendar=\*:0\/15/);
  assert.match(timerFile, /Persistent=true/);

  active = false;
  assert.equal(jobs.status(), false);
  jobs.disable();
  jobs.disable();
  assert.equal(fs.existsSync(path.join(dir, service)), false);
  assert.equal(fs.existsSync(path.join(dir, timer)), false);
});

test("Windows uses the current interactive account and a repeating user task", (t) => {
  const home = fixture(t);
  let enabled = false;
  const operations = [];
  const jobs = createJobs({ platform: "win32", home,
    node: "C:\\Program Files\\nodejs\\node.exe", runner: "C:\\Abacat App\\lib\\linked-jobs.js",
    powershell(script, input) {
      assert.match(script, /WindowsIdentity\]::GetCurrent\(\)\.User\.Value/);
      assert.ok(script.includes("$service.GetFolder('\\')"));
      assert.match(script, /\$task.Principal.LogonType = 3/);
      assert.match(script, /\$task.Principal.RunLevel = 0/);
      assert.match(script, /\$trigger.Repetition.Interval = \$config.interval/);
      assert.match(script, /AddMinutes\(15\)/);
      assert.doesNotMatch(script, /Repetition.Duration/);
      const { operation, node, args, interval } = JSON.parse(input);
      assert.equal(node, "C:\\Program Files\\nodejs\\node.exe");
      assert.equal(args, '--disable-warning=ExperimentalWarning "C:\\Abacat App\\lib\\linked-jobs.js"');
      assert.equal(interval, "PT" + intervalMinutes + "M");
      assert.doesNotMatch(input, /passphrase|secret|https:/i);
      operations.push(operation);
      if (operation === "enable") enabled = true;
      if (operation === "disable") enabled = false;
      return enabled ? "enabled" : "";
    },
  });
  assert.equal(jobs.status(), false);
  jobs.enable();
  assert.equal(jobs.status(), true);
  jobs.disable();
  assert.equal(jobs.status(), false);
  assert.deepEqual(operations, ["status", "enable", "status", "disable", "status"]);
});
