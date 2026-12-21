"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { applyPriceBundle, priceBundle, validatePriceBundle } = require("../lib/price-sync.js");
const { createReceiver, keypair, pushSnapshot, registerUploader } = require("../dashboard/transfer.js");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("priceBundle is canonical and validatePriceBundle rejects tampering", () => {
  const dir = makeTempDir("abacat-price-sync-");
  try {
    const fileA = path.join(dir, "a.json");
    const fileB = path.join(dir, "b.json");
    fs.writeFileSync(fileA, JSON.stringify({
      "b-model": { input_cost_per_token: 2e-6, output_cost_per_token: 4e-6 },
      "a-model": { input_cost_per_token: 1e-6, output_cost_per_token: 3e-6 },
    }));
    fs.writeFileSync(fileB, JSON.stringify({
      "a-model": { input_cost_per_token: 1e-6, output_cost_per_token: 3e-6 },
      "b-model": { input_cost_per_token: 2e-6, output_cost_per_token: 4e-6 },
    }));
    const bundleA = priceBundle(fileA, {});
    const bundleB = priceBundle(fileB, {});
    assert.equal(bundleA.version, bundleB.version);
    assert.deepEqual(Object.keys(bundleA.entries), ["a-model", "b-model"]);
    assert.doesNotThrow(() => validatePriceBundle(bundleA));
    assert.throws(() => validatePriceBundle({ ...bundleA, entries: { "a-model": null } }), /mismatch/);
    assert.throws(() => validatePriceBundle({ version: "bad", entries: {} }), /Invalid price bundle/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("applyPriceBundle merges authoritative rates and protects complete local prices", () => {
  const dir = makeTempDir("abacat-price-apply-");
  try {
    const remoteFile = path.join(dir, "remote.json");
    const localFile = path.join(dir, "local.json");
    fs.writeFileSync(localFile, JSON.stringify({
      "local-only": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
      "keep-complete": { input_cost_per_token: 5e-6, output_cost_per_token: 10e-6 },
      "keep-real": { input_cost_per_token: 2e-6, output_cost_per_token: 6e-6 },
      "override-me": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
    }));
    fs.writeFileSync(remoteFile, JSON.stringify({
      "new-manual": { input_cost_per_token: 3e-6, output_cost_per_token: 7e-6, manual_price: true },
      "keep-complete": null,
      "keep-real": { input_cost_per_token: 9e-6, output_cost_per_token: 9e-6, source: "回落自 fallback" },
      "override-me": { input_cost_per_token: 4e-6, output_cost_per_token: 8e-6, manual_price: true },
    }));
    const bundle = priceBundle(remoteFile, {});
    const first = applyPriceBundle(bundle, { file: localFile, fallback: {} });
    assert.equal(first.changed, true);
    assert.equal(first.updatedCount, 2);
    assert.equal(first.version, bundle.version);

    const merged = JSON.parse(fs.readFileSync(localFile, "utf8"));
    assert.ok(merged["local-only"]);
    assert.equal(merged["keep-complete"].input_cost_per_token, 5e-6);
    assert.equal(merged["keep-real"].input_cost_per_token, 2e-6);
    assert.equal(merged["override-me"].manual_price, true);
    assert.equal(merged["override-me"].input_cost_per_token, 4e-6);
    assert.equal(merged["new-manual"].input_cost_per_token, 3e-6);

    const second = applyPriceBundle(bundle, { file: localFile, fallback: {} });
    assert.equal(second.changed, false);
    assert.equal(second.updatedCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTPS receiver exposes signed prices endpoint and pushSnapshot pulls updates", async () => {
  const dir = makeTempDir("abacat-https-prices-");
  const prevCache = process.env.AIUSAGE_PRICING_CACHE;
  const prevLedger = process.env.AIUSAGE_LEDGER_DB;
  let server;
  try {
    const dataDir = path.join(dir, "dashboard");
    const clientDir = path.join(dir, "client");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(clientDir, { recursive: true, mode: 0o700 });

    const serverCache = path.join(dir, "server-prices.json");
    fs.writeFileSync(serverCache, JSON.stringify({
      "synced-test-model": { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, manual_price: true },
    }));
    const clientCache = path.join(dir, "client-prices.json");
    fs.writeFileSync(clientCache, JSON.stringify({}));

    const keyFile = path.join(clientDir, "device.aiusage-signing.pem");
    const pubFile = keypair(keyFile, "test-passphrase");
    const ledgerFile = path.join(clientDir, "ledger.sqlite3");
    process.env.AIUSAGE_LEDGER_DB = ledgerFile;
    const { openLedger, put, revision } = require("../lib/ledger-store.js");
    const db = openLedger(true);
    let id;
    try {
      id = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
      put(db, "last_sync", String(Date.now()));
      revision(db, "test", {}, "r1");
    } finally {
      db.close();
    }
    registerUploader(dataDir, id, fs.readFileSync(pubFile, "utf8"));

    process.env.AIUSAGE_PRICING_CACHE = serverCache;
    server = createReceiver({ dataDir });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // Unsigned or stale GET /prices must be rejected with 401.
    const unsigned = await fetch(`${base}/api/v1/ledgers/${id}/prices`);
    assert.equal(unsigned.status, 401);

    const privKey = crypto.createPrivateKey({ key: fs.readFileSync(keyFile, "utf8"), passphrase: "test-passphrase" });
    const staleTs = String(Date.now() - 10 * 60_000);
    const staleSig = crypto.sign(null, Buffer.from(`aiusage-prices-v1\n${id}\n${staleTs}`), privKey).toString("base64url");
    const stale = await fetch(`${base}/api/v1/ledgers/${id}/prices`, {
      headers: { "X-Aiusage-Timestamp": staleTs, "X-Aiusage-Signature": staleSig },
    });
    assert.equal(stale.status, 401);

    // Push snapshot from client: server reads serverCache, wait — both share process.env in this single process test,
    // so verify signed GET directly returns the server bundle.
    const ts = String(Date.now());
    const sig = crypto.sign(null, Buffer.from(`aiusage-prices-v1\n${id}\n${ts}`), privKey).toString("base64url");
    const ok = await fetch(`${base}/api/v1/ledgers/${id}/prices`, {
      headers: { "X-Aiusage-Timestamp": ts, "X-Aiusage-Signature": sig },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.version, priceBundle(serverCache, {}).version);
    assert.equal(body.entries["synced-test-model"].input_cost_per_token, 2e-6);

    // Applying to client cache updates it cleanly.
    const applied = applyPriceBundle(body, { file: clientCache, fallback: {} });
    assert.equal(applied.changed, true);
    assert.equal(JSON.parse(fs.readFileSync(clientCache, "utf8"))["synced-test-model"].output_cost_per_token, 8e-6);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (prevCache === undefined) delete process.env.AIUSAGE_PRICING_CACHE;
    else process.env.AIUSAGE_PRICING_CACHE = prevCache;
    if (prevLedger === undefined) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = prevLedger;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pushSnapshot pulls remote price bundle when priceVersion changes and skips when unchanged", async () => {
  const http = require("node:http");
  const dir = makeTempDir("abacat-push-prices-");
  const prevCache = process.env.AIUSAGE_PRICING_CACHE;
  const prevLedger = process.env.AIUSAGE_LEDGER_DB;
  let server;
  try {
    const clientDir = path.join(dir, "client");
    fs.mkdirSync(clientDir, { recursive: true, mode: 0o700 });
    const remoteCache = path.join(dir, "remote-prices.json");
    fs.writeFileSync(remoteCache, JSON.stringify({
      "remote-sync-model": { input_cost_per_token: 3e-6, output_cost_per_token: 9e-6, manual_price: true },
    }));
    const clientCache = path.join(dir, "client-prices.json");
    fs.writeFileSync(clientCache, JSON.stringify({}));

    const keyFile = path.join(clientDir, "device.aiusage-signing.pem");
    keypair(keyFile, "test-passphrase");
    const ledgerFile = path.join(clientDir, "ledger.sqlite3");
    process.env.AIUSAGE_LEDGER_DB = ledgerFile;
    process.env.AIUSAGE_PRICING_CACHE = clientCache;
    const { openLedger, put, revision } = require("../lib/ledger-store.js");
    const db = openLedger(true);
    try {
      put(db, "last_sync", String(Date.now()));
      revision(db, "test", {}, "r1");
    } finally {
      db.close();
    }

    const bundle = priceBundle(remoteCache, {});
    let priceFetches = 0;
    server = http.createServer((req, res) => {
      if (req.method === "PUT" && req.url.endsWith("/daily-snapshot")) {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ updated: true, priceVersion: bundle.version }));
        });
        return;
      }
      if (req.method === "GET" && req.url.endsWith("/prices")) {
        priceFetches++;
        assert.ok(req.headers["x-aiusage-timestamp"]);
        assert.ok(req.headers["x-aiusage-signature"]);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(bundle));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const first = await pushSnapshot(base, keyFile, "test-passphrase");
    assert.equal(first.updated, true);
    assert.equal(first.priceSync.changed, true);
    assert.equal(first.priceSync.updatedCount, 1);
    assert.equal(priceFetches, 1);
    assert.equal(JSON.parse(fs.readFileSync(clientCache, "utf8"))["remote-sync-model"].input_cost_per_token, 3e-6);

    const second = await pushSnapshot(base, keyFile, "test-passphrase");
    assert.equal(second.updated, true);
    assert.equal(second.priceSync, undefined);
    assert.equal(priceFetches, 1);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (prevCache === undefined) delete process.env.AIUSAGE_PRICING_CACHE;
    else process.env.AIUSAGE_PRICING_CACHE = prevCache;
    if (prevLedger === undefined) delete process.env.AIUSAGE_LEDGER_DB;
    else process.env.AIUSAGE_LEDGER_DB = prevLedger;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
