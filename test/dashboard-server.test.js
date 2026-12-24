"use strict";

const assert = require("node:assert/strict");
const { execFile, execFileSync, spawn } = require("node:child_process");
const { createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");
const repo = path.resolve(__dirname, "..");
const dashboardCli = path.join(repo, "dashboard", "cli.js");
const date = "2026-12-10";
const loopback = "127.0.0.1";
const testPassword = () => randomBytes(24).toString("base64url");

async function listen(server) {
  await once(server.listen(0, loopback), "listening");
  return server.address().port;
}

function stopServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-dashboard-http-"));
  const home = path.join(dir, "home");
  const dataDir = path.join(home, ".ai", "aiusage", "ui");
  const cache = path.join(dir, "cache", "aiusage", "pricing-cache.json");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: path.join(dir, "cache"),
    AIUSAGE_LEDGER_DB: path.join(dir, "ledger.sqlite3"),
    PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    TZ: "UTC",
  };
  delete env.AIUSAGE_PRICING_CACHE;
  delete env.AIUSAGE_UI_DATA_DIR;
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;

  const cleanup = [];
  t.after(async () => {
    try {
      await Promise.all(cleanup.map((stop) => stop()));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const runOperator = (args, input) => execFileSync(process.execPath, [dashboardCli, ...args], {
    env, input, encoding: "utf8", timeout: 10_000,
  });
  const changePassword = (password) => runOperator(["--public", "changepw", "--stdin"], `${password}\n`);
  async function start(action = "serve", ...args) {
    const command = action === "serve" ? ["--public", action] : [action];
    const { base } = await startProcess([dashboardCli, ...command], action, ...args);
    return base;
  }
  async function startProcess(command, action, ...args) {
    const child = spawn(process.execPath, [...command, "--port", "0", ...args], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exited = once(child, "close");
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    });
    const messages = createInterface({ input: child.stdout });
    const bound = (async () => {
      const lines = messages[Symbol.asyncIterator]();
      const advertised = await lines.next();
      const listening = await lines.next();
      if (advertised.done || listening.done) return undefined;
      assert.match(advertised.value, action === "receive" ? /^Receiver: https?:\/\// : /^Dashboard: https?:\/\//);
      const base = listening.value.match(/^Listening: (http:\/\/127\.0\.0\.1:[1-9]\d*)$/)?.[1];
      assert.ok(base, listening.value);
      return { base, pid: child.pid };
    })();
    try {
      const base = await Promise.race([bound, exited.then(() => undefined)]);
      if (!base) throw Error(`${action} exited (${child.exitCode}): ${stderr}`);
      return base;
    } finally {
      messages.close();
    }
  }
  return { cache, changePassword, cleanup, dataDir, dir, env, runOperator, start, startProcess };
}

function request(base, pathname, { method = "GET", body, cookie, origin, headers: forwarded } = {}) {
  const headers = { ...forwarded };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  if (origin) headers.Origin = origin;
  const url = new URL(pathname, base);
  const payload = JSON.stringify(body);
  if (!forwarded) return fetch(url, { method, headers, body: payload });
  // Fetch owns the Host header. Use the Node HTTP client for proxy-side requests.
  return new Promise((resolve, reject) => {
    const call = http.request(url, { method, headers }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers }));
      } catch (error) {
        reject(error);
      }
    });
    call.on("error", reject);
    call.end(payload);
  });
}

async function expectJSON(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}

async function login(base, password) {
  const response = await request(base, "/api/v1/login", {
    method: "POST", body: { password }, origin: base,
  });
  assert.deepEqual(await expectJSON(response, 200), { authenticated: true });
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie, /; Path=\/; HttpOnly; SameSite=Lax;/);
  return cookie.split(";", 1)[0];
}

test("dashboard CLI help keeps the local home and cache untouched", (t) => {
  const f = fixture(t);
  assert.match(f.runOperator(["--public", "--help"]), /^Usage: abacat ui\b/);
  assert.match(f.runOperator(["receive", "--help"]), /^Usage: node dashboard\/cli\.js receive\b/);
  assert.deepEqual(fs.readdirSync(f.dir), []);
  const unprotected = path.join(f.dir, "fixture.pem");
  const passphrase = testPassword();
  assert.throws(
    () => f.runOperator(["keygen", unprotected, "--passphrase-stdin"], passphrase + "\n"),
    /Use the \.aiusage-signing\.pem suffix/,
  );
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

test("abacat ui owns the listening socket under its supervised PID", {
  skip: process.platform !== "darwin", timeout: 10_000,
}, async (t) => {
  const f = fixture(t);
  const { base, pid } = await f.startProcess([path.join(repo, "bin", "abacat.js"), "ui"], "serve");
  const listener = execFileSync("/usr/sbin/lsof", [
    "-nP", `-iTCP:${new URL(base).port}`, "-sTCP:LISTEN", "-t",
  ], { encoding: "utf8", timeout: 5_000 });
  assert.equal(listener.trim(), String(pid));
  assert.equal((await expectJSON(await request(base, "/health"), 200)).ok, true);
});

test("dashboard CSP accepts the browser's inline script after Windows newline conversion", (t) => {
  const { prepareDashboard } = require("../dashboard/server.js");
  const boot = path.join(repo, "dashboard", "public", "boot.js");
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) =>
    file === boot ? "first();\r\nsecond();\rlast();\n" : read(file, ...args));
  const { landing, activeCsp } = prepareDashboard({ allowAnonymous: true });
  const parsed = "first();\nsecond();\nlast();\n";
  const hash = createHash("sha256").update(parsed).digest("base64");
  assert.ok(activeCsp.includes(`script-src 'self' 'sha256-${hash}';`));
  for (const state of ["active", "guest"]) {
    assert.ok(landing[state].body.toString().includes(`<script>${parsed}</script>`));
  }
});

test("dashboard serves its frontend and gates persisted device settings with a live CLI password", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const password = testPassword();
  assert.equal(f.changePassword(password).includes(password), false);
  const base = await f.start();

  const health = await expectJSON(await request(base, "/health"), 200);
  assert.equal(health.ok, true);
  assert.ok(health.revision === null || /^[a-f0-9]{40}$/.test(health.revision));
  const page = await request(base, "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(page.headers.get("content-security-policy"), /object-src 'none'/);
  assert.equal(page.headers.get("strict-transport-security"), null);
  const html = await page.text();
  assert.equal(page.headers.get("cache-control"), "private, no-store");
  assert.match(html, /data-initial-session="anonymous"/);
  assert.match(html, /type="password"/);
  assert.equal(html.includes(password), false);
  const script = html.match(/src="(\/assets\/[a-f0-9]{16}\/signin\.js)"/)?.[1];
  assert.ok(script);
  const assetPrefix = script.slice(0, -"/signin.js".length);
  assert.ok(html.includes(`"${assetPrefix}/signin.css"`));
  assert.doesNotMatch(html, /src="[^"]*\/charts\.js"/);
  for (const [file, mime] of [
    ["signin.css", /text\/css/], ["signin.js", /javascript/],
    ["styles.css", /text\/css/], ["usage-app.js", /javascript/], ["app.js", /javascript/],
    ["usage.css", /text\/css/], ["prices.css", /text\/css/], ["prices-entry.js", /javascript/],
  ]) {
    const response = await request(base, `${assetPrefix}/${file}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), mime);
    assert.match(response.headers.get("cache-control"), /immutable/);
    assert.ok((await response.text()).trim().length > 0);
  }
  const compressed = await fetch(new URL("/app.js", base), { headers: { "Accept-Encoding": "gzip" } });
  const identity = await fetch(new URL("/app.js", base), {
    headers: { "Accept-Encoding": "br;q=0, gzip;q=0, *;q=1" },
  });
  const brotli = await fetch(new URL("/app.js", base), { headers: { "Accept-Encoding": "br, gzip" } });
  assert.equal(compressed.headers.get("content-encoding"), "gzip");
  assert.equal(compressed.headers.get("vary"), "Accept-Encoding");
  assert.equal(identity.headers.get("content-encoding"), null);
  assert.equal(brotli.headers.get("content-encoding"), "br");
  const app = await identity.text();
  assert.equal(await compressed.text(), app);
  assert.equal(await brotli.text(), app);

  const session = "/api/v1/session";
  const usage = `/api/v1/usage?date=${date}`;
  const device = "/api/v1/devices/local";
  const mutation = { method: "PATCH", body: { name: "Test Mac", hidden: true } };
  assert.deepEqual(await expectJSON(await request(base, session), 200), { authenticated: false, setupRequired: false });
  const sessions = "/api/v1/usage/sessions?from=2024-01-01&to=2024-01-02";
  const cache = sessions.replace("/sessions?", "/cache?");
  for (const endpoint of [usage, cache, sessions, "/api/v1/usage?preset=today", "/api/v1/prices", "/api/v1/prices/refresh"]) {
    await expectJSON(await request(base, endpoint), 401);
  }
  await expectJSON(await request(base, device, mutation), 401);

  const cookie = await login(base, password);
  const signedInPage = await request(base, "/", { cookie });
  assert.equal(signedInPage.headers.get("cache-control"), "private, no-store");
  const signedInHTML = await signedInPage.text();
  assert.match(signedInHTML, /data-initial-session="active"/);
  assert.ok(signedInHTML.includes(`data-asset-prefix="${assetPrefix}"`));
  // A PWA opened before deployment can still request widget files from its old release.
  const previous = "/assets/0123456789abcdef";
  for (const file of ["widget-setup.mjs", "iphone-widget.txt"]) {
    const source = fs.readFileSync(path.join(repo, "dashboard", "widgets", "iphone", file), "utf8");
    const current = await request(base, assetPrefix + "/" + file, { cookie });
    const stale = await request(base, previous + "/" + file, { cookie });
    assert.equal(stale.status, 200);
    assert.equal(stale.redirected, false);
    assert.equal(stale.headers.get("cache-control"), "private, no-store");
    assert.match(current.headers.get("cache-control"), /immutable/);
    assert.equal(stale.headers.get("content-type"), current.headers.get("content-type"));
    assert.equal(await current.text(), source);
    assert.equal(await stale.text(), source);
  }
  for (const file of ["api.js", "trends.js", "android/README.md"]) {
    assert.equal((await request(base, "/widgets/" + file, { cookie })).status, 404);
  }
  for (const path of [previous + "/mobile.js", previous + "/api/v1/widget/today", "/assets/bad/widget-setup.mjs"]) {
    assert.equal((await request(base, path, { cookie })).status, 404);
  }
  const bootstrap = signedInHTML.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  const source = fs.readFileSync(path.join(repo, "dashboard", "public", "boot.js"), "utf8");
  assert.equal(bootstrap, source.replace(/\r\n?/g, "\n"));
  const integrity = createHash("sha256").update(bootstrap).digest("base64");
  assert.ok(signedInPage.headers.get("content-security-policy").includes(`'sha256-${integrity}'`));
  assert.ok(page.headers.get("content-security-policy").includes("script-src 'self';"));
  assert.doesNotMatch(signedInHTML, /src="[^"]*\/charts\.js"/);
  const priceCatalog = new URL("/api/v1/prices", base);
  const zippedPrices = await fetch(priceCatalog, { headers: { Cookie: cookie, "Accept-Encoding": "gzip" } });
  const rawPrices = await fetch(priceCatalog, { headers: { Cookie: cookie, "Accept-Encoding": "identity" } });
  assert.equal(zippedPrices.headers.get("content-encoding"), "gzip");
  assert.equal(zippedPrices.headers.get("cache-control"), "no-store");
  assert.equal(rawPrices.headers.get("content-encoding"), null);
  assert.equal(await zippedPrices.text(), await rawPrices.text());
  assert.deepEqual(await expectJSON(await request(base, session, { cookie }), 200), { authenticated: true, setupRequired: false });
  const initial = await expectJSON(await request(base, usage, { cookie }), 200);
  assert.deepEqual((await expectJSON(await request(base, sessions, { cookie }), 200)).sessions, []);
  const initialSessions = "/api/v1/usage/sessions?preset=7d";
  await expectJSON(await request(base, initialSessions), 401);
  const initialList = await expectJSON(await request(base, initialSessions, { cookie }), 200);
  assert.deepEqual(initialList.sessions, []);
  assert.equal(initialList.scope.to, initialList.scope.today);
  assert.equal(Date.parse(initialList.scope.to) - Date.parse(initialList.scope.from), 6 * 86_400_000);
  assert.ok(initialList.scope.timezone && Array.isArray(initialList.scope.devices));
  const list = async (query, status = 200) =>
    expectJSON(await request(base, "/api/v1/usage/sessions?" + query, { cookie }), status);
  for (const [preset, days] of [["today", 1], ["yesterday", 1], ["30d", 30], ["90d", 90]]) {
    const { scope } = await list("preset=" + preset + "&cache=counts");
    assert.equal(Date.parse(scope.to) - Date.parse(scope.from), (days - 1) * 86_400_000);
    assert.equal(Date.parse(scope.today) - Date.parse(scope.to), preset === "yesterday" ? 86_400_000 : 0);
    const range = `from=${scope.from}&to=${scope.to}`;
    assert.deepEqual((await list(range + "&scope=1")).scope, scope);
    assert.equal((await list(range)).scope, undefined);
  }
  for (const query of ["scope=1", "preset=91d", "preset=7d&from=2025-01-01", "preset=7d&preset=30d",
    "preset=7d&scope=1", "from=2025-01-01&to=2025-01-01&scope=0", "preset=7d&rolling=1"]) {
    await list(query, 400);
  }
  await expectJSON(await request(base, initialSessions + "&model=beta", { cookie }), 400);
  await expectJSON(await request(base, "/api/v1/usage/cache?preset=7d", { cookie }), 400);
  assert.deepEqual((await expectJSON(await request(base, cache, { cookie }), 200)).rows, []);
  await expectJSON(await request(base, cache + "&agent=codex", { cookie }), 400);
  await expectJSON(await request(base, cache + "&rolling=0", { cookie }), 400);
  await expectJSON(await request(base, cache.replace("/usage/", "/ext/usage/"), { cookie }), 404);
  await expectJSON(await request(base, sessions + "&id=../../file", { cookie }), 400);
  await expectJSON(await request(base, sessions + "&from=2024-01-02", { cookie }), 400);
  await expectJSON(await request(base, sessions.replace("/usage/", "/ext/usage/"), { cookie }), 404);
  const usageMetadata = { timezone: "UTC", staleAfterSeconds: 7200, autoRefreshSeconds: 0, lastSync: null };
  const { sources, ...period } = initial;
  assert.deepEqual(period, { date, ...usageMetadata });
  assert.equal(sources[0].state, "waiting");
  assert.equal(fs.existsSync(f.env.AIUSAGE_LEDGER_DB), false);
  const defaultUsage = await expectJSON(await request(base, "/api/v1/usage", { cookie }), 200);
  assert.match(defaultUsage.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(defaultUsage, { ...initial, date: defaultUsage.date });
  const rangeUsage = await expectJSON(await request(base, "/api/v1/usage?preset=today", { cookie }), 200);
  assert.match(rangeUsage.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(rangeUsage, {
    from: rangeUsage.today, to: rangeUsage.today, today: rangeUsage.today,
    ...usageMetadata, sources: defaultUsage.sources.map((source) => ({ ...source, daily: [] })),
  });
  const custom = await expectJSON(await request(base, "/api/v1/usage?from=2024-01-01&to=2024-03-30", { cookie }), 200);
  assert.deepEqual([custom.from, custom.to], ["2024-01-01", "2024-03-30"]);
  for (const args of [
    "date=2026-02-29",
    "preset=week",
    "format=mobile&date=2026-12-10",
    "format=mobile&preset=today",
    "hourly=2",
    "hourly=1&hourly=1",
    "preset=today&preset=7d",
    `preset=today&date=${date}`,
    "preset=today&from=2024-01-01&to=2024-01-30",
    "from=2024-01-01",
    "to=2024-01-02",
    "from=&to=2024-01-02",
    "from=2024-01-02&to=2024-01-01",
    "from=2024-01-01&to=2024-03-31",
    "from=2026-02-29&to=2026-03-01",
    "from=9999-01-01&to=9999-01-02",
  ]) {
    const error = await expectJSON(await request(base, "/api/v1/usage?" + args, { cookie }), 400);
    assert.deepEqual(error, { error: "请选择有效的日期。" });
  }

  const settings = path.join(f.dataDir, "devices.json");
  await expectJSON(await request(base, device, { ...mutation, cookie, origin: "https://other.example.test" }), 403);
  await expectJSON(await request(base, device, {
    ...mutation, cookie, origin: base, headers: { "Sec-Fetch-Site": "same-site" },
  }), 403);
  assert.equal(fs.existsSync(settings), false);
  assert.deepEqual(await expectJSON(await request(base, device, { ...mutation, cookie, origin: base }), 200), mutation.body);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { local: mutation.body });
  const renamed = (await expectJSON(await request(base, usage, { cookie }), 200)).sources[0];
  assert.equal(renamed.name, "Test Mac");
  assert.equal(renamed.hidden, true);

  const replacement = testPassword();
  assert.equal(f.changePassword(replacement).includes(replacement), false);
  await expectJSON(await request(base, usage, { cookie }), 401);
  await expectJSON(await request(base, "/api/v1/login", { method: "POST", body: { password } }), 401);
  const updatedCookie = await login(base, replacement);
  const [{ name, hidden }] = (await expectJSON(await request(base, usage, { cookie: updatedCookie }), 200)).sources;
  assert.deepEqual({ name, hidden }, mutation.body);
  const logout = await request(base, "/api/v1/logout", { method: "POST", cookie: updatedCookie, origin: base });
  assert.deepEqual(await expectJSON(logout, 200), { authenticated: false });
  await expectJSON(await request(base, usage, { cookie: updatedCookie }), 401);
});

test("counts-only responses preserve usage and leave full cache pricing available", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const password = testPassword();
  f.changePassword(password);
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  execFileSync(process.execPath, ["-e", `
    const { calculateSource, openLedger, put, revision } = require("./lib/ledger-store.js");
    const db = openLedger(true);
    const prices = { cache: { input_cost_per_token: 2, output_cost_per_token: 3,
      cache_read_input_token_cost: 0.5, cache_creation_input_token_cost: 4 } };
    const rev = revision(db, "import", prices, "test");
    const row = { source: "claude", origin: "fixture", position: 1, eventId: "1", time: ${now},
      session: "session", kind: "request", model: "cache", _id: 1,
      usage: { input: 5, output: 2, cacheRead: 10, cacheWrite: 0, reasoning: 1 } };
    const [fact] = calculateSource(row.source, [row], prices);
    db.prepare("INSERT INTO evidence VALUES(?,?,?,?,?,?)").run(1, row.source, "1", "1", JSON.stringify(row), rev);
    db.prepare("INSERT INTO active_evidence VALUES(?,?,?)").run(row.source, "1", 1);
    db.prepare("INSERT INTO facts VALUES(?,?,?,?,?)").run(row.source, fact.key, rev, null, JSON.stringify(fact));
    put(db, "last_sync", row.time);
    db.close();
  `], { env: f.env, cwd: repo });
  const base = await f.start();
  const cookie = await login(base, password);
  const get = async (url, status = 200) => expectJSON(await request(base, url, { cookie }), status);
  const sessions = "/api/v1/usage/sessions?";
  const range = "from=" + day + "&to=" + day;
  const initial = sessions + "preset=7d";
  const slim = "&cache=counts";
  await expectJSON(await request(base, initial + slim), 401);
  const { sessions: [row], scope } = await get(initial + slim);
  assert.equal(scope.from <= day && day <= scope.to, true);
  const counters = { read: 10, input: 5, write: 0 };
  assert.deepEqual(row.cache, counters);
  for (const [url, select] of [
    [initial, data => data.sessions[0]],
    [sessions + range + "&id=" + row.id, data => data.session],
    ["/api/v1/usage/cache?" + range, data => data.rows[0]],
    ["/api/v1/usage?format=mobile&hourly=1", data => data.sources[0].tools[0]],
  ]) {
    const brief = select(await get(url + slim));
    const full = select(await get(url));
    assert.deepEqual(full.cache, { ...counters, savedUSD: 15, partial: false });
    assert.deepEqual(brief, { ...full, cache: counters });
    assert.deepEqual(select(await get(url + slim)), brief);
    await get(url + slim + slim, 400);
    await get(url + "&cache=other", 400);
  }
  assert.equal((await get(sessions + range + "&id=" + row.id + slim)).session.reasoningTokens, 1);
});

test("usage panel is authenticated, localized, escaped and keeps the JSON contract", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const password = testPassword();
  f.changePassword(password);
  const base = await f.start();
  const cookie = await login(base, password);
  const route = "/api/v1/usage?format=panel&lang=en&preset=7d";
  await expectJSON(await request(base, route), 401);

  const name = '<device data-fixture="test"> & name';
  await expectJSON(await request(base, "/api/v1/devices/local", {
    method: "PATCH", body: { name }, cookie, origin: base,
  }), 200);
  const ordinary = await expectJSON(await request(base, "/api/v1/usage?preset=7d", { cookie }), 200);
  assert.equal(ordinary.sources[0].name, name);
  assert.equal(ordinary.markup, undefined);

  const compressed = await fetch(new URL(route, base), { headers: { Cookie: cookie, "Accept-Encoding": "br" } });
  assert.equal(compressed.headers.get("content-encoding"), "br");
  assert.equal(compressed.headers.get("vary"), "Accept-Encoding");
  const panel = await expectJSON(compressed, 200);
  assert.deepEqual([panel.from, panel.to, panel.today], [ordinary.from, ordinary.to, ordinary.today]);
  assert.match(panel.markup, /id="usage-title"[^>]*>Usage</);
  assert.match(panel.markup, /&lt;device/);
  assert.doesNotMatch(panel.markup, /<device\b/);
  assert.ok(panel.devices.some((device) => device.name === name));

  const localized = await expectJSON(await request(base, route.replace("lang=en", "lang=zh-CN"), { cookie }), 200);
  assert.match(localized.markup, /id="usage-title"[^>]*>用量</);
  assert.doesNotMatch(localized.markup, /data-en(?:=|-)/);
});

test("health reports the revision only locally or to an authenticated public session", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const host = "dashboard.example.test";
  const origin = "https://" + host;
  const headers = { Host: host, "X-Forwarded-Proto": "https" };
  const base = await f.start("serve", "--origin", origin);
  const session = "/api/v1/session";

  const setup = await request(base, "/", { headers });
  assert.equal(setup.status, 200);
  assert.match(await setup.text(), /data-initial-session="setup"/);
  assert.deepEqual(await expectJSON(await request(base, session, { headers }), 200),
    { authenticated: false, setupRequired: true });
  assert.equal((await request(base, "/health", { headers: { ...headers, Host: "other.example.test" } })).status, 403);

  const publicHealth = await request(base, "/health", { headers });
  assert.equal(publicHealth.headers.get("strict-transport-security"), "max-age=31536000");
  assert.deepEqual(await expectJSON(publicHealth, 200), { ok: true });
  const localHealth = await expectJSON(await request(base, "/health"), 200);
  assert.equal(localHealth.ok, true);
  assert.ok(Object.hasOwn(localHealth, "revision"));

  const password = testPassword();
  f.changePassword(password);
  const signed = await request(base, "/api/v1/login", {
    method: "POST", headers, origin, body: { password },
  });
  assert.deepEqual(await expectJSON(signed, 200), { authenticated: true });
  const setCookie = signed.headers.get("set-cookie");
  assert.match(setCookie, /^__Host-aiusage_session=.*; Secure$/);
  const cookie = setCookie.split(";", 1)[0];
  assert.deepEqual(await expectJSON(await request(base, "/health", { headers, cookie }), 200), localHealth);
});

test("model prices round-trip through the dashboard, XDG cache and operator CLI", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const password = testPassword();
  f.changePassword(password);
  const model = "fixture/example";
  const other = { input_cost_per_token: 3e-6, output_cost_per_token: 0 };
  const catalog = {
    [model]: {
      input_cost_per_token: 3.5e-6,
      output_cost_per_token: 9e-6,
      cache_read_input_token_cost: 0.25e-6,
      output_cost_per_token_priority: 18e-6,
    },
    "fixture-other": other,
  };
  fs.mkdirSync(path.dirname(f.cache), { recursive: true });
  fs.writeFileSync(f.cache, JSON.stringify(catalog));

  const base = await f.start();
  const cookie = await login(base, password);
  const prices = "/api/v1/prices";
  const list = (x) => request(base, `${prices}?q=${encodeURIComponent(x)}`, { cookie });
  const { items, total } = await expectJSON(await list(model.toUpperCase()), 200);
  assert.equal(total, 1);
  assert.equal(items[0].model, model);
  assert.equal(items[0].hasVariants, true);
  assert.deepEqual(items[0].rates, { input: 3.5, output: 9, cacheRead: 0.25, cacheWrite: null, cacheWrite1h: null });
  assert.equal((await expectJSON(await request(base, `${prices}/refresh`, { cookie }), 200)).status, "idle");

  const endpoint = `${prices}/${encodeURIComponent(model.toUpperCase())}`;
  const change = { method: "PUT", body: { input: 6.5, output: 0, cacheRead: null } };
  await expectJSON(await request(base, endpoint, change), 401);
  await expectJSON(await request(base, endpoint, { ...change, cookie, origin: "https://other.example.test" }), 403);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache, "utf8")), catalog);
  const changed = await expectJSON(await request(base, endpoint, { ...change, cookie, origin: base }), 200);
  assert.equal(changed.manual, true);
  assert.deepEqual(changed.rates, { input: 6.5, output: 0, cacheRead: null, cacheWrite: null, cacheWrite1h: null });
  const saved = JSON.parse(fs.readFileSync(f.cache, "utf8"));
  assert.deepEqual(saved[model], {
    input_cost_per_token: 6.5e-6, output_cost_per_token: 0,
    output_cost_per_token_priority: 18e-6, manual_price: true,
  });
  assert.deepEqual(saved["fixture-other"], other);
  const { repriceNeeded, ...listedPrice } = changed;
  assert.equal(repriceNeeded, false);
  assert.deepEqual((await expectJSON(await list(model), 200)).items, [listedPrice]);
  const operatorPrice = execFileSync(process.execPath, [path.join(repo, "report.js"), "price", model], {
    env: f.env, encoding: "utf8", timeout: 10_000,
  });
  assert.match(operatorPrice, /\$6\.50/);
  const targets = prices + "/targets?model=fixture-alias&q=fixture%2F";
  await expectJSON(await request(base, targets), 401);
  const matches = await expectJSON(await request(base, targets, { cookie }), 200);
  assert.deepEqual(matches.items.map(x => x.model), [model]);
  const alias = prices + "/fixture-alias";
  const link = { method: "PUT", body: { aliasOf: model }, cookie };
  await expectJSON(await request(base, alias, { ...link, origin: "https://other.example.test" }), 403);
  const linked = await expectJSON(await request(base, alias, { ...link, origin: base }), 200);
  assert.equal(linked.aliasOf, model);
  assert.deepEqual(linked.rates, changed.rates);
  const reviewed = await expectJSON(await request(base, prices + "?review=all&q=fixture-alias", { cookie }), 200);
  assert.equal(reviewed.items[0].aliasOf, model);
  assert.deepEqual(reviewed.review, { detected: 0, pending: 0 });
  assert.equal(fs.existsSync(f.env.AIUSAGE_LEDGER_DB), false);
});

function loopbackCertificate() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  // Node can sign certificates but has no X.509 builder. These are DER fields
  // for one self-signed test certificate with only a loopback IP subject name.
  function der(tag, ...content) {
    const value = Buffer.concat(content);
    const length = value.length < 128 ? [value.length]
      : value.length < 256 ? [0x81, value.length] : [0x82, value.length >> 8, value.length & 0xff];
    return Buffer.concat([Buffer.from([tag, ...length]), value]);
  }
  const sequence = (...fields) => der(0x30, ...fields);
  const oid = (...bytes) => der(0x06, Buffer.from(bytes));
  const integer = (value) => der(0x02, Buffer.from([value]));
  const octets = (value) => der(0x04, value);
  const name = sequence(der(0x31, sequence(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from(loopback)))));
  const algorithm = sequence(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
  const validity = sequence(...["20200101000000Z", "20991231235959Z"]
    .map((value) => der(0x18, Buffer.from(value))));
  const names = sequence(der(0x87, Buffer.from([127, 0, 0, 1])));
  const extensions = der(0xa3, sequence(sequence(oid(0x55, 0x1d, 0x11), octets(names))));
  const payload = sequence(der(0xa0, integer(2)), integer(1), algorithm, name, validity, name,
    publicKey.export({ type: "spki", format: "der" }), extensions);
  const signature = der(0x03, Buffer.from([0]), sign("sha256", payload, privateKey));
  const cert = sequence(payload, algorithm, signature).toString("base64").match(/.{1,64}/g).join("\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    certificate: `-----BEGIN CERTIFICATE-----\n${cert}\n-----END CERTIFICATE-----\n`,
  };
}

async function loopbackTLS(f) {
  const { key, certificate } = loopbackCertificate();
  const cert = path.join(f.dir, "tls.crt");
  fs.writeFileSync(cert, certificate);
  let backend;
  const proxy = https.createServer({ key, cert: certificate }, (req, res) => {
    const forwarded = http.request(new URL(req.url, backend), {
      method: req.method, headers: { ...req.headers, "x-forwarded-proto": "https" },
    }, (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    forwarded.on("error", () => { res.writeHead(502).end(); });
    req.pipe(forwarded);
  });
  const port = await listen(proxy);
  f.cleanup.push(() => stopServer(proxy));
  return { origin: `https://${loopback}:${port}`, cert, forwardTo: (base) => { backend = base; } };
}

function signingKey(f, name) {
  const key = path.join(f.dir, `${name}.aiusage-signing.pem`);
  const passphrase = testPassword();
  const output = f.runOperator(["keygen", key, "--passphrase-stdin"], `${passphrase}\n`);
  assert.equal(output.includes(passphrase), false);
  if (process.platform !== "win32") assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  const pem = fs.readFileSync(key, "utf8");
  assert.match(pem, /^-----BEGIN ENCRYPTED PRIVATE KEY-----/);
  assert.throws(() => createPrivateKey(pem));
  return { key, passphrase, pem };
}

const seedLedger = `
  const { openLedger, put, revision } = require('./lib/ledger-store.js');
  const { writePeerConfig } = require('./lib/ledger-peer.js');
  const [name, source, tokens, lastSync] = process.argv.slice(1);
  const db = openLedger(true);
  const rev = revision(db, 'fixture', {}, 'fixture');
  const total = Number(tokens);
  const fact = { source, time: Date.parse('${date}T05:00:00Z'), model: 'fixture', input: total,
    output: 0, write: 0, read: 0, total, cost: 0 };
  db.prepare('INSERT OR REPLACE INTO facts(source,key,since_rev,payload) VALUES (?,?,?,?)')
    .run(source, 'fixture', rev, JSON.stringify(fact));
  db.prepare('UPDATE facts SET until_rev = ? WHERE since_rev < ? AND until_rev IS NULL').run(rev, rev);
  put(db, 'last_sync', Date.parse(lastSync));
  console.log(db.prepare('SELECT ledger_id FROM identity').get().ledger_id);
  db.close();
  writePeerConfig({ id: name });
`;

test("independent HTTPS receiver keeps multiple signed ledgers current and revokes one source live", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  const tls = await loopbackTLS(f);
  const backend = await f.start("receive", "--origin", tls.origin);
  tls.forwardTo(backend);
  assert.deepEqual(await expectJSON(await request(backend, "/health"), 200), { ok: true });
  const headers = { Host: new URL(tls.origin).host, "X-Forwarded-Proto": "https" };
  assert.deepEqual(await expectJSON(await request(backend, "/health", { headers }), 200), { ok: true });
  await expectJSON(await request(backend, "/health", { headers: { ...headers, Host: "other.example.test" } }), 403);

  function source(name, tool) {
    const ledgerPath = path.join(f.dir, name, "ledger.sqlite3");
    const { key, passphrase, pem } = signingKey(f, name);
    const env = { ...f.env, AIUSAGE_LEDGER_DB: ledgerPath, NODE_EXTRA_CA_CERTS: tls.cert };
    function seed(tokens, hour) {
      return execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", seedLedger,
        name, tool, String(tokens), `${date}T${hour}:00:00Z`], { env, cwd: repo, encoding: "utf8" }).trim();
    }
    async function push(sender = { key, passphrase }) {
      const args = [dashboardCli, "push", tls.origin, sender.key, "--passphrase-stdin"];
      const stdout = await new Promise((resolve, reject) => {
        const child = execFile(process.execPath, args, { env, timeout: 10_000 }, (error, output) => {
          if (error) reject(error);
          else resolve(output);
        });
        child.stdin.on("error", (error) => { if (error.code !== "EPIPE") reject(error); });
        child.stdin.end(`${sender.passphrase}\n`);
      });
      return JSON.parse(stdout);
    }
    return { key, passphrase, pem, push, seed };
  }

  const air = source("air@test", "codex");
  const mini = source("mini@test", "claude");
  const airId = air.seed(12, "06");
  const miniId = mini.seed(30, "06");
  const upload = `/api/v1/ledgers/${airId}/daily-snapshot`;
  await expectJSON(await request(backend, upload, { method: "PUT", body: {} }), 401);
  f.runOperator(["allow-upload", airId, `${air.key}.pub`]);
  f.runOperator(["allow-upload", miniId, `${mini.key}.pub`]);
  const initial = await Promise.all([air.push(), mini.push()]);
  assert.deepEqual(initial.map(({ updated }) => ({ updated })), [{ updated: true }, { updated: true }]);
  assert.equal((await air.push()).updated, false);
  assert.equal(air.seed(14, "06"), airId);
  assert.equal((await air.push()).updated, true);
  assert.equal(air.seed(99, "05"), airId);
  assert.equal((await air.push()).updated, false);
  await assert.rejects(air.push(mini), /HTTP 401/);
  const wrongPassphrase = testPassword();
  await assert.rejects(air.push({ key: air.key, passphrase: wrongPassphrase }), (error) => {
    assert.match(error.message, /Could not unlock the signing key/);
    return !error.message.includes(wrongPassphrase);
  });
  const plaintext = path.join(f.dir, "legacy-fixture.pem");
  fs.writeFileSync(plaintext, createPrivateKey({ key: air.pem, passphrase: air.passphrase })
    .export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  await assert.rejects(air.push({ key: plaintext, passphrase: air.passphrase }), /Use an encrypted signing key/);

  f.runOperator(["revoke-upload", airId]);
  await assert.rejects(air.push(), /HTTP 401/);
  assert.equal(mini.seed(40, "07"), miniId);
  assert.deepEqual(await mini.push(), { updated: true });

  const password = testPassword();
  f.changePassword(password);
  const base = await f.start();
  const cookie = await login(base, password);
  await expectJSON(await request(base, upload, { method: "PUT", body: {}, cookie }), 401);
  const receiverStatus = await new Promise((resolve, reject) => {
    https.get(new URL("/api/v1/usage", tls.origin), { ca: fs.readFileSync(tls.cert), headers: { cookie } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).once("error", reject);
  });
  assert.equal(receiverStatus, 404);
  const { sources } = await expectJSON(await request(base, `/api/v1/usage?date=${date}`, { cookie }), 200);
  // Two ledgers on the same machine share a display name, not an identity.
  const host = os.hostname().slice(0, 100);
  assert.deepEqual(new Map(sources.filter(({ kind }) => kind === "https")
    .map(({ id, name, totalTokens, costUSD, tools }) => [id, [name, totalTokens, costUSD, tools[0].id]])), new Map([
    [airId, [host, 14, 0, "codex"]],
    [miniId, [host, 40, 0, "claude"]],
  ]));
});

test("a pending signed upload cannot commit after its source is revoked", { timeout: 10_000 }, async (t) => {
  const { createReceiver, readIncoming } = require("../dashboard/transfer.js");
  const f = fixture(t);
  const { key, passphrase, pem } = signingKey(f, "pending");
  const id = randomUUID();
  f.runOperator(["allow-upload", id, `${key}.pub`]);
  const server = createReceiver({ dataDir: f.dataDir });
  const firstChunk = new Promise((resolve) => {
    server.prependOnceListener("request", (req) => req.once("data", resolve));
  });
  const port = await listen(server);
  f.cleanup.push(() => stopServer(server));
  const body = JSON.stringify({
    version: 1, ledger_id: id, name: "pending", lastSync: `${date}T06:00:00Z`, revision: 1, rows: [],
  });
  const signature = sign(null, Buffer.from(`aiusage-daily-snapshot-v1\n${id}\n${body}`),
    createPrivateKey({ key: pem, passphrase })).toString("base64url");
  const upload = http.request(`http://${loopback}:${port}/api/v1/ledgers/${id}/daily-snapshot`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
      "X-Aiusage-Signature": signature },
  });
  f.cleanup.push(() => { upload.destroy(); });
  const reply = once(upload, "response");
  upload.write(body.slice(0, 1));
  await firstChunk;
  f.runOperator(["revoke-upload", id]);
  upload.end(body.slice(1));
  const [response] = await reply;
  response.resume();
  assert.equal(response.statusCode, 401);
  assert.deepEqual(readIncoming(f.dataDir), []);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(f.dataDir, "uploads-lock.sqlite3")).mode & 0o777, 0o600);
  }
});
