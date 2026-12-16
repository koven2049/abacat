"use strict";

const assert = require("node:assert/strict");
const { execFile, spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { createAuth, setPassword } = require("../dashboard/auth");
const { accessLimiter } = require("../dashboard/tokens");

const ORIGIN = "https://dashboard.example.test";
const DAY_MS = 24 * 60 * 60 * 1000;
const CLI = path.resolve(__dirname, "../bin/abacat.js");
const AUTH_MODULE = path.resolve(__dirname, "../dashboard/auth.js");
const password = () => randomBytes(24).toString("base64url");

function state(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-auth-"));
  const dataDir = path.join(root, "dashboard");
  const instances = [];
  t.after(() => {
    for (const instance of instances) instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const auth = (opts) => {
    const instance = createAuth({ dataDir, ...opts });
    instances.push(instance);
    return instance;
  };
  return { auth, dataDir, dbFile: path.join(dataDir, "auth.sqlite3") };
}

function generation(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return db.prepare("SELECT generation FROM auth_epoch WHERE id = 1").get().generation; }
  finally { db.close(); }
}

function request(headers = {}, address = "127.0.0.1") {
  return { headers: { host: "localhost:8080", ...headers }, socket: { remoteAddress: address } };
}

function publicRequest(headers = {}, address) {
  return request({
    host: new URL(ORIGIN).host,
    origin: ORIGIN,
    "x-forwarded-proto": "https",
    "cf-connecting-ip": "203.0.113.10",
    ...headers,
  }, address);
}

function response() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    get cookie() { return this.headers["Set-Cookie"]?.split(";")[0]; },
  };
}

function runChangePassword(dataDir, input, useStdin = true) {
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", `
    const { changePassword } = require(process.argv[1]);
    changePassword(process.argv[2], { stdin: process.argv[3] === "--stdin" }).catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
  `, AUTH_MODULE, dataDir, ...(useStdin ? ["--stdin"] : [])], { input, encoding: "utf8" });
}

function initArgs(dataDir, ...args) {
  return ["--disable-warning=ExperimentalWarning", CLI, "ui", "init", "--data-dir", dataDir, ...args];
}

function runInit(dataDir, input, ...args) {
  return spawnSync(process.execPath, initArgs(dataDir, ...args), { input, encoding: "utf8", timeout: 8_000 });
}

function startInit(dataDir, secret) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, initArgs(dataDir, "--stdin"), { timeout: 8_000 },
      (error, stdout, stderr) => error ? reject(error) : resolve(stdout + stderr));
    // Leave the pipe open when checking that setup skips input entirely.
    if (secret !== undefined) child.stdin.end(secret + "\n");
  });
}

test("ui init sets a private password once, preserving sessions and widget access", async t => {
  const { auth, dataDir, dbFile } = state(t);
  const secret = password();
  const initial = runInit(dataDir, secret + "\r\n", "--stdin");
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal((initial.stdout + initial.stderr).includes(secret), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(dbFile).mode & 0o777, 0o600);
  }
  assert.equal(fs.readFileSync(dbFile).includes(secret), false);

  const server = auth();
  const session = response();
  assert.equal(await server.login(request(), session, secret), true);
  const epoch = generation(dbFile);
  const db = new DatabaseSync(dbFile);
  try {
    const digest = randomBytes(32);
    db.prepare("INSERT INTO widget_access (id, generation, digest, leaders) VALUES (1, ?, ?, 1)").run(epoch, digest);
    const widget = db.prepare("SELECT digest, leaders FROM widget_access WHERE id = 1");

    const other = password();
    assert.match(await startInit(dataDir), /already/i);
    for (const result of [runInit(dataDir, ""), runInit(dataDir, other + "\nextra\n", "--stdin")]) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal((result.stdout + result.stderr).includes(other), false);
      assert.equal(generation(dbFile), epoch);
      assert.equal(server.authenticated(request({ cookie: session.cookie })), true);
      assert.deepEqual(Buffer.from(widget.get().digest), digest);
      assert.equal(widget.get().leaders, 1);
    }
    assert.equal(await server.login(request(), response(), secret), true);
    assert.equal(await server.login(request(), response(), other), false);
    assert.equal(runChangePassword(dataDir, other + "\n").status, 0);
    assert.equal(generation(dbFile), epoch + 1);
    assert.equal(server.authenticated(request({ cookie: session.cookie })), false);
    assert.equal(widget.get(), undefined);
  } finally { db.close(); }
});

function installLegacyPush(db) {
  db.exec(`
    CREATE TABLE push_keys (id INTEGER PRIMARY KEY, encrypted TEXT NOT NULL);
    CREATE TABLE push_subscriptions (digest TEXT PRIMARY KEY, generation INTEGER NOT NULL, encrypted TEXT NOT NULL);
    CREATE TRIGGER revoke_push AFTER UPDATE OF generation ON auth_epoch
    BEGIN
      DELETE FROM push_subscriptions WHERE generation <> NEW.generation;
    END;
    INSERT INTO push_keys VALUES (1, 'encrypted');
    INSERT INTO push_subscriptions VALUES ('digest', 0, 'encrypted');
  `);
}

test("upgrade removes only legacy push data, keeps existing logins and runs safely twice", async t => {
  const { auth, dataDir, dbFile } = state(t);
  const secret = password();
  await setPassword(dataDir, secret);
  const session = response();
  assert.equal(await auth().login(request(), session, secret), true);
  const epoch = generation(dbFile);
  const db = new DatabaseSync(dbFile);
  try {
    installLegacyPush(db);
    const key = path.join(dataDir, "push-secret.key");
    const other = path.join(dataDir, "other.key");
    fs.writeFileSync(key, randomBytes(32), { mode: 0o600 });
    fs.writeFileSync(other, randomBytes(32), { mode: 0o600 });
    db.exec("CREATE TABLE other (id INTEGER PRIMARY KEY); INSERT INTO other VALUES (1)");
    const objects = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('push_keys','push_subscriptions','revoke_push')");
    assert.equal(objects.all().length, 3);
    for (let i = 0; i < 2; i++) {
      const server = auth();
      assert.equal(server.authenticated(request({ cookie: session.cookie })), true);
      assert.equal(generation(dbFile), epoch);
      assert.deepEqual(objects.all(), []);
      assert.equal(db.prepare("SELECT id FROM other").get().id, 1);
      assert.equal(fs.existsSync(key), false);
      assert.equal(fs.existsSync(other), true);
    }
    await setPassword(dataDir, password());
    assert.equal(generation(dbFile), epoch + 1);
  } finally { db.close(); }
});

test("upgrade never follows links or removes files that do not belong to the push store", t => {
  const { auth, dataDir, dbFile } = state(t);
  auth();
  const key = path.join(dataDir, "push-secret.key");
  const target = path.join(dataDir, "target");
  fs.writeFileSync(target, randomBytes(32), { mode: 0o600 });
  fs.writeFileSync(key, randomBytes(32), { mode: 0o600 });
  auth();
  assert.ok(fs.existsSync(key));
  fs.unlinkSync(key);
  const db = new DatabaseSync(dbFile);
  try {
    const cases = [
      () => fs.mkdirSync(key),
      () => fs.writeFileSync(key, "other"),
      () => fs.linkSync(target, key),
    ];
    if (process.platform !== "win32") cases.push(() => fs.symlinkSync(target, key));
    for (const create of cases) {
      installLegacyPush(db);
      create();
      auth();
      assert.ok(fs.existsSync(target));
      assert.ok(fs.existsSync(key));
      if (fs.lstatSync(key).isDirectory()) fs.rmdirSync(key);
      else fs.unlinkSync(key);
    }
  } finally { db.close(); }
});

test("concurrent ui init processes agree on one password", async t => {
  const { auth, dataDir } = state(t);
  const secrets = [password(), password()];
  const results = await Promise.all(secrets.map(secret => startInit(dataDir, secret)));
  assert.equal(results.filter(output => /already/i.test(output)).length, 1);
  const server = auth();
  for (const [index, secret] of secrets.entries()) {
    assert.equal(results.join("").includes(secret), false);
    assert.equal(await server.login(request(), response(), secret), !/already/i.test(results[index]));
  }
});

test("ui init fails closed on invalid input, locked state or corruption", t => {
  const { auth, dataDir, dbFile } = state(t);
  const secret = password();
  const server = auth();
  for (const result of [
    runInit(dataDir, secret + "\n"),
    runInit(dataDir, "\n", "--stdin"),
    runInit(dataDir, secret + "\nextra\n", "--stdin"),
    runInit(dataDir, secret.repeat(33), "--stdin"),
  ]) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes(secret), false);
    assert.equal(server.setupRequired(), true);
  }

  const db = new DatabaseSync(dbFile);
  try {
    db.exec("BEGIN IMMEDIATE");
    const locked = runInit(dataDir, secret + "\n", "--stdin");
    assert.equal(locked.status, 1);
    assert.match(locked.stderr, /locked|busy/i);
    assert.equal(locked.stderr.includes(secret), false);
    db.exec("ROLLBACK");
    assert.equal(server.setupRequired(), true);
    db.exec("INSERT INTO password VALUES (1, x'01', x'02')");
    assert.equal(runInit(dataDir, secret + "\n", "--stdin").status, 1);
    assert.equal(db.prepare("SELECT length(hash) AS n FROM password").get().n, 1);
  } finally { db.close(); }

  const broken = path.join(dataDir, "broken");
  fs.mkdirSync(broken);
  const file = path.join(broken, "auth.sqlite3");
  const bytes = randomBytes(100);
  fs.writeFileSync(file, bytes);
  const corrupt = runInit(broken, secret + "\n", "--stdin");
  assert.equal(corrupt.status, 1);
  assert.equal(corrupt.stdout, "");
  assert.equal(corrupt.stderr.includes(secret), false);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("password and session state stay private and sessions are revoked across processes", async (t) => {
  const { auth, dataDir, dbFile } = state(t);
  const server = auth();
  const secret = password();
  const denied = response();
  assert.equal(server.setupRequired(), true);
  await assert.rejects(server.login(request(), denied, secret), {
    statusCode: 503, code: "PASSWORD_SETUP_REQUIRED",
  });
  assert.equal(denied.cookie, undefined);
  if (process.platform !== "win32") assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);

  await setPassword(dataDir, secret);
  assert.equal(server.setupRequired(), false);
  assert.equal(generation(dbFile), 1);
  if (process.platform !== "win32") assert.equal(fs.statSync(dbFile).mode & 0o777, 0o600);
  assert.equal(await server.login(request(), denied, password()), false);
  assert.equal(denied.cookie, undefined);
  const session = response();
  assert.equal(await server.login(request(), session, secret), true);
  assert.match(session.headers["Set-Cookie"], /HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  const authenticated = request({ cookie: session.cookie });
  const fresh = auth();
  assert.equal(fresh.authenticated(authenticated), true);
  const raw = fs.readFileSync(dbFile);
  const token = session.cookie.slice(session.cookie.indexOf("=") + 1);
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes(token), false);
  assert.equal(session.headers["Set-Cookie"].includes(secret), false);

  const oldSalt = (() => {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try { return db.prepare("SELECT salt FROM password").get().salt; }
    finally { db.close(); }
  })();
  const result = runChangePassword(dataDir, `${secret}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, "");
  assert.equal(generation(dbFile), 2);
  assert.equal(server.authenticated(authenticated), false);
  assert.equal(fresh.authenticated(authenticated), false);
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { assert.notDeepEqual(db.prepare("SELECT salt FROM password").get().salt, oldSalt); }
  finally { db.close(); }

  const replacement = password();
  assert.equal(runChangePassword(dataDir, `${replacement}\r\n`).status, 0);
  assert.equal(generation(dbFile), 3);
  assert.equal(await fresh.login(request(), denied, secret), false);
  const updated = response();
  assert.equal(await fresh.login(request(), updated, replacement), true);
  const liveSession = request({ cookie: updated.cookie });
  for (const [input, flag] of [["\n", true], [`${replacement}\nextra\n`, true], [replacement, false]]) {
    const invalid = runChangePassword(dataDir, input, flag);
    assert.equal(invalid.status, 1);
    assert.equal((invalid.stdout + invalid.stderr).includes(replacement), false);
    assert.equal(server.authenticated(liveSession), true);
    assert.equal(generation(dbFile), 3);
  }
  if (process.platform !== "win32") fs.chmodSync(dbFile, 0o640);
  const anotherInstance = auth();
  assert.equal(anotherInstance.authenticated(liveSession), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(dbFile).mode & 0o777, 0o600);
});

test("public login requires TLS, a trusted loopback proxy and the matching browser origin", async (t) => {
  const { auth, dataDir, dbFile } = state(t);
  const secret = password();
  await setPassword(dataDir, secret);
  assert.equal(generation(dbFile), 1);
  const server = auth({ origin: ORIGIN });
  const local = auth();
  for (const bad of [
    publicRequest({}, "192.0.2.2"),
    publicRequest({ "x-forwarded-proto": "http" }),
    publicRequest({ host: "attacker.example.test" }),
    publicRequest({ origin: "https://attacker.example.test" }),
    publicRequest({ origin: undefined }),
    publicRequest({ "sec-fetch-site": "same-site" }),
    publicRequest({ "sec-fetch-site": "cross-site" }),
    request({ origin: "http://localhost:8081" }),
    request({ origin: "http://localhost:8080", "sec-fetch-site": "same-site" }),
    request({ "x-forwarded-proto": "https", "cf-connecting-ip": "203.0.113.5" }),
  ]) {
    assert.equal(server.acceptsMutation(bad), false);
    await assert.rejects(server.login(bad, response(), secret), { statusCode: 403 });
  }
  assert.equal(local.acceptsRequest(publicRequest()), false);
  assert.equal(server.acceptsMutation(request()), true);
  assert.equal(server.acceptsMutation(request({ "sec-fetch-site": "none" })), true);
  assert.equal(server.acceptsMutation(publicRequest({ "sec-fetch-site": "same-origin" })), true);
  assert.equal(server.acceptsMutation(publicRequest()), true);
  const session = response();
  assert.equal(await server.login(publicRequest(), session, secret), true);
  assert.match(session.headers["Set-Cookie"], /^__Host-aiusage_session=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  const authenticated = publicRequest({ cookie: session.cookie, origin: undefined });
  assert.equal(server.authenticated(authenticated), true);
  assert.equal(server.authenticated(publicRequest({ cookie: session.cookie, "x-forwarded-proto": "http" })), false);

  const expiry = response();
  assert.throws(() => server.logout(authenticated, expiry), { statusCode: 403 });
  assert.equal(server.authenticated(authenticated), true);
  auth({ origin: ORIGIN }).logout(publicRequest({ cookie: session.cookie }), expiry);
  assert.equal(generation(dbFile), 1);
  assert.match(expiry.headers["Set-Cookie"], /^__Host-aiusage_session=; .*Max-Age=0; Secure$/);
  assert.equal(server.authenticated(authenticated), false);
});

test("active sessions expire exactly 30 days after login", async (t) => {
  const { auth, dataDir } = state(t);
  const server = auth({ origin: ORIGIN, trustedProxy: true });
  const secret = password();
  await setPassword(dataDir, secret);
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const res = response();
  assert.equal(await server.login(publicRequest(), res, secret), true);
  const current = publicRequest({ cookie: res.cookie });
  for (const day of [6, 12, 18, 24]) {
    now = start + day * DAY_MS;
    assert.equal(server.authenticated(current), true);
  }
  now = start + 30 * DAY_MS - 1;
  assert.equal(server.authenticated(current), true);
  now++;
  assert.equal(server.authenticated(current), false);
});

test("repeated failures from the same source are rejected", async (t) => {
  const { auth, dataDir } = state(t);
  const server = auth({ origin: ORIGIN, trustedProxy: true });
  const secret = password();
  await setPassword(dataDir, secret);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const invalid of ["", null, "x".repeat(1025), "\n"]) {
    assert.equal(await server.login(publicRequest(), response(), invalid), false);
  }
  for (let i = 0; i < 5; i++) {
    assert.equal(await server.login(publicRequest({ "x-forwarded-for": `192.0.2.${i}` }), response(), password()), false);
  }
  await assert.rejects(server.login(publicRequest(), response(), secret), { statusCode: 429, retryAfter: 900 });
  now += 15 * 60 * 1000;
  assert.equal(await server.login(publicRequest(), response(), secret), true);
  for (let i = 0; i < 5; i++) {
    assert.equal(await server.login(publicRequest(), response(), password()), false);
  }
  const replacement = password();
  await setPassword(dataDir, replacement);
  assert.equal(await server.login(publicRequest(), response(), replacement), true);
});

test("IPv6 visitor addresses share a /64 bucket and stay separate from loopback", async (t) => {
  const { auth, dataDir } = state(t);
  const server = auth({ origin: ORIGIN, trustedProxy: true });
  const secret = password();
  await setPassword(dataDir, secret);
  const visitor = ip => publicRequest({ "cf-connecting-ip": ip });
  for (const ip of ["2001:DB8:0:ABCD::1", "2001:db8:0:abcd::2", "2001:db8:0:abcd:0:0:0:3",
    "2001:db8:0:abcd:1:234::", "2001:db8:0:abcd::192.0.2.1"]) {
    assert.equal(await server.login(visitor(ip), response(), password()), false);
  }
  await assert.rejects(server.login(visitor("2001:db8:0:abcd::6"), response(), secret), { statusCode: 429 });
  assert.equal(await server.login(visitor("2001:db8:0:abce::1"), response(), secret), true);
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "0:0:0:0:0:FFFF:7F00:0001"]) {
    assert.equal(server.transport(visitor(ip)).client, "127.0.0.1");
  }
  for (const invalid of [undefined, "203.0.113.1, 203.0.113.2", "fe80::1%en0"]) {
    assert.equal(server.transport(visitor(invalid)).client, "proxy");
  }
  assert.equal(await server.login(request(), response(), secret), true);
});

test("limiter checks do not displace records and new charges reclaim the oldest unlocked slot", (t) => {
  t.mock.method(Date, "now", () => 1_000);
  const limit = accessLimiter();
  limit("locked", 1);
  limit("oldest-unlocked", 2);
  limit("newer-unlocked", 2);
  for (let i = 0; i < 1021; i++) limit(`other-${i}`, 1);
  const quota = { statusCode: 429, retryAfter: 60 };
  assert.doesNotThrow(() => limit.check("new", 1));
  assert.throws(() => limit.check("oldest-unlocked", 1), quota);
  limit("new", 1);
  assert.doesNotThrow(() => limit.check("oldest-unlocked", 1));
  assert.throws(() => limit.check("newer-unlocked", 1), quota);
  assert.throws(() => limit.check("locked", 1), quota);
  limit("newer-unlocked", 2);
  assert.throws(() => limit("new-while-full", 1), quota);
});

test("limiter capacity preserves locks and in-flight reservations until they settle", (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const limit = accessLimiter();
  const settle = limit.reserve("in-flight", 3);
  const pending = limit.reserve("in-flight", 3);
  for (let i = 0; i < 1023; i++) limit(`other-${i}`, 1);
  const busy = { statusCode: 429, retryAfter: 1 };
  assert.throws(() => limit("overflow", 1), busy);
  settle(true);
  settle(false);
  assert.throws(() => limit.check("overflow", 1), busy);
  now += 60_000;
  limit.check("overflow", 1);
  limit("overflow", 1);
  assert.throws(() => limit.check("in-flight", 1), busy);
  const renewed = limit.reserve("in-flight", 2);
  pending(false);
  assert.throws(() => limit.check("in-flight", 1), busy);
  renewed(true);
  assert.throws(() => limit.check("in-flight", 1), { statusCode: 429, retryAfter: 60 });
  now += 60_000;
  assert.doesNotThrow(() => limit("in-flight", 1));
});

test("concurrent public checks queue a different visitor and leave loopback capacity", async (t) => {
  const { auth, dataDir } = state(t);
  const server = auth({ origin: ORIGIN, trustedProxy: true });
  const secret = password();
  await setPassword(dataDir, secret);
  const another = (ip) => publicRequest({ "cf-connecting-ip": ip });
  const first = server.login(another("192.0.2.1"), response(), password());
  const second = server.login(another("192.0.2.2"), response(), password());
  const local = server.login(request(), response(), secret);
  const queued = server.login(another("192.0.2.3"), response(), secret);
  await assert.rejects(server.login(another("192.0.2.1"), response(), secret), { statusCode: 429, retryAfter: 1 });
  assert.deepEqual(await Promise.all([first, second, local, queued]), [false, false, true, true]);
});

test("unknown proxy clients share a smoothly replenished login budget", async (t) => {
  const { auth, dataDir } = state(t);
  const server = auth({ origin: ORIGIN });
  const secret = password();
  await setPassword(dataDir, secret);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const visitor = (last) => publicRequest({
    "cf-connecting-ip": `192.0.2.${last}`, "x-forwarded-for": `192.0.2.${last}`,
  });
  for (let i = 1; i <= 4; i++) {
    assert.equal(server.transport(visitor(i)).client, "proxy");
    assert.equal(await server.login(visitor(i), response(), ""), false);
  }
  for (let i = 1; i <= 3; i++) assert.equal(await server.login(visitor(i), response(), password()), false);
  await assert.rejects(server.login(visitor(4), response(), secret), { statusCode: 429, retryAfter: 10 });
  now += 9_000;
  await assert.rejects(server.login(visitor(4), response(), secret), { statusCode: 429, retryAfter: 1 });
  now += 1_000;
  assert.equal(await server.login(visitor(4), response(), secret), true);
  assert.equal(await server.login(request(), response(), secret), true);
});

test("seven-day inactivity rolls forward and all-session revocation also blocks pending login", async (t) => {
  const { auth, dataDir, dbFile } = state(t);
  const server = auth({ origin: ORIGIN, trustedProxy: true });
  const secret = password();
  await setPassword(dataDir, secret);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const local = response();
  const proxy = response();
  assert.equal(await server.login(request(), local, secret), true);
  assert.equal(await server.login(publicRequest(), proxy, secret), true);
  const start = now;
  now += 25 * 3_600_000;
  const current = request({ cookie: local.cookie });
  assert.equal(server.authenticated(current), true);
  now = start + 7 * DAY_MS;
  assert.equal(server.authenticated(current), true);
  assert.equal(server.authenticated(publicRequest({ cookie: proxy.cookie })), false);
  now += 7 * DAY_MS - 1;
  assert.equal(server.authenticated(current), true);
  const pending = server.login(publicRequest(), response(), secret);
  server.logout(current, response(), { all: true });
  assert.equal(await pending, false);
  assert.equal(generation(dbFile), 2);
  assert.equal(server.authenticated(current), false);
  assert.equal(await server.login(publicRequest(), proxy, secret), true);
});

test("a login racing a password change cannot mint a session for the old password", async (t) => {
  const { auth, dataDir } = state(t);
  const server = auth();
  const secret = password();
  await setPassword(dataDir, secret);
  const res = response();
  const pending = server.login(request(), res, secret);
  const replacement = password();
  // The worker's scrypt callback cannot complete while a separate CLI process rotates the password.
  assert.equal(runChangePassword(dataDir, `${replacement}\n`).status, 0);
  assert.equal(await pending, false);
  assert.equal(res.cookie, undefined);
  assert.equal(await server.login(request(), response(), replacement), true);
});
