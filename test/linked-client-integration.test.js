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
