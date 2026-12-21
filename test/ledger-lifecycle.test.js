"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

function copyApp(root) {
  const source = path.resolve(__dirname, "..");
  const app = path.join(root, "app");
  fs.mkdirSync(app);
  for (const file of fs.readdirSync(source)) {
    if (file.endsWith(".js") || ["package.json"].includes(file))
      fs.copyFileSync(path.join(source, file), path.join(app, file));
  }
  for (const dir of ["bin", "lib", "providers", "scripts"])
    fs.cpSync(path.join(source, dir), path.join(app, dir), { recursive: true });
  return app;
}

test("archived evidence survives client removal, rule changes, corrections and restore", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-ledger-e2e-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = copyApp(root);
  const time = Date.UTC(2026, 10, 17, 8);
  const model = "fixture-model";
  function writeJson(file, object) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(object) + "\n");
  }
  function setup(name, input) {
    const home = path.join(root, name);
    writeJson(path.join(home, ".cache/aiusage/pricing-cache.json"), {
      [model]: {
        input_cost_per_token: 1,
        output_cost_per_token: 2,
        cache_read_input_token_cost: 0.1,
      },
    });
    writeJson(path.join(home, ".claude/projects/p/sample.jsonl"), {
      type: "assistant",
      uuid: "same-row",
      timestamp: new Date(time).toISOString(),
      sessionId: "same-session",
      message: {
        id: "msg_01A23456789BCDEFGHJKLMNP",
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "Skill", input: { skill: "example" } }],
        model,
        usage: { input_tokens: input, output_tokens: 20, cache_read_input_tokens: 5 },
      },
    });
    return home;
  }
  const alice = setup("alice", 100);
  const bob = setup("bob", 200);
  for (const [id, name, usage] of [
    ["second", "second-model", {
      input_tokens: 11, output_tokens: 7, cache_creation_input_tokens: 3, cache_read_input_tokens: 5,
    }],
    ["unnamed", undefined, { input_tokens: 10 }],
  ]) {
    writeJson(path.join(alice, ".claude/projects/p", id + ".jsonl"), {
      type: "assistant",
      uuid: id,
      timestamp: new Date(time).toISOString(),
      sessionId: "same-session",
      costUSD: 0,
      message: { model: name, usage },
    });
  }
  function run(home, ...args) {
    // Only these variables reach the isolated collector. No real source directory is in scope.
    const text = execFileSync(process.execPath, [path.join(app, "ledger.js"), ...args], {
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TZ: "UTC", NODE_NO_WARNINGS: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(text);
  }

  function skills(home) {
    return JSON.parse(execFileSync(process.execPath, [path.join(app, "lib/skills.js"),
      "--only", "claude", "--since", "", "--full", "--json"], {
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TZ: "UTC", NODE_NO_WARNINGS: "1" },
      encoding: "utf8",
    }));
  }
  assert.equal(skills(alice).syncedAt, null);
  // Model a prior release that charged twice, without changing the real implementation.
  const calcFile = path.join(app, "lib/ledger-calc.js");
  const fixed = fs.readFileSync(calcFile, "utf8");
  fs.appendFileSync(
    calcFile,
    `
const correctedCalculator = module.exports.calculate;
module.exports.calculate = function* (rows, prices, options) {
  for (const entry of correctedCalculator(rows, prices, options))
    yield { ...entry, cost: entry.cost == null ? null : entry.cost * 2 };
};
`,
  );
  // A later source fails after the JSON reader has already provided its evidence.
  const brokenDb = path.join(alice, ".zcode/cli/db/db.sqlite");
  fs.mkdirSync(path.dirname(brokenDb), { recursive: true });
  fs.writeFileSync(brokenDb, "corrupt test database");
  const partial = run(alice, "sync");
  assert.equal(partial.observationsChanged.claude, 3);
  assert.ok(partial.sourceIssues.zcode);
  assert.equal(run(alice, "status").sources.find((row) => row.id === "zcode").status, "skipped");
  assert.ok(skills(alice).syncedAt);
  fs.unlinkSync(brokenDb);
  const oldRevision = run(alice, "sync").revision;
  assert.equal(run(alice, "sync").revision, oldRevision);
  const old = run(alice, "report", "daily");
  assert.equal(old.rows.length, 1);
  assert.equal(old.rows[0].totalTokens, 161);
  assert.deepEqual(old.rows[0].models, [model, "second-model", "unknown"]);
  assert.deepEqual(old.rows[0].modelTokens, { [model]: 125, "second-model": 26 });
  assert.deepEqual(old.rows[0].modelCosts, {
    [model]: { costUSD: 281, costPartial: false },
    "second-model": { costUSD: 0, costPartial: false },
  });
  assert.equal(old.rows[0].costUSD, 281);
  const [monthly] = run(alice, "report", "monthly").rows;
  assert.equal(Object.hasOwn(monthly, "modelTokens"), false);
  assert.equal(Object.hasOwn(monthly, "modelCosts"), false);

  fs.rmSync(path.join(alice, ".claude"), { recursive: true });
  assert.equal(run(alice, "sync").revision, oldRevision);
  const cachePath = path.join(alice, ".cache/aiusage/pricing-cache.json");
  const originalCache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  fs.rmSync(path.join(alice, ".cache"), { recursive: true });
  const previousSync = run(alice, "status").lastSync;
  fs.writeFileSync(calcFile, fixed);
  const awaitingRules = run(alice, "sync");
  assert.equal(awaitingRules.rulesPending, true);
  const awaitingStatus = run(alice, "status");
  assert.equal(awaitingStatus.rulesPending, true);
  assert.equal(awaitingStatus.lastSync, previousSync);
  assert.equal(run(alice, "report").rulesPending, true);
  assert.ok(Number(awaitingStatus.lastCollectionAttempt) > Number(previousSync));
  const preview = run(alice, "rebuild");
  assert.equal(preview.changed, 1);
  assert.equal(preview.knownUsdDelta, -140.5);
  assert.equal(preview.applied, false);
  assert.equal(run(alice, "history").length, 1);
  const rebuilt = run(
    alice,
    "rebuild",
    "--apply",
    "--reason",
    "Correct duplicated charges",
  ).revision;
  const report = (rev) => run(alice, "report", "daily", "--as-of", String(rev)).rows[0];
  assert.equal(report(oldRevision).costUSD, 281);
  assert.equal(report(rebuilt).costUSD, 140.5);
  assert.equal(report(rebuilt).totalTokens, 161);
  writeJson(cachePath, originalCache);
  assert.equal(run(alice, "sync").rulesPending, false);
  assert.ok(Number(run(alice, "status").lastSync) > Number(previousSync));
  assert.deepEqual(report(rebuilt).modelTokens, old.rows[0].modelTokens);

  const correctionFile = path.join(root, "delta.json");
  writeJson(correctionFile, {
    source: "claude",
    model,
    session: "same-session",
    time,
    input: -1,
    cost: -1,
    factKey: preview.examples[0].key,
  });
  const adjust = ["adjust", correctionFile, "--reason", "Manual reconciliation"];
  assert.equal(run(alice, ...adjust).applied, false);
  assert.equal(run(alice, "report").rows[0].totalTokens, 161);
  const adjusted = run(alice, ...adjust, "--apply").revision;
  assert.equal(report(adjusted).totalTokens, 160);
  assert.deepEqual(report(adjusted).modelTokens, { [model]: 124, "second-model": 26 });
  assert.deepEqual(report(adjusted).modelCosts, {
    ...old.rows[0].modelCosts, [model]: { costUSD: 139.5, costPartial: false },
  });
  assert.equal(report(adjusted).costUSD, 139.5);
  const undo = ["undo", String(adjusted), "--reason", "Reverse reconciliation"];
  assert.equal(run(alice, ...undo).applied, false);
  const reversed = run(alice, ...undo, "--apply").revision;
  assert.equal(report(reversed).costUSD, 140.5);
  assert.equal(report(adjusted).costUSD, 139.5);
  assert.deepEqual(report(reversed).modelTokens, old.rows[0].modelTokens);
  assert.deepEqual(report(adjusted).modelTokens, { [model]: 124, "second-model": 26 });
  assert.deepEqual(report(reversed).modelCosts, report(rebuilt).modelCosts);

  run(bob, "sync");
  const other = run(bob, "report");
  assert.equal(other.rows[0].totalTokens, 225);
  assert.notEqual(old.tenant_id, other.tenant_id);
  assert.notEqual(old.ledger_id, other.ledger_id);
  const backup = path.join(root, "restore", ".ai", "aiusage", "ledger.sqlite3");
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  run(alice, "backup", backup);
  const restoredHome = path.join(root, "restore");
  const restored = run(restoredHome, "report");
  const skillReport = skills(restoredHome);
  assert.ok(skillReport.syncedAt);
  assert.equal(skillReport.total.explicit, 1);
  assert.equal(skillReport.rows[0].name, "example");
  assert.equal(skillReport.coverage.claude.status, "partial");
  assert.equal(restored.tenant_id, old.tenant_id);
  assert.equal(restored.ledger_id, old.ledger_id);
  assert.deepEqual(restored.rows, [report(reversed)]);
  assert.equal(run(restoredHome, "history").length, 4);
  assert.equal(run(restoredHome, "status").integrity, "ok");
  const entry = run(restoredHome, "entry", "claude", preview.examples[0].key);
  assert.equal(entry.evidence.length, 1);
  assert.equal(entry.evidence[0].usage.input, 100);
});

test("peer setup and maintenance replace usage snapshots without changing local totals", {
  skip: process.platform === "win32" && "The peer fixture requires a POSIX shell and an executable SSH stub",
}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-peers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const alice = path.join(root, "alice");
  const bob = path.join(root, "bob");
  const app = copyApp(root);
  const tool = path.join(app, "scripts/usage.sh");
  const cli = path.join(root, "receiver's aiusage");
  const payload = path.join(root, "payload.json");
  fs.writeFileSync(cli, '#!/bin/sh\nexec "$FIXTURE_AIUSAGE_ENTRY" "$@"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(root, "ssh"), `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
if (process.env.FIXTURE_PEER_OFFLINE || process.argv.at(-2) !== "bob@mini") process.exit(255);
const input = fs.readFileSync(0);
if (input.length) fs.writeFileSync(process.env.FIXTURE_PEER_PAYLOAD, input);
const receiver = spawnSync("/bin/sh", ["-c", process.argv.at(-1)], {
  env: { ...process.env, HOME: process.env.FIXTURE_PEER_HOME },
  input, stdio: ["pipe", "inherit", "inherit"],
});
process.exit(receiver.status ?? 1);
`, { mode: 0o700 });

  function run(home, args, { input, offline, operator = false } = {}) {
    const command = operator ? process.execPath : tool;
    const cliArgs = operator ? [path.join(app, "ledger.js"), ...args] : args;
    return spawnSync(command, cliArgs, {
      input, encoding: "utf8",
      env: {
        HOME: home, PATH: [root, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        TZ: "UTC", NODE_NO_WARNINGS: "1", FIXTURE_AIUSAGE_ENTRY: tool,
        FIXTURE_PEER_HOME: bob, FIXTURE_PEER_PAYLOAD: payload, FIXTURE_PEER_OFFLINE: offline ? "1" : "",
      },
    });
  }
  function output(home, args, options) {
    const result = run(home, args, options);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
  }
  function writeUsage(home, input) {
    const file = path.join(home, ".claude/projects/demo/usage.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      type: "assistant", uuid: "same-row", timestamp: "2026-11-17T08:00:00.000Z",
      sessionId: "demo-session", message: {
        id: "msg_01A23456789BCDEFGHJKLMNP", model: "peer-fixture-model",
        usage: { input_tokens: input, output_tokens: 2 },
      },
    }) + "\n");
    const prices = path.join(home, ".cache/aiusage/pricing-cache.json");
    fs.mkdirSync(path.dirname(prices), { recursive: true });
    fs.writeFileSync(prices, JSON.stringify({
      "peer-fixture-model": { input_cost_per_token: 1, output_cost_per_token: 2 },
    }));
  }
  writeUsage(alice, 100);
  writeUsage(bob, 200);
  const status = (home) => JSON.parse(output(home, ["peers", "--json"]));
  assert.equal(status(alice).config, null);
  output(alice, ["peers", "setup", "--id", "alice@air", "--push-to", "bob@mini", "--remote-cli", cli]);
  output(bob, ["peers", "setup", "--id", "bob@mini", "--receive-from", "alice@air"]);
  assert.equal(fs.statSync(status(alice).configPath).mode & 0o777, 0o600);
  const local = () => JSON.parse(output(bob, ["report"], { operator: true }));
  output(bob, ["ledger", "sync"]);
  const localBefore = local();

  const maintain = (options) => JSON.parse(output(alice, ["maintain"], { ...options, operator: true }));
  const first = maintain();
  assert.equal(first.peerPush.error, undefined);
  assert.equal(first.peerPush.receiver, "bob@mini");
  assert.equal(first.peerPush.updated, true);
  const older = fs.readFileSync(payload, "utf8");
  const remote = () => JSON.parse(output(bob, ["claude", "--peer", "alice@air", "--since", "all", "--json"]));
  assert.equal(remote().rows[0].totalTokens, 102);
  assert.match(output(bob, ["--peer", "alice@air", "--since", "all"]), /Peer alice@air/);

  writeUsage(alice, 300);
  const second = maintain();
  assert.equal(second.peerPush?.updated, true, second.peerPush?.error ?? JSON.stringify(second));
  assert.match(output(alice, ["peers", "push"]), /bob@mini already has the snapshot/);
  const latest = remote();
  assert.equal(latest.rows.length, 1);
  assert.equal(latest.rows[0].totalTokens, 302);
  assert.equal(latest.lastSync, second.peerPush.lastSync);
  assert.deepEqual(local().rows, localBefore.rows);
  assert.equal(local().ledger_id, localBefore.ledger_id);
  assert.equal(status(bob).received[0].lastSync, latest.lastSync);

  const receive = ["ledger", "receive-peer", "alice@air"];
  assert.equal(JSON.parse(output(bob, receive, { input: older })).updated, false);
  assert.notEqual(run(bob, receive, { input: "{" }).status, 0);
  assert.notEqual(run(bob, ["ledger", "receive-peer", "other@air"], { input: older }).status, 0);
  assert.deepEqual(remote(), latest);

  const failed = maintain({ offline: true });
  assert.match(failed.peerPush.error, /SSH to bob@mini failed/);
  assert.ok(fs.existsSync(failed.backup));
  assert.match(status(alice).lastPush.error, /SSH to bob@mini failed/);
  assert.notEqual(run(alice, ["peers", "push"], { offline: true }).status, 0);
  assert.deepEqual(remote(), latest);
  output(alice, ["peers", "setup", "--push-to", ""]);
  assert.equal(status(alice).config.pushTo, undefined);
  assert.equal(maintain().peerPush, undefined);
});
