"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const skip = process.platform === "win32";
const version = `abacat ${require("../package.json").version}`;

function sandbox(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "abacat-install-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Provider roots, release paths and purge targets must all stay in the fixture.
  const env = { HOME: home, LANG: process.env.LANG, XDG_CACHE_HOME: path.join(home, "cache"),
    AIUSAGE_LEDGER_DB: path.join(home, "ledger.sqlite3"), AIUSAGE_UI_DATA_DIR: path.join(home, "ui"),
    AIUSAGE_PRICING_CACHE: path.join(home, "pricing-cache.json"),
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` };
  return { home, env, run: (...args) => spawnSync("bash", args, { env, encoding: "utf8" }) };
}

function checkoutFixture(home, env, files) {
  const checkout = path.join(home, "checkout");
  const commands = path.join(home, "commands");
  fs.mkdirSync(commands);
  for (const file of files) {
    const dest = path.join(checkout, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(root, file), dest, { recursive: true });
  }
  fs.writeFileSync(path.join(commands, "git"), `#!/usr/bin/env bash
case "$3:$4" in
  rev-parse:--show-toplevel) printf '%s\\n' "$2" ;;
  rev-parse:HEAD) printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' ;;
  cat-file:-e) exit 0 ;;
  archive:*) tar -cf - -C "\${AIUSAGE_TEST_ARCHIVE:-$2}" . ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  env.PATH = `${commands}:${env.PATH}`;
  return checkout;
}

function cliCheckout(home, env) {
  const modules = (dir) => fs.readdirSync(path.join(root, dir))
    .filter(file => file.endsWith(".js")).map(file => path.join(dir, file));
  return checkoutFixture(home, env, [".rsync-exclude", "scripts/init.sh", "scripts/usage.sh", "package.json",
    "bin", "lib", "providers", ...modules("."), ...modules("dashboard"),
    "dashboard/public", "dashboard/vendor", "dashboard/widgets"]);
}

test("installation preview creates no user paths and rejects a foreign wrapper", { skip }, (t) => {
  const { home, run } = sandbox(t);
  const init = path.join(root, "scripts/init.sh");
  const result = run(init, "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Wrapper: .*\.local\/bin\/abacat -> .*usage\.sh/);
  assert.doesNotMatch(result.stdout, /Wrapper: .*\.local\/bin\/aiusage/);
  assert.deepEqual(fs.readdirSync(home), []);

  const dir = path.join(home, ".local", "bin");
  fs.mkdirSync(dir, { recursive: true });
  const unrelated = path.join(home, "unrelated");
  fs.writeFileSync(unrelated, "owned by another program");
  const link = path.join(dir, "abacat");
  fs.symlinkSync(unrelated, link);
  for (const args of [["--dry-run"], [], ["--dry-run", "--uninstall"], ["--uninstall"]]) {
    const rejected = run(init, ...args);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /unrelated entry/);
    assert.deepEqual(fs.readdirSync(dir), ["abacat"]);
    assert.equal(fs.readFileSync(unrelated, "utf8"), "owned by another program");
  }
  fs.unlinkSync(link);
});

test("upgrades only a matching legacy wrapper after verifying abacat", { skip }, (t) => {
  const { home, run } = sandbox(t);
  const init = path.join(root, "scripts/init.sh");
  const bin = path.join(home, ".local/bin");
  fs.mkdirSync(bin, { recursive: true });
  const legacy = path.join(bin, "aiusage");
  fs.writeFileSync(legacy, '#!/usr/bin/env bash\nexec "' + root + '/usage.sh" "$@"\n', { mode: 0o755 });
  const preview = run(init, "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes("Legacy wrapper to remove: " + legacy));
  assert.deepEqual(fs.readdirSync(bin), ["aiusage"]);
  const installed = run(init);
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(fs.readdirSync(bin), ["abacat"]);
  assert.equal(run(path.join(bin, "abacat"), "--version").stdout.trim(), version);
});

test("a renamed checkout repairs both stale paths only if the old sibling is gone", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const checkout = path.join(home, "abacat");
  fs.renameSync(cliCheckout(home, env), checkout);
  const previous = path.join(home, "aiusage");
  const bin = path.join(home, ".local/bin");
  const init = path.join(checkout, "scripts/init.sh");
  fs.mkdirSync(bin, { recursive: true });
  const primary = path.join(bin, "abacat");
  const legacy = path.join(bin, "aiusage");
  fs.writeFileSync(primary, '#!/usr/bin/env bash\nexec "' + previous + '/scripts/usage.sh" "$@"\n', { mode: 0o755 });
  fs.writeFileSync(legacy, '#!/usr/bin/env bash\nexec "' + previous + '/usage.sh" "$@"\n', { mode: 0o755 });
  fs.mkdirSync(previous);
  assert.match(run(init).stderr, /unrelated entry/);
  fs.rmdirSync(previous);
  fs.symlinkSync(path.join(home, "missing"), previous);
  assert.match(run(init).stderr, /unrelated entry/);
  fs.unlinkSync(previous);
  const installed = run(init);
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(fs.readdirSync(bin), ["abacat"]);
  assert.ok(fs.readFileSync(primary, "utf8").includes(checkout + "/scripts/usage.sh"));
  assert.equal(run(primary, "--version").stdout.trim(), version);
});

test("only the original user's exact legacy symlink is retired after migration", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const checkout = path.join(home, "abacat");
  fs.renameSync(cliCheckout(home, env), checkout);
  const init = path.join(checkout, "scripts/init.sh");
  const previous = path.join(home, "aiusage");
  const legacy = path.join(home, ".local/bin/aiusage");
  const current = path.join(checkout, "scripts/usage.sh");
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.symlinkSync(path.join(previous, "usage.sh"), legacy);
  fs.mkdirSync(previous);
  assert.equal(run(init).status, 0);
  assert.ok(fs.lstatSync(legacy).isSymbolicLink());
  fs.rmdirSync(previous);
  fs.symlinkSync(path.join(home, "missing"), previous);
  assert.equal(run(init).status, 0);
  assert.ok(fs.lstatSync(legacy).isSymbolicLink());
  fs.unlinkSync(previous);
  const preview = run(init, "--dry-run");
  assert.ok(preview.stdout.includes("Legacy wrapper to remove: " + legacy));
  assert.ok(fs.lstatSync(legacy).isSymbolicLink());
  assert.equal(run(init).status, 0);
  assert.equal(fs.lstatSync(legacy, { throwIfNoEntry: false }), undefined);
  fs.symlinkSync(current, legacy);
  assert.equal(run(init).status, 0);
  assert.equal(fs.lstatSync(legacy, { throwIfNoEntry: false }), undefined);
  assert.ok(fs.existsSync(current));
  const other = env.AIUSAGE_BIN_DIR = path.join(home, "custom-bin");
  fs.mkdirSync(other);
  fs.symlinkSync(current, path.join(other, "aiusage"));
  assert.equal(run(init).status, 0);
  assert.ok(fs.lstatSync(path.join(other, "aiusage")).isSymbolicLink());
});

test("an unrelated aiusage file is left untouched while installing or uninstalling abacat", { skip }, (t) => {
  const { home, run } = sandbox(t);
  const init = path.join(root, "scripts/init.sh");
  const bin = path.join(home, ".local/bin");
  fs.mkdirSync(bin, { recursive: true });
  const other = path.join(bin, "aiusage");
  const target = path.join(home, "another-cli");
  fs.writeFileSync(target, "another CLI");
  for (const symlink of [false, true]) {
    if (symlink) fs.symlinkSync(target, other);
    else fs.copyFileSync(target, other);
    assert.equal(run(init).status, 0);
    assert.equal(fs.readFileSync(other, "utf8"), "another CLI");
    assert.ok(fs.existsSync(path.join(bin, "abacat")));
    assert.equal(run(init, "--uninstall").status, 0);
    assert.equal(fs.readFileSync(other, "utf8"), "another CLI");
    assert.equal(fs.lstatSync(other).isSymbolicLink(), symlink);
    assert.equal(fs.existsSync(path.join(bin, "abacat")), false);
    fs.unlinkSync(other);
  }
});

test("install detects PATH precedence without running other commands or editing shell files", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const init = path.join(root, "scripts/init.sh");
  const bin = path.join(home, "user's bin $(touch unexpected) & $PATH");
  const link = path.join(bin, "abacat");
  const other = path.join(home, "abacat");
  fs.writeFileSync(other, '#!/bin/bash\ntouch "$HOME/called"\nexit 1\n', { mode: 0o755 });
  env.AIUSAGE_BIN_DIR = bin;
  env.PATH = home + ":" + env.PATH;
  for (const pathValue of [env.PATH, home + ":" + bin + ":" + env.PATH]) {
    env.PATH = pathValue;
    const install = run(init);
    assert.equal(install.status, 0, install.stderr);
    assert.ok(install.stdout.includes(other), install.stdout);
    const commands = install.stdout.split("\n").map(line => line.trim());
    const hint = commands.find(line => line.startsWith("export PATH="));
    const direct = commands.find(line => line.startsWith("/") && line.endsWith("/abacat --help"));
    assert.ok(hint && direct, install.stdout);
    const resolved = run("-c", 'cd "$HOME" && ' + hint + " && command -v abacat");
    assert.equal(resolved.stdout.trim(), link, resolved.stderr);
    assert.match(run("-c", 'cd "$HOME" && ' + direct).stdout, /^Usage: abacat /);
  }
  assert.equal(run(link, "--version").stdout.trim(), version);
  assert.equal(fs.existsSync(path.join(bin, "aiusage")), false);
  const original = fs.statSync(link);
  env.PATH = bin + ":" + env.PATH;
  const repeat = run(init);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /\[OK\] Run abacat --help/);
  assert.doesNotMatch(repeat.stdout, /export PATH=/);
  assert.equal(fs.statSync(link).ino, original.ino);
  assert.deepEqual(fs.readdirSync(home).sort(), ["abacat", path.basename(bin)]);
  assert.equal(run(init, "--uninstall").status, 0);
  assert.equal(fs.existsSync(link), false);
  assert.ok(fs.existsSync(other));
});

test("user install rejects a broken checkout before creating a wrapper", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const checkout = cliCheckout(home, env);
  const init = path.join(checkout, "scripts/init.sh");
  for (const file of ["scripts/usage.sh", "bin/abacat.js", "lib/source-config.js",
    "lib/cli-help.js", "dashboard/cli.js", "lib/ledger-store.js"]) {
    const target = path.join(checkout, file);
    if (file === "scripts/usage.sh") fs.chmodSync(target, 0o644);
    else fs.unlinkSync(target);
    const result = run(init);
    assert.notEqual(result.status, 0, file);
    assert.match(result.stderr, /\[ERROR\]/);
    assert.doesNotMatch(result.stdout, /\[OK\]/);
    assert.deepEqual(fs.readdirSync(home).sort(), ["checkout", "commands"]);
    fs.copyFileSync(path.join(root, file), target);
    if (file === "scripts/usage.sh") fs.chmodSync(target, 0o755);
  }
});

test("the final wrapper must start before a user install can report success", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const checkout = cliCheckout(home, env);
  const entry = path.join(checkout, "scripts/usage.sh");
  const legacy = path.join(home, ".local/bin/aiusage");
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, '#!/usr/bin/env bash\nexec "' + entry + '" "$@"\n', { mode: 0o755 });
  const failAfterInstall = 'if [[ -e "$HOME/.local/bin/abacat" ]]; then exit 1; fi\n';
  const source = fs.readFileSync(entry, "utf8");
  fs.writeFileSync(entry, source.replace("\n", "\n" + failAfterInstall));
  const failed = run(path.join(checkout, "scripts/init.sh"));
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Could not verify .*\.local\/bin\/abacat/);
  assert.doesNotMatch(failed.stdout, /\[OK\]/);
  assert.doesNotMatch(failed.stdout, /Installation Summary/);
  assert.ok(fs.existsSync(legacy));
  fs.writeFileSync(entry, source);
  env.PATH = path.dirname(process.execPath) + ":/usr/bin:/bin";
  const retry = run(path.join(checkout, "scripts/init.sh"));
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /Abacat .*Installation Summary/);
  assert.match(retry.stdout, /Installations/);
  assert.match(retry.stdout, /Agents \(0\/10 detected\)/);
  assert.match(retry.stdout, /export PATH=.*\.local\/bin:"\$PATH"/);
  assert.deepEqual(fs.readdirSync(path.join(home, ".local/bin")), ["abacat"]);
});

test("install summary lists all components, scanned agents, and adapts to narrow terminals", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const init = path.join(root, "scripts/init.sh");
  const dry = run(init, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.doesNotMatch(dry.stdout, /Installation Summary/);

  const session = path.join(home, ".claude", "projects", "demo", "sample.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, JSON.stringify({
    type: "assistant", uuid: "u1", timestamp: "2026-01-01T00:00:00Z",
    sessionId: "s1", message: { id: "m1", model: "claude-sonnet-4-5",
      role: "assistant", usage: { input_tokens: 10, output_tokens: 5 } },
  }) + "\n");
  fs.mkdirSync(path.join(home, ".codex", "sessions"), { recursive: true });
  fs.writeFileSync(env.AIUSAGE_LEDGER_DB, "fixture-ledger");

  const installed = run(init);
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /Abacat .*Installation Summary/);
  assert.match(installed.stdout, /CLI \(user\).*\.local\/bin\/abacat/);
  assert.match(installed.stdout, /Ledger\s+│ ✓ Present/);
  assert.match(installed.stdout, /Agents \(1\/10 detected · 1 empty\)/);
  assert.match(installed.stdout, /OpenCode\s+│ ○ Not found/);
  assert.match(installed.stdout, /Claude Code\s+│ ✓ Detected\s+│ ~\/\.claude\/projects/);
  assert.match(installed.stdout, /Codex\s+│ ◐ Empty\s+│ ~\/\.codex\/sessions/);
  assert.ok(installed.stdout.indexOf("Claude Code") < installed.stdout.indexOf("Codex"));
  assert.ok(installed.stdout.indexOf("Codex") < installed.stdout.indexOf("○ Not found"));

  env.COLUMNS = "72";
  const narrowTable = run(init);
  assert.equal(narrowTable.status, 0, narrowTable.stderr);
  const tableLines = narrowTable.stdout.split("\n").filter((line) => line.includes("│") || line.includes("┌"));
  assert.ok(tableLines.length > 0);
  for (const line of tableLines) assert.ok(line.length <= 72, `line exceeds 72 cols: ${line}`);

  env.COLUMNS = "50";
  const compact = run(init);
  assert.equal(compact.status, 0, compact.stderr);
  assert.match(compact.stdout, /Abacat .*Installation Summary/);
  assert.doesNotMatch(compact.stdout, /┌─/);
  assert.match(compact.stdout, /✓ Detected\s+Claude Code/);
  delete env.COLUMNS;

  const sourcesFile = path.join(home, ".ai", "aiusage", "sources.json");
  fs.mkdirSync(path.dirname(sourcesFile), { recursive: true });
  fs.writeFileSync(sourcesFile, "{invalid json");
  const repeat = run(init);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /Sources\s+│ ! Invalid/);
  assert.match(repeat.stdout, /Agents \(1\/10 detected · 1 empty\)/);

  const removed = run(init, "--uninstall");
  assert.equal(removed.status, 0, removed.stderr);
  assert.doesNotMatch(removed.stdout, /Installation Summary/);
});

test("uninstall supports tiered purge, dry-run preview, flag validation and safety checks", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const init = path.join(cliCheckout(home, env), "scripts/init.sh");
  // HOME does not isolate the real user's launchd domain.
  const installer = fs.readFileSync(init, "utf8");
  assert.match(installer, /\/bin\/launchctl bootout/);
  fs.writeFileSync(init, installer.replaceAll("/bin/launchctl", '"$HOME/commands/launchctl"'));
  fs.writeFileSync(path.join(home, "commands/launchctl"),
    '#!/bin/sh\necho "$*" >> "$HOME/launchctl-calls"\n', { mode: 0o700 });

  assert.equal(run(init, "--purge").status, 2);
  assert.equal(run(init, "--purge-data").status, 2);
  assert.equal(run(init, "--uninstall", "--purge-data").status, 2);
  assert.equal(run(init, "--global", "--code-only", "--purge").status, 2);

  assert.equal(run(init).status, 0);
  const link = path.join(home, ".local/bin/abacat");
  const staged = path.join(home, ".local/share/aiusage-dashboard");
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(staged, "REVISION"), "a".repeat(40));
  const pricing = env.AIUSAGE_PRICING_CACHE;
  fs.mkdirSync(path.dirname(pricing), { recursive: true });
  fs.writeFileSync(pricing, "{}");
  const dataDir = path.join(home, ".ai/aiusage");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "sources.json"), '{"version":1,"sources":[]}');
  fs.writeFileSync(env.AIUSAGE_LEDGER_DB, "fixture-ledger");
  require("../dashboard/auth.js").createAuth({ dataDir: env.AIUSAGE_UI_DATA_DIR }).close();
  const launchAgents = path.join(home, "Library/LaunchAgents");
  const ledgerPlist = path.join(launchAgents, "com.personal.aiusage.ledger.plist");
  if (process.platform === "darwin") {
    fs.mkdirSync(launchAgents, { recursive: true });
    fs.writeFileSync(ledgerPlist, "<plist/>");
  }

  const dry = run(init, "--uninstall", "--purge", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Uninstall Summary \(dry-run\)/);
  assert.match(dry.stdout, /abacat \(user\)\s+│ ~ Would remove/);
  assert.match(dry.stdout, /Dashboard\s+│ ~ Would remove/);
  assert.match(dry.stdout, /Pricing\s+│ ~ Would remove/);
  assert.match(dry.stdout, /Data\s+│ ○ Kept \(--purge-data\)/);
  assert.ok(fs.existsSync(link) && fs.existsSync(staged) &&
    fs.existsSync(pricing) && fs.existsSync(dataDir));

  env.COLUMNS = "50";
  const compactDry = run(init, "--uninstall", "--purge", "--dry-run");
  assert.equal(compactDry.status, 0, compactDry.stderr);
  assert.doesNotMatch(compactDry.stdout, /┌─/);
  assert.match(compactDry.stdout, /~ Would remove\s+abacat \(user\)/);
  delete env.COLUMNS;

  assert.equal(fs.existsSync(path.join(home, "launchctl-calls")), false);
  const purged = run(init, "--uninstall", "--purge");
  assert.equal(purged.status, 0, purged.stderr);
  assert.match(purged.stdout, /Uninstall Summary/);
  assert.match(purged.stdout, /abacat \(user\)\s+│ ✓ Removed/);
  assert.match(purged.stdout, /Dashboard\s+│ ✓ Removed/);
  assert.match(purged.stdout, /Pricing\s+│ ✓ Removed/);
  assert.equal(fs.existsSync(link), false);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(fs.existsSync(pricing), false);
  if (process.platform === "darwin") {
    assert.equal(fs.existsSync(ledgerPlist), false);
    assert.match(fs.readFileSync(path.join(home, "launchctl-calls"), "utf8"),
      /^bootout gui\/\d+\/com\.personal\.aiusage\.ledger\n$/);
  }
  assert.ok(fs.existsSync(dataDir) && fs.existsSync(env.AIUSAGE_LEDGER_DB) && fs.existsSync(env.AIUSAGE_UI_DATA_DIR));

  const purgedAll = run(init, "--uninstall", "--purge", "--purge-data");
  assert.equal(purgedAll.status, 0, purgedAll.stderr);
  assert.match(purgedAll.stdout, /Data\s+│ ✓ Removed/);
  assert.equal(fs.existsSync(dataDir), false);
  assert.equal(fs.existsSync(env.AIUSAGE_LEDGER_DB), false);
  assert.equal(fs.existsSync(env.AIUSAGE_UI_DATA_DIR), false);

  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(staged, "unrelated.txt"), "keep");
  const refused = run(init, "--uninstall", "--purge");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /unrecognized dashboard directory/);
  assert.ok(fs.existsSync(path.join(staged, "unrelated.txt")));
});

test("purge-data checks the external UI directory before removing anything", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const checkout = cliCheckout(home, env);
  const init = path.join(checkout, "scripts/init.sh");
  const ui = env.AIUSAGE_UI_DATA_DIR;
  const mixed = path.join(home, "mixed");
  const extra = path.join(home, "extra-schema");
  const fake = path.join(home, "other");
  const redirected = path.join(home, "redirected");
  const linkedDb = path.join(home, "linked-db");
  const protectedFile = path.join(home, "keep");
  fs.writeFileSync(protectedFile, "keep");
  fs.writeFileSync(env.AIUSAGE_LEDGER_DB, "existing ledger");
  for (const dataDir of [ui, mixed, extra]) require("../dashboard/auth.js").createAuth({ dataDir }).close();
  fs.writeFileSync(path.join(mixed, ".unrelated"), "keep");
  const extraDb = new DatabaseSync(path.join(extra, "auth.sqlite3"));
  try { extraDb.exec("CREATE VIEW unrelated AS SELECT 1"); }
  finally { extraDb.close(); }
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, "auth.sqlite3"), "another app", { mode: 0o600 });
  fs.symlinkSync(home, redirected);
  fs.mkdirSync(linkedDb);
  fs.symlinkSync(path.join(ui, "auth.sqlite3"), path.join(linkedDb, "auth.sqlite3"));
  const args = ["--uninstall", "--purge", "--purge-data"];
  for (const dir of [home, checkout, mixed, extra, fake, redirected, path.join(redirected, "ui"),
    linkedDb, ui + "/../ui", home + "/.ai/aiusage/../../ui"]) {
    env.AIUSAGE_UI_DATA_DIR = dir;
    for (const flags of [["--dry-run"], []]) {
      const result = run(init, ...args, ...flags);
      assert.notEqual(result.status, 0, dir);
      assert.match(result.stderr, /AIUSAGE_UI_DATA_DIR/);
      assert.ok(fs.existsSync(init));
      assert.equal(fs.readFileSync(protectedFile, "utf8"), "keep");
      assert.equal(fs.readFileSync(env.AIUSAGE_LEDGER_DB, "utf8"), "existing ledger");
      assert.equal(fs.readFileSync(path.join(mixed, ".unrelated"), "utf8"), "keep");
      assert.ok(fs.existsSync(path.join(ui, "auth.sqlite3")));
      assert.ok(fs.existsSync(path.join(extra, "auth.sqlite3")));
    }
  }
  env.AIUSAGE_UI_DATA_DIR = ui;
  const dry = run(init, ...args, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /UI state\s+│ ~ Would remove/);
  assert.deepEqual(fs.readdirSync(ui), ["auth.sqlite3"]);
  const oldDb = new DatabaseSync(path.join(ui, "auth.sqlite3"));
  try { oldDb.exec("ALTER TABLE widget_access DROP COLUMN leaders"); }
  finally { oldDb.close(); }
  const removed = run(init, ...args);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(ui), false);
  assert.ok(fs.existsSync(path.join(extra, "auth.sqlite3")));
});

test("global install explains missing tools before creating any targets", { skip }, (t) => {
  const { home, env } = sandbox(t);
  env.AIUSAGE_INSTALL_PREFIX = path.join(home, "prefix");
  env.PATH = home;
  fs.symlinkSync("/usr/bin/dirname", path.join(home, "dirname"));
  for (const tool of ["git", "tar", "rsync"]) {
    const failed = spawnSync("/bin/bash", [path.join(root, "scripts/init.sh"), "--global"], { env, encoding: "utf8" });
    assert.notEqual(failed.status, 0);
    assert.ok(failed.stderr.includes("Install " + tool), failed.stderr);
    assert.equal(fs.existsSync(env.AIUSAGE_INSTALL_PREFIX), false);
    fs.symlinkSync("/bin/bash", path.join(home, tool));
  }
});

test("only protected changes under the default global prefix request sudo", {
  skip: skip || process.getuid?.() === 0,
}, (t) => {
  const { home, env, run } = sandbox(t);
  if (run("-c", "command -v rsync").status !== 0) return t.skip("rsync unavailable");
  const init = path.join(cliCheckout(home, env), "scripts/init.sh");
  const prefix = path.join(home, "prefix");
  const bin = path.join(prefix, "bin");
  const lib = path.join(prefix, "lib");
  const primary = path.join(bin, "abacat");
  const legacy = path.join(bin, "aiusage");
  const release = path.join(lib, "aiusage");
  const trace = path.join(home, "privileged");
  // Exercise the default-prefix gate without touching the host prefix or sudo.
  const installer = fs.readFileSync(init, "utf8")
    .replaceAll("/usr/local", "${HOME}/prefix")
    .replaceAll("/usr/bin/sudo", '"$HOME/commands/sudo"');
  assert.doesNotMatch(installer, /\/usr\/(?:local|bin\/sudo)/);
  fs.writeFileSync(init, installer);
  fs.writeFileSync(path.join(home, "commands/sudo"), `#!/bin/bash
set -eu
echo "$*" >> "$HOME/privileged"
[[ -z "\${DENY_APPROVAL:-}" ]] || exit 1
target="\${!#}"
case "$1:$target" in
  /usr/bin/install:"$HOME/prefix/lib/aiusage"|/usr/bin/install:"$HOME/prefix/bin/abacat"|/bin/rm:"$HOME/prefix/bin/aiusage"|/bin/rm:"$HOME/prefix/bin/abacat") ;;
  *) exit 2 ;;
esac
parent="\${target%/*}"
chmod u+w "$parent"
trap 'chmod u-w "$parent"' EXIT
"$@"
`, { mode: 0o700 });

  const install = (...args) => {
    const result = run(init, ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  install();
  install();
  install("--uninstall");
  install("--global");
  install("--global", "--uninstall");
  assert.equal(fs.existsSync(trace), false);
  fs.rmSync(release, { recursive: true });
  fs.writeFileSync(legacy, '#!/usr/bin/env bash\nexec "' + release + '/scripts/usage.sh" "$@"\n', { mode: 0o755 });
  fs.chmodSync(lib, 0o555);
  fs.chmodSync(bin, 0o555);
  try {
    const preview = install("--global", "--dry-run");
    for (const [verb, target] of [["create", release], ["install", primary], ["remove", legacy]]) {
      assert.ok(preview.includes(`Requires sudo: ${verb} ${target}`), preview);
    }
    assert.equal(fs.existsSync(trace), false);
    env.DENY_APPROVAL = "1";
    const denied = run(init, "--global");
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /administrator approval/);
    assert.doesNotMatch(denied.stdout, /\[OK\]/);
    assert.ok(fs.existsSync(legacy));
    assert.equal(fs.existsSync(primary), false);
    delete env.DENY_APPROVAL;
    fs.unlinkSync(trace);
    install("--global");
    const calls = fs.readFileSync(trace, "utf8").trim().split("\n");
    assert.equal(calls.length, 3);
    assert.ok(calls[0].endsWith(" " + release) && calls[1].endsWith(" " + primary));
    assert.equal(calls[2], "/bin/rm -- " + legacy);
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(run(primary, "--version").stdout.trim(), version);
    fs.unlinkSync(trace);
    fs.chmodSync(bin, 0o755);
    fs.symlinkSync(path.join(release, "scripts/usage.sh"), legacy);
    fs.chmodSync(bin, 0o555);
    install("--global");
    install("--global", "--code-only");
    assert.ok(fs.lstatSync(legacy).isSymbolicLink());
    assert.doesNotMatch(install("--global", "--dry-run"), /Requires sudo/);
    assert.match(install("--global", "--uninstall", "--dry-run"), /Requires sudo: remove/);
    assert.equal(fs.existsSync(trace), false);
    install("--global", "--uninstall");
    assert.ok(fs.lstatSync(legacy).isSymbolicLink());
    assert.equal(fs.readFileSync(trace, "utf8").trim(), "/bin/rm -- " + primary);
    fs.unlinkSync(trace);
    const custom = env.AIUSAGE_INSTALL_PREFIX = path.join(home, "other-prefix");
    fs.mkdirSync(custom, { mode: 0o555 });
    try {
      const blocked = run(init, "--global");
      assert.notEqual(blocked.status, 0);
      assert.match(blocked.stderr, /writable installation directory/);
      assert.equal(fs.existsSync(trace), false);
    } finally {
      fs.chmodSync(custom, 0o755);
    }
  } finally {
    fs.chmodSync(bin, 0o755);
    fs.chmodSync(lib, 0o755);
  }
});

test("global preview prunes old modules in its plan and preserves mutable paths", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  if (run("-c", "command -v rsync").status !== 0) return t.skip("rsync unavailable");
  const prefix = path.join(home, "prefix");
  const destination = path.join(prefix, "lib", "aiusage");
  for (const dir of [path.join(destination, "config"),
    path.join(destination, "node_modules", "ccusage")]) fs.mkdirSync(dir, { recursive: true });
  const checkout = cliCheckout(home, env);
  fs.writeFileSync(path.join(destination, ".aiusage-install"), "aiusage shared release v1\n");
  fs.writeFileSync(path.join(destination, "node_modules", "ccusage", "obsolete.js"), "legacy");
  fs.writeFileSync(path.join(destination, "config", "instance.env"), "private-local-setting");
  env.AIUSAGE_INSTALL_PREFIX = prefix;

  const result = run(path.join(checkout, "scripts/init.sh"), "--global", "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\*deleting\s+node_modules\/ccusage\/obsolete\.js/);
  assert.doesNotMatch(result.stdout, /deleting.*config\/instance\.env/);
  assert.deepEqual(fs.readdirSync(destination).sort(), [".aiusage-install", "config", "node_modules"]);
  assert.equal(fs.readFileSync(path.join(destination, "config", "instance.env"), "utf8"), "private-local-setting");

  const wrapper = path.join(prefix, "bin", "aiusage");
  fs.mkdirSync(path.dirname(wrapper));
  const quoted = '#!/usr/bin/env bash\nexec "' + destination + '/scripts/usage.sh" "$@"\n';
  fs.writeFileSync(wrapper, quoted, { mode: 0o755 });
  const init = path.join(checkout, "scripts/init.sh");
  const primary = path.join(prefix, "bin", "abacat");
  const missing = run(init, "--global", "--code-only");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--code-only/);
  assert.equal(fs.existsSync(path.join(destination, "ledger.js")), false);
  fs.writeFileSync(primary, quoted, { mode: 0o755 });
  const inode = fs.statSync(primary).ino;
  const preview = run(init, "--global", "--code-only", "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes(primary));
  assert.ok(!preview.stdout.includes(wrapper));
  assert.equal(fs.existsSync(path.join(destination, "ledger.js")), false);
  const oldInode = fs.statSync(wrapper).ino;
  fs.chmodSync(path.dirname(primary), 0o555);
  try {
    const upgrade = run(init, "--global", "--code-only");
    assert.equal(upgrade.status, 0, upgrade.stderr);
  } finally {
    fs.chmodSync(path.dirname(primary), 0o755);
  }
  assert.equal(fs.statSync(primary).ino, inode);
  assert.equal(fs.statSync(wrapper).ino, oldInode);
  assert.equal(fs.readFileSync(wrapper, "utf8"), quoted);
  assert.equal(run(primary, "--version").stdout.trim(), version);
  const install = run(init, "--global");
  assert.equal(install.status, 0, install.stderr);
  assert.equal(fs.existsSync(wrapper), false);
  assert.equal(fs.statSync(primary).ino, inode);
  assert.equal(run(primary, "--version").stdout.trim(), version);
  assert.ok(fs.existsSync(path.join(destination, "ledger.js")));
  assert.equal(fs.readFileSync(path.join(destination, ".aiusage-install"), "utf8"), "aiusage shared release v1\n");
});

test("code-only requires an existing shared install with a valid executable", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const prefix = env.AIUSAGE_INSTALL_PREFIX = path.join(home, "prefix");
  const init = path.join(root, "scripts/init.sh");
  for (const args of [[], ["--global", "--uninstall"], ["--global"], ["--global", "--dry-run"]]) {
    const invalid = run(init, "--code-only", ...args);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /--code-only/);
    assert.equal(fs.existsSync(prefix), false);
  }
  const dest = path.join(prefix, "lib/aiusage");
  const bin = path.join(prefix, "bin");
  fs.mkdirSync(dest, { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(dest, ".aiusage-install"), "aiusage shared release v1\n");
  const wrapper = path.join(bin, "abacat");
  fs.writeFileSync(wrapper, '#!/usr/bin/env bash\nexec "' + dest + '/scripts/usage.sh" "$@"\n', { mode: 0o644 });
  const rejected = run(init, "--global", "--code-only");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /--code-only/);
  assert.deepEqual(fs.readdirSync(dest), [".aiusage-install"]);

  if (run("-c", "command -v rsync").status !== 0) return;
  fs.chmodSync(wrapper, 0o755);
  const marker = path.join(dest, ".aiusage-install");
  const unrelated = path.join(home, "unrelated");
  fs.renameSync(marker, unrelated);
  fs.symlinkSync(unrelated, marker);
  for (const mode of [[], ["--code-only"]]) {
    const unsafe = run(init, "--global", ...mode, "--dry-run");
    assert.notEqual(unsafe.status, 0);
    assert.match(unsafe.stderr, /Unrecognized installation marker/);
    assert.deepEqual(fs.readdirSync(dest), [".aiusage-install"]);
  }
});

test("an unrelated command cannot authorize pruning a markerless shared directory", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  if (run("-c", "command -v rsync").status !== 0) return t.skip("rsync unavailable");
  const prefix = env.AIUSAGE_INSTALL_PREFIX = path.join(home, "prefix");
  const release = path.join(prefix, "lib/aiusage");
  const other = path.join(prefix, "bin/aiusage");
  fs.mkdirSync(release, { recursive: true });
  fs.mkdirSync(path.dirname(other));
  fs.writeFileSync(path.join(release, "usage.sh"), "private");
  fs.writeFileSync(path.join(release, "report.js"), "private");
  fs.writeFileSync(other, "another CLI");
  const failed = run(path.join(root, "scripts/init.sh"), "--global", "--dry-run");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /unrecognized shared directory/);
  assert.equal(fs.readFileSync(other, "utf8"), "another CLI");
});

test("global install checks the archive before touching a shared release", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  if (run("-c", "command -v rsync").status !== 0) return t.skip("rsync unavailable");
  const checkout = cliCheckout(home, env);
  const init = path.join(checkout, "scripts/init.sh");
  const archive = env.AIUSAGE_TEST_ARCHIVE = path.join(home, "archive");
  const prefix = env.AIUSAGE_INSTALL_PREFIX = path.join(home, "shared prefix");
  const dest = path.join(prefix, "lib/aiusage");
  env.TMPDIR = path.join(home, "temp");
  fs.mkdirSync(env.TMPDIR);
  fs.cpSync(checkout, archive, { recursive: true });
  fs.mkdirSync(path.join(dest, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dest, ".aiusage-install"), "aiusage shared release v1\n");
  fs.writeFileSync(path.join(dest, "scripts/usage.sh"), "previous release");
  fs.unlinkSync(path.join(archive, "lib/ledger-store.js"));
  for (const extra of [["--dry-run"], []]) {
    const failed = run(init, "--global", ...extra);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /ledger-store/);
    assert.deepEqual(fs.readdirSync(env.TMPDIR), []);
    assert.deepEqual(fs.readdirSync(dest).sort(), [".aiusage-install", "scripts"]);
    assert.equal(fs.readFileSync(path.join(dest, "scripts/usage.sh"), "utf8"), "previous release");
    assert.equal(fs.existsSync(path.join(prefix, "bin")), false);
  }
  fs.renameSync(path.join(checkout, "lib/ledger-store.js"), path.join(archive, "lib/ledger-store.js"));
  fs.unlinkSync(path.join(checkout, "scripts/usage.sh"));
  const installed = run(init, "--global");
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(fs.readdirSync(env.TMPDIR), []);
  const link = path.join(prefix, "bin", "abacat");
  assert.match(run(link, "ledger", "sync", "--help").stdout, /^Usage: abacat ledger sync/);
  assert.equal(fs.existsSync(path.join(prefix, "bin", "aiusage")), false);
  assert.equal(run(init, "--global", "--uninstall", "--dry-run").status, 0);
  assert.ok(fs.existsSync(link));
  assert.equal(run(init, "--global", "--uninstall").status, 0);
  assert.ok(fs.existsSync(path.join(dest, "scripts/usage.sh")));
  assert.equal(fs.existsSync(link), false);
  const purgedGlobal = run(init, "--global", "--uninstall", "--purge");
  assert.equal(purgedGlobal.status, 0, purgedGlobal.stderr);
  assert.match(purgedGlobal.stdout, /Shared code\s+│ ✓ Removed/);
  assert.equal(fs.existsSync(dest), false);
});

function dashboardCheckout(home, env) {
  const checkout = cliCheckout(home, env);
  fs.mkdirSync(path.join(checkout, ".git"));
  for (const file of ["manage.sh", "dashboard/manage.sh", "dashboard/deploy"]) {
    fs.cpSync(path.join(root, file), path.join(checkout, file), { recursive: true });
  }
  return checkout;
}

test("management help stays short and requires no instance configuration", { skip }, t => {
  const { home, env, run } = sandbox(t);
  const checkout = dashboardCheckout(home, env);
  const manager = path.join(checkout, "manage.sh");
  fs.mkdirSync(path.join(checkout, "config"));
  fs.writeFileSync(path.join(checkout, "config/instance.env"), "INVALID=1\n");
  for (const args of [[], ["status"], ["deploy-client"], ["init"], ["stage"], ["deploy-local"], ["deploy-ui"]]) {
    const help = run(manager, ...args, "-h");
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stdout, run(manager, ...args, "--help").stdout);
    assert.ok(help.stdout.trim().split("\n").every(line => line.length <= 80));
    assert.ok(help.stdout.trim().split("\n").length <= 16);
    if (["status", "deploy-client", undefined].includes(args[0])) assert.match(help.stdout, /USER@HOST/);
    if (!args.length) {
      assert.match(help.stdout, /status/);
      assert.match(help.stdout, /deploy-client/);
      assert.match(help.stdout, /deploy-ui \[--dry-run\]/);
      assert.match(help.stdout, /init \[--password-stdin\]/);
      assert.match(help.stdout, /stage \[--dry-run\]/);
    }
  }
  assert.equal(fs.existsSync(path.join(home, ".ai")), false);
});

test("the ZIP explains how to open the local dashboard", { skip }, t => {
  const { home, env, run } = sandbox(t);
  const checkout = dashboardCheckout(home, env);
  fs.rmdirSync(path.join(checkout, ".git"));
  fs.writeFileSync(path.join(home, "commands/git"), "#!/bin/bash\ntouch \"$HOME/unexpected-git\"\n");
  const result = run(path.join(checkout, "manage.sh"), "stage");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Abacat Git checkout/);
  assert.match(result.stderr, /node bin\/abacat\.js start/);
  assert.equal(fs.existsSync(path.join(home, "unexpected-git")), false);
  assert.equal(fs.existsSync(path.join(home, ".local")), false);
});

test("dashboard init previews an empty home, keeps state and reloads a changed port", { skip }, t => {
  const { home, env, run } = sandbox(t);
  if (run("-c", "command -v rsync").status !== 0) return t.skip("rsync unavailable");
  const checkout = dashboardCheckout(home, env);
  // Exercise the real release, password and job selection paths without touching the host supervisor.
  fs.appendFileSync(path.join(checkout, "dashboard/deploy/user-jobs.sh"), `
PLIST="$HOME/fixture.plist"
uname() { echo Darwin; }
system_managed() { return 1; }
require_dashboard_login() {
    [[ ! -f "$HOME/no-login" ]] || { log_error "Log in to macOS first."; return 1; }
}
check_port() { return 0; }
ui_user_installed() { [[ -f "$ROOT/config/fixture-job" ]]; }
ui_user_install() { touch "$ROOT/config/fixture-job"; UI_USER_JOBS_CHANGED=false; }
ui_user_pid() { [[ -f "$HOME/fixture-port" ]] && echo 1234; }
listener_pid() { [[ -f "$HOME/fixture-port" && "$(<"$HOME/fixture-port")" == "$PORT" ]]; }
check_health() { listener_pid; }
ui_user_running() { listener_pid; }
ui_user_disabled() { return 1; }
rc_read() { rc_reset; }
cmd_start() { echo start >> "$HOME/calls"; echo "$PORT" > "$HOME/fixture-port"; }
cmd_restart() { echo restart >> "$HOME/calls"; echo "$PORT" > "$HOME/fixture-port"; }
`);
  const manager = path.join(checkout, "manage.sh");
  const staged = path.join(home, ".local/share/aiusage-dashboard");
  const state = path.join(home, ".ai/aiusage");
  const preview = run(manager, "stage", "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes(staged));
  assert.equal(fs.existsSync(path.join(home, ".local")), false);
  assert.equal(fs.existsSync(state), false);
  const absent = run(manager, "status");
  assert.notEqual(absent.status, 0);
  assert.ok(absent.stdout.includes(staged));
  assert.match(absent.stdout, /not installed/);
  assert.equal(fs.existsSync(staged), false);
  fs.writeFileSync(path.join(home, "no-login"), "");
  const noLogin = run(manager, "init", "--password-stdin");
  assert.notEqual(noLogin.status, 0);
  assert.match(noLogin.stderr, /Log in to macOS/);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(fs.existsSync(state), false);
  fs.unlinkSync(path.join(home, "no-login"));
  const password = randomBytes(24).toString("hex");
  const first = spawnSync("bash", [manager, "init", "--password-stdin"], {
    env, input: password + "\n", encoding: "utf8", timeout: 15000,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(![first.stdout, first.stderr].join("").includes(password));
  assert.match(first.stdout, /Dashboard password initialized/);
  assert.match(first.stdout, /Dashboard URL: http:\/\/localhost:8400/);
  assert.ok(fs.existsSync(path.join(state, "ui/auth.sqlite3")));
  assert.equal(fs.statSync(path.join(staged, "logs")).mode & 0o777, 0o700);
  fs.chmodSync(path.join(staged, "logs"), 0o755);
  const ledger = path.join(state, "ledger.sqlite3");
  fs.writeFileSync(ledger, "existing ledger");
  const second = run(manager, "init");
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /password already set/);
  assert.equal(fs.statSync(path.join(staged, "logs")).mode & 0o777, 0o700);
  fs.writeFileSync(path.join(state, "instance.env"), "AIUSAGE_DASHBOARD_PORT=8567\nAIUSAGE_TUNNEL_MODE=\n");
  const changed = run(manager, "init");
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /Dashboard URL: http:\/\/localhost:8567/);
  for (const entry of [manager, path.join(staged, "manage.sh")]) {
    const status = run(entry, "status");
    assert.equal(status.status, 0, status.stderr);
    assert.ok(status.stdout.includes(staged));
    assert.ok(status.stdout.includes(path.join(state, "ui")));
    assert.match(status.stdout, /Health: OK/);
    const json = run(entry, "status", "--json");
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).root, staged);
  }
  assert.equal(fs.readFileSync(path.join(home, "calls"), "utf8"), "start\nstart\nrestart\n");
  assert.equal(fs.readFileSync(ledger, "utf8"), "existing ledger");
  const worker = "dashboard/public/sw.js";
  fs.unlinkSync(path.join(checkout, worker));
  const broken = run(manager, "init");
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /incomplete/);
  assert.equal(fs.readFileSync(path.join(staged, worker), "utf8"), fs.readFileSync(path.join(root, worker), "utf8"));
  assert.equal(fs.readFileSync(path.join(home, "calls"), "utf8"), "start\nstart\nrestart\n");
  // A second checkout can locate the instance but have different defaults.
  fs.writeFileSync(path.join(staged, "config/instance.env"), "AIUSAGE_DASHBOARD_PORT=8567\n");
  fs.unlinkSync(path.join(state, "instance.env"));
  const fromCheckout = run(manager, "status", "--json");
  assert.equal(fromCheckout.status, 0, fromCheckout.stdout);
  assert.equal(JSON.parse(fromCheckout.stdout).url, "http://localhost:8567");
});

test("dashboard stage preview checks target identity and leaves its local config intact", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  if (run("-c", "command -v rsync").status !== 0) return t.skip("rsync unavailable");
  const checkout = dashboardCheckout(home, env);
  const stage = path.join(home, "staged dashboard");
  fs.mkdirSync(path.join(checkout, "config"));
  const config = `AIUSAGE_DASHBOARD_ROOT=${stage}\n`;
  fs.writeFileSync(path.join(checkout, "config", "instance.env"), config);
  const args = [path.join(checkout, "manage.sh"), "stage", "--dry-run"];

  const redirected = path.join(home, "redirected");
  fs.mkdirSync(redirected);
  fs.symlinkSync(redirected, stage);
  fs.writeFileSync(path.join(checkout, "config", "instance.env"), `AIUSAGE_DASHBOARD_ROOT=${stage}/missing\n`);
  for (const options of [["--dry-run"], []]) {
    const unsafe = run(args[0], "stage", ...options);
    assert.notEqual(unsafe.status, 0);
    assert.match(unsafe.stderr, /symbolic links/);
  }
  assert.deepEqual(fs.readdirSync(redirected), []);
  fs.unlinkSync(stage);
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(checkout, "config", "instance.env"), config);
  fs.writeFileSync(path.join(stage, "unrelated"), "owner data");
  const denied = run(...args);
  assert.equal(denied.status, 1, denied.stderr);
  assert.match(denied.stderr, /unrecognized stage directory/);
  fs.unlinkSync(path.join(stage, "unrelated"));
  fs.mkdirSync(path.join(stage, "dashboard", "deploy"), { recursive: true });
  fs.mkdirSync(path.join(stage, "config"));
  fs.writeFileSync(path.join(stage, "dashboard", "manage.sh"), "previous release");
  const stale = path.join(stage, "dashboard", "deploy", "legacy.plist");
  fs.writeFileSync(stale, "obsolete code");
  fs.writeFileSync(path.join(stage, "REVISION"), "b".repeat(40));
  fs.writeFileSync(path.join(stage, "config", "env"), "production\n");
  const stageConfig = path.join(stage, "config", "instance.env");
  fs.writeFileSync(stageConfig, config);
  const preview = run(...args);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /\*deleting\s+dashboard\/deploy\/legacy\.plist/);
  assert.equal(fs.readFileSync(stageConfig, "utf8"), config);
  assert.equal(fs.readFileSync(stale, "utf8"), "obsolete code");

  if (process.platform !== "darwin") return;
  const jobs = path.join(stage, "config", "user-launchd");
  fs.mkdirSync(jobs);
  fs.unlinkSync(stageConfig);
  for (const label of ["org.aiusage.dashboard", "org.aiusage.dashboard-tunnel"]) {
    const plist = `<plist version="1.0"><dict><key>Label</key><string>${label}</string>` +
      `<key>WorkingDirectory</key><string>${stage}</string></dict></plist>`;
    fs.writeFileSync(path.join(jobs, label + ".plist"), plist);
    fs.writeFileSync(path.join(stage, "dashboard", "deploy", label + ".plist"), plist);
  }
  const upgrade = run(args[0], "deploy-local", "--dry-run");
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.match(upgrade.stdout, /dashboard\/cli\.js/);
  assert.doesNotMatch(upgrade.stdout, /dashboard\/(?:manage\.sh|deploy\/org\.aiusage\.dashboard.*\.plist)/);
  assert.equal(fs.existsSync(stageConfig), false);
});

test("system dashboard stop checks the exact launchd override and verifies unload", { skip }, t => {
  const { home, env, run } = sandbox(t);
  const checkout = dashboardCheckout(home, env);
  const manager = path.join(checkout, "manage.sh");
  fs.appendFileSync(path.join(checkout, "dashboard/deploy/user-jobs.sh"), `
PLIST="$HOME/fixture.plist"
system_managed() { return 0; }
recovery_managed() { return 0; }
rc_read() { rc_reset; }
rc_launchd_loaded() { [[ -f "$HOME/loaded" ]]; }
rc_launchd_pid() { return 1; }
function /bin/launchctl() {
    [[ "$*" == "print-disabled system" ]] || return 1
    cat "$HOME/overrides"
}
rc_svc_ctl() {
    case "$1" in
        isdisabled) echo false ;;
        disable)
            echo "$2" >> "$HOME/calls"
            [[ -f "$HOME/stuck" ]] || rm -f "$HOME/loaded" ;;
        *) return 1 ;;
    esac
}
`);
  const overrides = path.join(home, "overrides");
  const loaded = path.join(home, "loaded");
  const stuck = path.join(home, "stuck");
  fs.writeFileSync(loaded, "");
  fs.writeFileSync(stuck, "");
  fs.writeFileSync(overrides, 'disabled services = {\n\t"org.aiusage.dashboard" => disabled\n}\n');
  assert.notEqual(run(manager, "stop").status, 0);
  fs.unlinkSync(stuck);
  const stopped = run(manager, "stop");
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(run(manager, "stop").status, 0);
  assert.equal(fs.readFileSync(path.join(home, "calls"), "utf8"), "org.aiusage.dashboard\n".repeat(2));
  const status = run(manager, "status");
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /stopped \(intentional\)/);
  fs.writeFileSync(overrides, '"org.aiusage.dashboard-tunnel" => disabled\n"org.aiusage.dashboard" => enabled\n');
  assert.notEqual(run(manager, "stop").status, 0);
  assert.notEqual(run(manager, "status").status, 0);
});

test("managed upgrades restore code, revision and service state without collecting runtime files", { skip }, t => {
  const { home, env, run } = sandbox(t);
  if (!fs.existsSync("/usr/bin/lockf")) return t.skip("macOS lockf unavailable");
  if (run("-c", "command -v rsync").status !== 0) return t.skip("rsync unavailable");
  env.TEST_RSYNC_BASE_PATH = env.PATH;
  const checkout = dashboardCheckout(home, env);
  fs.unlinkSync(path.join(home, "commands/git"));
  fs.symlinkSync("/bin/bash", path.join(home, "commands/bash"));
  const git = (...args) => {
    const result = spawnSync("git", ["-C", checkout, ...args], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  fs.appendFileSync(path.join(checkout, "dashboard/deploy/user-jobs.sh"), `
PLIST="$HOME/fixture.plist"
uname() { echo Darwin; }
system_managed() { [[ -f "$PLIST" ]]; }
rc_launchd_loaded() { [[ ! -f "$HOME/manually-stopped" ]]; }
function /bin/launchctl() {
    [[ "$*" == "print-disabled system" ]] || return 1
    if ! rc_launchd_loaded; then echo '"org.aiusage.dashboard" => true'; fi
}
rc_launchd_pid() { if rc_launchd_loaded; then echo 1234; fi; }
check_port() { return 0; }
listener_pid() { dashboard_pid; }
check_health() { [[ "$(<"$ROOT/REVISION")" == "$(<"$HOME/running-revision")" ]]; }
wait_for_health() {
    check_health || return 1
    local expected="new"
    if [[ "$(<"$ROOT/REVISION")" == "$(<"$HOME/original-revision")" ]]; then expected=old; fi
    [[ ! -f "$HOME/fail-$expected-health" ]]
}
rc_svc_ctl() {
    case "$1" in
        isdisabled) echo false ;;
        kickstart)
            cat "$ROOT/REVISION" >> "$HOME/reload-calls"
            cp "$ROOT/REVISION" "$HOME/running-revision" ;;
        *) return 1 ;;
    esac
}
`);
  fs.writeFileSync(path.join(checkout, "dashboard/legacy-release.js"), "// old release\n");
  git("add", "--", ".");
  git("commit", "-m", "first release");
  const oldRevision = git("rev-parse", "HEAD") + "\n";
  const manager = path.join(checkout, "manage.sh");
  const stage = path.join(home, ".local/share/aiusage-dashboard");
  const installed = run(manager, "stage");
  assert.equal(installed.status, 0, installed.stderr);
  fs.writeFileSync(path.join(home, "fixture.plist"), "");
  fs.writeFileSync(path.join(home, "running-revision"), oldRevision);
  fs.writeFileSync(path.join(home, "original-revision"), oldRevision);
  const previous = {
    "config/instance.env": "AIUSAGE_DASHBOARD_PORT=8600\n",
    "config/credentials.json": "existing credentials",
    "data/auth.sqlite3": "existing database",
    "run/push-secret.key": "existing signing key",
    "logs/dashboard.stdout.log": "existing log",
    "dashboard/old.aiusage-signing.pem": "existing key",
    "dashboard/local-note.txt": "untracked owner file",
  };
  for (const [file, contents] of Object.entries(previous)) {
    fs.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
    fs.writeFileSync(path.join(stage, file), contents, { mode: 0o600 });
  }
  const assertPreserved = () => {
    for (const [file, contents] of Object.entries(previous)) {
      assert.equal(fs.readFileSync(path.join(stage, file), "utf8"), contents);
      assert.equal(fs.statSync(path.join(stage, file)).mode & 0o777, 0o600);
    }
  };

  const oldFile = path.join(stage, "dashboard/legacy-release.js");
  const added = "dashboard/new-release/subdir/new.js";
  fs.unlinkSync(path.join(checkout, "dashboard/legacy-release.js"));
  fs.mkdirSync(path.dirname(path.join(checkout, added)), { recursive: true });
  fs.writeFileSync(path.join(checkout, added), "// new release\n");
  git("add", "--", ".");
  git("commit", "-m", "new release");
  const newRevision = git("rev-parse", "HEAD") + "\n";
  const revision = () => fs.readFileSync(path.join(stage, "REVISION"), "utf8");
  const verification = path.join(stage, "config/.dashboard-upgrade");
  const calls = path.join(home, "reload-calls");

  const preview = run(manager, "deploy-local", "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /\*deleting +dashboard\/legacy-release\.js/);
  assert.ok(preview.stdout.includes(added));
  assert.equal(fs.existsSync(verification), false);
  assert.equal(fs.existsSync(calls), false);

  const lock = path.join(stage, "config/.dashboard-upgrade.lock");
  const concurrent = run("-c", 'exec 8>>"$1"; /usr/bin/lockf -t 0 8 && bash "$2" deploy-local',
    "test", lock, manager);
  assert.notEqual(concurrent.status, 0);
  assert.match(concurrent.stderr, /Another dashboard upgrade or recovery is in progress/);
  assert.equal(revision(), oldRevision);
  assert.equal(fs.existsSync(verification), false);

  fs.mkdirSync(path.dirname(path.join(stage, added)), { recursive: true });
  fs.writeFileSync(path.join(stage, added), "do not overwrite");
  const collision = run(manager, "deploy-local");
  assert.notEqual(collision.status, 0);
  assert.match(collision.stderr, /Refusing to replace an untracked file/);
  assert.equal(fs.readFileSync(path.join(stage, added), "utf8"), "do not overwrite");
  fs.unlinkSync(path.join(stage, added));
  assert.equal(fs.existsSync(calls), false);

  const transfer = path.join(home, "commands/rsync");
  fs.writeFileSync(transfer, `#!/bin/bash
for arg in "$@"; do src="$dst"; dst="$arg"; done
if [[ "$src" == */next/ && "$dst" == "$HOME/.local/share/aiusage-dashboard/" ]]; then
    file="${added}"
    cp "$src/$file" "$dst/$file" || exit 25
    exit 23
fi
PATH="$TEST_RSYNC_BASE_PATH" exec rsync "$@"
`, { mode: 0o700 });
  const partial = run(manager, "deploy-local");
  assert.equal(partial.status, 23, partial.stderr);
  assert.match(partial.stderr, /Restored dashboard release .* \(running\)/);
  assert.equal(revision(), oldRevision);
  assert.equal(fs.existsSync(path.join(stage, added)), false);
  assert.equal(fs.existsSync(verification), false);
  assertPreserved();
  fs.unlinkSync(transfer);
  fs.unlinkSync(calls);

  fs.writeFileSync(path.join(home, "fail-new-health"), "");
  const failed = run(manager, "deploy-local");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Restored dashboard release .* \(running\)/);
  assert.equal(fs.readFileSync(calls, "utf8"), newRevision + oldRevision);
  assert.equal(fs.readFileSync(path.join(home, "running-revision"), "utf8"), oldRevision);
  assert.equal(revision(), oldRevision);
  assert.equal(fs.readFileSync(oldFile, "utf8"), "// old release\n");
  assert.equal(fs.existsSync(path.join(stage, added)), false);
  assert.equal(fs.existsSync(verification), false);
  assertPreserved();

  fs.writeFileSync(path.join(home, "fail-old-health"), "");
  const stuck = run(manager, "deploy-local");
  assert.notEqual(stuck.status, 0);
  assert.match(stuck.stderr, /Recovery files .*\.dashboard-upgrade/);
  assert.match(stuck.stderr, /deploy-local --recover/);
  assert.equal(fs.readFileSync(path.join(verification, "code/dashboard/legacy-release.js"), "utf8"), "// old release\n");
  for (const file of Object.keys(previous)) assert.equal(fs.existsSync(path.join(verification, "code", file)), false);
  assert.match(run(manager, "deploy-local").stderr, /deploy-local --recover/);
  fs.unlinkSync(path.join(home, "fail-old-health"));
  const recovered = run(manager, "deploy-local", "--recover");
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(fs.existsSync(verification), false);
  assert.equal(revision(), oldRevision);
  assertPreserved();

  fs.writeFileSync(path.join(home, "manually-stopped"), "");
  fs.mkdirSync(verification);
  fs.writeFileSync(path.join(verification, "preparing"), "");
  const reloads = fs.readFileSync(calls, "utf8");
  const stopped = run(manager, "deploy-local");
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /installed \(stopped\)/);
  assert.equal(fs.readFileSync(calls, "utf8"), reloads);
  assert.equal(revision(), newRevision);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.readFileSync(path.join(stage, added), "utf8"), "// new release\n");
  assertPreserved();
});

test("managed jobs render literal instance values and require Access for a tunnel", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const config = path.join(home, "config");
  fs.mkdirSync(config);
  fs.mkdirSync(path.join(home, "dashboard"));
  fs.symlinkSync(path.join(root, "bin"), path.join(home, "bin"));
  fs.symlinkSync(path.join(root, "dashboard", "deploy"), path.join(home, "dashboard", "deploy"));
  const instance = path.join(config, "instance.env");
  env.AIUSAGE_TEST_INSTANCE = home;
  const options = [
    `AIUSAGE_DASHBOARD_DATA_DIR=${home}/a & b`,
    "AIUSAGE_DASHBOARD_LABEL=org.example.deployment",
    "AIUSAGE_DASHBOARD_PORT=8502",
    "AIUSAGE_DASHBOARD_ORIGIN=https://usage.example.test",
    "AIUSAGE_TUNNEL_NAME=dashboard-test",
  ];
  fs.writeFileSync(instance, options.join("\n"));
  const render = `
    set -euo pipefail
    ROOT="$AIUSAGE_TEST_INSTANCE"
    log_error() { printf '%s\\n' "$*" >&2; }
    source "$ROOT/dashboard/deploy/instance.sh"
    load_instance
    render_job dashboard user true
  `;
  const denied = run("-c", render);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /Configure Cloudflare Access/);
  fs.appendFileSync(instance, "\nAIUSAGE_CLOUDFLARE_ACCESS_CONFIGURED=true\n");
  const result = run("-c", render);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /<string>org\.example\.deployment<\/string>/);
  assert.match(result.stdout, /<string>--port<\/string>\s*<string>8502<\/string>/);
  assert.match(result.stdout, /<string>--data-dir<\/string>\s*<string>.*a &amp; b<\/string>/);
  assert.match(result.stdout, /<string>--trusted-proxy<\/string>/);
  assert.doesNotMatch(result.stdout, /<key>UserName<\/key>|{{\w+}}/);

  if (process.platform === "darwin") {
    const bin = path.join(home, ".local/share/mise/installs/node/24/bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
    const managed = run("-c", render);
    assert.equal(managed.status, 0, managed.stderr);
    assert.ok(managed.stdout.includes(`<string>${bin}/node</string>`));
    assert.ok(managed.stdout.includes(`<string>${bin}:`));
    env.PATH = "/usr/bin:/bin";
    for (const args of [["scripts/init.sh", "--dry-run"], ["scripts/usage.sh", "ui", "--help"]]) {
      const check = run(path.join(root, args[0]), ...args.slice(1));
      assert.equal(check.status, 0, check.stderr);
    }
  }

  const rotation = run("-c", render.replace("render_job dashboard user true", "render_job rotation user false"));
  assert.equal(rotation.status, 0, rotation.stderr);
  assert.match(rotation.stdout, /<key>KeepAlive<\/key>\s*<false\/>/);
  assert.match(rotation.stdout, /<key>StartInterval<\/key>\s*<integer>900<\/integer>/);
  if (process.platform === "darwin") {
    const plist = path.join(home, "rotation.plist");
    fs.writeFileSync(plist, rotation.stdout);
    const lint = spawnSync("/usr/bin/plutil", ["-lint", plist], { encoding: "utf8" });
    assert.equal(lint.status, 0, lint.stderr || lint.stdout);
  }
});

test("rotation keeps active log descriptors and caps backup count and size", { skip }, (t) => {
  const { home } = sandbox(t);
  const active = path.join(home, "dashboard.stdout.log");
  const fd = fs.openSync(active, "a", 0o600);
  t.after(() => fs.closeSync(fd));
  const limit = 1024 * 1024;
  const rotate = path.join(root, "dashboard", "deploy", "rotate-logs.js");
  const data = Buffer.alloc(limit + 1);
  for (let generation = 1; generation <= 4; generation++) {
    fs.writeSync(fd, data.fill(generation));
    const result = spawnSync(process.execPath, [rotate, home], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.fstatSync(fd).size, 0);
  }
  fs.writeSync(fd, "still writing");
  assert.equal(fs.readFileSync(active, "utf8"), "still writing");
  assert.deepEqual(fs.readdirSync(home).sort(), ["", ".1", ".2", ".3"].map(suffix => "dashboard.stdout.log" + suffix));
  const latest = fs.readFileSync(`${active}.1`);
  assert.equal(latest.length, limit);
  assert.equal(latest[0], 4);
  assert.equal(fs.statSync(`${active}.1`).mode & 0o777, 0o600);
});

test("cross-host deploy pins published main, previews safely and propagates restart failures", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  env.AIUSAGE_INSTALL_PREFIX = path.join(home, "prefix");
  const checkout = path.join(home, "client");
  const remote = path.join(home, "server");
  const trace = path.join(home, "calls");
  const commands = path.join(home, "commands");
  fs.mkdirSync(commands);
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(commands, "ssh"), '#!/bin/bash\nset -eu\n[[ "$5" == user@fixture ]]\ncd "$HOME"\nexec bash -c "$6"\n', { mode: 0o700 });
  env.PATH = commands + ":" + env.PATH;
  const git = (dir, ...args) => {
    const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(checkout, "init", "-b", "main");
  git(checkout, "config", "user.name", "Fixture");
  git(checkout, "config", "user.email", "fixture@example.test");
  fs.writeFileSync(path.join(checkout, ".rsync-exclude"), "/config/\n");
  fs.writeFileSync(path.join(checkout, "manage.sh"), '#!/bin/bash\necho "$*" >> "$HOME/calls"\nexit "${RESTART_RESULT:-0}"\n',
    { mode: 0o700 });
  fs.mkdirSync(path.join(checkout, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(checkout, "scripts/init.sh"), `#!/bin/bash
echo "$*" >> "$HOME/calls"
if [[ "$*" != *--dry-run* && -n "$SHARED_RESULT" ]]; then exit "$SHARED_RESULT"; fi
`, { mode: 0o700 });
  git(checkout, "add", "--", ".rsync-exclude", "manage.sh", "scripts/init.sh");
  git(checkout, "commit", "-m", "base");
  git(home, "clone", checkout, remote);
  const initial = git(remote, "rev-parse", "HEAD");
  fs.appendFileSync(path.join(checkout, ".rsync-exclude"), "/logs/\n");
  git(checkout, "commit", "-am", "new release");
  fs.mkdirSync(path.join(checkout, "config"));
  const cfg = path.join(checkout, "config", "deploy.cfg");
  const write = (target) => fs.writeFileSync(cfg, "env = test\nssh_target = " + target +
    "\nremote_path = server\ninstall_global = true\n");
  const deploy = (...args) => run("-c", 'set -eu; ROOT="$1"; source "$2"; shift 2; log_error() { echo "$*" >&2; }; cmd_deploy "$@"',
    "test", checkout, path.join(root, "dashboard/deploy/remote.sh"), ...args);
  write("localhost");
  assert.match(deploy().stderr, /deploy-local/);
  write("user@fixture; touch ignored");
  assert.notEqual(deploy().status, 0);
  write("user@fixture");
  const guard = path.join(home, "deploy-check.sh");
  git(checkout, "config", "--local", "aiusage.deployCheck", guard);
  assert.match(deploy("-d").stderr, /aiusage.deployCheck/);
  fs.writeFileSync(guard, '_check_deploy_target() { echo "rejected $1" >&2; return 1; }\n');
  assert.match(deploy("-d").stderr, /rejected user@fixture/);
  git(checkout, "config", "--local", "--unset", "aiusage.deployCheck");
  // Model a writable default prefix without granting access to the host installation.
  const remoteScript = path.join(home, "remote.sh");
  fs.writeFileSync(remoteScript, fs.readFileSync(path.join(root, "dashboard/deploy/remote.sh"), "utf8")
    .replaceAll("/usr/local", env.AIUSAGE_INSTALL_PREFIX));
  const defaultDeploy = (...args) => run("-c",
    'set -eu; ROOT="$1"; source "$2"; shift 2; log_error() { echo "$*" >&2; }; unset AIUSAGE_INSTALL_PREFIX; cmd_deploy "$@"',
    "test", checkout, remoteScript, ...args);
  const bin = path.join(env.AIUSAGE_INSTALL_PREFIX, "bin");
  const launch = path.join(env.AIUSAGE_INSTALL_PREFIX, "lib/aiusage/scripts/usage.sh");
  if (process.getuid() !== 0) {
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(path.dirname(launch), { recursive: true });
    fs.writeFileSync(launch, '#!/bin/sh\necho "Usage: abacat [OPTIONS]"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "aiusage"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    for (const fake of [false, true]) {
      if (fake) fs.writeFileSync(path.join(bin, "abacat"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.chmodSync(bin, 0o555);
      try {
        for (const args of [["--dry-run"], []]) {
          const legacy = deploy(...args);
          assert.notEqual(legacy.status, 0);
          assert.match(legacy.stderr, /scripts\/init\.sh --global/);
          assert.equal(git(remote, "rev-parse", "HEAD"), initial);
          assert.equal(fs.existsSync(trace), false);
        }
      } finally {
        fs.chmodSync(bin, 0o755);
      }
    }
  }
  if (fs.existsSync(path.join(bin, "abacat"))) fs.unlinkSync(path.join(bin, "abacat"));
  const dry = defaultDeploy("-d");
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(git(remote, "rev-parse", "HEAD"), initial);
  assert.equal(fs.existsSync(trace), false);
  fs.writeFileSync(path.join(remote, "pending"), "work");
  assert.notEqual(deploy().status, 0);
  fs.unlinkSync(path.join(remote, "pending"));
  env.RESTART_RESULT = "17";
  assert.equal(deploy().status, 17);
  assert.equal(fs.readFileSync(trace, "utf8"), "--global --dry-run\ndeploy-local\n");
  delete env.RESTART_RESULT;
  const applied = defaultDeploy();
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(git(remote, "rev-parse", "HEAD"), git(checkout, "rev-parse", "HEAD"));
  assert.equal(fs.readFileSync(trace, "utf8"), "--global --dry-run\ndeploy-local\n".repeat(2) + "--global\n");
  if (process.getuid() === 0) return;
  fs.writeFileSync(path.join(bin, "abacat"), '#!/usr/bin/env bash\nexec "' + launch + '" "$@"\n', { mode: 0o755 });
  fs.chmodSync(bin, 0o555);
  try {
    const protectedInstall = deploy();
    assert.equal(protectedInstall.status, 0, protectedInstall.stderr);
    assert.match(fs.readFileSync(trace, "utf8"), /--global --code-only --dry-run\ndeploy-local\n--global --code-only\n$/);
  } finally {
    fs.chmodSync(bin, 0o755);
  }
  env.SHARED_RESULT = "27";
  const sharedFailed = deploy();
  assert.equal(sharedFailed.status, 27);
  assert.match(sharedFailed.stderr, /Dashboard deployment succeeded. The shared CLI update failed./);
  const deployUi = (...args) => run("-c",
    'set -eu; ROOT="$1"; source "$2"; shift 2; log_error() { echo "$*" >&2; }; deploy_ui_usage() { echo "Usage: deploy-ui"; }; cmd_deploy_ui "$@"',
    "test", checkout, path.join(root, "dashboard/deploy/remote.sh"), ...args);
  fs.writeFileSync(trace, "");
  const uiPreview = deployUi("-d");
  assert.equal(uiPreview.status, 0, uiPreview.stderr);
  assert.match(uiPreview.stdout, /Shared CLI: false\./);
  assert.equal(fs.readFileSync(trace, "utf8"), "deploy-local --dry-run\n");
  fs.writeFileSync(trace, "");
  const uiOnly = deployUi();
  assert.equal(uiOnly.status, 0, uiOnly.stderr);
  assert.equal(fs.readFileSync(trace, "utf8"), "deploy-local\n");
  assert.equal(deployUi("--bad").status, 2);
});

function dashboardFixture(t) {
  const { home, run } = sandbox(t);
  fs.mkdirSync(path.join(home, "config"));
  fs.mkdirSync(path.join(home, "dashboard"));
  fs.symlinkSync(path.join(root, "bin"), path.join(home, "bin"));
  fs.symlinkSync(path.join(root, "dashboard", "deploy"), path.join(home, "dashboard", "deploy"));
  return { home, run, script: (code) => run("-c", `
    set -euo pipefail
    ROOT="$HOME"
    log_error() { echo "$*" >&2; }
    source "$ROOT/dashboard/deploy/instance.sh"
    load_instance
  ` + code) };
}

test("managed dashboard enables anonymous sign-in only on explicit opt-in", { skip }, (t) => {
  const { home, script } = dashboardFixture(t);
  const file = path.join(home, "config", "instance.env");
  const run = () => script('dashboard_args; printf "%s\\n" "${args[@]}"');
  for (const value of [undefined, "", "false", "true"]) {
    if (value !== undefined) fs.writeFileSync(file, `AIUSAGE_DASHBOARD_ALLOW_ANONYMOUS=${value}\n`);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const args = result.stdout.trim().split("\n");
    assert.equal(args.includes("--allow-anonymous"), value === "true");
    assert.ok(!args.includes("--enable-external-api"));
  }
  fs.writeFileSync(file, "AIUSAGE_DASHBOARD_ALLOW_ANONYMOUS=yes\n");
  assert.notEqual(run().status, 0);
});

test("one account config drives the listener and existing tunnel without changing DNS", { skip }, (t) => {
  const { home, script } = dashboardFixture(t);
  const config = path.join(home, ".ai", "aiusage");
  fs.mkdirSync(config, { recursive: true });
  const route = path.join(home, "config", "own-tunnel.yml");
  const id = "11111111-2222-3333-4444-555555555555";
  fs.writeFileSync(path.join(config, "instance.env"), [
    "AIUSAGE_DASHBOARD_ROOT=" + home,
    "AIUSAGE_DASHBOARD_ORIGIN=https://usage.example.test",
    "AIUSAGE_DASHBOARD_PORT=8507",
    "AIUSAGE_TUNNEL_METRICS_PORT=18507",
    "AIUSAGE_TUNNEL_NAME=dedicated",
    "AIUSAGE_TUNNEL_MODE=existing",
  ].join("\n"));
  const setup = `
    source "$ROOT/dashboard/deploy/user-tunnel.sh"
    ui_tunnel_find_bin() { UI_TUNNEL_BIN=/usr/bin/true; }
    ui_tunnel_prepare
    ui_tunnel_publish
    dashboard_args
    declare -p args
  `;
  assert.equal(script(setup).status, 1);
  const previous = "tunnel: " + id + "\nmetrics: 127.0.0.1:18000\ningress:\n  - hostname: ";
  fs.writeFileSync(route, previous + "another.example.test\n");
  assert.equal(script(setup).status, 1);
  fs.writeFileSync(route, previous + "usage.example.test\n");
  assert.equal(script(setup).status, 1);
  fs.appendFileSync(route, "    service: http://127.0.0.1:8100\n  - service: http_status:404\n");
  const result = script(setup);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--port.*8507.*--origin.*usage\.example\.test/);
  const ingress = fs.readFileSync(route, "utf8");
  assert.ok(ingress.includes("tunnel: " + id));
  assert.ok(ingress.includes("metrics: 127.0.0.1:18507"));
  assert.ok(ingress.includes("service: http://127.0.0.1:8507"));
  assert.equal(fs.existsSync(path.join(home, "config", "instance.env")), false);
});

test("stopping waits until launchd has actually removed the login jobs", { skip }, (t) => {
  const { script } = dashboardFixture(t);
  const probe = `
    source "$ROOT/dashboard/deploy/user-jobs.sh"
    require_production() { :; }
    ui_user_installed() { :; }
    ui_user_job_dir() { echo "$HOME/config"; }
    ui_user_deactivate_job() { :; }
    ui_user_print() { [[ "$1" == "$LABEL" && "$polls" -lt 2 ]] || return 1; }
    polls=0
    sleep() { polls=$((polls + 1)); SECONDS=$((SECONDS + step)); }
    ui_user_stop
    echo "polls=$polls"
  `;
  const normal = script("step=1\n" + probe);
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /polls=2/);
  const timeout = script("step=31\n" + probe);
  assert.notEqual(timeout.status, 0);
  assert.match(timeout.stderr, /Timed out waiting/);
});

test("boot installer resolves the configured target and displays the remote hostname", { skip }, (t) => {
  const { home, env, run } = sandbox(t);
  const client = path.join(home, "client");
  const server = path.join(home, "server");
  const entry = path.join(client, "scripts/abacat-install-boot.command");
  for (const dir of [client, server]) {
    fs.mkdirSync(path.join(dir, "config"), { recursive: true });
    fs.mkdirSync(path.join(dir, "dashboard"));
    fs.symlinkSync(path.join(root, "dashboard/deploy"), path.join(dir, "dashboard/deploy"));
  }
  fs.symlinkSync(path.join(root, "bin"), path.join(server, "bin"));
  fs.mkdirSync(path.dirname(entry));
  fs.copyFileSync(path.join(root, "scripts/abacat-install-boot.command"), entry);
  fs.writeFileSync(path.join(client, "config/deploy.cfg"),
    "env = test\nssh_target = user@alias\nremote_path = server\n");
  fs.writeFileSync(path.join(server, "config/instance.env"), "AIUSAGE_DASHBOARD_ROOT=" + home + "\n");
  fs.writeFileSync(path.join(home, "ssh"), `#!/bin/bash
    set -eu
    [[ "$1" == -T && "$6" == user@alias ]]
    cd "$HOME"
    exec /bin/bash -c "$7"
  `, { mode: 0o700 });
  fs.writeFileSync(path.join(home, "hostname"), "#!/bin/bash\necho actual-host\n", { mode: 0o700 });
  fs.writeFileSync(path.join(home, "manage.sh"), `#!/bin/bash
    case "$1" in
      status) echo "Startup: $STARTUP"; echo "Health: OK" ;;
      install-daemon) touch requested; echo 'touch applied' ;;
      *) exit 1 ;;
    esac
  `, { mode: 0o700 });
  env.PATH = home + ":" + env.PATH;
  env.STARTUP = "login (LaunchAgent)";
  const check = run(entry, "--check");
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /actual-host/);
  assert.equal(fs.existsSync(path.join(home, "applied")), false);
  fs.unlinkSync(path.join(home, "requested"));
  env.STARTUP = "boot (LaunchDaemon)";
  const installed = run(entry, "--check");
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /actual-host/);
  assert.equal(fs.existsSync(path.join(home, "requested")), false);
});

test("boot migration renders non-root jobs and rolls back a partial installation", {
  skip: process.platform !== "darwin" || process.getuid?.() === 0,
}, (t) => {
  const { home, run, script } = dashboardFixture(t);
  const generated = script(`
    source "$ROOT/dashboard/deploy/system-jobs.sh"
    require_production() { :; }
    ui_user_installed() { :; }
    ui_user_running() { :; }
    ui_user_keepalive() { echo false; }
    ui_user_domain() { echo system; }
    check_health() { :; }
    rc_launchd_loaded() { return 1; }
    rc_svc_ctl() { :; }
    SVC_CTL=/usr/bin/true
    TUNNEL_NAME=fixture
    cmd_install_daemon
  `);
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal(run("-n", "-c", generated.stdout).status, 0);
  for (const suffix of ["", "-logs", "-tunnel"]) {
    const filename = path.join(home, "config", "org.aiusage.dashboard" + suffix + ".plist");
    const plist = JSON.parse(spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", filename]).stdout);
    assert.equal(plist.UserName, os.userInfo().username);
    assert.equal(plist.WorkingDirectory, home);
    assert.equal(plist.EnvironmentVariables.HOME, home);
    assert.equal(plist.KeepAlive, suffix === "-tunnel");
    assert.equal(plist.RunAtLoad, true);
    if (!suffix) assert.match(plist.ProgramArguments[0], /run-dashboard\.sh$/);
    if (suffix === "-tunnel") assert.match(plist.ProgramArguments[0], /run-user-tunnel\.sh$/);
  }
  fs.writeFileSync(path.join(home, "manage.sh"), '#!/bin/bash\necho "manage $1"\n', { mode: 0o700 });
  fs.mkdirSync(path.join(home, "system"));
  const fake = `sudo() {
    echo "mock $*"
    if [[ "$1" == /usr/bin/install ]]; then touch "\${!#}"; fi
    [[ "$*" != *"bootstrap system "*"-logs.plist" ]]
  }
  `;
  const simulated = run("-c", fake + generated.stdout.replaceAll("/Library/LaunchDaemons/", home + "/system/"));
  assert.notEqual(simulated.status, 0);
  assert.match(simulated.stdout, /manage stop[\s\S]*mock .*rm .*dashboard\.plist[\s\S]*manage start\nmanage status/);
  assert.doesNotMatch(simulated.stdout, /rm .*dashboard-tunnel\.plist/);
});
