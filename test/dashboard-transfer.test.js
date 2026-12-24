"use strict";

const assert = require("node:assert/strict");
const { createPrivateKey, randomUUID, sign } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { changeUploader, createReceiver, createReceiverHandler, keypair, pushSnapshot, readIncoming } = require("../dashboard/transfer.js");
const { PassThrough } = require("node:stream");

const loopback = "127.0.0.1";
const passphrase = "synthetic transfer test passphrase";
const posixSkip = process.platform === "win32" ? "Windows does not provide POSIX key mode or O_NOFOLLOW semantics" : false;
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-transfer-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
};

test("receiver validates headers consistently and limits outstanding reads and failed verifications", async (t) => {
  const dir = tempDir(t);
  const id = randomUUID();
  const keyFile = path.join(dir, "fixture.aiusage-signing.pem");
  const publicFile = keypair(keyFile, passphrase);
  changeUploader(dir, id, publicFile);
  const origin = "https://dashboard.example.test";
  const handle = createReceiverHandler({ dataDir: dir, origin, trustedProxy: true });
  function request(ledger = id, ip = "192.0.2.1") {
    return Object.assign(new PassThrough(), {
      method: "PUT", url: `/api/v1/ledgers/${ledger}/daily-snapshot`,
      socket: { remoteAddress: loopback },
      headers: { host: new URL(origin).host, "content-type": "application/json",
        "x-forwarded-proto": "https", "cf-connecting-ip": ip, "x-aiusage-signature": "x".repeat(86) },
    });
  }
  for (const ledger of [id, randomUUID()]) {
    for (const [header, value, statusCode] of [
      ["content-type", "text/plain", 415], ["content-length", String(16 * 1024 * 1024 + 1), 413],
    ]) {
      const req = request(ledger);
      req.headers[header] = value;
      await assert.rejects(handle(req), { statusCode });
      assert.equal(req.readableFlowing, null);
    }
  }
  const first = request(), second = request();
  const pending = [first, second].map(req => assert.rejects(handle(req)));
  const excess = request();
  excess.end("{}");
  await assert.rejects(handle(excess), { statusCode: 429, retryAfter: 1 });
  first.destroy(Error("cancelled"));
  second.end("{}");
  await Promise.all(pending);
  const bad = async (ip, statusCode) => {
    const req = request(id, ip);
    req.end("{}");
    await assert.rejects(handle(req), { statusCode });
  };
  for (let n = 0; n < 8; n++) await bad("192.0.2.2", 401);
  await bad("192.0.2.2", 429);
  await bad("192.0.2.3", 401);
  assert.deepEqual(readIncoming(dir), []);
});

test("receiver checks the authorized key again after reading the body", async (t) => {
  const dir = tempDir(t);
  const id = randomUUID();
  const file = path.join(dir, "fixture.aiusage-signing.pem");
  changeUploader(dir, id, keypair(file, passphrase));
  const data = Buffer.from("{}");
  const signature = sign(null, Buffer.concat([Buffer.from(`aiusage-daily-snapshot-v1\n${id}\n`), data]),
    { key: fs.readFileSync(file), passphrase }).toString("base64url");
  const req = Object.assign(new PassThrough(), {
    method: "PUT", url: `/api/v1/ledgers/${id}/daily-snapshot`, socket: { remoteAddress: loopback },
    headers: { host: loopback, "content-type": "application/json", "x-aiusage-signature": signature },
  });
  const pending = createReceiverHandler({ dataDir: dir })(req);
  changeUploader(dir, id);
  req.end(data);
  await assert.rejects(pending, { statusCode: 401 });
});

test("upload coordination uses an owner-only regular file", { skip: posixSkip }, (t) => {
  const dir = tempDir(t);
  const lock = path.join(dir, "uploads-lock.sqlite3");
  const id = randomUUID();
  changeUploader(dir, id);
  assert.equal(fs.statSync(lock).mode & 0o777, 0o600);
  fs.chmodSync(lock, 0o644);
  changeUploader(dir, id);
  assert.equal(fs.statSync(lock).mode & 0o777, 0o600);
  const target = path.join(dir, "fixture");
  fs.renameSync(lock, target);
  fs.chmodSync(target, 0o644);
  fs.symlinkSync(target, lock);
  assert.throws(() => changeUploader(dir, id), { code: "ELOOP" });
  assert.equal(fs.statSync(target).mode & 0o777, 0o644);
});

test("a changed collector time zone cannot take saved metrics across a signed history limit", () => {
  const { filterHistory, historyRange } = require("../dashboard/link-policy.js");
  const date = "2026-12-01";
  const range = historyRange(date);
  const allowed = { dayStart: range.start };
  const older = { dayStart: range.start - 3_600_000 };
  const rows = [{ date, sessionMetrics: [older] }, { date, sessionMetrics: [older, allowed] }];
  assert.deepEqual(filterHistory({ rows }, range).rows, [{ date }, { date, sessionMetrics: [allowed] }]);
  assert.deepEqual(filterHistory({ rows }, null).rows, rows);
});

test("receiver rejects invalid signed uploads and preserves accepted state on replay", { timeout: 10_000 }, async (t) => {
  const dir = tempDir(t);
  const ledger = process.env.AIUSAGE_LEDGER_DB;
  process.env.AIUSAGE_LEDGER_DB = path.join(dir, "local.sqlite3");
  t.after(() => {
    if (ledger === undefined) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = ledger;
  });
  const id = randomUUID();
  const keyFile = path.join(dir, "fixture.aiusage-signing.pem");
  changeUploader(dir, id, keypair(keyFile, passphrase));
  const key = createPrivateKey({ key: fs.readFileSync(keyFile), passphrase });
  const server = createReceiver({ dataDir: dir });
  await once(server.listen(0, loopback), "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const url = `http://${loopback}:${server.address().port}/api/v1/ledgers/${id}/daily-snapshot`;
  const row = { date: "2024-03-10", source: "codex", totalTokens: 12, costUSD: null, costPartial: true };
  const priorDay = { ...row, date: "2024-03-09" };
  const snapshot = {
    version: 1, ledger_id: id, name: "fixture",
    lastSync: "2024-03-10T12:00:00.000Z", revision: 2, rows: [priorDay, row],
  };
  const hourly = Array.from({ length: 24 }, (_, index) => ({
    start: new Date(Date.parse(snapshot.lastSync) + (index - 23) * 3_600_000).toISOString(),
    totalTokens: index === 23 ? 12 : 0, costUSD: index === 23 ? null : 0, costPartial: index === 23,
  }));
  const earlierHourly = Array.from({ length: 25 }, (_, index) => ({
    start: new Date(Date.parse(hourly[0].start) + (index - 25) * 3_600_000).toISOString(),
    totalTokens: 1, costUSD: 0, costPartial: false,
  }));
  const withHours = { ...snapshot, version: 2, window: null, hourly };
  const missing = { costUSD: null, costPartial: true };
  const tool = { source: "codex", totalTokens: 12, ...missing, modelTokens: { fixture: 12 } };
  const modelCosts = { fixture: missing };
  const hourlyTools = hourly.map((hour) => hour.totalTokens ? [tool] : []);
  const hourlyModelCosts = hourlyTools.map(tools => tools.length ? { codex: modelCosts } : {});
  function signed(body) {
    return sign(null, Buffer.concat([Buffer.from(`aiusage-daily-snapshot-v1\n${id}\n`), Buffer.from(body)]), key)
      .toString("base64url");
  }
  async function put(body, { signature = signed(body), headers = {} } = {}) {
    return fetch(url, {
      method: "PUT", body,
      headers: { "Content-Type": "application/json", "X-Aiusage-Signature": signature, ...headers },
    });
  }

  const validBody = JSON.stringify(snapshot);
  const badCosts = [null, [], {}, { private: missing }, { fixture: 0 },
    { fixture: { ...missing, costPartial: false } }, { fixture: { ...missing, costUSD: "0" } },
    { fixture: { ...missing, session: "private-canary" } }];
  for (const invalid of [
    ...badCosts.map(modelCosts => ({ ...snapshot, rows: [{ ...row, ...tool, modelCosts }] })),
    { ...snapshot, rows: [{ ...row, modelCosts }] },
    { ...withHours, hourlyModelCosts },
    { ...withHours, hourlyTools, hourlyModelCosts: hourlyModelCosts.slice(1) },
    ...[null, [], {}, { extra: modelCosts }, ...badCosts.map(codex => ({ codex }))].map(costs =>
      ({ ...withHours, hourlyTools, hourlyModelCosts: hourlyModelCosts.with(-1, costs) })),
    { ...snapshot, hourlyTools }, { ...withHours, hourly: undefined, hourlyTools },
    { ...withHours, hourlyTools: hourlyTools.slice(1) },
    { ...snapshot, earlierHourly },
    { ...withHours, hourly: undefined, earlierHourly },
    ...[null, earlierHourly.slice(1), earlierHourly.with(-1, hourly[0]),
      earlierHourly.with(0, { ...earlierHourly[0], costUSD: null }),
      earlierHourly.with(0, { ...earlierHourly[0], totalTokens: 1.5 }),
      earlierHourly.with(0, { ...earlierHourly[0], session: "private-canary" }),
      earlierHourly.with(0, { ...earlierHourly[0], start: earlierHourly[0].start.replace(".000", "") }),
    ].map((earlierHourly) => ({ ...withHours, earlierHourly })),
    ...[null, [], [tool, tool], [{ ...tool, source: "unlisted" }], [{ ...tool, session: "private-canary" }],
      [{ ...tool, totalTokens: 13 }], [{ ...tool, costUSD: 0 }], [{ ...tool, costPartial: false }],
      [{ ...tool, modelTokens: null }], [{ ...tool, modelTokens: { model: 1.5 } }],
      [{ ...tool, modelTokens: { path: "private-canary" } }],
      [{ ...tool, modelTokens: { "/private-canary/work": 12 } }],
      [{ ...tool, modelTokens: { "https://private-canary.invalid/": 12 } }],
      [{ ...tool, modelCosts }],
    ].map((tools) => ({ ...withHours, hourlyTools: hourlyTools.with(-1, tools) })),
  ]) {
    const response = await put(JSON.stringify(invalid));
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /private-canary/);
    assert.deepEqual(readIncoming(dir), []);
  }
  for (const [label, body, options, status] of [
    ["broken JSON", "{", {}, 400],
    ["array", "[]", {}, 400],
    ["other ledger ID", JSON.stringify({ ...snapshot, ledger_id: randomUUID() }), {}, 400],
    ["unsupported schema", JSON.stringify({ ...snapshot, version: 0 }), {}, 400],
    ["missing v2 window", JSON.stringify({ ...snapshot, version: 2 }), {}, 400],
    ["reversed v2 window", JSON.stringify({
      ...snapshot, version: 2, window: { from: "2024-03-10", to: "2024-03-09" },
    }), {}, 400],
    ["rows outside v2 window", JSON.stringify({
      ...snapshot, version: 2, window: { from: "2024-03-10", to: "2024-03-10" },
    }), {}, 400],
    ["nonexistent calendar day", JSON.stringify({
      ...snapshot, rows: [{ ...row, date: "2024-02-30" }],
    }), {}, 400],
    ["zero revision", JSON.stringify({ ...snapshot, revision: 0 }), {}, 400],
    ["unparseable sync time", JSON.stringify({ ...snapshot, lastSync: "unparseable" }), {}, 400],
    ["duplicate daily row", JSON.stringify({ ...snapshot, rows: [row, row] }), {}, 400],
    ["noninteger tokens", JSON.stringify({ ...snapshot, rows: [{ ...row, totalTokens: 1.5 }] }), {}, 400],
    ["invalid cost flag", JSON.stringify({ ...snapshot, rows: [{ ...row, costPartial: null }] }), {}, 400],
    ["incomplete hours", JSON.stringify({ ...withHours, hourly: hourly.slice(1) }), {}, 400],
    ["duplicate hours", JSON.stringify({ ...withHours, hourly: hourly.with(0, hourly[1]) }), {}, 400],
    ["misaligned hours", JSON.stringify({ ...withHours, lastSync: "2024-03-10T13:00Z" }), {}, 400],
    ["private detail", JSON.stringify({ ...withHours, hourly: hourly.with(0, { ...hourly[0], session: "x" }) }), {}, 400],
    ["fractional tokens", JSON.stringify({ ...withHours,
      hourly: hourly.with(0, { ...hourly[0], totalTokens: 0.2 }) }), {}, 400],
    ["unmarked missing price", JSON.stringify({ ...withHours,
      hourly: hourly.with(0, { ...hourly[0], costUSD: null }) }), {}, 400],
    ["invalid signature encoding", validBody, { signature: "!" }, 401],
    ["signature over different body", validBody, { signature: signed("{}") }, 401],
    ["forwarded protocol on local receiver", validBody, { headers: { "X-Forwarded-Proto": "http" } }, 403],
    ["wrong media type", validBody, { headers: { "Content-Type": "text/plain" } }, 415],
  ]) {
    const response = await put(body, options);
    assert.equal(response.status, status, label);
    await response.json();
    assert.deepEqual(readIncoming(dir), [], label);
  }
  const oversized = Buffer.alloc(16 * 1024 * 1024 + 1, " ");
  for (const sizeHeader of [
    { "Content-Length": oversized.length },
    { "Transfer-Encoding": "chunked" },
  ]) {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Aiusage-Signature": signed(oversized), ...sizeHeader },
      }, (res) => { res.resume(); resolve(res); });
      req.once("error", reject);
      // A declared oversize must be rejected from headers alone. A chunked
      // request can only be rejected once the streamed bytes exceed the cap.
      req.end(sizeHeader["Content-Length"] ? undefined : oversized);
    });
    assert.equal(response.statusCode, 413);
    assert.equal(response.headers.connection, "close");
    assert.deepEqual(readIncoming(dir), []);
  }

  let accepted;
  for (const [candidate, updated] of [
    [snapshot, true],
    [snapshot, false],
    [{ ...snapshot, name: "older time", lastSync: "2024-03-09T12:00:00Z", revision: 99 }, false],
    [{ ...snapshot, name: "older revision", revision: 1 }, false],
  ]) {
    const response = await put(JSON.stringify(candidate));
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.updated, updated);
    assert.match(receipt.priceVersion, /^[0-9a-f]{64}$/);
    const [stored] = readIncoming(dir);
    if (updated) {
      const { receivedAt, ...report } = stored;
      assert.ok(Number.isFinite(Date.parse(receivedAt)));
      assert.deepEqual(report, {
        ledger_id: id, name: snapshot.name, lastSync: snapshot.lastSync, revision: snapshot.revision,
        rows: snapshot.rows, signedAuthorized: true,
      });
      accepted = stored;
    } else {
      assert.deepEqual(stored, accepted);
    }
  }

  const delta = {
    ...snapshot, version: 2, revision: 3, rows: [], hourly, earlierHourly,
    window: { from: "2024-03-10", to: "2024-03-10" },
  };
  const { gzipSync } = require("node:zlib");
  const headers = { "Content-Encoding": "gzip" };
  const base = { revision: snapshot.revision, lastSync: snapshot.lastSync };
  const missed = await put(gzipSync(JSON.stringify({ ...delta, base: { ...base, revision: 1 } })), { headers });
  assert.equal(missed.status, 409);
  assert.equal((await missed.json()).code, "SNAPSHOT_BASE_MISSING");
  assert.equal((await put("bad-gzip", { headers })).status, 400);
  assert.equal((await put(gzipSync(Buffer.alloc(16 * 1024 * 1024 + 1)), { headers })).status, 413);
  assert.deepEqual(readIncoming(dir)[0].rows, [priorDay, row]);
  const deltaResponse = await put(gzipSync(JSON.stringify({ ...delta, base })), { headers });
  assert.equal(deltaResponse.status, 200);
  assert.equal(deltaResponse.headers.get("X-Aiusage-Snapshot"), "compact-v1");
  const deltaReceipt = await deltaResponse.json();
  assert.equal(deltaReceipt.updated, true);
  assert.match(deltaReceipt.priceVersion, /^[0-9a-f]{64}$/);
  assert.deepEqual(readIncoming(dir)[0].rows, [priorDay]);
  assert.deepEqual(readIncoming(dir)[0].hourly, hourly);
  assert.deepEqual(readIncoming(dir)[0].earlierHourly, earlierHourly);

  const fullResponse = await put(JSON.stringify({ ...delta, revision: 4, window: null,
    hourly: undefined, earlierHourly: undefined }));
  assert.equal(fullResponse.status, 200);
  const fullReceipt = await fullResponse.json();
  assert.equal(fullReceipt.updated, true);
  assert.match(fullReceipt.priceVersion, /^[0-9a-f]{64}$/);
  assert.deepEqual(readIncoming(dir)[0].rows, []);
  assert.ok(!Object.hasOwn(readIncoming(dir)[0], "hourly"));
  assert.ok(!Object.hasOwn(readIncoming(dir)[0], "earlierHourly"));

  const large = { ...delta, version: 3, revision: 5, hourly: undefined, earlierHourly: undefined };
  const first = { ...large, rows: [priorDay], part: { index: 0, count: 2 },
    window: { from: priorDay.date, to: priorDay.date } };
  const cache = { read: 6, input: 4, write: 0, savedUSD: null, partial: true };
  const entry = { key: "f".repeat(32), lastActive: Date.parse(snapshot.lastSync), model: "fixture", entryPoint: "orca",
    requests: 1, totalTokens: 12, outputTokens: 2, costUSD: null, costPartial: true, cache };
  const dayStart = Date.parse(row.date);
  const metrics = { key: entry.key, dayStart, dayEnd: dayStart + 86_400_000,
    durationMs: 1000, phases: { tool: 300, other: 700 },
    context: { used: 8, limit: 128, at: entry.lastActive } };
  const detailedRow = { ...row, ...tool, modelCosts, cache, sessionUsage: [entry], sessionMetrics: [metrics] };
  const hourlyCache = [...Array(23).fill(null), cache];
  const second = { ...large, rows: [detailedRow], hourly, hourlyTools, hourlyModelCosts, earlierHourly, hourlyCache,
    part: { index: 1, count: 2 }, window: { from: row.date, to: row.date } };
  for (const [candidate, status, receipt] of [
    [second, 409],
    ...[[metrics, metrics], [{ ...metrics, key: "a".repeat(32) }], [{ ...metrics, session: "private" }],
      [{ ...metrics, context: { ...metrics.context, text: "private" } }],
      [{ ...metrics, context: { ...metrics.context, at: dayStart - 1 } }],
      [{ ...metrics, phases: { tool: -5 } }], [{ ...metrics, phases: { text: 5 } }]]
      .map(sessionMetrics => [{ ...second, rows: [{ ...detailedRow, sessionMetrics }] }, 400]),
    ...[{ title: "private-canary" }, { key: "original-session" }, { outputTokens: 3 }, { entryPoint: "private-canary" },
      { cache: { ...cache, path: "private-canary" } }, { reasoningTokens: 3 }].map(extra =>
      [{ ...second, rows: [{ ...detailedRow, sessionUsage: [{ ...entry, ...extra }] }] }, 400]),
    [{ ...second, hourlyCache: hourlyCache.slice(1) }, 400],
    [{ ...first, hourly }, 400],
    [{ ...first, hourlyTools }, 400],
    [{ ...first, hourly, earlierHourly }, 400],
    [first, 200, { updated: false, accepted: true, complete: false }],
    [first, 200, { updated: false, accepted: true, complete: false }],
    [{ ...first, rows: [{ ...priorDay, totalTokens: 99 }] }, 409],
    [{ ...second, rows: [priorDay], window: first.window }, 409],
  ]) {
    const response = await put(JSON.stringify(candidate));
    assert.equal(response.status, status);
    const result = await response.json();
    if (receipt) assert.deepEqual(result, receipt);
    assert.deepEqual(readIncoming(dir)[0].rows, []);
  }
  const complete = await put(JSON.stringify(second));
  const completeReceipt = await complete.json();
  assert.match(completeReceipt.priceVersion, /^[0-9a-f]{64}$/);
  delete completeReceipt.priceVersion;
  assert.deepEqual(completeReceipt, { updated: true, accepted: true, complete: true });
  const committed = readIncoming(dir)[0];
  assert.deepEqual(committed.rows, [priorDay, detailedRow]);
  assert.deepEqual(committed.hourlyCache, hourlyCache);
  assert.deepEqual(committed.hourly, hourly);
  assert.deepEqual(committed.earlierHourly, earlierHourly);
  assert.deepEqual(committed.hourlyTools, hourlyTools);
  assert.deepEqual(committed.hourlyModelCosts, hourlyModelCosts);
  assert.equal(committed.revision, 5);
  assert.equal(committed.signedAuthorized, true);
  assert.equal(Object.hasOwn(committed, "_snapshot"), false);

  for (const part of [first, second]) {
    const replay = await put(JSON.stringify(part));
    const replayReceipt = await replay.json();
    if (replayReceipt.priceVersion !== undefined) {
      assert.match(replayReceipt.priceVersion, /^[0-9a-f]{64}$/);
      delete replayReceipt.priceVersion;
    }
    assert.deepEqual(replayReceipt, { updated: false, accepted: true, complete: true });
  }
  assert.deepEqual(readIncoming(dir)[0], committed);
  const altered = { ...second, hourlyModelCosts: hourlyModelCosts.with(-1,
    { codex: { fixture: { costUSD: 0, costPartial: true } } }) };
  assert.equal((await put(JSON.stringify(altered))).status, 409);
  assert.equal((await put(JSON.stringify({ ...second, hourlyModelCosts: undefined }))).status, 409);
  assert.equal((await put(JSON.stringify({ ...second, hourlyModelCosts: undefined, hourlyTools: undefined }))).status, 409);
  const alteredTotals = { ...second, hourly: hourly.with(-1, { ...hourly.at(-1), totalTokens: 13 }),
    hourlyTools: hourlyTools.with(-1, [{ ...tool, totalTokens: 13 }]) };
  assert.equal((await put(JSON.stringify(alteredTotals))).status, 409);
  assert.equal((await put(JSON.stringify({ ...second, earlierHourly:
    earlierHourly.with(0, { ...earlierHourly[0], totalTokens: 2 }) }))).status, 409);
  assert.equal((await put(JSON.stringify({ ...second, earlierHourly: undefined }))).status, 409);
  assert.deepEqual(readIncoming(dir)[0], committed);

  const legacyRow = { ...detailedRow, modelTokens: { fixture: 8, "/private/model.gguf": 4 },
    modelCosts: { ...modelCosts, "/private/model.gguf": missing } };
  const legacy = { ...snapshot, revision: 6, rows: [legacyRow] };
  assert.equal((await put(JSON.stringify(legacy))).status, 200);
  const sanitized = readIncoming(dir)[0].rows.find(entry => entry.date === row.date);
  assert.equal(sanitized.totalTokens, 12);
  assert.deepEqual(sanitized.modelTokens, { fixture: 8 });
  assert.deepEqual(sanitized.modelCosts, modelCosts);
  assert.ok(!fs.readFileSync(path.join(dir, "snapshots", id + ".json"), "utf8").includes("/private/"));
  legacyRow.modelTokens["/private/model.gguf"] = "invalid";
  assert.equal((await put(JSON.stringify(legacy))).status, 400);
  const afterLegacy = readIncoming(dir)[0];

  const nextPart = (part) => put(JSON.stringify({ ...part, revision: 7 }));
  assert.equal((await (await nextPart(first)).json()).complete, false);
  changeUploader(dir, id);
  assert.deepEqual(readIncoming(dir)[0], { ...afterLegacy, signedAuthorized: false });
  changeUploader(dir, id, keyFile + ".pub");
  assert.equal((await nextPart(second)).status, 409);
  assert.deepEqual(readIncoming(dir)[0], afterLegacy);
});

test("sender rejects invalid origins before opening a key or contacting a receiver", async (t) => {
  const dir = tempDir(t);
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid origin contacted the network"));
  for (const origin of [
    "http://receiver.example.test",
    "ftp://127.0.0.1",
    "https://example.test/path",
    "https://example.test/?query",
    "https://example.test/#fragment",
    "https://synthetic:fixture@example.test",
  ]) {
    await assert.rejects(pushSnapshot(origin, path.join(dir, "missing.pem"), passphrase), /Use an HTTPS receiver origin/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("sender refuses a readable or symlinked private key before contacting a receiver", { skip: posixSkip }, async (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, "fixture.aiusage-signing.pem");
  const alias = path.join(dir, "alias.aiusage-signing.pem");
  const origin = "http://127.0.0.1";
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid key contacted the network"));
  keypair(keyFile, passphrase);
  fs.chmodSync(keyFile, 0o644);
  await assert.rejects(pushSnapshot(origin, keyFile, passphrase), /Use an owner-only signing key file/);
  fs.chmodSync(keyFile, 0o600);
  fs.symlinkSync(keyFile, alias);
  await assert.rejects(pushSnapshot(origin, alias, passphrase), { code: "ELOOP" });
  assert.equal(fetch.mock.callCount(), 0);
});
