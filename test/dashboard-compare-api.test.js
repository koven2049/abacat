"use strict";

const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setPassword } = require("../dashboard/auth.js");
const { createServer } = require("../dashboard/server.js");
const { openLedger, put, revision } = require("../lib/ledger-store.js");

const date = "2026-12-21";
const lastSync = date + "T08:00:00.000Z";
const remoteSync = date + "T08:01:00.000Z";
const modelCosts = { "gpt-5": { costUSD: 0.25, costPartial: true } };

function writeFixtures(dataDir) {
  const ssh = randomUUID();
  const remote = randomUUID();
  const hidden = randomUUID();
  const db = openLedger(true);
  let local;
  try {
    local = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
    const rev = revision(db, "fixture", {}, "fixture");
    const add = db.prepare("INSERT INTO facts(source,key,since_rev,payload) VALUES (?,?,?,?)");
    for (const [index, day] of [7, 8, 20, 21, 21].entries()) {
      const total = index + 1;
      add.run("codex", String(index), rev, JSON.stringify({
        source: "codex", time: new Date(2026, 11, day, 8).getTime(), session: "fixture-session",
        total, input: total, output: 0, write: 0, read: 0, model: "gpt-5", cost: index === 4 ? null : 0.25,
      }));
    }
    put(db, "last_sync", Date.parse(lastSync));
    db.exec(`CREATE TABLE peer_reports (
      peer TEXT PRIMARY KEY, last_sync INTEGER NOT NULL, received_at INTEGER NOT NULL, report TEXT NOT NULL
    )`);
    db.prepare("INSERT INTO peer_reports VALUES (?,?,?,?)")
      .run("dev@ssh", Date.parse(lastSync), Date.parse(remoteSync), JSON.stringify({
        ledger_id: ssh, hostName: "SSH machine", lastSync, revision: 2,
        rows: [{ date, source: "claude", totalTokens: 12, requests: 2, costUSD: 2, costPartial: false }],
      }));
  } finally {
    db.close();
  }
  fs.mkdirSync(path.join(dataDir, "snapshots"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "snapshots", remote + ".json"), JSON.stringify({
    ledger_id: remote, name: "Remote machine", lastSync: remoteSync,
    rows: [{ date: "2026-12-14", source: "qoder", totalTokens: 6, requests: 1,
      costUSD: null, costPartial: true, credits: 32, modelTokens: { "gpt-5": 6 } }],
  }));
  fs.writeFileSync(path.join(dataDir, "snapshots", hidden + ".json"), JSON.stringify({
    ledger_id: hidden, name: "Hidden machine", lastSync: date + "T08:02:00.000Z",
    rows: [{ date, source: "claude", totalTokens: 88 }],
  }));
  fs.writeFileSync(path.join(dataDir, "devices.json"), JSON.stringify({
    [local]: { name: "Local machine" }, [hidden]: { hidden: true },
  }), { mode: 0o600 });
  return { local, ssh, remote };
}

test("comparison reads adjacent days and projects visible local and remote usage", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-dashboard-compare-"));
  const dataDir = path.join(dir, "dashboard");
  const previousLedger = process.env.AIUSAGE_LEDGER_DB;
  const previousUmask = process.umask();
  process.env.AIUSAGE_LEDGER_DB = path.join(dir, "ledger.sqlite3");
  t.mock.method(os, "homedir", () => dir);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 21, 12) });
  let server;
  t.after(async () => {
    try {
      if (server?.listening) {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    } finally {
      if (previousLedger === undefined) delete process.env.AIUSAGE_LEDGER_DB;
      else process.env.AIUSAGE_LEDGER_DB = previousLedger;
      process.umask(previousUmask);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const { local, ssh, remote } = writeFixtures(dataDir);
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  server = createServer({ dataDir, allowAnonymous: true, enableExternalApi: true, autoRefreshSeconds: 20 });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const endpoint = origin + "/api/v1/usage";
  const comparison = endpoint + "?format=compare";
  async function post(route, body, headers = {}) {
    return fetch(origin + "/api/v1/" + route, { method: "POST", body: JSON.stringify(body),
      headers: { Origin: origin, "Content-Type": "application/json", ...headers } });
  }
  async function signIn(route, body) {
    const res = await post(route, body);
    assert.equal(res.status, 200);
    return { Cookie: res.headers.getSetCookie()[0].split(";")[0] };
  }
  async function read(url, headers) {
    const res = await fetch(url, { headers });
    assert.equal(res.status, 200);
    return res.json();
  }

  assert.equal((await fetch(comparison)).status, 401);
  const admin = await signIn("login", { password });
  const guest = await signIn("login/anonymous", {});
  const guestHtml = await (await fetch(origin + "/", { headers: guest })).text();
  assert.match(guestHtml, /href="#compare"/);
  const [, assetPrefix] = /data-asset-prefix="(\/assets\/[a-f0-9]{16})"/.exec(guestHtml);
  for (const asset of ["desktop-compare.mjs", "compare-math.mjs", "compare-charts.mjs", "desktop-dates.mjs", "compare.css"]) {
    const resource = await fetch(`${origin}${assetPrefix}/${asset}`, { method: "HEAD" });
    assert.equal(resource.status, 200, asset);
    assert.equal(resource.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.match(resource.headers.get("content-type"), asset.endsWith(".css") ? /^text\/css/ : /^text\/javascript/);
  }
  const response = await fetch(comparison, { headers: admin });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json();
  assert.deepEqual(result, {
    from: "2026-12-15", to: date, today: date,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, autoRefreshSeconds: 20, lastSync: remoteSync,
    sources: [
      { id: local, name: "Local machine", lastSync, daily: [
        { date: "2026-12-08", tools: [{ id: "codex", name: "Codex", totalTokens: 2, requests: 1,
          costUSD: 0.25, costPartial: false, modelTokens: { "gpt-5": 2 },
          modelCosts: { "gpt-5": { costUSD: 0.25, costPartial: false } } }] },
        { date: "2026-12-20", tools: [{ id: "codex", name: "Codex", totalTokens: 3, requests: 1,
          costUSD: 0.25, costPartial: false, modelTokens: { "gpt-5": 3 },
          modelCosts: { "gpt-5": { costUSD: 0.25, costPartial: false } } }] },
        { date, tools: [{ id: "codex", name: "Codex", totalTokens: 9, requests: 2,
          costUSD: 0.25, costPartial: true, modelTokens: { "gpt-5": 9 }, modelCosts }] },
      ] },
      { id: ssh, name: "SSH machine", lastSync, daily: [{ date,
        tools: [{ id: "claude", name: "Claude Code", totalTokens: 12, requests: 2,
          costUSD: 2, costPartial: false, modelTokens: {} }] }] },
      { id: remote, name: "Remote machine", lastSync: remoteSync, daily: [{ date: "2026-12-14",
        tools: [{ id: "qoder", name: "Qoder", totalTokens: 6, requests: 1,
          costUSD: null, costPartial: true, modelTokens: { "gpt-5": 6 } }] }] },
    ],
  });
  assert.deepEqual(await read(comparison + "&preset=7d", guest), result);
  const mobile = await read(endpoint + "?format=mobile", admin);
  assert.deepEqual(mobile.sources[0].daily.at(-1).tools[0].modelCosts, modelCosts);

  for (const [selection, dates] of [
    ["preset=today", ["2026-12-20", date]],
    ["from=2026-12-09&to=" + date, ["2026-12-07", "2026-12-08", "2026-12-20", date]],
    ["from=2026-12-08&to=" + date, ["2026-12-08", "2026-12-20", date]],
  ]) {
    const selected = await read(comparison + "&" + selection, admin);
    assert.deepEqual(selected.sources[0].daily.map(({ date }) => date), dates);
  }
  for (const query of ["date=" + date, "preset=invalid", "preset=7d&preset=30d", "from=" + date,
    "preset=7d&from=" + date + "&to=" + date, "from=2026-12-22&to=2026-12-22", "from=2026-09-01&to=" + date]) {
    assert.equal((await fetch(comparison + "&" + query, { headers: admin })).status, 400, query);
  }

  const issued = await post("tokens", { name: "Comparison test", scopes: ["usage:read"] }, admin);
  assert.equal(issued.status, 201);
  const bearer = { Authorization: "Bearer " + (await issued.json()).token };
  assert.equal((await fetch(comparison, { headers: bearer })).status, 401);
  const external = origin + "/api/v1/ext/usage?preset=7d";
  assert.deepEqual(await read(external + "&format=compare", bearer), await read(external, bearer));
});
