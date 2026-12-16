"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const skip = process.platform === "win32";
const target = "user@fixture";

function write(file, content, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, options);
}

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "abacat-deploy-client-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "source-home");
  const remote = path.join(dir, "target home");
  const checkout = path.join(dir, "checkout");
  const commands = path.join(dir, "commands");
  const calls = path.join(dir, "ssh-calls");
  fs.mkdirSync(home);
  fs.mkdirSync(remote);
  for (const file of ["manage.sh", "dashboard", "bin", "lib", "providers",
    "package.json", "ledger.js", "report.js", "scripts/usage.sh", ".rsync-exclude", "LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    const dest = path.join(checkout, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(root, file), dest, { recursive: true });
  }
  const command = (name, body) => write(path.join(commands, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o700 });
  command("ssh", `printf '%s\\n' "$*" >> "$TEST_SSH_CALLS"
[[ "\${@: -2:1}" == ${target} && "\${!#}" == 'bash -s '* ]]
export HOME="$TEST_REMOTE_HOME"
cd "$HOME"
exec /bin/bash -c "\${!#}"
`);
  command("hostname", 'if [[ "$HOME" == "$TEST_REMOTE_HOME" ]]; then echo remote-fixture; else echo source-fixture; fi\n');
  command("uname", 'if [[ "${1:-}" == -s ]]; then echo Darwin; else exec /usr/bin/uname "$@"; fi\n');
  command("launchctl", "exit 1\n");
  fs.symlinkSync(process.execPath, path.join(commands, "node"));
  const env = { HOME: home, PATH: `${commands}:/usr/bin:/bin`, LANG: "C",
    TEST_REMOTE_HOME: remote, TEST_SSH_CALLS: calls, GIT_CONFIG_NOSYSTEM: "1" };
  const run = (file, args, overrides = {}) => spawnSync(file, args,
    { cwd: checkout, env: { ...env, ...overrides }, encoding: "utf8", timeout: 20000 });
  const git = (...args) => {
    const result = run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = () => {
    git("add", "--", "manage.sh", "dashboard", "bin", "lib", "providers", "scripts", "config", "logs",
      "package.json", "ledger.js", "report.js", ".rsync-exclude", "LICENSE", "THIRD_PARTY_NOTICES.md");
    git("commit", "--quiet", "-m", "Fixture revision");
  };
  git("init", "--quiet", "-b", "main");
  for (const file of ["dashboard/fixture-private", "config/fixture-private", "logs/fixture-private"]) {
    write(path.join(checkout, file), "tracked private fixture");
  }
  commit();
  write(path.join(checkout, "working-tree-only"), "untracked fixture");
  const install = path.join(remote, ".local/share/abacat-client");
  const wrapper = path.join(remote, ".local/bin/abacat");
  return { remote, calls, checkout, install, wrapper, commit, command,
    revision: () => git("rev-parse", "HEAD"),
    deploy: (...args) => run("./manage.sh", ["deploy-client", ...args]),
    status: (...args) => run("./manage.sh", ["status", ...args]),
    version: () => run(wrapper, ["--version"], { HOME: remote }) };
}

test("client deployment help and invalid or local targets cause no SSH calls", { skip }, (t) => {
  const { deploy, remote, calls } = fixture(t);
  for (const flag of ["-h", "--help"]) {
    const help = deploy(flag);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: .*deploy-client/);
  }
  for (const args of [[], ["fixture"], ["user@fixture;false"], ["user@localhost"], ["user@source-fixture"]]) {
    const rejected = deploy(...args);
    assert.notEqual(rejected.status, 0, args.join(" "));
    assert.ok(rejected.stderr, args.join(" "));
  }
  assert.equal(fs.existsSync(calls), false);
  assert.deepEqual(fs.readdirSync(remote), []);
});

test("client status rejects invalid or local targets before SSH", { skip }, (t) => {
  const { status, calls, remote } = fixture(t);
  for (const target of ["fixture", "user@fixture;false", "user@localhost", "user@source-fixture"]) {
    const rejected = status(target);
    assert.notEqual(rejected.status, 0, target);
    assert.ok(rejected.stderr, target);
  }
  assert.equal(fs.existsSync(calls), false);
  assert.deepEqual(fs.readdirSync(remote), []);
});

test("client status reports an uninstalled host without creating files", { skip }, (t) => {
  const { status, calls, remote } = fixture(t);
  const result = status(target);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /not installed/i);
  assert.ok(fs.existsSync(calls));
  assert.deepEqual(fs.readdirSync(remote), []);
});

test("client status reports the installed revision and running task from a dirty source checkout", { skip }, (t) => {
  const { deploy, status, revision, remote, checkout, install, wrapper, commit, command } = fixture(t);
  const installed = deploy(target);
  assert.equal(installed.status, 0, installed.stderr);
  const installedRevision = revision();
  const pkg = { ...require("../package.json"), version: "9.8.7" };
  write(path.join(checkout, "package.json"), JSON.stringify(pkg) + "\n");
  commit();
  write(path.join(checkout, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

  const data = path.join(remote, ".ai/aiusage");
  write(path.join(data, "ledger.sqlite3"), "existing ledger");
  const label = "com.personal.aiusage.ledger";
  const plist = path.join(remote, "Library/LaunchAgents", label + ".plist");
  write(plist, JSON.stringify({ Label: label, ProgramArguments: ["/usr/bin/node", path.join(install, "ledger.js"), "maintain"] }));
  command("launchctl", `[[ "$1" == print ]]
if [[ "$2" == "gui/$UID/${label}" ]]; then
  echo "path = $HOME/Library/LaunchAgents/${label}.plist"
  echo "state = running"
  echo "$HOME/.local/share/abacat-client/ledger.js"
fi
`);
  command("plutil", 'cat "${!#}"\n');
  command("gzip", "exit 91\n");
  command("mktemp", "exit 92\n");

  const remoteState = () => fs.readdirSync(remote, { recursive: true }).sort().map(entry => {
    const { mode, size, mtimeMs } = fs.lstatSync(path.join(remote, entry));
    return { entry, mode, size, mtimeMs };
  });
  const before = remoteState();
  const result = status(target);
  assert.equal(result.status, 0, result.stderr);
  for (const value of [install, installedRevision, wrapper, data]) {
    assert.ok(result.stdout.includes(value), `Missing ${value} in ${result.stdout}`);
  }
  assert.match(result.stdout, /\b(running|busy)\b/i);
  assert.doesNotMatch(result.stdout, /\bnot running\b/i);
  assert.deepEqual(remoteState(), before);

  const receipt = path.join(install, ".abacat-client.json");
  fs.unlinkSync(receipt);
  const manual = status(target);
  assert.notEqual(manual.status, 0);
  assert.ok(manual.stdout.includes(install));
  assert.match(manual.stderr, /No installation record/);
  assert.equal(fs.existsSync(receipt), false);
});

test("client deployment previews, installs the CLI subset, and preserves user files on update", { skip }, (t) => {
  const { deploy, version, remote, install, wrapper, checkout, commit } = fixture(t);
  for (const args of [["-d", target], [target, "--dry-run"]]) {
    const preview = deploy(...args);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(fs.readdirSync(remote), []);
  }
  const installed = deploy(target);
  assert.equal(installed.status, 0, installed.stderr);
  const files = fs.readdirSync(install, { recursive: true });
  for (const file of ["bin/abacat.js", "lib/ledger-store.js", "scripts/usage.sh", "LICENSE",
    "dashboard/enrollment.js", "dashboard/assistant/index.html", "lib/linked-client.js"]) {
    assert.ok(files.includes(file), file);
  }
  assert.ok(files.every(entry => !/(^|\/)(\.git|dashboard\/(server\.js|cli\.js|deploy|widgets|public\/index\.html)|fixture-private|working-tree-only)(\/|$)/.test(entry)));
  fs.accessSync(wrapper, fs.constants.X_OK);
  assert.equal(version().stdout.trim(), `abacat ${require("../package.json").version}`);
  assert.equal(fs.existsSync(path.join(remote, "Library/LaunchAgents")), false);

  const userFiles = [".ai/aiusage/ledger.sqlite3", ".ai/aiusage/sources.json", ".ssh/config"];
  for (const file of userFiles) write(path.join(remote, file), `existing ${file}`);
  const pkg = { ...require("../package.json"), version: "9.8.7" };
  write(path.join(checkout, "package.json"), JSON.stringify(pkg) + "\n");
  commit();
  const lock = path.join(path.dirname(install), ".abacat-client.lock");
  const db = new DatabaseSync(lock);
  try {
    db.exec("BEGIN EXCLUSIVE");
    assert.notEqual(deploy(target, "-d").status, 0);
    assert.notEqual(deploy(target).status, 0);
    assert.equal(version().stdout.trim(), `abacat ${require("../package.json").version}`);
  } finally {
    db.close();
  }
  const updated = deploy(target);
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(version().stdout.trim(), "abacat 9.8.7");
  for (const file of userFiles) assert.equal(fs.readFileSync(path.join(remote, file), "utf8"), `existing ${file}`);

  const extra = path.join(install, "user-file");
  const managed = path.join(install, "package.json");
  const original = fs.readFileSync(managed, "utf8");
  for (const [file, content] of [[extra, "user file"], [managed, original + "\n"]]) {
    write(file, content);
    assert.notEqual(deploy(target).status, 0);
    assert.equal(fs.readFileSync(file, "utf8"), content);
    if (file === extra) fs.unlinkSync(file);
    else write(managed, original);
  }

  write(path.join(checkout, "bin/abacat.js"), "process.exit(7);\n");
  commit();
  assert.notEqual(deploy(target).status, 0);
  assert.equal(version().stdout.trim(), "abacat 9.8.7");
});

test("rerunning a client update recovers an interrupted directory switch", { skip }, (t) => {
  const { deploy, install, checkout, commit, version } = fixture(t);
  assert.equal(deploy(target).status, 0);
  const previous = path.join(path.dirname(install), ".abacat-client.previous");
  fs.renameSync(install, previous);
  const preview = deploy(target, "-d");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Recover/);
  assert.equal(fs.existsSync(install), false);
  // Even a broken replacement must leave the original collector runnable.
  fs.unlinkSync(path.join(checkout, "lib/ledger-peer.js"));
  commit();
  assert.notEqual(deploy(target).status, 0);
  assert.equal(fs.existsSync(previous), false);
  assert.equal(version().status, 0);
  assert.ok(fs.existsSync(path.join(install, "lib/ledger-peer.js")));
});

test("registration failure leaves an identical manual package unmanaged", { skip }, (t) => {
  const { deploy, command, checkout, commit, remote, install, wrapper } = fixture(t);
  const schedule = path.join(checkout, "lib/ledger-schedule.js");
  write(schedule, `exports.schedule = file => {
    if (!require("node:fs").existsSync("allow-registration")) throw Error("registration failed");
    require("node:fs").writeFileSync("registered", file);
  };\n`);
  commit();
  assert.equal(deploy(target).status, 0);
  const receipt = path.join(install, ".abacat-client.json");
  fs.unlinkSync(receipt);
  fs.unlinkSync(wrapper);
  command("launchctl", '[[ "$1" == print && "$2" == "gui/$UID" ]]\n');
  assert.match(deploy(target).stderr, /registration failed/);
  assert.equal(fs.existsSync(receipt), false);
  assert.equal(fs.existsSync(wrapper), false);
  assert.equal(fs.readFileSync(path.join(install, "lib/ledger-schedule.js"), "utf8"), fs.readFileSync(schedule, "utf8"));
  write(path.join(remote, "allow-registration"), "");
  assert.equal(deploy(target, "-d").status, 0);
  assert.equal(fs.existsSync(path.join(remote, "registered")), false);
  const result = deploy(target);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(remote, "registered"), "utf8"), path.join(remote, ".ai/aiusage/ledger.sqlite3"));
  assert.ok(fs.existsSync(receipt));
  command("launchctl", 'echo "state = running"\n');
  assert.match(deploy(target).stderr, /busy/);
});

test("updates preserve an idle task and reject conflicting collector paths", { skip }, (t) => {
  const { deploy, command, remote, install } = fixture(t);
  assert.equal(deploy(target).status, 0);
  const label = "com.personal.aiusage.ledger";
  const plist = path.join(remote, "Library/LaunchAgents", label + ".plist");
  const task = file => JSON.stringify({ Label: label, ProgramArguments: ["/usr/bin/node", file, "maintain"] });
  const original = task(path.join(install, "ledger.js"));
  write(plist, original);
  command("launchctl", `[[ "$1" == print ]]
echo "path = $HOME/Library/LaunchAgents/${label}.plist"
echo "state = not running"
echo "$HOME/.local/share/abacat-client/ledger.js"
`);
  command("plutil", 'cat "${!#}"\n');
  const result = deploy(target);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /schedule: keep/);
  assert.equal(fs.readFileSync(plist, "utf8"), original);
  const foreign = task(path.join(remote, "checkout/ledger.js"));
  write(plist, foreign);
  assert.match(deploy(target).stderr, /Another installation/);
  assert.equal(fs.readFileSync(plist, "utf8"), foreign);
});

test("client deployment rejects unrelated directories and wrapper entries", { skip }, (t) => {
  const { deploy, install, wrapper, remote } = fixture(t);
  const unrelated = path.join(install, "unrelated");
  write(unrelated, "user data");
  assert.notEqual(deploy(target).status, 0);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "user data");
  fs.rmSync(install, { recursive: true });

  const foreign = path.join(remote, "unrelated-cli");
  write(foreign, "user CLI");
  write(wrapper, "user wrapper");
  assert.notEqual(deploy(target).status, 0);
  assert.equal(fs.readFileSync(wrapper, "utf8"), "user wrapper");
  fs.unlinkSync(wrapper);
  fs.symlinkSync(foreign, wrapper);
  assert.notEqual(deploy(target).status, 0);
  assert.equal(fs.readlinkSync(wrapper), foreign);
  assert.equal(fs.readFileSync(foreign, "utf8"), "user CLI");
  assert.equal(fs.existsSync(install), false);
});
