"use strict";

const assert = require("node:assert/strict");
const { createHash, generateKeyPairSync, randomUUID, sign } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { setPassword } = require("../dashboard/auth.js");
const { enrollDevice, enrollmentPath } = require("../dashboard/enrollment.js");
const { todayRange } = require("../dashboard/link-policy.js");
const { createServer } = require("../dashboard/server.js");
const { pushSnapshot, readIncoming, updateConnection } = require("../dashboard/transfer.js");
const { openLedger, put, revision } = require("../lib/ledger-store.js");

const origin = "https://dashboard.example.test";
const proxy = { Host: new URL(origin).host, "X-Forwarded-Proto": "https", "CF-Connecting-IP": "203.0.113.50" };
const snapshotPath = (id) => `/api/v1/ledgers/${id}/daily-snapshot`;
const syntheticPassphrase = "synthetic connection protocol passphrase";
const dayMs = 86_400_000;
const isoDay = (time) => new Date(time).toISOString().slice(0, 10);
const row = (date, totalTokens = 5) => ({ date, source: "codex", totalTokens, costUSD: 0, costPartial: false });

function isolated(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-protocol-"));
  const env = { HOME: dir, USERPROFILE: dir, TZ: "UTC", AIUSAGE_LEDGER_DB: path.join(dir, "local.sqlite3") };
  const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { force: true, recursive: true });
  });
  return dir;
}

async function dashboard(t) {
  const dir = isolated(t);
  const dataDir = path.join(dir, "server");
  const password = "synthetic dashboard password";
  await setPassword(dataDir, password);
  const logs = [];
  t.mock.method(console, "error", (message) => logs.push(message));
  const server = createServer({ dataDir, origin, trustedProxy: true, enableExternalApi: true });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  function send(route, { method = "GET", headers = proxy, body } = {}) {
    return new Promise((resolve, reject) => {
      const raw = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
      const req = http.request({ host: "127.0.0.1", port: server.address().port, method, path: route,
        headers: { ...headers, ...(raw == null ? {} : { "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(raw) }) } }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text), headers: res.headers }));
      });
      req.on("error", reject);
      req.end(raw);
    });
  }
  async function login(headers) {
    const { status, headers: response } = await send("/api/v1/login", { method: "POST", headers, body: { password } });
    assert.equal(status, 200);
    return { ...headers, Cookie: response["set-cookie"][0].split(";")[0] };
  }
  const admin = await login({ ...proxy, Origin: origin });
  const local = await login({});
  const issue = (body, headers = admin) => send(enrollmentPath, { method: "POST", headers, body });
  const poll = (id, headers = admin) => send(`${enrollmentPath}/${id}`, { headers });
  return { admin, dataDir, issue, local, logs, poll, send };
}

function claim(send, code, signer, ledgerId, settings, { headers = proxy, shortcut = "" } = {}) {
  const key = createHash("sha256").update(code).digest("hex");
  const pem = signer.publicKey.export({ type: "spki", format: "pem" });
  const prove = (value) => sign(null, Buffer.from(value), signer.privateKey).toString("base64url");
  const proof = prove(`aiusage-device-enrollment-v1\n${key}\n${ledgerId}\n${pem}`);
  const settingsProof = settings && prove("aiusage-device-enrollment-v2\n" + JSON.stringify([
    key, ledgerId, pem, settings.name, settings.history, settings.autoSync, settings.today.since, settings.today.start,
  ]));
  return send(enrollmentPath + "/claim" + shortcut, { method: "POST",
    headers: { ...headers, Authorization: "Aiusage-Enrollment " + code },
    body: { ledgerId, publicKey: pem, proof, settings, settingsProof } });
}

function signed(send, signer, ledgerId, payload, { method = "PUT", legacy = false, signatureMethod = method } = {}) {
  const body = JSON.stringify(payload);
  const prefix = signatureMethod === "PATCH" ? "aiusage-device-connection-v1" : "aiusage-daily-snapshot-v1";
  const signature = sign(null, Buffer.from(`${prefix}\n${ledgerId}\n${body}`), signer.privateKey).toString("base64url");
  return send(snapshotPath(ledgerId), { method, headers: { ...proxy, "X-Aiusage-Signature": signature,
    ...(legacy ? {} : { "X-Aiusage-Connection": "1" }) }, body });
}

function wireSnapshot(ledgerId, values = {}) {
  return { version: 2, ledger_id: ledgerId, name: "Reported host", lastSync: new Date().toISOString(),
    revision: 1, rows: [], window: null, ...values };
}

test("enrollment keeps authorization and expiry separate from the public progress request", async (t) => {
  const { issue, local, poll, logs, send } = await dashboard(t);
  assert.equal((await issue({}, local)).status, 409);
  const result = await issue({ name: "", autoSync: false });
  assert.equal(result.status, 201);
  const { code, command, requestId, expiresAt } = result.body;
  assert.match(requestId, /^[\w-]{22}$/);
  assert.equal(command.includes(code), false);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal((await poll(requestId, proxy)).status, 401);
  assert.equal((await poll(requestId, local)).status, 403);
  assert.equal((await poll(code)).status, 400);
  assert.equal((await poll(requestId + "?code=" + code)).status, 400);
  assert.deepEqual((await poll(requestId)).body, { status: "pending", autoSync: false });
  const signer = generateKeyPairSync("ed25519");
  const id = randomUUID();
  const settings = { name: "Private host", history: "all", autoSync: true, today: todayRange() };
  assert.equal((await claim(send, code, signer, id, settings, { headers: {} })).status, 403);
  assert.equal((await claim(send, code, signer, id, settings, { shortcut: "?code=" + code })).status, 400);
  t.mock.method(Date, "now", () => Date.parse(expiresAt));
  assert.deepEqual((await poll(requestId)).body, { status: "expired" });
  assert.equal((await claim(send, code, signer, id, settings)).status, 401);
  assert.equal(logs.join("\n").includes(code), false);
  assert.equal(logs.join("\n").includes(requestId), false);
});

test("only a complete signed upload for the current request sets first-sync status", async (t) => {
  const { dataDir, issue, poll, send, admin } = await dashboard(t);
  const signer = generateKeyPairSync("ed25519");
  const id = randomUUID();
  const today = todayRange();
  const yesterday = isoDay(today.start - dayMs);
  const tomorrow = isoDay(today.start + dayMs);
  const legacy = (await issue({})).body;
  assert.equal((await claim(send, legacy.code, signer, id)).status, 200);
  const old = wireSnapshot(id, { rows: [row(yesterday, 1000)] });
  assert.equal((await signed(send, signer, id, old, { legacy: true })).status, 200);

  const issued = (await issue({ history: "today" })).body;
  const settings = { name: "Private host", history: "all", autoSync: true, today };
  assert.equal((await claim(send, issued.code, signer, id)).status, 409);
  const linked = await claim(send, issued.code, signer, id, settings);
  assert.equal(linked.status, 200);
  assert.deepEqual(linked.body.connection.range, today);
  assert.deepEqual((await claim(send, issued.code, signer, id, settings)).body, linked.body);
  assert.equal((await claim(send, issued.code, signer, id, { ...settings, name: "Changed request" })).status, 401);
  assert.equal((await poll(issued.requestId)).body.status, "linked");
  assert.equal((await signed(send, signer, id, old, { legacy: true })).status, 403);

  const agents = [{ id: "codex", status: "ok" }, { id: "claude", status: "blocked" }];
  const connection = { requestId: issued.requestId, range: today, agents, sentAt: Date.now(), autoSync: true };
  assert.equal((await signed(send, signer, id, { ...old, connection })).status, 400);
  const clean = wireSnapshot(id, { revision: 2, connection });
  const hours = (count, first) => Array.from({ length: count }, (_, index) => ({
    start: new Date(today.start + (first + index) * 3_600_000).toISOString(),
    totalTokens: 0, costUSD: 0, costPartial: false,
  }));
  const hourly = hours(24, -23);
  const earlierHourly = hours(25, -48);
  for (const disallowed of [{ totalTokens: 1 }, { costUSD: 1 }, { costPartial: true }]) {
    const forbidden = { ...clean, lastSync: hourly.at(-1).start, hourly,
      earlierHourly: earlierHourly.with(0, { ...earlierHourly[0], ...disallowed }) };
    assert.equal((await signed(send, signer, id, forbidden)).status, 400);
  }
  assert.equal((await signed(send, signer, id, { ...clean,
    connection: { ...connection, agents: [{ id: "codex", status: "ok", path: dataDir }] } })).status, 400);
  assert.equal((await signed(send, signer, id, { ...clean,
    connection: { ...connection, agents: [{ id: "custom-codex-private", status: "ok" }] } })).status, 400);
  const part = (index, date) => ({ ...clean, version: 3, rows: [row(date)], part: { index, count: 2 },
    window: { from: date, to: date } });
  assert.deepEqual((await signed(send, signer, id, part(0, today.since))).body,
    { updated: false, accepted: true, complete: false });
  assert.equal((await poll(issued.requestId)).body.status, "linked");
  const complete = (await signed(send, signer, id, part(1, tomorrow))).body;
  assert.equal(typeof complete.priceVersion, "string");
  assert.deepEqual({ updated: complete.updated, accepted: complete.accepted, complete: complete.complete },
    { updated: true, accepted: true, complete: true });
  assert.deepEqual((await poll(issued.requestId)).body, { status: "synced", name: "Private host", agents, autoSync: true });
  const list = await send("/api/v1/device-sync", { headers: admin });
  const listed = list.body.devices.find((device) => device.id === id);
  assert.equal(listed.registered, true);
  assert.deepEqual(listed.agents, agents);
  assert.equal(listed.autoSync, true);
  const report = path.join(dataDir, "snapshots", id + ".json");
  assert.equal(readIncoming(dataDir)[0].historyStart, today.start);
  assert.equal(JSON.parse(fs.readFileSync(report)).rows.some(({ date }) => date === yesterday), false);
  assert.equal(fs.statSync(path.join(dataDir, "uploaders.json")).mode & 0o077, 0);
  assert.equal(fs.readFileSync(path.join(dataDir, "uploaders.json"), "utf8").includes(issued.code), false);
  assert.equal(fs.existsSync(path.join(dataDir, "devices.json")), false);
  const token = await send("/api/v1/tokens", { method: "POST", headers: admin,
    body: { name: "reader", scopes: ["usage:read"] } });
  const usage = await send("/api/v1/ext/usage", { headers: { ...proxy, Authorization: "Bearer " + token.body.token } });
  assert.equal(usage.status, 200);
  assert.equal(JSON.stringify(usage.body).includes("Private host"), false);
  assert.doesNotMatch(JSON.stringify(usage.body), /historyStart|earlierHourly/);
});

test("reauthorization is tied to one ledger and status-only updates do not send or replace usage", async (t) => {
  const { admin, dataDir, issue, poll, send } = await dashboard(t);
  const signer = generateKeyPairSync("ed25519");
  const replacement = generateKeyPairSync("ed25519");
  const id = randomUUID();
  const settings = { name: "Device by hostname", history: "all", autoSync: true, today: todayRange() };
  const initial = (await issue({ name: "Admin label" })).body;
  const claimed = await claim(send, initial.code, signer, id, settings);
  assert.equal(claimed.status, 200);
  assert.equal((await poll(initial.requestId)).body.autoSync, false);
  const statusOnly = { requestId: initial.requestId, autoSync: true, sentAt: Date.now() };
  assert.deepEqual((await signed(send, signer, id, statusOnly, { method: "PATCH" })).body, { updated: true });
  assert.equal((await poll(initial.requestId)).body.status, "linked");
  assert.equal((await poll(initial.requestId)).body.autoSync, true);
  const before = await send("/api/v1/device-sync", { headers: admin });
  assert.equal(before.body.devices.find((device) => device.id === id).autoSync, true);
  assert.equal(fs.existsSync(path.join(dataDir, "snapshots", id + ".json")), false);
  const unrelated = (await issue({})).body;
  assert.equal((await claim(send, unrelated.code, replacement, id, settings)).status, 409);

  const issued = (await issue({ replaceId: id })).body;
  assert.equal((await claim(send, issued.code, replacement, randomUUID(), settings)).status, 401);
  const linked = await claim(send, issued.code, replacement, id, settings);
  assert.equal(linked.status, 200);
  assert.equal(linked.body.connection.name, "Admin label");
  assert.deepEqual((await poll(initial.requestId)).body, { status: "expired" });
  assert.equal((await claim(send, initial.code, signer, id, settings)).status, 401);
  const clock = Date.now();
  const requestId = issued.requestId;
  const report = wireSnapshot(id, { connection: { requestId, range: null, sentAt: clock, autoSync: true, agents: [] } });
  assert.equal((await signed(send, signer, id, report)).status, 401);
  assert.equal((await signed(send, replacement, id, report)).status, 200);
  assert.equal((await poll(requestId)).body.status, "empty");
  const file = path.join(dataDir, "snapshots", id + ".json");
  const saved = fs.readFileSync(file, "utf8");
  const change = { requestId, autoSync: false, sentAt: clock + 1 };
  const patch = (body, options) => signed(send, replacement, id, body, { method: "PATCH", ...options });
  assert.equal((await patch(change, { signatureMethod: "PUT" })).status, 401);
  assert.equal((await patch({ ...change, rows: [row(settings.today.since)] })).status, 400);
  assert.deepEqual((await patch(change)).body, { updated: true });
  assert.deepEqual((await patch({ ...change, autoSync: true, sentAt: clock })).body, { updated: false });
  assert.deepEqual((await patch(change)).body, { updated: false });
  assert.equal(fs.readFileSync(file, "utf8"), saved);
  const listed = (await send("/api/v1/device-sync", { headers: admin })).body.devices.find((device) => device.id === id);
  assert.equal(listed.autoSync, false);
  assert.equal((await poll(requestId)).body.autoSync, true);
  assert.equal((await send("/api/v1/sessions/revoke", { method: "POST", headers: admin, body: {} })).status, 200);
  assert.equal((await claim(send, issued.code, replacement, id, settings)).status, 401);
});

function seedLedger(start) {
  const db = openLedger(true);
  try {
    const { ledger_id: id } = db.prepare("SELECT ledger_id FROM identity").get();
    put(db, "last_sync", start + 30 * 60_000);
    const insert = db.prepare("INSERT INTO facts VALUES ('codex',?,?,NULL,?)");
    const rev = revision(db, "Synthetic rows", {}, "test");
    for (const [label, time, total] of [
      ["prior-day", start - 30 * 60_000, 1000], ["earlier", start - 25 * 3_600_000, 2000], ["today", start + 1000, 5],
    ]) {
      insert.run(label, rev, JSON.stringify({ source: "codex", time, model: "gpt-5", total,
        cost: total, input: total, output: 0, write: 0, read: 0 }));
    }
    return id;
  } finally {
    db.close();
  }
}

test("enrollment rejects the dashboard's own ledger before any upload", async (t) => {
  const { issue, send, dataDir } = await dashboard(t);
  const id = seedLedger(todayRange().start);
  const signer = generateKeyPairSync("ed25519");
  const { code } = (await issue({})).body;
  const settings = { name: "Local", history: "all", autoSync: true, today: todayRange() };
  assert.equal((await claim(send, code, signer, id, settings)).status, 409);
  assert.deepEqual(readIncoming(dataDir), []);
  assert.deepEqual(require("../dashboard/transfer.js").uploaderIds(dataDir), []);
});

test("only the dashboard missing its checkpoint receives a fresh authorized snapshot", async (t) => {
  const dir = isolated(t);
  const today = todayRange();
  seedLedger(today.start);
  const file = path.join(dir, "device.aiusage-signing.pem");
  require("../dashboard/transfer.js").keypair(file, syntheticPassphrase);
  const secondary = "https://second.example.test";
  const calls = [];
  let lost = false, downgraded = false;
  t.mock.method(globalThis, "fetch", async (url, { body, method }) => {
    assert.equal(method, "PUT");
    const report = JSON.parse(body);
    calls.push({ host: url.origin, report });
    if (downgraded) return Response.json({ updated: true });
    if (lost && url.origin === secondary && report.base) {
      return Response.json({ code: "SNAPSHOT_BASE_MISSING" }, { status: 409 });
    }
    return Response.json({ updated: true, ...(url.origin === secondary ? { priceVersion: "a".repeat(64) } : {}) },
      { headers: { "X-Aiusage-Snapshot": "compact-v1" } });
  });
  async function sync() {
    await pushSnapshot(origin, file, syntheticPassphrase);
    await pushSnapshot(secondary, file, syntheticPassphrase, { since: today.since, syncPrices: false });
  }
  await sync();
  const db = openLedger(true);
  put(db, "last_sync", today.start + 45 * 60_000);
  db.close();
  lost = true;
  await sync();
  assert.deepEqual(calls.map(({ host }) => host), [origin, secondary, origin, secondary, secondary]);
  assert.deepEqual(calls.map(({ report }) => report.window === null), [true, true, false, false, true]);
  assert.deepEqual(calls.map(({ report }) => report.rows.length), [3, 1, 0, 0, 1]);
  assert.equal(calls.at(-1).report.rows[0].totalTokens, 5);
  downgraded = true;
  await pushSnapshot(origin, file, syntheticPassphrase);
  assert.ok(calls.at(-2).report.base);
  assert.equal(calls.at(-1).report.window, null);
  downgraded = false;
  const rotated = path.join(dir, "rotated.aiusage-signing.pem");
  require("../dashboard/transfer.js").keypair(rotated, syntheticPassphrase);
  await pushSnapshot(origin, rotated, syntheticPassphrase);
  assert.equal(calls.at(-1).report.window, null);
  assert.equal(calls.at(-1).report.rows.length, 3);
});

test("a client preserves the bound ledger when its local settings write fails and retries without early hours", async (t) => {
  const dir = isolated(t);
  const today = todayRange();
  const id = seedLedger(today.start);
  const requestId = "x".repeat(22);
  const blocker = path.join(dir, "sent-snapshots");
  fs.writeFileSync(blocker, "Synthetic filesystem failure");
  const file = path.join(dir, "signing", "client.aiusage-signing.pem");
  const calls = [];
  const code = "a".repeat(43);
  t.mock.method(globalThis, "fetch", async (target, options) => {
    assert.equal(target.origin, origin);
    assert.equal(target.search, "");
    assert.equal(options.redirect, "error");
    const body = JSON.parse(options.body);
    calls.push({ target, method: options.method, body });
    if (options.method === "POST") {
      assert.equal(options.headers.Authorization, "Aiusage-Enrollment " + code);
      assert.equal(options.body.includes(code), false);
      if (calls.length === 1) throw Error("Synthetic connection lost before the reply");
      return Response.json({ registered: true, ledgerId: id, connection: { requestId, range: null,
        autoSync: true, name: "Chosen display name" } });
    }
    assert.equal(options.headers["X-Aiusage-Connection"], "1");
    return Response.json({ updated: true });
  });
  let linked;
  let attempted = 0;
  await assert.rejects(enrollDevice({ origin, file, code, passphrase: syntheticPassphrase, history: "today",
    onAttempt: ({ ledgerId }) => { assert.equal(ledgerId, id); attempted++; },
    onLinked: (result) => { linked = result; }, getAgents: () => assert.fail("Collect after saving the connection") }),
  { code: "DEVICE_LINKED_UPLOAD_PENDING", reason: "DEVICE_CONNECTION_STATE_FAILED" });
  assert.equal(attempted, 1);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.deepEqual(linked, { requestId, cutoff: today.start, since: today.since, history: "today", autoSync: true,
    ledgerId: id, name: "Chosen display name" });
  fs.unlinkSync(blocker);
  assert.deepEqual(await pushSnapshot(origin, file, syntheticPassphrase, linked), { updated: true });
  assert.deepEqual(await pushSnapshot(origin, file, syntheticPassphrase), { updated: true });
  for (const { body, method } of calls.slice(2)) {
    assert.equal(method, "PUT");
    assert.deepEqual(body.connection.range, today);
    assert.equal(body.connection.requestId, requestId);
    assert.deepEqual(body.rows.map(({ totalTokens }) => totalTokens), [5]);
    assert.equal(body.hourly.reduce((sum, { totalTokens }) => sum + totalTokens, 0), 5);
    assert.ok(body.hourlyTools.every((tools) => tools.every(({ totalTokens }) => totalTokens === 5)));
    assert.equal(body.hourlyModelCosts.flatMap(Object.values).length, 1);
    assert.equal(body.earlierHourly.length, 25);
    assert.ok(body.earlierHourly.every(({ totalTokens, costUSD, costPartial }) =>
      totalTokens === 0 && costUSD === 0 && costPartial === false));
  }
  assert.deepEqual(await updateConnection(origin, file, syntheticPassphrase, { autoSync: true }), { updated: true });
  assert.equal(calls.at(-1).method, "PATCH");
  assert.deepEqual(Object.keys(calls.at(-1).body).sort(), ["autoSync", "requestId", "sentAt"]);
  const db = openLedger(true);
  put(db, "rules_pending", "1");
  db.close();
  await assert.rejects(pushSnapshot(origin, file, syntheticPassphrase), { code: "DEVICE_RULES_PENDING" });
  assert.equal(calls.length, 5);
});

test("an older receiver fallback still sends only the locally authorized history", async (t) => {
  const dir = isolated(t);
  const today = todayRange();
  seedLedger(today.start);
  const file = path.join(dir, "client.aiusage-signing.pem");
  require("../dashboard/transfer.js").keypair(file, syntheticPassphrase);
  const versions = [];
  t.mock.method(globalThis, "fetch", async (_target, { body }) => {
    const report = JSON.parse(body);
    versions.push(report.version);
    assert.deepEqual(report.rows.map(({ totalTokens }) => totalTokens), [5]);
    if (report.version === 1) assert.equal(Object.hasOwn(report, "earlierHourly"), false);
    return report.version === 2 ? Response.json({}, { status: 400 }) : Response.json({ updated: true });
  });
  await pushSnapshot(origin, file, syntheticPassphrase, { since: today.since });
  assert.deepEqual(versions, [2, 1]);
  await pushSnapshot(origin, file, syntheticPassphrase);
  assert.deepEqual(versions, [2, 1, 2, 1]);
});

test("a dashboard without restricted enrollment support cannot receive a manual retry", async (t) => {
  const dir = isolated(t);
  const id = seedLedger(todayRange().start);
  const file = path.join(dir, "client.aiusage-signing.pem");
  const fetch = t.mock.method(globalThis, "fetch", async (_target, { method }) => {
    assert.equal(method, "POST");
    return Response.json({ registered: true, ledgerId: id });
  });
  let linked;
  await assert.rejects(enrollDevice({ origin, file, code: "b".repeat(43), passphrase: syntheticPassphrase,
    history: "today", onLinked: (result) => { linked = result; } }),
  { code: "DEVICE_LINKED_UPLOAD_PENDING", reason: "DEVICE_ENROLLMENT_UPGRADE_REQUIRED" });
  assert.equal(linked.history, "today");
  assert.equal(linked.autoSync, false);
  await assert.rejects(enrollDevice({ origin, file, code: "c".repeat(43), passphrase: syntheticPassphrase,
    history: "all", onLinked: (result) => { linked = result; } }),
  { code: "DEVICE_LINKED_UPLOAD_PENDING", reason: "DEVICE_ENROLLMENT_UPGRADE_REQUIRED" });
  assert.equal(linked.history, "today");
  for (const options of [{}, { since: null, autoSync: true }, { since: todayRange().since }]) {
    await assert.rejects(pushSnapshot(origin, file, syntheticPassphrase, options),
      { code: "DEVICE_ENROLLMENT_UPGRADE_REQUIRED" });
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("a claim transport failure stays uncertain even if the retry arrives after the grant is gone", async (t) => {
  const dir = isolated(t);
  const file = path.join(dir, "client.aiusage-signing.pem");
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_target, { body }) => {
    bodies.push(body);
    if (bodies.length === 1) throw Error("Synthetic timeout");
    return Response.json({}, { status: 401 });
  });
  await assert.rejects(enrollDevice({ origin, file, code: "d".repeat(43), passphrase: syntheticPassphrase,
    onLinked: () => assert.fail("No verified enrollment receipt") }), { code: "DEVICE_ENROLLMENT_UNCERTAIN" });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
});

test("macOS names prefer ComputerName and fall back to a short, safe hostname", (t) => {
  const { friendlyName } = require("../dashboard/link-policy.js");
  t.mock.method(os, "hostname", () => "sample.local");
  assert.equal(friendlyName("darwin", () => "Studio Computer\n"), "Studio Computer");
  assert.equal(friendlyName("darwin", () => { throw Error("Unavailable"); }), "sample");
  assert.equal(friendlyName("linux"), "sample");
});
