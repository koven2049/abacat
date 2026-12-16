"use strict";

const assert = require("node:assert/strict");
const { fork, spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");

const cli = path.resolve(__dirname, "../bin/abacat.js");
const service = path.resolve(__dirname, "../lib/local-service.js");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "abacat local service "));
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home,
    LANG: "en_US.UTF-8",
    AIUSAGE_LEDGER_DB: path.join(home, "ledger.db"),
    AIUSAGE_UI_DATA_DIR: path.join(home, "dashboard"),
    AIUSAGE_PRICING_CACHE: path.join(home, "pricing.json"),
    ...(process.platform === "win32" ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
  };
  const runArgs = (args, { input = "", overrides = {}, onStdout, cwd = path.resolve(__dirname, "..") } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], {
      cwd, env: { ...env, ...overrides }, stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => child.kill(), 28_000);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      onStdout?.(stdout);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(input);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
  const run = (args, options) => runArgs([cli, ...args], options);
  const secret = randomBytes(18).toString("base64url");
  const start = (port = 0, opts) => run(["start", "--port", String(port), "--stdin"], { input: secret + "\r\n", ...opts });
  const control = path.join(home, ".abacat-service");
  const stateFile = path.join(control, "state.json");
  const authFile = path.join(env.AIUSAGE_UI_DATA_DIR, "auth.sqlite3");
  t.after(async () => {
    try { assert.equal((await run(["stop"])).code, 0); }
    finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  return { run, start, runArgs, env, home, control, stateFile, authFile, secret };
}

function success(result) {
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function urlFrom(output) {
  const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(url, output);
  return url;
}

function fixtureUsage(home) {
  const sample = path.join(home, ".claude", "projects", "fixture", "session.jsonl");
  fs.mkdirSync(path.dirname(sample), { recursive: true });
  return (id, tokens) => fs.appendFileSync(sample, JSON.stringify({
    uuid: id, type: "assistant", timestamp: new Date().toISOString(), sessionId: "local-test",
    message: { model: "fixture-model", usage: { input_tokens: tokens } }, costUSD: 0.01,
  }) + "\n");
}

async function login(url, secret) {
  const response = await fetch(url + "/api/v1/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ password: secret }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.equal(body.includes(secret), false);
  return response.headers.get("set-cookie").split(";")[0];
}

test("start detaches the dashboard, API and collector and stop preserves their data", async (t) => {
  const { run, start, runArgs, env, home, control, stateFile, authFile, secret } = fixture(t);
  assert.deepEqual(JSON.parse(success(await run(["status", "--json"]))),
    { state: "stopped", healthy: false, url: null, localUrl: null, collection: null });
  fixtureUsage(home)("first-message", 11);
  fs.writeFileSync(env.AIUSAGE_PRICING_CACHE,
    JSON.stringify({ "fixture-model": { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 } }));
  const started = success(await start());
  const url = urlFrom(started);
  assert.match(started, /Daemon: running in the background/);
  assert.match(started, /Dashboard: http:\/\/127\.0\.0\.1:\d+ \(browser refresh every 60s\)/);
  assert.match(started, /API: healthy/);
  assert.match(started, /Collection: every 15 min .+Latest: Succeeded/);
  assert.match(started, /Check: node bin\/abacat\.js status/);
  assert.match(started, /Stop: node bin\/abacat\.js stop/);
  assert.doesNotMatch(started, /autostart enable|T\d\d:\d\d:\d\d\.\d+Z/);
  const result = success(await run(["status", "--json"], { overrides: { LANG: "zh_CN.UTF-8" } }));
  assert.equal(result.includes(secret), false);
  const report = JSON.parse(result);
  assert.equal(new Date(report.collection.at).toISOString(), report.collection.at);
  assert.deepEqual(report, { state: "running", healthy: true, url, localUrl: url,
    collection: { mode: "local", status: "succeeded", at: report.collection.at } });
  const installed = success(await run(["status"], { cwd: home, overrides: { LANG: "zh_CN.UTF-8" } }));
  assert.match(installed, /查看状态：abacat status/);
  assert.match(installed, /停止服务：abacat stop/);
  assert.equal(started.includes(secret), false);
  assert.equal(fs.readFileSync(authFile).includes(secret), false);
  assert.equal(fs.readFileSync(stateFile).includes(secret), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(control).mode & 0o777, 0o700);
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  }

  const health = await fetch(url + "/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  const dashboard = await fetch(url);
  assert.equal(dashboard.status, 200);
  await dashboard.text();
  assert.deepEqual(await (await fetch(url + "/api/v1/session")).json(),
    { authenticated: false, setupRequired: false });
  const cookie = await login(url, secret);
  const panel = await fetch(url + "/api/v1/usage?format=panel", { headers: { cookie } });
  assert.equal(panel.status, 200);
  assert.equal((await panel.json()).autoRefreshSeconds, 60);
  const ledger = new DatabaseSync(env.AIUSAGE_LEDGER_DB, { readOnly: true });
  try {
    assert.equal(ledger.prepare("select count(*) from evidence where source='claude'").get()["count(*)"], 1);
  } finally {
    ledger.close();
  }

  const previous = fs.readFileSync(stateFile, "utf8");
  assert.equal(urlFrom(success(await run(["status"]))), url);
  const duplicate = success(await start());
  assert.match(duplicate, /already running/);
  assert.equal(urlFrom(duplicate), url);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).id, JSON.parse(previous).id);

  const running = success(await runArgs(["-e",
    "require(process.argv[1]).runningSettings().then((state) => console.log(JSON.stringify(state)))", service]));
  assert.deepEqual(JSON.parse(running), { port: Number(new URL(url).port), origin: null });
  const custom = await runArgs(["-e",
    "require(process.argv[1]).runningSettings({defaultConfigOnly:true}).catch((e) => {console.error(e.message);process.exitCode=1;})",
    service]);
  assert.equal(custom.code, 1);
  assert.match(custom.stderr, /custom data paths/);
  assert.equal(custom.stderr.includes(home), false);

  assert.match(success(await run(["stop"])), /API: stopped/);
  assert.match(success(await run(["status"])), /stopped/);
  await assert.rejects(fetch(url + "/health"));
  assert.match(success(await run(["stop"])), /already stopped/);
  assert.equal(fs.existsSync(stateFile), false);
  assert.ok(fs.existsSync(authFile) && fs.existsSync(env.AIUSAGE_LEDGER_DB));

  const replacement = success(await run(["start", "--port", "0"]));
  const nextURL = urlFrom(replacement);
  assert.equal(await login(nextURL, secret) !== "", true);
  assert.notEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).id, JSON.parse(previous).id);
});

test("background HTTPS uses the configured proxy origin and keeps collecting on loopback", async (t) => {
  const { run, env, home, stateFile, secret } = fixture(t);
  const origin = "https://dashboard.example.test:9443";
  fixtureUsage(home)("proxied-message", 11);
  fs.writeFileSync(env.AIUSAGE_PRICING_CACHE,
    JSON.stringify({ "fixture-model": { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 } }));
  const started = success(await run(["start", "--port", "0", "--origin", origin + "/", "--stdin"],
    { input: secret + "\n" }));
  const backend = urlFrom(started);
  assert.ok(started.includes(`Dashboard: ${origin} (`));
  assert.ok(started.includes(`API: healthy on loopback (${backend}/health).`));
  assert.match(started, /Latest: Succeeded/);
  const previous = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(previous.origin, origin);
  const report = JSON.parse(success(await run(["status", "--json"])));
  assert.equal(report.url, origin);
  assert.equal(report.localUrl, backend);
  assert.equal(report.healthy, true);

  // Exercise the actual loopback HTTP hop of a TLS-terminating reverse proxy.
  const proxy = { host: new URL(origin).host, "x-forwarded-proto": "https" };
  const request = (route, overrides, body) => new Promise((resolve, reject) => {
    const headers = { ...proxy, ...overrides };
    if (body) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(body);
    }
    const req = http.request(backend + route, {
      headers, method: body ? "POST" : "GET", signal: AbortSignal.timeout(5_000), agent: false,
    }, async (response) => {
      try {
        let text = "";
        for await (const chunk of response.setEncoding("utf8")) text += chunk;
        resolve({ status: response.statusCode, headers: response.headers, text });
      } catch (error) { reject(error); }
    });
    req.once("error", reject);
    req.end(body);
  });
  const proxied = await request("/health");
  assert.equal(proxied.status, 200);
  assert.ok(proxied.headers["strict-transport-security"]);
  assert.equal((await request("/health", { host: "other.example.test" })).status, 403);
  assert.equal((await request("/health", { "x-forwarded-proto": "http" })).status, 403);
  const signIn = (browserOrigin) => request("/api/v1/login", { origin: browserOrigin },
    JSON.stringify({ password: secret }));
  assert.equal((await signIn("https://other.example.test")).status, 403);
  const authenticated = await signIn(origin);
  assert.equal(authenticated.status, 200);
  assert.match(authenticated.headers["set-cookie"][0], /^__Host-aiusage_session=.+; Secure$/);
  assert.equal(authenticated.text.includes(secret), false);
  assert.ok(await login(backend, secret));

  assert.ok(success(await run(["status"])).includes(origin));
  for (const args of [[], ["--origin", origin]]) {
    const duplicate = success(await run(["start", ...args]));
    assert.match(duplicate, /already running/);
    assert.ok(duplicate.includes(origin));
  }
  const other = await run(["start", "--origin", "https://other.example.test"]);
  assert.equal(other.code, 1);
  assert.match(other.stderr, /stop .*changing the HTTPS origin/i);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).id, previous.id);
  success(await run(["stop"]));

  const local = success(await run(["start", "--port", "0"]));
  assert.match(local, /Dashboard: http:\/\/127\.0\.0\.1/);
  const whileLocal = await run(["start", "--origin", origin]);
  assert.equal(whileLocal.code, 1);
  assert.match(whileLocal.stderr, /stop .*changing the HTTPS origin/i);
  assert.equal((await fetch(urlFrom(local) + "/health", { headers: { "x-forwarded-proto": "https" } })).status, 403);
});

test("background origin rejects malformed or secret-bearing input before using the filesystem", async (t) => {
  const { run, home } = fixture(t);
  const marker = "private-origin-marker";
  for (const origin of [
    "", `http://${marker}.test`, `https://${marker}@example.test`, `https://:${marker}@example.test`,
    "https://@example.test", `https://${marker}.test?`, `https://${marker}.test#`,
    `https://example.test?token=${marker}`, `https://example.test/#${marker}`,
    `https://${marker}.test/%2e`, `https://${marker}.test/./`, `https://${marker}.test\\`,
    `https://${marker}.test\n`, `https://${marker}.test\t`, `https://${marker}\u0085.test`,
  ]) {
    const result = await run(["start", "--origin", origin, "--stdin"], { input: marker + "\n" });
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Invalid --origin.*\nUsage: abacat start/);
    assert.doesNotMatch(result.stderr, new RegExp(marker));
  }
  assert.deepEqual(fs.readdirSync(home), []);
});

test("SIGTERM releases the dashboard socket and instance state", { skip: process.platform === "win32" }, async (t) => {
  const { run, env, stateFile, secret } = fixture(t);
  success(await run(["ui", "init", "--stdin"], { input: secret + "\n" }));
  const child = fork(service, ["--daemon", "0"], {
    env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const exited = once(child, "exit");
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  });
  const [result] = await once(child, "message");
  assert.equal(result, "started");
  child.disconnect();
  const { port } = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal((await fetch("http://127.0.0.1:" + port + "/health")).status, 200);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.equal(fs.existsSync(stateFile), false);
  assert.match(success(await run(["status"])), /stopped/);
});

test("an unrelated listener and stale control state are never treated as the daemon", async (t) => {
  const { run, start, control, stateFile, authFile } = fixture(t);
  const other = http.createServer((_, res) => res.end('{"ok":true}'));
  t.after(() => new Promise((resolve) => other.close(resolve)));
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  const port = other.address().port;
  const url = "http://127.0.0.1:" + port;

  const conflict = await start(port);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /already in use/);
  assert.ok(!fs.existsSync(authFile));

  fs.mkdirSync(control, { mode: 0o700 });
  const id = randomUUID();
  const lock = path.join(control, "owner.sqlite3");
  const staleStop = path.join(control, "stop-" + id);
  fs.writeFileSync(lock, "", { mode: 0o600 });
  fs.writeFileSync(stateFile, JSON.stringify({ id, port, pid: process.pid }), { mode: 0o600 });
  fs.writeFileSync(staleStop, "", { mode: 0o600 });
  assert.match(success(await run(["status"])), /stopped/);
  assert.match(success(await run(["stop"])), /already stopped/);
  assert.equal((await fetch(url + "/health")).status, 200);

  const starts = await Promise.all([start(), start()]);
  const outputs = starts.map(success);
  assert.notEqual(urlFrom(outputs[0]), url);
  assert.equal(urlFrom(outputs[0]), urlFrom(outputs[1]));
  assert.ok(outputs.some((output) => output.includes("already running")));
  assert.equal(fs.existsSync(staleStop), false);
  assert.match(success(await run(["stop"])), /stopped/);
  assert.equal((await fetch(url + "/health")).status, 200);
});

test("first start needs explicit input and collection failure leaves diagnostics available", async (t) => {
  const { run, start, env, secret } = fixture(t);
  const unattended = await run(["start", "--port", "0"], { input: secret + "\n" });
  assert.equal(unattended.code, 1);
  assert.match(unattended.stderr, /terminal or explicit --stdin/);
  assert.equal((unattended.stdout + unattended.stderr).includes(secret), false);
  assert.match(success(await run(["status"])), /stopped/);
  fs.writeFileSync(env.AIUSAGE_LEDGER_DB, "damaged fixture");
  const started = success(await start());
  assert.match(started, /API: healthy/);
  assert.match(started, /Latest: Failed\. Run node bin\/abacat\.js ledger sync for details/);
  const report = JSON.parse(success(await run(["status", "--json"])));
  assert.equal(report.healthy, true);
  assert.equal(report.collection.status, "failed");
  assert.equal((await fetch(urlFrom(started) + "/health")).status, 200);
});

test("sign-in startup uses the existing default dashboard credential without prompting", async (t) => {
  const { run, home, secret } = fixture(t);
  const origin = "https://dashboard.example.test";
  const overrides = { AIUSAGE_LEDGER_DB: "", AIUSAGE_UI_DATA_DIR: "", AIUSAGE_PRICING_CACHE: "" };
  const signIn = (onStdout) =>
    run(["start", "--port", "0", "--login", "--origin", origin], { overrides, input: secret + "\n", onStdout });
  const ui = path.join(home, ".ai", "aiusage", "ui");

  const custom = await run(["start", "--port", "0", "--login"], { input: secret + "\n" });
  assert.equal(custom.code, 1);
  assert.match(custom.stderr, /requires the default data paths/);
  const missing = await signIn();
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /dashboard password is required/);
  assert.equal(fs.existsSync(ui), false);
  assert.equal((missing.stdout + missing.stderr).includes(secret), false);

  fs.mkdirSync(ui, { recursive: true });
  const dbFile = path.join(ui, "auth.sqlite3");
  fs.writeFileSync(dbFile, "damaged", { mode: 0o600 });
  const damaged = await signIn();
  assert.equal(damaged.code, 1);
  assert.match(damaged.stderr, /dashboard password is required/);
  assert.equal(fs.readFileSync(dbFile, "utf8"), "damaged");
  fs.unlinkSync(dbFile);

  const initial = await run(["start", "--port", "0", "--stdin"], { overrides, input: secret + "\n" });
  assert.match(success(initial), /node bin\/abacat\.js autostart enable/);
  success(await run(["stop"]));
  let notify;
  const printed = new Promise((resolve) => { notify = resolve; });
  const signedIn = signIn((stdout) => {
    if (stdout.includes("API: healthy")) notify(stdout);
  });
  const running = await Promise.race([printed, signedIn.then(success)]);
  assert.ok(running.includes(origin));
  assert.ok(await login(urlFrom(running), secret));
  success(await run(["stop"]));
  assert.match(success(await signedIn), /Daemon: running in the background/);
});

test("the background collector runs again on its interval without a peer push", async (t) => {
  const { start, env, home } = fixture(t);
  // Shorten the daemon's own timer while exercising its real detached entry point.
  const runtime = path.join(home, "short interval.cjs");
  const attemptedPush = path.join(home, "ssh-called");
  const collectionFile = require.resolve("../dashboard/collection.js");
  const httpFile = require.resolve("../dashboard/http.js");
  fs.writeFileSync(runtime, [
    "const subprocess = require('node:child_process');",
    "const spawnSync = subprocess.spawnSync;",
    "subprocess.spawnSync = (command, ...args) => {",
    "  if (command !== 'ssh') return spawnSync(command, ...args);",
    "  require('node:fs').writeFileSync(" + JSON.stringify(attemptedPush) + ", '');",
    "  return { status: 1, stdout: '', stderr: '' };",
    "};",
    'if (process.argv[2] === "--daemon") {',
    "  const repeat = global.setInterval;",
    "  global.setInterval = (fn, ms, ...args) => repeat(fn, ms === 900000 ? 350 : ms, ...args);",
    "  const jobs = require(" + JSON.stringify(collectionFile) + ");",
    "  const { HttpError } = require(" + JSON.stringify(httpFile) + ");",
    "  const create = jobs.createCollection;",
    "  jobs.createCollection = () => {",
    "    const collection = create(), statuses = [null, 409, 429];",
    "    return { ...collection, start(kind) {",
    "      const status = statuses.shift();",
    "      if (status) throw new HttpError(status, 'Fixture job unavailable');",
    "      return collection.start(kind);",
    "    } };",
    "  };",
    "}",
  ].join("\n"));
  const target = path.join(path.dirname(env.AIUSAGE_LEDGER_DB), "peers.json");
  fs.writeFileSync(target, JSON.stringify({ id: "fixture@test.invalid", pushTo: { ssh: "other@test.invalid" } }),
    { mode: 0o600 });
  const append = fixtureUsage(home);
  append("earlier-record", 11);
  fs.writeFileSync(env.AIUSAGE_PRICING_CACHE,
    JSON.stringify({ "fixture-model": { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 } }));
  assert.match(success(await start(0, { overrides: { NODE_OPTIONS: "--require " + JSON.stringify(runtime) } })),
    /Latest: Succeeded/);
  append("later-record", 23);
  const db = new DatabaseSync(env.AIUSAGE_LEDGER_DB, { readOnly: true });
  try {
    const read = db.prepare("SELECT count(*) AS rows FROM evidence WHERE source = 'claude'");
    const deadline = Date.now() + 5_000;
    while (read.get().rows !== 2 && Date.now() < deadline) await delay(100);
    assert.equal(read.get().rows, 2);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'peer_last_push'").get(), undefined);
    assert.equal(fs.existsSync(attemptedPush), false);
  } finally {
    db.close();
  }
});

test("an overdue launchd collector falls back to local collection", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { start, run, env, home } = fixture(t);
  const runtime = path.join(home, "simulate launchd.cjs");
  fs.writeFileSync(runtime, [
    "const os = require('node:os');",
    "const user = os.userInfo();",
    "os.userInfo = () => ({ ...user, homedir: " + JSON.stringify(home) + " });",
    "const subprocess = require('node:child_process');",
    "const spawnSync = subprocess.spawnSync;",
    "subprocess.spawnSync = (command, ...args) => command === '/bin/launchctl'",
    "  ? { status: 0 } : spawnSync(command, ...args);",
    'if (process.argv[2] === "--daemon") {',
    "  const repeat = global.setInterval;",
    "  global.setInterval = (fn, ms, ...args) => repeat(fn, ms === 900000 ? 400 : ms, ...args);",
    "}",
  ].join("\n"));
  const ledgerFile = path.join(home, ".ai", "aiusage", "ledger.sqlite3");
  const overrides = { AIUSAGE_LEDGER_DB: ledgerFile, NODE_OPTIONS: "--require " + JSON.stringify(runtime) };
  const append = fixtureUsage(home);
  append("initial", 11);
  fs.writeFileSync(env.AIUSAGE_PRICING_CACHE,
    JSON.stringify({ "fixture-model": { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 } }));
  assert.match(success(await start(0, { overrides })), /via the existing launchd schedule/);

  append("recovery", 23);
  const db = new DatabaseSync(ledgerFile);
  try {
    const count = db.prepare("SELECT count(*) AS rows FROM evidence WHERE source = 'claude'");
    await delay(500);
    assert.equal(count.get().rows, 1);
    db.prepare("UPDATE settings SET value = ? WHERE key = 'last_sync'").run(String(Date.now() - 20 * 60_000));
    const deadline = Date.now() + 5_000;
    while (count.get().rows !== 2 && Date.now() < deadline) await delay(100);
    assert.equal(count.get().rows, 2);
    assert.match(success(await run(["status"], { overrides })), /local fallback every 15 min/);
  } finally {
    db.close();
  }
});
