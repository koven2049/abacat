"use strict";

const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { setPassword } = require("../dashboard/auth.js");
const { writeJSON } = require("../dashboard/http.js");
const { createServer } = require("../dashboard/server.js");
const { mobileUsage } = require("../dashboard/public/mobile-usage.mjs");

const origin = "https://dashboard.example.test";
const proxy = { Host: new URL(origin).host, "X-Forwarded-Proto": "https", "CF-Connecting-IP": "203.0.113.20" };
const pairing = "/widget/pairing";
const claim = "/widget/claim";
const today = "/widget/today";
const secret = () => "aiw_" + randomBytes(32).toString("hex");
const bearer = token => ({ ...proxy, Authorization: "Bearer " + token });
const digest = value => createHash("sha256").update(value).digest("hex");

async function fixture(t, now = Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-widget-"));
  const dataDir = path.join(dir, "dashboard");
  const file = path.join(dataDir, "auth.sqlite3");
  const previous = process.env.AIUSAGE_LEDGER_DB;
  process.env.AIUSAGE_LEDGER_DB = path.join(dir, "ledger.sqlite3");
  t.mock.method(os, "hostname", () => "private-host");
  const logs = [];
  t.mock.method(console, "error", line => logs.push(line));
  t.mock.method(Date, "now", () => now);
  let server;
  const stop = () => server && new Promise(resolve => server.close(resolve));
  t.after(async () => {
    await stop();
    if (previous === undefined) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function restart(options = {}) {
    await stop();
    server = createServer({ dataDir, origin, trustedProxy: true, ...options });
    await once(server.listen(0, "127.0.0.1"), "listening");
  }
  async function request(route, headers = proxy, body, method = body === undefined ? "GET" : "POST", beforeBody) {
    const shortLink = route.startsWith("/m/");
    const req = http.request({
      hostname: "127.0.0.1", port: server.address().port, path: shortLink ? route : "/api/v1" + route, method,
      headers: { "Content-Type": "application/json", ...headers },
    });
    const result = once(req, "response");
    if (beforeBody) {
      const started = once(server, "request");
      req.flushHeaders();
      await started;
      await beforeBody();
    }
    req.end(JSON.stringify(body));
    const [res] = await result;
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const privateLink = shortLink && ["GET", "HEAD"].includes(method) && res.statusCode !== 403;
    assert.equal(res.headers["cache-control"], privateLink ? "private, no-store" : "no-store");
    if (route.startsWith("/widget/")) {
      assert.equal(res.headers["set-cookie"], undefined);
      logs.push(text, JSON.stringify(res.headers));
    }
    return { status: res.statusCode, headers: res.headers, body: shortLink ? text : JSON.parse(text) };
  }
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  await restart();
  const login = await request("/login", { ...proxy, Origin: origin }, { password });
  assert.equal(login.status, 200);
  const admin = { ...proxy, Origin: origin, Cookie: login.headers["set-cookie"][0].split(";")[0] };
  return { admin, request, restart, logs, file, dataDir, advance(ms) { now += ms; } };
}

test("a desktop QR opens the mobile route for five minutes without signing the phone in", async t => {
  const { request, admin, advance, restart } = await fixture(t);
  const path = "/mobile-link";
  assert.equal((await request(path, { ...proxy, Origin: origin }, {})).status, 401);
  assert.equal((await request(path, { ...admin, Origin: "https://other.example.test" }, {})).status, 403);
  assert.equal((await request(path, { ...admin, Authorization: "Bearer invalid" }, {})).status, 403);
  const issued = await request(path, admin, undefined, "POST");
  assert.equal(issued.status, 200);
  const { url, expiresAt, matrix } = issued.body;
  assert.equal(expiresAt, Date.now() + 300_000);
  assert.ok(matrix.length > 20 && matrix.every(row => row.length === matrix.length && /^[01]+$/.test(row)));
  assert.equal(new URL(url).origin, origin);
  const route = new URL(url).pathname;
  assert.match(route, /^\/m\/[\w-]{22}$/);
  assert.equal((await request(route + "?extra=1")).status, 410);
  advance(299_999);
  const scan = await request(route);
  assert.equal(scan.status, 302);
  assert.equal(scan.headers.location, "/#mobile");
  assert.equal(scan.headers["set-cookie"], undefined);
  assert.equal(scan.headers["referrer-policy"], "no-referrer");
  assert.equal((await request("/usage")).status, 401);
  advance(1);
  assert.equal((await request(route)).status, 410);
  const fresh = new URL((await request(path, admin, {})).body.url).pathname;
  assert.notEqual(fresh, route);
  await restart();
  assert.equal((await request(fresh)).status, 410);
});

test("the script QR downloads the origin-bound Scriptable file without granting access", async t => {
  const { request, admin, advance, restart, logs } = await fixture(t);
  const code = "98650741";
  const widgetSecret = secret();
  assert.equal((await request(pairing, admin, { code })).status, 200);
  assert.equal((await request(claim, bearer(widgetSecret), { code })).status, 200);

  const issued = await request("/mobile-link", admin, undefined, "POST");
  assert.equal(issued.status, 200);
  const { url, expiresAt, widget } = issued.body;
  assert.equal(widget.expiresAt, expiresAt);
  assert.ok(widget.matrix.length > 20 &&
    widget.matrix.every(row => row.length === widget.matrix.length && /^[01]+$/.test(row)));
  const boardPath = new URL(url).pathname;
  const widgetUrl = new URL(widget.url);
  assert.equal(widgetUrl.origin, origin);
  const route = widgetUrl.pathname;
  assert.match(route, /^\/m\/[\w-]{22}\/Abacat\.scriptable$/);

  const base = route.slice(0, -"/Abacat.scriptable".length);
  for (const invalid of [
    base, boardPath + "/Abacat.scriptable", route + "/", route + "?", route + "?extra=1",
    base + "/./Abacat.scriptable", base + "/%41bacat.scriptable", route + "/../../..",
  ]) {
    const response = await request(invalid);
    assert.equal(response.status, 410);
    assert.equal(response.headers["content-disposition"], undefined);
    assert.equal(response.headers.location, undefined);
  }
  for (const [headers, status] of [
    [{ Host: "127.0.0.1" }, 410],
    [{ ...proxy, Host: "different.example.test" }, 403],
    [{ ...proxy, "X-Forwarded-Proto": "http" }, 403],
    [{ ...proxy, Origin: "https://different.example.test" }, 410],
    [{ ...proxy, "Sec-Fetch-Site": "cross-site" }, 410],
    [{ ...proxy, "Sec-Fetch-Site": "same-site" }, 410],
  ]) {
    const response = await request(route, headers);
    assert.equal(response.status, status);
    assert.equal(response.headers["content-disposition"], undefined);
  }
  const post = await request(route, admin, {});
  assert.equal(post.status, 404);
  assert.equal(post.headers["content-disposition"], undefined);

  advance(299_999);
  const download = await request(route, { ...proxy, "Sec-Fetch-Site": "none" });
  const head = await request(route, proxy, undefined, "HEAD");
  for (const { status, headers } of [download, head]) {
    assert.equal(status, 200);
    assert.equal(headers["content-type"], "application/octet-stream");
    assert.equal(headers["content-disposition"], 'attachment; filename="Abacat.scriptable"');
    assert.equal(Number(headers["content-length"]), Buffer.byteLength(download.body));
    assert.equal(headers["referrer-policy"], "no-referrer");
    assert.equal(headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.equal(headers["set-cookie"], undefined);
    assert.equal(headers.location, undefined);
  }
  assert.equal(head.body, "");
  const template = fs.readFileSync(path.join(__dirname, "../dashboard/widgets/iphone/iphone-widget.txt"), "utf8");
  assert.deepEqual(JSON.parse(download.body), {
    name: "Abacat", icon: { color: "green", glyph: "chart-bar" }, always_run_in_app: false,
    share_sheet_inputs: [], script: template.replace("__AIUSAGE_ORIGIN__", origin),
  });
  assert.equal((await request("/usage")).status, 401);
  assert.equal((await request(today)).status, 401);

  advance(1);
  assert.equal((await request(boardPath)).status, 410);
  assert.equal((await request(route)).status, 410);
  const fresh = await request("/mobile-link", admin, undefined, "POST");
  const freshPath = new URL(fresh.body.widget.url).pathname;
  await restart();
  assert.equal((await request(freshPath)).status, 410);
  const evidence = download.body + "\n" + logs.join("\n");
  for (const value of [widgetSecret, code, admin.Cookie.split("=")[1], boardPath, base, freshPath]) {
    assert.ok(!evidence.includes(value));
  }
});

test("retired notification endpoints stay unavailable to signed-in users", async t => {
  const { admin, request, dataDir } = await fixture(t);
  for (const [route, method] of [
    ["/push", "GET"], ["/push", "POST"], ["/push", "DELETE"],
    ["/push/status", "POST"], ["/push/test", "POST"],
  ]) {
    assert.equal((await request(route, admin, undefined, method)).status, 404);
  }
  assert.equal(fs.existsSync(path.join(dataDir, "push-secret.key")), false);
});

test("slow code submissions cannot undo a revocation or outlive the dashboard session", async t => {
  const { admin, request } = await fixture(t);
  const body = { code: "87316254" };
  const widget = bearer(secret());
  assert.equal((await request(pairing, admin, body)).status, 200);
  const slowClaim = await request(claim, widget, body, "POST", async () => {
    assert.equal((await request(pairing, admin, { ...body, leaders: true })).status, 200);
  });
  assert.equal(slowClaim.status, 401);
  assert.equal((await request(claim, widget, body)).status, 200);
  assert.deepEqual((await request(pairing, admin)).body, { paired: true, leaders: true });
  for (const [action, method, status] of [[pairing, "DELETE", 409], ["/logout", "POST", 401]]) {
    const result = await request(pairing, admin, body, "POST", async () => {
      assert.equal((await request(action, admin, undefined, method)).status, 200);
    });
    assert.equal(result.status, status);
    assert.equal((await request(claim, bearer(secret()), body)).status, 401);
  }
});

test("widget requires the configured HTTPS origin and keeps session and bearer permissions separate", async t => {
  const { admin, request, restart, logs, dataDir } = await fixture(t);
  const token = secret();
  const code = "08427612";
  const widget = bearer(token);
  const cross = { Origin: "https://other.example.test" };
  for (const [route, headers, body] of [[pairing, admin, { code }], [claim, widget, { code }], [today, widget]]) {
    assert.equal((await request(route, { Cookie: admin.Cookie, Authorization: widget.Authorization }, body)).status, 403);
    assert.equal((await request(route, { ...headers, "X-Forwarded-Proto": "http" }, body)).status, 403);
    assert.equal((await request(route, { ...headers, ...cross }, body)).status, 403);
    assert.equal((await request(route + "?secret=" + token, headers, body)).status, 400);
  }
  assert.equal((await request(pairing, proxy)).status, 401);
  assert.equal((await request(pairing, { ...proxy, Origin: origin }, { code })).status, 401);
  assert.equal((await request(pairing, { ...proxy, Origin: origin }, undefined, "DELETE")).status, 401);
  assert.equal((await request(pairing, { ...proxy, Cookie: admin.Cookie }, { code })).status, 403);
  assert.equal((await request(pairing, { ...admin, ...cross }, undefined, "DELETE")).status, 403);
  assert.equal((await request(pairing, { ...admin, ...widget }, { code })).status, 403);
  for (const [headers, status] of [
    [{ ...proxy, Origin: origin }, 401], [{ ...proxy, Cookie: admin.Cookie }, 403],
    [{ ...admin, ...widget }, 403], [{ ...admin, ...cross }, 403],
    [{ ...admin, "X-Forwarded-Proto": "http" }, 403],
  ]) {
    assert.equal((await request(pairing, headers, { leaders: true }, "PATCH")).status, status);
  }
  assert.equal((await request(pairing + "?leaders=true", admin, { leaders: true }, "PATCH")).status, 400);
  for (const body of [null, [], {}, { leaders: 1 }, { leaders: "false" }, { leaders: true, code }]) {
    assert.equal((await request(pairing, admin, body, "PATCH")).status, 400);
  }
  for (const body of [{ code: 12345678 }, { code: "1234567" }, { code, secret: token }, { code, leaders: null }]) {
    assert.equal((await request(pairing, admin, body)).status, 400);
  }
  assert.deepEqual((await request(pairing, admin, { code })).body, { paired: false });
  assert.deepEqual((await request(pairing, admin, { leaders: true }, "PATCH")).body, { paired: false });
  for (const headers of [admin, bearer(token.toUpperCase()), bearer(token.slice(0, -1)), bearer("aiu_" + token)]) {
    assert.equal((await request(claim, headers, { code })).status, 401);
  }
  assert.equal((await request(claim, widget, { code, leaders: true })).status, 400);
  assert.deepEqual((await request(claim, widget, { code })).body, { paired: true });
  assert.deepEqual((await request(pairing, admin)).body, { paired: true });
  assert.equal((await request(today, admin)).status, 401);
  assert.equal((await request(today, bearer(secret()))).status, 401);
  assert.equal((await request(today, widget, {})).status, 405);
  for (const route of ["/usage", "/sources", "/tokens"]) {
    assert.equal((await request(route, widget)).status, 401);
  }
  assert.equal((await request("/ext/usage", widget)).status, 404);
  assert.equal(fs.existsSync(path.join(dataDir, "api-tokens.sqlite3")), false);
  await restart({ enableExternalApi: true });
  assert.equal((await request("/ext/usage", widget)).status, 401);
  const issued = await request("/tokens", admin, { name: "reader", scopes: ["usage:read"] });
  assert.equal(issued.status, 201);
  assert.equal((await request(today, bearer(issued.body.token))).status, 401);
  await restart({ origin: undefined });
  assert.equal((await request(today, widget)).status, 403);
  for (const value of [code, token, digest(token), digest(code), issued.body.token]) {
    assert.ok(!logs.join("\n").includes(value));
  }
});

test("wrong guesses cannot consume a replacement pairing code", async t => {
  const { admin, request, advance } = await fixture(t);
  const widget = bearer(secret());
  const code = "81236402";
  const issue = value => request(pairing, admin, { code: value });
  const redeem = (value, headers = widget) => request(claim, headers, { code: value });
  assert.equal((await issue(code)).status, 200);
  advance(300_000);
  assert.equal((await redeem(code)).status, 401);
  assert.equal((await issue("71236402")).status, 200);
  assert.equal((await issue(code)).status, 200);
  for (let i = 0; i < 6; i++) {
    assert.equal((await redeem("71236402", { ...widget, "CF-Connecting-IP": "203.0.113." + (40 + i) })).status, 401);
  }
  const results = await Promise.all([redeem(code), redeem(code, bearer(secret()))]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 401]);
  assert.equal((await redeem(code)).status, 401);
  for (let i = 0; i < 6; i++) assert.equal((await redeem(code)).status, 401);
  const blocked = await redeem(code);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers["retry-after"]) > 0);
  assert.equal((await issue(code)).status, 200);
  assert.equal((await issue(code)).status, 200);
  assert.equal((await issue(code)).status, 200);
  assert.equal((await issue(code)).status, 429);
  advance(60_000);
  assert.equal((await redeem(code)).status, 200);
});

test("distributed and unknown proxy claims replenish guess slots without invalidating a code", async t => {
  const { admin, request, restart, advance } = await fixture(t);
  const code = "94820354";
  const claimFrom = (ip, guess) => request(claim, { ...bearer(secret()), "CF-Connecting-IP": ip }, { code: guess });
  assert.equal((await request(pairing, admin, { code })).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await claimFrom(`192.0.2.${i}`, "01234567")).status, 401);
  const blocked = await claimFrom("192.0.2.100", code);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers["retry-after"], "2");
  advance(2_000);
  assert.equal((await claimFrom("192.0.2.101", code)).status, 200);

  await restart({ trustedProxy: false });
  assert.equal((await request(pairing, admin, { code })).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await claimFrom(`192.0.2.${i}`, "01234567")).status, 401);
  const anonymous = await claimFrom("192.0.2.100", code);
  assert.equal(anonymous.status, 429);
  assert.equal(anonymous.headers["retry-after"], "6");
  advance(6_000);
  assert.equal((await claimFrom("192.0.2.101", code)).status, 200);
});

test("only a digest survives restart, while replacement, delete and administrator revocation invalidate access", async t => {
  const { admin, request, restart, file, advance } = await fixture(t);
  const token = secret();
  const code = "01345987";
  const widget = bearer(token);
  const next = bearer(secret());
  const issue = () => request(pairing, admin, { code });
  const redeem = headers => request(claim, headers, { code });
  assert.equal((await issue()).status, 200);
  assert.equal((await redeem(widget)).status, 200);
  assert.deepEqual((await request(pairing, admin)).body, { paired: true });
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT digest FROM widget_access").get();
    assert.equal(Buffer.from(row.digest).toString("hex"), digest(token));
    const session = db.prepare("SELECT last_seen_at FROM sessions");
    const seen = session.get().last_seen_at;
    advance(120_000);
    assert.equal((await request(today, { ...widget, Cookie: admin.Cookie })).status, 200);
    assert.equal((await request(today, admin)).status, 401);
    assert.equal(session.get().last_seen_at, seen);
  } finally { db.close(); }
  assert.equal((await issue()).status, 200);
  assert.ok(!fs.readFileSync(file).includes(token));
  assert.ok(!fs.readFileSync(file).includes(code));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o644);
  }
  await restart();
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await request(today, widget)).status, 200);
  assert.equal((await redeem(next)).status, 401);
  assert.deepEqual((await issue()).body, { paired: true });
  assert.equal((await request(today, widget)).status, 200);
  assert.equal((await redeem(next)).status, 200);
  assert.equal((await request(today, widget)).status, 401);
  assert.equal((await request(today, next)).status, 200);
  assert.equal((await issue()).status, 200);
  assert.deepEqual((await request(pairing, admin, undefined, "DELETE")).body, { paired: false });
  assert.equal((await redeem(widget)).status, 401);
  assert.equal((await request(today, next)).status, 401);
  assert.equal((await issue()).status, 200);
  assert.equal((await redeem(next)).status, 200);
  assert.equal((await issue()).status, 200);
  assert.equal((await request("/sessions/revoke", admin, {})).status, 200);
  assert.equal((await request(today, next)).status, 401);
  assert.equal((await redeem(widget)).status, 401);
  assert.equal((await request(pairing, admin)).status, 401);
  await restart();
  assert.equal((await request(today, next)).status, 401);
});

test("password reset invalidates both pending and active widget access, ordinary logout leaves it usable", async t => {
  const { admin, request, dataDir } = await fixture(t);
  const code = "42718936";
  const widget = bearer(secret());
  assert.equal((await request(pairing, admin, { code })).status, 200);
  assert.equal((await request(claim, widget, { code })).status, 200);
  assert.equal((await request(pairing, admin, { code })).status, 200);
  assert.equal((await request("/logout", admin, {})).status, 200);
  assert.equal((await request(today, widget)).status, 200);
  await setPassword(dataDir, randomBytes(24).toString("base64url"));
  assert.equal((await request(today, widget)).status, 401);
  assert.equal((await request(claim, bearer(secret()), { code })).status, 401);
});

test("existing pairings migrate with leaders disabled and can toggle permission without changing their digest", async t => {
  const { admin, request, restart, file } = await fixture(t);
  const token = secret();
  const widget = bearer(token);
  const code = "85941027";
  assert.equal((await request(pairing, admin, { code })).status, 200);
  assert.equal((await request(claim, widget, { code })).status, 200);
  const initial = await request(today, widget);
  assert.equal(initial.status, 200);
  const oldDb = new DatabaseSync(file);
  try { oldDb.exec("ALTER TABLE widget_access DROP COLUMN leaders"); }
  finally { oldDb.close(); }

  await restart();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT digest, leaders FROM widget_access");
    assert.equal(row.get().leaders, 0);
    assert.equal(Buffer.from(row.get().digest).toString("hex"), digest(token));
    assert.deepEqual((await request(pairing, admin)).body, { paired: true });
    assert.deepEqual((await request(today, widget)).body, initial.body);
    const enabled = { paired: true, leaders: true };
    assert.deepEqual((await request(pairing, admin, { leaders: true }, "PATCH")).body, enabled);
    assert.equal(row.get().leaders, 1);
    assert.equal(Buffer.from(row.get().digest).toString("hex"), digest(token));
    await restart();
    assert.deepEqual((await request(pairing, admin)).body, enabled);
    assert.deepEqual((await request(today, widget)).body, { ...initial.body, topAgent: null, topModel: null });
    assert.deepEqual((await request(pairing, admin, { leaders: false }, "PATCH")).body, { paired: true });
    assert.deepEqual((await request(today, widget)).body, initial.body);
    assert.equal(row.get().leaders, 0);
    assert.equal(Buffer.from(row.get().digest).toString("hex"), digest(token));
  } finally {
    db.close();
  }
});

test("a slow permission update cannot affect a replacement phone or restore revoked access", async t => {
  const { admin, request } = await fixture(t);
  const code = "06586921";
  const previous = bearer(secret());
  const next = bearer(secret());
  assert.deepEqual((await request(pairing, admin, { code, leaders: true })).body, { paired: false });
  assert.deepEqual((await request(claim, previous, { code })).body, { paired: true });
  const enabled = { paired: true, leaders: true };
  assert.deepEqual((await request(pairing, admin, { code, leaders: false })).body, enabled);
  const replace = await request(pairing, admin, { leaders: true }, "PATCH", async () => {
    assert.equal((await request(claim, next, { code })).status, 200);
  });
  assert.equal(replace.status, 409);
  assert.deepEqual((await request(pairing, admin)).body, { paired: true });
  assert.equal((await request(today, previous)).status, 401);
  const replacement = await request(today, next);
  assert.equal(replacement.status, 200);
  assert.equal(Object.hasOwn(replacement.body, "topAgent"), false);
  const revoke = await request(pairing, admin, { leaders: true }, "PATCH", async () => {
    assert.deepEqual((await request(pairing, admin, undefined, "DELETE")).body, { paired: false });
  });
  assert.equal(revoke.status, 409);
  assert.equal((await request(today, next)).status, 401);
  assert.equal((await request(pairing, admin, { code })).status, 200);
  assert.equal((await request(claim, next, { code })).status, 200);
  const signOut = await request(pairing, admin, { leaders: true }, "PATCH", async () => {
    assert.equal((await request("/sessions/revoke", admin, {})).status, 200);
  });
  assert.equal(signOut.status, 401);
  assert.equal((await request(today, next)).status, 401);
});

test("today returns only visible current-day mobile totals, including missing prices and stale devices", async t => {
  const { admin, request, dataDir, logs } = await fixture(t, new Date(2026, 11, 10, 0, 5).getTime());
  const token = secret();
  const widget = bearer(token);
  const code = "03461895";
  assert.equal((await request(pairing, admin, { code })).status, 200);
  assert.equal((await request(claim, widget, { code })).status, 200);
  const { date, timezone } = (await request("/usage", admin)).body;
  const empty = { date, timezone, totalTokens: null, costUSD: null, costPartial: true, lastSync: null, incomplete: true };
  assert.deepEqual((await request(today, widget)).body, empty);
  const snapshots = path.join(dataDir, "snapshots");
  fs.mkdirSync(snapshots);
  const prefs = path.join(dataDir, "devices.json");
  const hidden = randomUUID();
  const visible = randomUUID();
  const lastSync = new Date(Date.now() - 60_000).toISOString();
  const stale = new Date(Date.now() - 3 * 3600_000).toISOString();
  const prior = new Date(Date.parse(date) - 86400_000).toISOString().slice(0, 10);
  const row = { date, source: "codex", totalTokens: 17, costUSD: 1.25, modelTokens: { "private-model": 17 } };
  function snapshot(id, time, rows) {
    // The receiver replaces snapshots atomically, including same-size updates.
    writeJSON(path.join(snapshots, id + ".json"), {
      ledger_id: id, lastSync: time, name: "private-host", rows,
    });
  }
  async function check(expected) {
    const response = await request(today, widget);
    assert.equal(response.status, 200);
    const mobile = mobileUsage((await request("/usage?format=mobile", admin)).body, 1);
    assert.deepEqual(response.body, { date, timezone, ...mobile.total, ...expected });
  }
  fs.writeFileSync(prefs, JSON.stringify({ local: { hidden: true }, [hidden]: { hidden: true } }));
  snapshot(hidden, new Date(Date.now()).toISOString(), [{ ...row, totalTokens: 987654, costUSD: 890 }]);
  const yesterday = new Date(Date.now() - 10 * 60_000).toISOString();
  snapshot(visible, yesterday, [{ ...row, date: prior }]);
  await check({ lastSync: yesterday, incomplete: true });
  assert.deepEqual((await request(today, widget)).body, { ...empty, lastSync: yesterday });
  snapshot(visible, lastSync, []);
  await check({ lastSync, totalTokens: 0, costUSD: 0, costPartial: false, incomplete: false });
  snapshot(visible, lastSync, [row, { ...row, date: prior, totalTokens: 10000 }]);
  await check({ lastSync, incomplete: false });
  const tokens = { ...widget, "X-Abacat-Widget": "tokens" };
  const trends = { ...widget, "X-Abacat-Widget": "trends" };
  const summary = { date, timezone, totalTokens: 17, lastSync, incomplete: false };
  const result = await request(today, tokens);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, summary);
  assert.deepEqual((await request(today, trends)).body, {
    ...summary, hourly: [], daily: [null, null, null, null, null, 10000, 17],
  });
  const other = randomUUID();
  snapshot(other, yesterday, []);
  await check({ lastSync, totalTokens: 17, costUSD: 1.25, costPartial: true, incomplete: true });
  snapshot(other, lastSync, [{ ...row, source: "qoder", costUSD: null, costPartial: true }]);
  await check({ lastSync, incomplete: false });
  assert.deepEqual((await request(today, widget)).body,
    { date, timezone, totalTokens: 34, costUSD: 1.25, costPartial: true, lastSync, incomplete: false });
  snapshot(visible, stale, []);
  await check({ lastSync, incomplete: true });
  snapshot(other, stale, []);
  await check({ lastSync: stale, incomplete: true });
  snapshot(other, lastSync, []);
  snapshot(visible, lastSync, []);
  await check({ lastSync, incomplete: false });
  fs.writeFileSync(prefs, JSON.stringify({ local: { hidden: true }, [hidden]: { hidden: true },
    [visible]: { hidden: true }, [other]: { hidden: true } }));
  await check({ lastSync: null, incomplete: true });
  fs.writeFileSync(prefs, "private-host");
  assert.equal((await request(today, widget)).status, 503);
  for (const mode of [tokens, trends]) {
    const failed = await request(today, mode);
    assert.equal(failed.status, 503);
    assert.equal(failed.body.code, "DEVICE_SETTINGS_INVALID");
    assert.equal((await request(today + "?from=2026-12-01", mode)).status, 400);
    assert.equal((await request(today + "?device=" + hidden, mode)).status, 400);
    assert.equal((await request(today + "?", mode)).status, 400);
    assert.equal((await request(today, { ...mode, Authorization: "Bearer invalid" })).status, 401);
    assert.equal((await request(today, { ...mode, "X-Forwarded-Proto": "http" })).status, 403);
  }
  const invalidMode = "private-widget-header";
  for (const mode of ["", invalidMode, ["tokens", "trends"]]) {
    assert.equal((await request(today, { ...widget, "X-Abacat-Widget": mode })).status, 400);
  }
  for (const value of [token, digest(token), code, "private-model", "private-host", invalidMode, hidden, visible, other]) {
    assert.ok(!logs.join("\n").includes(value));
  }
});

test("an opted-in widget receives only the leading agent and its leading model across visible devices", async t => {
  const { admin, request, restart, dataDir, logs } = await fixture(t, new Date(2026, 11, 10, 2, 5).getTime());
  const token = secret();
  const code = "59284610";
  const widget = bearer(token);
  const { date, timezone } = (await request("/usage", admin)).body;
  const day = offset => new Date(Date.parse(date) + offset * 86400_000).toISOString().slice(0, 10);
  const snapshots = path.join(dataDir, "snapshots");
  const prefs = path.join(dataDir, "devices.json");
  const lastSync = new Date(Date.now()).toISOString();
  fs.mkdirSync(snapshots);
  function snapshot(name, rows, todayHours) {
    const id = randomUUID();
    const hourMs = 3600_000;
    const end = Date.now() - 5 * 60_000;
    const hourly = Array.from({ length: 24 }, (_, index) => ({
      start: new Date(end + (index - 23) * hourMs).toISOString(),
      totalTokens: todayHours[index - 21] ?? 0, costUSD: 9, costPartial: false,
    }));
    fs.writeFileSync(path.join(snapshots, id + ".json"), JSON.stringify({
      ledger_id: id, lastSync, name, hourly,
      rows: rows.map(row => ({ date, costUSD: 1, costPartial: false, ...row })),
    }));
    return id;
  }
  const first = snapshot("device-first", [
    { source: "codex", totalTokens: 17, modelTokens: { "gpt-5-mini": 11, "gpt-5": 6 } },
    { source: "qoder", totalTokens: 35, modelTokens: { "other-model": 35 } },
    { date: day(-6), source: "qoder", totalTokens: 989, modelTokens: { "history-model": 989 } },
    { date: day(-7), source: "qoder", totalTokens: 654321, modelTokens: { "old-model": 654321 } },
  ], [3, 0, 49]);
  const second = snapshot("device-second", [
    { source: "codex", totalTokens: 25, modelTokens: { "gpt-5": 19, "gpt-5-nano": 6 } },
    { date: day(-1), source: "qoder", totalTokens: 8, modelTokens: { "history-model": 8 } },
  ], [7, 0, 18]);
  const hidden = snapshot("device-hidden", [
    { source: "qoder", totalTokens: 987654, modelTokens: { "hidden-model": 987654 } },
    { date: day(-1), source: "qoder", totalTokens: 987654, modelTokens: { "hidden-model": 987654 } },
  ], [987654, 987654, 987654]);
  fs.writeFileSync(prefs, JSON.stringify({ local: { hidden: true }, [hidden]: { hidden: true } }));
  assert.deepEqual((await request(pairing, admin, { code, leaders: true })).body, { paired: false });
  assert.equal((await request(today, widget)).status, 401);
  assert.deepEqual((await request(claim, widget, { code })).body, { paired: true });
  await restart();
  assert.deepEqual((await request(pairing, admin)).body, { paired: true, leaders: true });
  const summary = { date, timezone, totalTokens: 77, lastSync, incomplete: false };
  const leaders = {
    topAgent: { name: "Codex", totalTokens: 42 },
    topModel: { name: "GPT-5", totalTokens: 25 },
  };
  assert.deepEqual((await request(today, widget)).body, {
    ...summary, costUSD: 3, costPartial: false, ...leaders,
  });
  assert.deepEqual((await request(today, { ...widget, "X-Abacat-Widget": "tokens" })).body, {
    ...summary, ...leaders,
  });
  const trends = { ...widget, "X-Abacat-Widget": "trends" };
  const series = {
    hourly: [{ hour: "00", totalTokens: 10 }, { hour: "01", totalTokens: 0 }, { hour: "02", totalTokens: 67 }],
    daily: [989, null, null, null, null, 8, 77],
  };
  assert.deepEqual((await request(today, trends)).body, { ...summary, ...leaders, ...series });
  assert.equal((await request(pairing, admin, { leaders: false }, "PATCH")).status, 200);
  assert.deepEqual((await request(today, trends)).body, { ...summary, ...series });
  for (const value of [token, digest(token), code, first, second, hidden,
    "device-first", "device-second", "device-hidden", "hidden-model", "other-model", "history-model", "old-model"]) {
    assert.ok(!logs.join("\n").includes(value));
  }
});
