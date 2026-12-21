"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { setPassword } = require("../dashboard/auth.js");
const { createServer } = require("../dashboard/server.js");
const { createDeviceSync } = require("../dashboard/device-sync.js");
const { get, openLedger, put, revision } = require("../lib/ledger-store.js");
const { configPath, readPeerConfig, writePeerConfig } = require("../lib/ledger-peer.js");

const origin = "https://dashboard.example.test";
const route = "/api/v1/device-sync";
const target = "remote@lab";
const config = { id: "local@lab", receiveFrom: ["waiting@lab"],
  pushTo: { ssh: target, port: 2222, cli: "/fixture/receiver's aiusage" } };
const canary = "DO-NOT-RETURN-THIS";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-device-sync-"));
  const dataDir = path.join(home, "dashboard");
  const env = { HOME: home, USERPROFILE: home, AIUSAGE_LEDGER_DB: path.join(home, "ledger.sqlite3"),
    AIUSAGE_UI_DATA_DIR: dataDir, AIUSAGE_PRICING_CACHE: path.join(home, "pricing-cache.json"), PATH: home };
  const prior = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const umask = process.umask();
  Object.assign(process.env, env);
  const sandbox = { home, dataDir };
  t.after(async () => {
    if (sandbox.server) await new Promise((resolve) => sandbox.server.close(resolve));
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.umask(umask);
    fs.rmSync(home, { recursive: true, force: true });
  });
  return sandbox;
}

async function dashboard(t, sandbox) {
  const { dataDir } = sandbox;
  const logs = [];
  t.mock.method(console, "error", (line) => logs.push(line));
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  const server = createServer({ dataDir, origin, staleAfterSeconds: 600, enableExternalApi: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  sandbox.server = server;
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (body) => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const login = await fetch(base + "/api/v1/login", post({ password }));
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  async function request(suffix = "", body, headers = {}) {
    const options = body === undefined ? {} : post(body);
    const result = await fetch(base + route + suffix, { ...options, headers: { cookie, ...options.headers, ...headers } });
    const text = await result.text();
    assert.ok(!text.includes(canary) && !text.includes("receiver's"));
    return { status: result.status, body: JSON.parse(text) };
  }
  return { request, logs, base };
}

test("device sync lists only metadata, includes waiting devices and rejects unauthorised destinations", async (t) => {
  const sandbox = fixture(t);
  const { dataDir } = sandbox;
  const { request, logs, base } = await dashboard(t, sandbox);
  writePeerConfig(config);
  const first = await request();
  assert.deepEqual(first.body.devices.map(({ name }) => name), [os.hostname(), "lab", "lab"]);
  assert.deepEqual(first.body.devices.map(({ id, status, canPush }) => [id, status, canPush]), [
    ["local", "missing", false], ["peer:waiting@lab", "missing", false], ["peer:" + target, "missing", true],
  ]);
  const https = randomUUID(), pending = randomUUID(), peer = randomUUID();
  const lastSync = new Date(Date.now() - 900_000).toISOString();
  const receivedAt = new Date().toISOString();
  fs.mkdirSync(path.join(dataDir, "snapshots"));
  fs.writeFileSync(path.join(dataDir, "snapshots", https + ".json"), JSON.stringify({
    ledger_id: https, name: target, lastSync, receivedAt, rows: [{ model: canary }],
  }));
  fs.writeFileSync(path.join(dataDir, "uploaders.json"), JSON.stringify({ [https]: canary, [pending]: canary }));
  const db = openLedger(true);
  try {
    put(db, "last_sync", Date.now());
    put(db, "peer_last_push", JSON.stringify({ sender: config.id, target, port: 2222, at: receivedAt, error: canary }));
    db.exec("CREATE TABLE peer_reports(peer TEXT PRIMARY KEY,last_sync INTEGER,received_at INTEGER,report TEXT)");
    db.prepare("INSERT INTO peer_reports VALUES (?,?,?,?)").run(target, Date.now(), Date.parse(receivedAt),
      JSON.stringify({ ledger_id: peer, hostName: "ssh-lab.local", rows: [{ model: canary }] }));
  } finally { db.close(); }
  assert.equal((await request()).body.devices.find((d) => d.id === peer).name, "ssh-lab.local");
  fs.writeFileSync(path.join(dataDir, "devices.json"), JSON.stringify({
    local: { name: "Workstation" }, ["peer:" + target]: { name: "Peer", hidden: true }, [pending]: { name: "Tablet" },
  }));
  const { devices } = (await request()).body;
  assert.equal(devices.length, 5);
  assert.equal(devices[0].name, "Workstation");
  assert.equal(devices[0].status, "ok");
  const ssh = devices.find((d) => d.id === peer);
  assert.deepEqual([ssh.name, ssh.address, ssh.status, ssh.canPush, ssh.lastPush, ssh.receivedAt],
    ["Peer", target + ":2222", "failed", true, receivedAt, receivedAt]);
  assert.deepEqual(devices.find((d) => d.id === https), {
    id: https, name: target, kind: "https", address: origin, lastSync, receivedAt, lastPush: null, status: "stale", canPush: false,
    registered: true,
  });
  assert.equal(devices.find((d) => d.id === pending).name, "Tablet");
  assert.equal(devices.find((d) => d.id === pending).status, "missing");
  assert.equal((await request("", undefined, { cookie: "", authorization: "Bearer " + canary })).status, 401);
  assert.equal((await request("/test", { id: peer }, { cookie: "" })).status, 401);
  assert.equal((await request("/test", { id: peer }, { authorization: "Bearer " + canary })).status, 403);
  assert.equal((await request("/push", { id: peer }, { origin: "https://other.example.test" })).status, 403);
  assert.equal((await fetch(base + "/api/v1/ext/device-sync")).status, 404);
  for (const id of [https, pending, "peer:waiting@lab", "peer:" + target, devices[0].id, "user@other;id"]) {
    assert.equal((await request("/push", { id })).status, 403);
  }
  for (const invalid of [{}, { id: [peer] }, { id: peer, cli: canary }, { id: peer, port: 22 }, { id: peer, ssh: "other@host" }]) {
    assert.equal((await request("/test", invalid)).status, 400);
  }
  assert.equal((await request("/push?host=" + canary, { id: peer })).status, 400);
  fs.writeFileSync(configPath(), JSON.stringify({ ...config, pushTo: { ssh: target, port: canary } }));
  assert.equal((await request()).body.code, "PEER_CONFIG_INVALID");
  assert.ok(!logs.join("").includes(canary));
});

test("peers setup preserves a custom port, validates changes and resets it for another host", (t) => {
  fixture(t);
  const setup = (...args) => spawnSync(process.execPath, [path.resolve(__dirname, "../lib/peers.js"), "setup", ...args],
    { encoding: "utf8" });
  const custom = setup("--id", config.id, "--push-to", target, "--port", "2222", "--remote-cli", config.pushTo.cli);
  assert.equal(custom.status, 0, custom.stderr);
  assert.ok(custom.stdout.includes("Remote CLI     " + config.pushTo.cli));
  assert.equal(setup("--receive-from", "waiting@lab").status, 0);
  assert.deepEqual(readPeerConfig(), config);
  if (process.platform !== "win32") assert.equal(fs.statSync(configPath()).mode & 0o777, 0o600);
  for (const port of ["0", "65536", "22.5", "1e3", "22 -i file"]) assert.notEqual(setup("--port", port).status, 0);
  assert.deepEqual(readPeerConfig(), config);
  assert.equal(setup("--port", "").status, 0);
  assert.equal(readPeerConfig().pushTo.port, undefined);
  assert.equal(setup("--port", "65535").status, 0);
  const legacy = setup("--remote-cli", "/usr/local/bin/aiusage");
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stdout, /^Remote CLI +\/usr\/local\/bin\/abacat \(preferred\)$/m);
  assert.equal(readPeerConfig().pushTo.cli, "/usr/local/bin/aiusage");
  const reset = setup("--push-to", "other@lab");
  assert.equal(reset.status, 0, reset.stderr);
  assert.match(reset.stdout, /^Remote CLI +remote PATH \(abacat preferred\)$/m);
  assert.deepEqual(readPeerConfig().pushTo, { ssh: "other@lab" });
});

test("SSH task names and tool stats need independent consent for the configured sender and destination", (t) => {
  fixture(t);
  const setup = (...args) => spawnSync(process.execPath, [path.resolve(__dirname, "../lib/peers.js"),
    "setup", ...args], { encoding: "utf8" });
  assert.notEqual(setup("--task-names", "on").status, 0);
  assert.notEqual(setup("--tool-stats", "on").status, 0);
  writePeerConfig(config);
  assert.notEqual(setup("--task-names", "yes").status, 0);
  assert.notEqual(setup("--tool-stats", "yes").status, 0);
  assert.throws(() => writePeerConfig({ ...config, pushTo: { ...config.pushTo, toolStats: "yes" } }), /toolStats/);
  assert.deepEqual(readPeerConfig(), config);
  for (const change of [["--id", "other"], ["--port", "23"], ["--remote-cli", ""], ["--push-to", "other@lab"]]) {
    writePeerConfig(config);
    assert.equal(setup("--task-names", "on").status, 0);
    assert.equal(readPeerConfig().pushTo.toolStats, undefined);
    assert.equal(setup("--tool-stats", "on").status, 0);
    assert.equal(setup("--receive-from", "").status, 0);
    assert.equal(readPeerConfig().pushTo.taskNames, true);
    assert.equal(readPeerConfig().pushTo.toolStats, true);
    assert.equal(setup(...change).status, 0);
    assert.equal(readPeerConfig().pushTo.taskNames, undefined);
    assert.equal(readPeerConfig().pushTo.toolStats, undefined);
  }
  assert.equal(setup("--task-names", "off", "--tool-stats", "off").status, 0);
  assert.equal(readPeerConfig().pushTo.taskNames, false);
  assert.equal(readPeerConfig().pushTo.toolStats, false);
});

test("SSH pushes private names separately and verifies receiver acknowledgement", {
  skip: process.platform === "win32" && "The SSH fixture needs a POSIX executable",
}, (t) => {
  const { home } = fixture(t);
  const { pushPeerReport } = require("../lib/ledger-peer.js");
  const db = openLedger(true);
  t.after(() => db.close());
  revision(db, "fixture", {}, "fixture");
  put(db, "last_sync", Date.now());
  require("../lib/task-history.js").schema(db);
  db.prepare("INSERT INTO task_sessions (file_id, source, session, cwd, title) VALUES (?,?,?,?,?)")
    .run("fixture", "claude", "original-session", path.join(home, "demo-project"), "Synthetic session title");
  const capture = path.join(home, "capture");
  fs.writeFileSync(path.join(home, "ssh"), `#!${process.execPath}
const fs = require("node:fs");
const input = fs.readFileSync(0);
const file = ${JSON.stringify(capture)};
fs.writeFileSync(file, input);
const { report: {lastSync, revision}, taskNames, toolStats } = JSON.parse(input);
console.log(JSON.stringify({ receiver: "receiver", peer: "${config.id}", updated: true, lastSync, revision,
  toolStats: fs.existsSync(file + ".legacy") ? undefined : Boolean(toolStats),
  taskNames: fs.existsSync(file + ".legacy") ? undefined : Boolean(taskNames) }));
`, { mode: 0o700 });
  function push(mode, toolStats) {
    const result = pushPeerReport(db, { ...config, pushTo: { ...config.pushTo, taskNames: mode, toolStats } });
    assert.equal(result.error, undefined);
    const snapshot = JSON.parse(fs.readFileSync(capture));
    const report = JSON.stringify(snapshot.report);
    for (const privateValue of ["original-session", "demo-project", home, "Synthetic session title"]) {
      assert.ok(!report.includes(privateValue));
    }
    assert.equal(Object.hasOwn(snapshot.report, "toolStats"), false);
    return { names: snapshot.taskNames, confirmed: result.namesConfirmed,
      stats: snapshot.toolStats, toolsConfirmed: result.toolsConfirmed };
  }
  assert.equal(push(undefined).names, undefined);
  const sent = push(true);
  assert.equal(sent.confirmed, true);
  assert.equal(sent.stats, undefined);
  assert.equal(sent.toolsConfirmed, undefined);
  const tools = push(undefined, true);
  assert.equal(tools.names, undefined);
  assert.ok(Array.isArray(tools.stats));
  assert.equal(tools.toolsConfirmed, true);
  assert.equal(push(true, false).stats, null);
  assert.deepEqual(Object.values(sent.names.projects), ["demo-project"]);
  assert.deepEqual(Object.values(sent.names.titles), ["Synthetic session title"]);
  assert.equal(push(false).names, null);
  fs.writeFileSync(capture + ".legacy", "");
  assert.equal(push(true).confirmed, false);
  assert.equal(push(undefined, true).toolsConfirmed, false);
});

test("SSH selects the installed peer command once and accepts only known probe headings", {
  skip: process.platform === "win32" && "The isolated SSH fixture needs a POSIX shell",
}, (t) => {
  const { home } = fixture(t);
  const { testPeerConnection, pushPeerReport } = require("../lib/ledger-peer.js");
  const peer = { id: config.id, pushTo: { ssh: target } };
  const file = (name) => path.join(home, name);
  const dirs = ["/usr/local/bin", "/Users/fixture/.local/bin", "/home/fixture/.local/bin"];
  const standard = dirs.map((dir) => ({ ...peer, pushTo: { ssh: target, cli: dir + "/aiusage" } }));
  // Map remote install directories to the isolated fixture before running the SSH command.
  fs.writeFileSync(file("ssh"), `#!${process.execPath}
let command = process.argv.at(-1);
if (!command.startsWith("peer_cli=\\"$(command -v abacat")) {
  for (const dir of ${JSON.stringify(dirs)}) {
    if (command.includes(dir + "/")) process.env.PATH = "";
    command = command.replaceAll(dir + "/", process.env.HOME + "/");
  }
} else {
  command = command.replaceAll("/usr/local/bin/", process.env.HOME + "/global-bin/");
}
if (process.env.FIXTURE_EMPTY_SSH_PATH === "1") process.env.PATH = "";
const result = require("node:child_process").spawnSync("/bin/sh", ["-c", command], { stdio: "inherit" });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  const install = (name, usage = "Usage: " + name + " peers push", receiver = name) =>
    fs.writeFileSync(file(name), `#!${process.execPath}
if (process.argv.slice(2).join(" ") === "peers push --help") {
  console.log(${JSON.stringify(usage)});
} else if (process.argv.slice(2).join(" ") === "ledger receive-peer ${peer.id}") {
  const { lastSync, revision } = JSON.parse(require("node:fs").readFileSync(0)).report;
  console.log(JSON.stringify({ peer: "${peer.id}", receiver: "${receiver}", lastSync, revision, updated: true }));
} else process.exit(1);
`, { mode: 0o700 });
  const db = openLedger(true);
  try {
    revision(db, "fixture", {}, "fixture");
    put(db, "last_sync", Date.now());
    const check = (name, destination = peer) => {
      assert.equal(testPeerConnection(destination), true);
      const result = pushPeerReport(db, destination);
      assert.equal(result.receiver, name, result.error);
    };
    install("aiusage");
    check("aiusage");
    for (const saved of standard) check("aiusage", saved);
    install("abacat");
    for (const saved of standard) check("abacat", saved);
    check("abacat");
    check("aiusage", { ...peer, pushTo: { ssh: target, cli: file("aiusage") } });
    const custom = file("receiver's $(echo custom)");
    fs.symlinkSync(file("aiusage"), custom);
    check("aiusage", { ...peer, pushTo: { ssh: target, cli: custom } });
    fs.writeFileSync(file("abacat"), '#!/bin/sh\necho "$1" >> "$HOME/calls"\nexit 1\n');
    assert.equal(testPeerConnection(peer), false);
    assert.match(pushPeerReport(db, peer).error, /SSH .* failed/);
    assert.equal(testPeerConnection(standard[0]), false);
    assert.match(pushPeerReport(db, standard[0]).error, /SSH .* failed/);
    assert.equal(fs.readFileSync(file("calls"), "utf8"), "peers\nledger\npeers\nledger\n");
    fs.chmodSync(file("abacat"), 0o600);
    assert.equal(testPeerConnection(standard[0]), false);
    fs.chmodSync(file("abacat"), 0o700);
    install("abacat");
    fs.unlinkSync(file("aiusage"));
    for (const saved of standard) check("abacat", saved);
    check("abacat");
    assert.equal(testPeerConnection({ ...peer, pushTo: { ssh: target, cli: file("aiusage") } }), false);
    for (const invalid of ["Usage: other peers push", "Usage: abacat peers push-extra", "xUsage: aiusage peers push"]) {
      install("abacat", invalid);
      assert.equal(testPeerConnection(peer), false);
    }
    fs.unlinkSync(file("abacat"));
    process.env.FIXTURE_EMPTY_SSH_PATH = "1";
    try {
      for (const [rel, name] of [
        [".local/share/abacat-client/scripts/usage.sh", "client-usage"],
        [".local/share/aiusage-dashboard/scripts/usage.sh", "dashboard-usage"],
        ["global-bin/abacat", "global-abacat"],
        [".local/bin/abacat", "user-abacat"],
      ]) {
        const candidate = file(rel);
        fs.mkdirSync(path.dirname(candidate), { recursive: true });
        install(rel, "Usage: abacat peers push", name);
        check(name);
      }
    } finally {
      delete process.env.FIXTURE_EMPTY_SSH_PATH;
    }
  } finally { db.close(); }
});

test("SSH probe and push share the strict configured target and keep the HTTP server responsive", {
  skip: process.platform === "win32" && "The isolated SSH fixture needs a POSIX executable",
  timeout: 15_000,
}, async (t) => {
  const sandbox = fixture(t);
  const { home } = sandbox;
  const { request, logs } = await dashboard(t, sandbox);
  writePeerConfig(config);
  const db = openLedger(true);
  const timestamp = Date.now();
  try {
    revision(db, "fixture", {}, "fixture");
    put(db, "last_sync", timestamp);
  } finally { db.close(); }
  const file = (name) => path.join(home, name);
  fs.writeFileSync(file("ssh"), `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const file = (name) => path.join(process.env.HOME, name);
const args = process.argv.slice(2);
fs.appendFileSync(file("calls"), JSON.stringify(args) + "\\n");
if (fs.existsSync(file("fail"))) { console.error("${canary}"); process.exit(255); }
if (args.at(-1).endsWith(" --help")) {
  if (!fs.existsSync(file("wrong"))) console.log("Usage: aiusage peers push");
  if (fs.existsSync(file("hold"))) {
    const start = Date.now();
    const check = setInterval(() => {
      if (!fs.existsSync(file("hold")) || Date.now() - start > 3000) clearInterval(check);
    }, 10);
  }
} else {
  const body = fs.readFileSync(0);
  fs.writeFileSync(file("payload"), body);
  const { lastSync, revision } = JSON.parse(body).report;
  console.log(JSON.stringify({ peer: "${config.id}", receiver: "${target}", lastSync, revision, updated: true }));
}
`, { mode: 0o700 });
  const body = { id: "peer:" + target };
  fs.writeFileSync(file("hold"), "");
  const probe = request("/test", body);
  for (let i = 0; i < 150 && !fs.existsSync(file("calls")); i++) await delay(20);
  assert.ok(fs.existsSync(file("calls")));
  assert.equal((await request("/push", body)).body.code, "DEVICE_SYNC_BUSY");
  assert.equal((await request()).body.devices.at(-1).lastPush, null);
  fs.unlinkSync(file("hold"));
  assert.deepEqual(await probe, { status: 200, body: { ok: true } });
  assert.equal(fs.existsSync(file("payload")), false);
  fs.writeFileSync(file("wrong"), "");
  assert.equal((await request("/test", body)).body.code, "DEVICE_TEST_FAILED");
  assert.deepEqual(await request("/push", body), { status: 200, body: { ok: true } });
  const saved = (await request()).body.devices.at(-1);
  assert.equal(saved.status, "ok");
  writePeerConfig({ ...config, receiveFrom: [target] });
  const waiting = (await request()).body.devices.at(-1);
  assert.equal(waiting.lastSync, null);
  assert.equal(waiting.status, "ok");
  assert.ok(Date.parse(saved.lastPush) >= timestamp);
  const { report } = JSON.parse(fs.readFileSync(file("payload")));
  assert.equal(report.lastSync, new Date(timestamp).toISOString());
  assert.equal(report.hostName, os.hostname());
  assert.equal(report.hourly.length, 24);
  assert.deepEqual(report.hourlyTools, Array.from({ length: 24 }, () => []));
  assert.ok(report.hourly.every(({ totalTokens, costUSD, costPartial }) =>
    totalTokens === 0 && costUSD === 0 && !costPartial));
  const calls = fs.readFileSync(file("calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  for (const args of calls) {
    assert.ok(args.includes("-oStrictHostKeyChecking=yes") && args.includes("-oBatchMode=yes"));
    assert.deepEqual(args.slice(-5, -1), ["-p", "2222", "--", target]);
    assert.ok(args.at(-1).startsWith("'/fixture/receiver'\\''s aiusage' "));
  }
  assert.match(calls.at(-1).at(-1), / ledger receive-peer local@lab$/);
  fs.writeFileSync(file("fail"), "");
  assert.equal((await request("/push", body)).body.code, "DEVICE_PUSH_FAILED");
  assert.equal((await request()).body.devices.at(-1).status, "failed");
  assert.ok(!logs.join("").includes(canary));
  const reader = openLedger();
  try { assert.ok(!get(reader, "peer_last_push").includes(canary)); } finally { reader.close(); }
  writePeerConfig({ ...config, pushTo: { ...config.pushTo, port: 2223 } });
  assert.equal((await request()).body.devices.at(-1).lastPush, null);
});

test("a timed out SSH worker releases the device operation slot", async (t) => {
  const { dataDir } = fixture(t);
  writePeerConfig(config);
  const sync = createDeviceSync({ dataDir, readPrefs: () => ({}) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = sync.run("test", { id: "peer:" + target });
  t.mock.timers.tick(15_001);
  await assert.rejects(pending, { statusCode: 504, code: "DEVICE_SYNC_TIMEOUT" });
  await assert.rejects(sync.run("push", { id: "local" }), { code: "DEVICE_SYNC_UNAVAILABLE" });
});
