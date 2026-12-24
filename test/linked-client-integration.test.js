"use strict";

const assert = require("node:assert/strict");
const { createPublicKey, randomBytes, verify } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createLinkedClient } = require("../lib/linked-client.js");
const { enrollmentPath } = require("../dashboard/enrollment.js");

function isolated(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "abacat-real-device-"));
  const variables = { HOME: home, USERPROFILE: home, AIUSAGE_LEDGER_DB: path.join(home, "ledger.sqlite3") };
  const previous = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]));
  Object.assign(process.env, variables);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { force: true, recursive: true });
  });

  return home;
}

test("an enrolled client retries its HTTPS snapshot and changes the schedule without sending more usage", async (t) => {
  isolated(t);
  const logs = [];
  t.mock.method(console, "error", (line) => logs.push(String(line)));
  const origin = "https://usage.example.test";
  const code = randomBytes(32).toString("base64url");
  const requestId = randomBytes(16).toString("base64url");
  const name = "Integration device";
  const wire = [];
  let jobRunning = false;
  let reachable = false;
  let publicKey, ledgerId, range;
  const client = createLinkedClient({
    jobs: {
      enable: () => { jobRunning = true; },
      status: () => jobRunning,
      disable: () => { jobRunning = false; },
    },
  });

  t.mock.method(globalThis, "fetch", async (url, { method, headers, body, redirect }) => {
    assert.equal(url.origin, origin);
    assert.equal(redirect, "error");
    const payload = JSON.parse(body);
    wire.push({ method, payload });
    if (method === "POST") {
      assert.equal(headers.Authorization, "Aiusage-Enrollment " + code);
      assert.equal(url.pathname, enrollmentPath + "/claim");
      publicKey = createPublicKey(payload.publicKey);
      ledgerId = payload.ledgerId;
      range = payload.settings.today;
      return Response.json({ registered: true, ledgerId, connection: { requestId, range, name, autoSync: true } });
    }
    assert.equal(url.pathname, "/api/v1/ledgers/" + ledgerId + "/daily-snapshot");
    const signaturePrefix = method === "PATCH" ? "aiusage-device-connection-v1" : "aiusage-daily-snapshot-v1";
    assert.ok(verify(null, Buffer.concat([Buffer.from(signaturePrefix + "\n" + ledgerId + "\n"), body]),
      publicKey, Buffer.from(headers["X-Aiusage-Signature"], "base64url")));
    assert.equal(headers.Authorization, undefined);
    if (!reachable) return Response.json({}, { status: 503 });
    if (method === "PUT") {
      assert.equal(payload.name, name);
      assert.deepEqual(payload.connection.range, range);
      assert.equal(payload.connection.requestId, requestId);
      assert.equal(payload.connection.autoSync, jobRunning);
    } else {
      assert.equal(method, "PATCH");
      assert.deepEqual(Object.keys(payload).sort(), ["autoSync", "requestId", "sentAt"]);
      assert.equal(payload.requestId, requestId);
    }
    return Response.json({ updated: true });
  });

  await assert.rejects(client.connect({ origin, code, history: "today" }), { code: "DEVICE_LINKED_UPLOAD_PENDING" });
  assert.equal((await client.status()).autoSync, true);
  assert.equal((await client.status()).since, range.since);
  assert.equal((await client.status()).lastSync, undefined);
  assert.deepEqual(wire.map(({ method }) => method), ["POST", "PUT"]);

  reachable = true;
  const ready = await client.runBackground();
  assert.equal(ready.pending, false);
  assert.ok(ready.lastSync);
  assert.equal((await client.setAutoSync(false)).autoSync, false);
  assert.equal(await client.runBackground(), null);
  assert.equal((await client.setAutoSync(true)).autoSync, true);
  assert.equal((await client.disable()).linked, false);
  assert.deepEqual(wire.map(({ method }) => method), ["POST", "PUT", "PUT", "PATCH", "PATCH", "PATCH"]);
  assert.deepEqual(wire.filter(({ method }) => method === "PATCH").map(({ payload }) => payload.autoSync),
    [false, true, false]);
  assert.equal(JSON.stringify(wire).includes(code), false);
  assert.equal(logs.join("\n").includes(code), false);
});

test("losing both claim replies preserves the signing key for a fresh one-time code", async (t) => {
  const home = isolated(t);
  const origin = "https://usage.example.test";
  const original = randomBytes(32).toString("base64url");
  const fresh = randomBytes(32).toString("base64url");
  const requestId = randomBytes(16).toString("base64url");
  const pendingFile = path.join(home, ".abacat-device-link", "pending-enrollment.json");
  const claims = [];
  let uploads = 0;
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, { method, headers, body }) => {
    assert.equal(url.origin, origin);
    if (method === "POST") {
      const pending = fs.readFileSync(pendingFile, "utf8");
      assert.equal(pending.includes(original), false);
      assert.equal(pending.includes(fresh), false);
      claims.push({ body, authorization: headers.Authorization });
      if (claims.length <= 2) throw Error("Synthetic connection reset");
      const { publicKey, ledgerId } = JSON.parse(body);
      assert.equal(publicKey, JSON.parse(claims[0].body).publicKey);
      assert.equal(ledgerId, JSON.parse(claims[0].body).ledgerId);
      return Response.json({ registered: true, ledgerId, connection: { requestId, range: null, autoSync: false } });
    }
    assert.equal(method, "PUT");
    uploads++;
    return Response.json({ updated: true });
  });
  const client = createLinkedClient({ jobs: { status: () => false, disable() {} } });

  await assert.rejects(client.connect({ origin, code: original }), { code: "DEVICE_ENROLLMENT_UNCERTAIN" });
  assert.equal(claims.length, 2);
  assert.deepEqual(claims[0], claims[1]);
  assert.equal(uploads, 0);
  assert.equal((await client.status()).warning, "DEVICE_ENROLLMENT_UNCERTAIN");
  const recovered = await client.connect({ origin, code: fresh });
  assert.equal(claims.length, 3);
  assert.notEqual(claims[2].authorization, claims[1].authorization);
  assert.equal(recovered.linked, true);
  assert.equal(recovered.pending, false);
  assert.equal(fs.existsSync(pendingFile), false);
  assert.equal(uploads, 1);
});

test("two HTTPS destinations share collection but keep signatures, scheduling and retries separate", async (t) => {
  const home = isolated(t);
  const primary = "https://personal.example.test", secondary = "https://demo.example.test";
  const known = new Map(), sends = [];
  let running = false, scans = 0, collects = 0, unavailable;
  const client = createLinkedClient({
    jobs: { enable() { running = true; }, disable() { running = false; }, status: () => running },
    inspectSources() { scans++; return []; },
    collect(db) { collects++; return require("../lib/ledger-store.js").sync(db); },
  });
  t.mock.method(globalThis, "fetch", async (url, { method, headers, body, redirect }) => {
    assert.equal(redirect, "error");
    const payload = JSON.parse(body);
    if (method === "POST") {
      const requestId = randomBytes(16).toString("base64url");
      const range = url.origin === secondary ? payload.settings.today : null;
      known.set(url.origin, { key: payload.publicKey, requestId, range });
      return Response.json({ registered: true, ledgerId: payload.ledgerId, connection: { requestId, range, autoSync: true } });
    }
    const { key, requestId, range } = known.get(url.origin);
    assert.equal(headers.Authorization, undefined);
    if (method === "PATCH") {
      assert.equal(payload.requestId, requestId);
      return Response.json({ updated: true });
    }
    const prefix = Buffer.from("aiusage-daily-snapshot-v1\n" + payload.ledger_id + "\n");
    assert.ok(verify(null, Buffer.concat([prefix, body]), key, Buffer.from(headers["X-Aiusage-Signature"], "base64url")));
    assert.equal(payload.connection.requestId, requestId);
    assert.deepEqual(payload.connection.range, range);
    sends.push(url.origin);
    return Response.json({ updated: true }, { status: unavailable === url.origin ? 503 : 200 });
  });
  const code = randomBytes(32).toString("base64url");
  await client.connect({ origin: primary, code });
  await assert.rejects(client.connect({ origin: primary + ":443/", code, secondary: true }),
    { code: "DEVICE_ALREADY_LINKED" });
  await client.connect({ origin: secondary, code, secondary: true, history: "today" });
  assert.notEqual(known.get(primary).key, known.get(secondary).key);
  assert.equal((await client.status()).history, "all");
  assert.equal((await client.status(true)).history, "today");
  const dir = path.join(home, ".abacat-device-link");
  const file = path.join(dir, "secondary-connection.json");
  if (process.getuid) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, "utf8").includes(code), false);
  for (unavailable of [secondary, primary, undefined]) {
    sends.length = scans = collects = 0;
    if (unavailable) await assert.rejects(client.runBackground(), { code: "DEVICE_LINKED_UPLOAD_PENDING" });
    else await client.runBackground();
    assert.deepEqual(sends, [primary, secondary]);
    assert.equal(scans, 1);
    assert.equal(collects, 1);
    assert.equal((await client.status()).pending, unavailable === primary);
    assert.equal((await client.status(true)).pending, unavailable === secondary);
  }
  await client.setAutoSync(false, true);
  assert.equal(running, true);
  sends.length = 0;
  await client.runBackground();
  assert.deepEqual(sends, [primary]);
  await client.setAutoSync(true, true);
  await client.disable(true);
  assert.equal(running, true);
  assert.equal(fs.existsSync(file), false);
  await client.syncNow();
  await client.disable();
  assert.equal(running, false);
  assert.equal(fs.readdirSync(dir).some(name => name.startsWith("key-")), false);
});
