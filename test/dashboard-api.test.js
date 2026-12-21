"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const { setPassword } = require("../dashboard/auth.js");
const { createServer } = require("../dashboard/server.js");

const origin = "https://dashboard.example.test";
const proxy = { Host: new URL(origin).host, "X-Forwarded-Proto": "https", "CF-Connecting-IP": "203.0.113.50" };
const api = "/api/v1";
const cli = path.join(__dirname, "..", "dashboard", "cli.js");

async function sandbox(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-dashboard-api-"));
  const dataDir = path.join(dir, "dashboard");
  const ledger = path.join(dir, "ledger.sqlite3");
  const cache = path.join(dir, "pricing-cache.json");
  const env = { HOME: dir, USERPROFILE: dir, XDG_DATA_HOME: path.join(dir, ".local", "share"),
    AIUSAGE_UI_DATA_DIR: dataDir,
    AIUSAGE_LEDGER_DB: ledger, AIUSAGE_PRICING_CACHE: cache, CODEX_HOME: path.join(dir, "codex"),
    CLAUDE_CONFIG_DIR: path.join(dir, "claude"), AIUSAGE_ZCODE_DB: path.join(dir, "zcode.sqlite3"),
    AIUSAGE_WORKBUDDY_DIR: path.join(dir, "workbuddy"), AIUSAGE_QODER_DIR: path.join(dir, "qoder") };
  const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const logs = [];
  t.mock.method(console, "error", (line) => logs.push(JSON.parse(line)));
  let server;
  async function restart(overrides = {}) {
    if (server) await new Promise((resolve) => server.close(resolve));
    server = createServer({ dataDir, origin, revision: "a".repeat(40), trustedProxy: true, ...config, ...overrides });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  await restart();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function request(route, { method = "GET", headers = {}, body } = {}) {
    const raw = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const outgoing = http.request({
        hostname: "127.0.0.1", port: server.address().port, path: route, method,
        headers: { ...(raw == null ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw) }),
          ...headers },
      }, (incoming) => {
        let text = "";
        incoming.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
        incoming.on("end", () => {
          const content = incoming.headers["content-type"];
          resolve({ status: incoming.statusCode, headers: incoming.headers, text,
            body: content?.startsWith("application/json") ? JSON.parse(text) : undefined });
        });
      });
      outgoing.once("error", reject);
      outgoing.end(raw ?? undefined);
    });
  }
  async function login(secret, publicTransport = false) {
    const headers = publicTransport ? { ...proxy, Origin: origin } : {};
    const response = await request(api + "/login", { method: "POST", headers, body: { password: secret } });
    assert.equal(response.status, 200);
    return { ...headers, Cookie: response.headers["set-cookie"][0].split(";")[0] };
  }
  return { dir, dataDir, ledger, logs, login, request, restart };
}

test("only the administrator dashboard uses reported hostnames for device labels", async (t) => {
  const { dataDir, login, request } = await sandbox(t, { enableExternalApi: true });
  t.mock.method(os, "hostname", () => "private-local-host");
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  const admin = await login(password);
  const issued = await request(api + "/tokens", {
    method: "POST", headers: admin, body: { name: "reader", scopes: ["usage:read", "sources:read"] },
  });
  const bearer = { Authorization: "Bearer " + issued.body.token };
  const id = randomUUID();
  const { date } = (await request(api + "/usage", { headers: admin })).body;
  fs.mkdirSync(path.join(dataDir, "snapshots"));
  fs.writeFileSync(path.join(dataDir, "snapshots", id + ".json"), JSON.stringify({
    ledger_id: id, name: "private-https-host", lastSync: new Date().toISOString(),
    rows: [{ date, source: "codex", totalTokens: 10 }],
  }));
  const mobilePath = "/usage?format=mobile&hourly=1";
  assert.equal((await request(api + mobilePath)).status, 401);
  const mobile = await request(api + mobilePath, { headers: admin });
  assert.equal(mobile.status, 200);
  assert.equal(mobile.headers["cache-control"], "no-store");
  assert.equal(Date.parse(mobile.body.to) - Date.parse(mobile.body.from), 59 * 86400000);
  assert.equal(mobile.body.sources[1].daily[0].tools[0].totalTokens, 10);
  assert.equal(mobile.body.sources[1].hourly, null);
  const { hourMs, hourStart } = require("../lib/ledger-query.js");
  const synced = Date.now();
  const hourly = Array.from({ length: 24 }, (_, index) => ({
    start: new Date(hourStart(synced) + (index - 23) * hourMs).toISOString(),
    totalTokens: index === 22 ? 10 : 0, costUSD: 0, costPartial: false,
  }));
  const cost = { costUSD: 0, costPartial: false };
  const hourlyTools = hourly.map(({ totalTokens, costUSD, costPartial }) => totalTokens
    ? [{ source: "codex", totalTokens, costUSD, costPartial, modelTokens: { "private-hour-model": 10 } }] : []);
  const hourlyModelCosts = hourlyTools.map(tools => tools.length ? { codex: { "private-hour-model": cost } } : {});
  fs.writeFileSync(path.join(dataDir, "snapshots", id + ".json"), JSON.stringify({
    ledger_id: id, name: "private-https-host", lastSync: new Date(synced).toISOString(),
    rows: [{ date, source: "codex", totalTokens: 10, modelTokens: { sample: 10 }, modelCosts: { sample: cost } }],
    hourly, hourlyTools, hourlyModelCosts,
  }));
  const detailed = await request(api + mobilePath, { headers: admin });
  const bucket = detailed.body.sources[1].hourly.find((hour) => hour.totalTokens === 10);
  assert.deepEqual(bucket.tools[0].modelTokens, { "private-hour-model": 10 });
  assert.deepEqual(bucket.tools[0].modelCosts, { "private-hour-model": cost });
  assert.deepEqual(detailed.body.sources[1].daily[0].tools[0].modelCosts, { sample: cost });
  assert.doesNotMatch(detailed.text, /hourlyTools|hourlyModelCosts/);
  for (const path of ["/usage", "/usage?hourly=1", "/usage?format=mobile"]) {
    const response = await request(api + path, { headers: admin });
    assert.equal(response.status, 200);
    assert.doesNotMatch(response.text, /hourlyTools|private-hour-model/);
    if (!path.includes("format=mobile")) assert.doesNotMatch(response.text, /modelCosts/);
  }
  const externalMobile = await request(api + "/ext" + mobilePath, { headers: bearer });
  assert.equal(externalMobile.status, 200);
  assert.doesNotMatch(externalMobile.text, /"hourly"|"daily"|private-https-host|hourlyTools|private-hour-model|modelCosts/);
  const panel = (await request(api + "/usage?format=panel&device=" + id, { headers: admin })).body;
  assert.equal(panel.activeDevice, id);
  assert.deepEqual(panel.devices.map(({ name }) => name), ["private-local-host", "private-https-host"]);
  assert.match(panel.markup, /<h2>private-https-host<\/h2>/);
  for (const route of ["/usage", "/sources"]) {
    const external = await request(api + "/ext" + route, { headers: bearer });
    assert.equal(external.status, 200);
    assert.ok(external.text.includes(id));
    assert.doesNotMatch(external.text, /private-(local|https)-host/);
  }
  assert.doesNotMatch((await request("/")).text, /private-(local|https)-host/);
});

test("bearer tokens are hashed, scoped, rate limited and independent of administrator sessions", async (t) => {
  const { dataDir, logs, login, request } = await sandbox(t, { enableExternalApi: true });
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  const admin = await login(password);
  assert.equal((await request(api + "/ext/usage", { headers: admin })).status, 401);
  const input = { name: "integration", scopes: ["usage:read", "sources:read"], expiresDays: 1 };
  assert.equal((await request(api + "/tokens", { method: "POST", body: input })).status, 401);
  assert.equal((await request(api + "/tokens", {
    method: "POST", headers: { ...admin, Origin: "https://cross.example.test" }, body: input,
  })).status, 403);
  const issued = await request(api + "/tokens", { method: "POST", headers: admin, body: input });
  assert.equal(issued.status, 201);
  assert.equal(issued.headers["cache-control"], "no-store");
  const { token, entry } = issued.body;
  const bearer = { Authorization: "Bearer " + token };
  const tokenFile = path.join(dataDir, "api-tokens.sqlite3");
  if (process.platform !== "win32") assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(tokenFile).includes(token), false);
  const db = new DatabaseSync(tokenFile, { readOnly: true });
  try {
    const { digest } = db.prepare("SELECT digest FROM api_tokens WHERE id = ?").get(entry.id);
    assert.equal(Buffer.from(digest).toString("hex"), createHash("sha256").update(token).digest("hex"));
  } finally { db.close(); }
  assert.equal((await request(api + "/ext/usage", { headers: bearer })).status, 200);
  assert.equal((await request(api + "/ext/sources", { headers: { ...proxy, ...bearer } })).body.sources.length, 10);
  assert.equal((await request(api + "/ext/prices", { headers: bearer })).status, 403);
  assert.equal((await request(api + "/ext/usage", { headers: { ...bearer, Origin: "https://cross.example.test" } })).status, 403);
  assert.equal((await request(api + "/usage", { headers: bearer })).status, 401);
  assert.equal((await request(api + "/collect", { method: "POST", headers: bearer })).status, 401);
  assert.equal((await request(api + "/ext/usage", { method: "POST", headers: bearer })).status, 404);
  const list = await request(api + "/tokens", { headers: admin });
  assert.deepEqual(list.body, { enabled: true, tokens: [entry] });
  assert.equal(list.text.includes(token), false);
  const cliList = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "--public", "token", "list"], { encoding: "utf8" });
  assert.equal(cliList.includes(token), false);
  assert.deepEqual(JSON.parse(cliList), { tokens: [entry] });
  const history = new DatabaseSync(tokenFile);
  try {
    history.exec("BEGIN; UPDATE api_tokens SET created_at = created_at - 60_000");
    const insert = history.prepare("INSERT INTO api_tokens VALUES (?, ?, 'old session', ?, ?, ?, ?)");
    const now = Date.now();
    for (let i = 0; i < 260; i++) {
      insert.run(randomUUID(), randomBytes(32), '["usage:read"]', now, now + 60_000, now);
    }
    history.exec("COMMIT");
  } finally { history.close(); }
  const busyList = (await request(api + "/tokens", { headers: admin })).body.tokens;
  assert.equal(busyList.length, 250);
  assert.equal(busyList[0].id, entry.id);
  assert.equal(busyList[0].revokedAt, null);
  for (let attempt = 0; attempt < 19; attempt++) {
    assert.equal((await request(api + "/ext/usage", { headers: { Authorization: "Bearer invalid" } })).status, 401);
  }
  const limit = await request(api + "/ext/usage");
  assert.equal(limit.status, 429);
  assert.ok(Number(limit.headers["retry-after"]) >= 1);
  assert.equal((await request(api + "/ext/usage", { headers: bearer })).status, 200);
  const revoked = await request(api + "/tokens/" + entry.id, { method: "DELETE", headers: admin });
  assert.deepEqual(revoked.body, { ok: true });
  assert.equal((await request(api + "/ext/usage", { headers: { ...proxy, ...bearer } })).status, 401);
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes(password), false);
  assert.ok(logs.some(({ tokenId, path: route }) => tokenId === entry.id && route === "/api/v1/ext/usage"));
});

test("unknown proxy failures and valid token quotas are independent", async (t) => {
  const { dataDir, login, request } = await sandbox(t, { enableExternalApi: true, trustedProxy: false });
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  const admin = await login(password);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  async function issue(name) {
    const result = await request(api + "/tokens", {
      method: "POST", headers: admin, body: { name, scopes: ["usage:read"] },
    });
    assert.equal(result.status, 201);
    return { ...proxy, Authorization: "Bearer " + result.body.token };
  }
  const first = await issue("first");
  const second = await issue("second");
  for (let i = 0; i < 20; i++) {
    const invalid = { ...proxy, "CF-Connecting-IP": `2001:db8:${i.toString(16)}::1` };
    assert.equal((await request(api + "/ext/usage", { headers: invalid })).status, 401);
  }
  assert.equal((await request(api + "/ext/usage", { headers: proxy })).status, 429);
  for (let i = 0; i < 60; i++) {
    assert.equal((await request(api + "/ext/prices", { headers: first })).status, 403);
  }
  assert.equal((await request(api + "/ext/usage", { headers: first })).status, 429);
  assert.equal((await request(api + "/ext/usage", { headers: second })).status, 200);
});

test("only an administrator can persist API access and revoke tokens while it is off", async (t) => {
  const { dataDir, logs, login, request, restart } = await sandbox(t);
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  const admin = await login(password, true);
  const settings = (enabled, headers = admin) => request(api + "/tokens/settings", {
    method: "PUT", headers, body: { enabled },
  });
  const create = (name) => request(api + "/tokens", {
    method: "POST", headers: admin, body: { name, scopes: ["prices:read"] },
  });
  assert.equal((await settings(true, {})).status, 401);
  assert.equal((await settings(true, { ...admin, Origin: "https://other.example.test" })).status, 403);
  assert.equal((await settings(true, { ...admin, "X-Forwarded-Proto": "http" })).status, 403);
  for (const invalid of [null, "false", 1, undefined]) assert.equal((await settings(invalid)).status, 400);
  assert.equal((await create("blocked")).status, 404);
  assert.deepEqual((await settings(true)).body, { enabled: true, tokens: [] });
  const issued = await create("reader");
  assert.equal(issued.status, 201);
  const { token, entry } = issued.body;
  const second = (await create("old reader")).body;
  const bearer = { Authorization: "Bearer " + token };
  const prices = () => request(api + "/ext/prices?limit=1", { headers: bearer });
  assert.equal((await settings(false, bearer)).status, 401);
  assert.equal((await request(api + "/tokens", { headers: bearer })).status, 401);
  assert.equal((await request(api + "/ext/usage", { headers: bearer })).status, 403);
  assert.equal((await prices()).status, 200);
  const publicList = await request(api + "/ext/prices?review=all", { headers: bearer });
  assert.equal(publicList.status, 200);
  assert.equal(Object.hasOwn(publicList.body, "review"), false);
  const off = await settings(false);
  assert.equal(off.body.enabled, false);
  assert.equal(off.body.tokens.length, 2);
  assert.equal(off.text.includes(token) || off.text.includes(second.token), false);
  assert.equal((await prices()).status, 404);
  assert.equal((await create("disabled")).status, 404);
  await restart({ enableExternalApi: true });
  assert.equal((await prices()).status, 404);
  assert.deepEqual((await request(api + "/tokens", { headers: admin })).body, off.body);
  const revoke = api + "/tokens/" + second.entry.id;
  assert.equal((await request(revoke, { method: "DELETE", headers: bearer })).status, 401);
  assert.equal((await request(revoke, { method: "DELETE", headers: admin })).status, 200);
  const on = await settings(true);
  assert.equal(on.body.tokens.find((row) => row.id === entry.id).revokedAt, null);
  assert.ok(on.body.tokens.find((row) => row.id === second.entry.id).revokedAt);
  await restart({ enableExternalApi: false });
  assert.equal((await prices()).status, 200);
  assert.equal((await request(api + "/ext/prices", { headers: { Authorization: "Bearer " + second.token } })).status, 401);
  const file = path.join(dataDir, "api-tokens.sqlite3");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE api_tokens SET expires_at = ? WHERE id = ?").run(Date.now() - 1, entry.id);
  } finally { db.close(); }
  assert.equal((await prices()).status, 401);
  for (const value of [token, second.token]) {
    assert.equal(fs.readFileSync(file).includes(value), false);
    assert.equal(JSON.stringify(logs).includes(value), false);
  }
});

test("setup, health, request diagnostics and collection have explicit transport and auth boundaries", async (t) => {
  const { dir, dataDir, ledger, logs, login, request } = await sandbox(t, { autoRefreshSeconds: 30 });
  const secret = randomBytes(24).toString("base64url");
  assert.equal((await request("/health", { headers: { Host: "attacker.example.test" } })).status, 403);
  assert.deepEqual((await request("/health")).body, { ok: true, revision: "a".repeat(40) });
  assert.deepEqual((await request("/health", { headers: proxy })).body, { ok: true });
  assert.match((await request("/", { headers: proxy })).text, /data-initial-session="setup"/);
  assert.deepEqual((await request(api + "/session")).body, { authenticated: false, setupRequired: true });
  const setup = await request(api + "/login", { method: "POST", body: { password: secret } });
  assert.equal(setup.status, 503);
  assert.equal(setup.body.code, "PASSWORD_SETUP_REQUIRED");
  assert.equal(setup.body.requestId, setup.headers["x-request-id"]);
  assert.equal(setup.text.includes(secret), false);
  await setPassword(dataDir, secret);
  const admin = await login(secret);
  assert.equal((await request(api + "/ext/usage")).status, 404);
  assert.equal(fs.existsSync(path.join(dataDir, "api-tokens.sqlite3")), false);
  assert.deepEqual((await request(api + "/tokens", { headers: admin })).body, { enabled: false, tokens: [] });
  assert.equal((await request(api + "/collect", { method: "POST" })).status, 401);
  assert.equal((await request(api + "/collect", {
    method: "POST", headers: { ...admin, Origin: "https://cross.example.test" },
  })).status, 403);
  const started = await request(api + "/collect", { method: "POST", headers: admin });
  assert.equal(started.status, 202);
  assert.equal(started.body.status, "running");
  const same = await request(api + "/collect", { method: "POST", headers: admin });
  assert.equal(same.body.startedAt, started.body.startedAt);
  const waitForCollection = async () => {
    const deadline = Date.now() + 5000;
    let status;
    do {
      status = (await request(api + "/collect", { headers: admin })).body;
      if (status.status !== "running") return status;
      await delay(20);
    } while (Date.now() < deadline);
    return status;
  };
  assert.equal((await waitForCollection()).status, "succeeded");
  assert.ok(fs.existsSync(ledger));
  const edited = await request(api + "/prices/fixture-model", { method: "PUT", headers: admin, body: { input: 1, output: 2 } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.repriceNeeded, true);
  const repricing = await request(api + "/prices/reprice", { method: "POST", headers: admin });
  assert.equal(repricing.status, 202);
  assert.equal((await waitForCollection()).status, "succeeded");
  const repriced = await request(api + "/prices/refresh", { headers: admin });
  assert.equal(repriced.body.repriceNeeded, false);
  const usage = await request(api + "/usage", { headers: admin });
  assert.equal(usage.body.autoRefreshSeconds, 30);
  assert.ok(Number.isFinite(Date.parse(usage.body.lastSync)));
  await fs.promises.writeFile(path.join(dataDir, "devices.json"), "{" + secret);
  const failed = await request(api + "/usage?probe=" + secret, { headers: admin });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, "DEVICE_SETTINGS_INVALID");
  assert.equal(failed.body.requestId, failed.headers["x-request-id"]);
  assert.match(failed.body.error, /devices\.json/);
  assert.equal(failed.text.includes(secret), false);
  assert.ok(logs.some(({ event, id }) => event === "request_error" && id === failed.body.requestId));
  assert.equal(JSON.stringify(logs).includes(dir), false);
  assert.equal(JSON.stringify(logs).includes(secret), false);
});

test("one-time HTTPS device enrollment proves signing key possession and feeds the same-port receiver", async (t) => {
  const { dataDir, logs, login, request } = await sandbox(t);
  const secret = randomBytes(24).toString("base64url");
  await setPassword(dataDir, secret);
  const local = await login(secret);
  const admin = await login(secret, true);
  const enrollment = api + "/devices/enrollment";
  const issue = (headers = admin) => request(enrollment, { method: "POST", headers, body: { name: "Development machine" } });
  assert.equal((await issue(local)).status, 409);
  const issued = await issue();
  assert.equal(issued.status, 201);
  assert.match(issued.body.command, /^abacat ui enroll "https:\/\//);
  const { code } = issued.body;
  assert.equal(issued.body.command.includes(code), false);
  const ledgerId = randomUUID();
  const sender = generateKeyPairSync("ed25519");
  function claim(code, pair = sender, { transport = proxy, proof, id = ledgerId } = {}) {
    const publicKey = pair.publicKey.export({ type: "spki", format: "pem" });
    const digest = createHash("sha256").update(code).digest("hex");
    const text = `aiusage-device-enrollment-v1\n${digest}\n${id}\n${publicKey}`;
    return request(enrollment + "/claim", {
      method: "POST", headers: { ...transport, Authorization: "Aiusage-Enrollment " + code },
      body: { ledgerId: id, publicKey, proof: proof ?? sign(null, Buffer.from(text), pair.privateKey).toString("base64url") },
    });
  }
  assert.equal((await claim(code, sender, { transport: {} })).status, 403);
  assert.equal((await claim(code, sender, { proof: "A".repeat(86) })).status, 401);
  const { "CF-Connecting-IP": _, ...sharedProxy } = proxy;
  for (let i = 0; i < 20; i++) {
    assert.equal((await claim("A".repeat(43), sender, { transport: sharedProxy })).status, 401);
  }
  assert.equal((await claim("A".repeat(43), sender, { transport: sharedProxy })).status, 429);
  assert.deepEqual((await claim(code, sender, { transport: sharedProxy })).body, { registered: true, ledgerId });
  assert.equal((await claim(code)).status, 401);
  const another = await issue();
  assert.equal((await claim(another.body.code, generateKeyPairSync("ed25519"))).status, 409);
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const snapshot = JSON.stringify({ version: 1, ledger_id: ledgerId, name: "Workstation", lastSync: now, revision: 1,
    rows: [{ source: "qoder", date: day, totalTokens: 0, costUSD: null, costPartial: true, requests: 1 }] });
  const signature = sign(null, Buffer.from(`aiusage-daily-snapshot-v1\n${ledgerId}\n${snapshot}`), sender.privateKey);
  const upload = await request(api + "/ledgers/" + ledgerId + "/daily-snapshot", {
    method: "PUT", headers: { ...proxy, "X-Aiusage-Signature": signature.toString("base64url") }, body: snapshot,
  });
  assert.equal(upload.body.updated, true);
  assert.match(upload.body.priceVersion, /^[0-9a-f]{64}$/);
  const devices = (await request(api + "/usage?date=" + day, { headers: admin })).body.sources;
  assert.equal(devices.find(({ id }) => id === ledgerId).name, "Development machine");
  assert.equal(devices.find(({ id }) => id === ledgerId).tools[0].requests, 1);
  const named = await issue();
  const newId = randomUUID();
  await fs.promises.writeFile(path.join(dataDir, "devices.json"), "{");
  const partial = await claim(named.body.code, sender, { id: newId });
  assert.equal(partial.status, 200);
  assert.deepEqual(partial.body, { registered: true, ledgerId: newId, warning: "DEVICE_NAME_NOT_SAVED" });
  assert.ok(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(dataDir, "uploaders.json"), "utf8")), newId));
  assert.equal((await claim(named.body.code, sender, { id: newId })).status, 401);
  assert.equal(fs.readFileSync(path.join(dataDir, "uploaders.json")).includes(code), false);
  assert.equal(JSON.stringify(logs).includes(code), false);
  const revoked = await request(api + "/sessions/revoke", { method: "POST", headers: admin });
  assert.equal(revoked.status, 200);
  assert.equal((await request(api + "/usage", { headers: local })).status, 401);
  assert.equal((await claim(another.body.code)).status, 401);
});

test("admin edits, tests and rescans sources without exposing local settings or changing the ledger", async (t) => {
  const { dataDir, dir, ledger, login, logs, request, restart } = await sandbox(t, { enableExternalApi: true });
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  const admin = await login(password);
  const send = (action, body, headers = admin) => request(api + "/sources/" + action, {
    method: action === "config" ? "PUT" : "POST", headers, body,
  });
  const config = path.join(dir, ".ai", "aiusage", "sources.json");
  const draft = { name: "Demo", format: "codex", paths: ["~/fixture-private"] };
  const issued = await request(api + "/tokens", {
    method: "POST", headers: admin, body: { name: "reader", scopes: ["sources:read"] },
  });
  const bearer = { Authorization: "Bearer " + issued.body.token };
  for (const action of ["test", "scan", "config"]) {
    assert.equal((await send(action, draft, bearer)).status, 401);
    assert.equal((await send(action, draft, { ...admin, Origin: "https://foreign.example" })).status, 403);
  }
  assert.equal((await request(api + "/ext/sources", { headers: bearer })).status, 200);
  const directory = await request(api + "/sources", { headers: admin });
  assert.equal(directory.status, 200);
  const find = (response, id) => response.body.sources.find((p) => p.id === id);
  assert.equal(find(directory, "codex").singleDatabase, false);
  const preview = await send("test", draft);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.code, "missing");
  assert.equal(fs.existsSync(path.join(path.dirname(config), "source-checks.sqlite3")), false);
  assert.equal(fs.existsSync(config), false);
  for (const paths of [["~/../foo"], ["/"], ["~/"], ["~/.ssh/x"], ["~/.ai/aiusage"], ["~/logs", "~/logs/nested"], ["~/codex/sessions"]]) {
    assert.equal((await send("config", { ...draft, paths })).status, 400);
  }
  if (process.platform !== "win32") {
    fs.symlinkSync(os.tmpdir(), path.join(dir, "link"));
    assert.equal((await send("test", { ...draft, paths: ["~/link/child"] })).body.code, "INVALID_PATH");
  }
  assert.equal((await send("config", { ...draft, format: "unrecognized" })).status, 400);
  assert.equal(fs.existsSync(config), false);
  for (const format of ["zcode", "opencode"]) {
    assert.equal(find(directory, format).singleDatabase, true);
    const response = await send("config", { name: "db", format, paths: ["~/1", "~/2"] });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, "SINGLE_DATABASE");
  }
  const added = await send("config", draft);
  assert.equal(added.status, 200);
  const agent = added.body.sources.find((p) => p.name === draft.name);
  const { id } = agent;
  assert.match(id, /^custom-codex-[0-9a-f]{12}$/);
  assert.equal(agent.check.ok, false);
  assert.equal(agent.check.code, "missing");
  if (process.platform !== "win32") assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  assert.equal((await send("config", draft)).body.code, "DUPLICATE_SOURCE");
  assert.equal((await send("config", { ...draft, id, format: "kimi" })).body.code, "INVALID_SOURCE");
  const folder = path.join(dir, "fixture-private");
  fs.mkdirSync(folder);
  const log = path.join(folder, "example.jsonl");
  fs.writeFileSync(log, '{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":8}}}}\n');
  const good = find(await send("scan", {}), id);
  assert.equal(good.check.code, "ok");
  assert.ok(good.check.checkedAt > agent.check.checkedAt);
  fs.writeFileSync(log, '{"message":"sensitive-fixture-content"}\n');
  await restart();
  assert.deepEqual(find(await request(api + "/sources", { headers: admin }), id).check, good.check);
  assert.equal(fs.existsSync(path.join(dataDir, "source-checks.sqlite3")), false);
  const changed = await send("scan", {});
  assert.equal(find(changed, id).check.code, "invalid-format");
  assert.equal(changed.text.includes("sensitive-fixture-content"), false);
  assert.equal(find(await send("config", { id, paths: ["~/empty-location"] }), id).check.code, "missing");
  const moved = await send("config", { id: "codex", paths: draft.paths });
  assert.equal(find(moved, "codex").check.code, "invalid-format");
  assert.equal(find(moved, "codex").overridden, true);
  const external = await request(api + "/ext/sources", { headers: bearer });
  assert.equal(external.status, 200);
  assert.doesNotMatch(external.text, /fixture-private|empty-location|checkedAt|singleDatabase|sensitive-fixture-content/);
  assert.doesNotMatch(JSON.stringify(logs), /fixture-private|empty-location|sensitive-fixture-content/);
  assert.equal(find(await send("config", { id: "codex", paths: null }), "codex").overridden, false);
  assert.equal(find(await send("config", { id, paths: draft.paths, disabled: true }), id).check, null);
  await restart();
  assert.equal((await send("config", { ...draft, name: "Duplicate" })).body.code, "OVERLAPPING_PATH");
  const reloaded = find(await send("scan", {}), id);
  assert.equal(reloaded.disabled, true);
  assert.equal(reloaded.status, "disabled");
  assert.equal(reloaded.devices[0].status, "disabled");
  assert.equal(find(await request(api + "/ext/sources", { headers: bearer }), id).status, "disabled");
  assert.equal(reloaded.check, null);
  assert.equal(fs.existsSync(ledger), false);
});

test("a lightweight client links an existing ledger, sends new agents and retains today's limit", async (t) => {
  const { dir, dataDir, login, request, logs } = await sandbox(t);
  const secret = randomBytes(24).toString("base64url");
  await setPassword(dataDir, secret);
  const admin = await login(secret, true);
  const route = api + "/devices/enrollment";
  const { body: { code, requestId } } = await request(route, {
    method: "POST", headers: admin, body: { history: "today", autoSync: false },
  });
  const home = path.join(dir, "client");
  fs.mkdirSync(home);
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") };
  const entry = path.resolve(__dirname, "../bin/abacat.js");
  env.AIUSAGE_PRICING_CACHE = path.join(home, "rates.json");
  fs.copyFileSync(path.resolve(__dirname, "../lib/pricing-cache.json"), env.AIUSAGE_PRICING_CACHE);
  execFileSync(process.execPath, [entry, "ledger", "sync"], { env, stdio: "pipe" });
  const sessions = path.join(home, ".codex", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  function record(time, tokens) {
    const id = randomUUID();
    const usage = { input_tokens: tokens, output_tokens: 0, cached_input_tokens: 0, total_tokens: tokens };
    const events = [
      { type: "session_meta", payload: { id } },
      { type: "turn_context", payload: { model: "gpt-5" } },
      { type: "event_msg", timestamp: time.toISOString(), payload: {
        type: "token_count", info: { last_token_usage: usage, total_token_usage: usage },
      } },
    ];
    fs.writeFileSync(path.join(sessions, "rollout-" + id + ".jsonl"),
      events.map((value) => JSON.stringify(value)).join("\n") + "\n");
  }
  record(new Date(Date.now() - 86400_000 * 2), 1500);
  record(new Date(), 25);
  // Bridge only the simulated HTTPS transport. The real handler checks signatures and receipts.
  const preload = path.join(dir, "proxy.cjs");
  fs.writeFileSync(preload, `
    global.fetch = async (url, options) => new Promise(resolve => {
      if (new URL(url).origin === "https://raw.githubusercontent.com") return resolve(new Response(null, { status: 503 }));
      process.once("message", ({ text, status }) => resolve(new Response(text || null, { status })));
      process.send({ url: String(url), method: options.method, headers: options.headers, body: String(options.body) });
    });
  `);
  const uploads = [];
  async function run(args, input = "") {
    const child = require("node:child_process").fork(path.resolve(__dirname, "../lib/connection-cli.js"), args,
      { env, silent: true, execArgv: ["--require", preload], timeout: 20_000 });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    child.on("message", async ({ url, method, headers, body }) => {
      const target = new URL(url);
      assert.equal(target.origin, origin);
      if (method === "PUT") uploads.push(JSON.parse(body));
      const { text, status } = await request(target.pathname, { method, headers: { ...proxy, ...headers }, body });
      child.send({ text, status });
    });
    child.stdin.end(input);
    const [exit] = await once(child, "close");
    assert.equal(output.includes(code), false);
    assert.equal(exit, 0, output);
    return output;
  }
  const output = await run(["enroll", origin, "--stdin", "--manual"], code + "\n");
  assert.match(output, /Automatic sync off/);
  assert.match(output, /codex/i);
  const result = await request(route + "/" + requestId, { headers: admin });
  assert.equal(result.body.status, "synced");
  assert.deepEqual(result.body.agents, [{ id: "codex", status: "ok" }]);
  assert.equal(result.body.autoSync, false);
  assert.equal(uploads[0].rows.reduce((sum, row) => sum + row.totalTokens, 0), 25);
  record(new Date(), 7);
  await run(["connect", "sync"]);
  assert.ok(uploads.length >= 2);
  assert.ok(uploads.every((report) => report.rows.every((row) => row.totalTokens <= 32)));
  assert.equal(JSON.stringify(uploads).includes(home), false);
  assert.equal(JSON.stringify(logs).includes(code), false);
});
