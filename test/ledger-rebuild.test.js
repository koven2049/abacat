"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { providers } = require("../providers");

test("scoped rebuilds, deferred evidence and explicit catalogs survive sync", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-rebuild-"));
  let db;
  t.after(() => {
    db?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cachedFile = path.join(root, "cached.json");
  const anotherHome = path.join(root, "another-home");
  const scopedFile = path.join(root, "scoped.json");
  const globalFile = path.join(root, "global.json");
  const envKeys = {
    AIUSAGE_LEDGER_DB: path.join(root, "ledger.db"),
    AIUSAGE_ANTIGRAVITY_DIR: path.join(root, "no-conversations"),
    AIUSAGE_PRICING_CACHE: cachedFile,
  };
  for (const [key, value] of Object.entries(envKeys)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous == null) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const rate = (value) => ({ input_cost_per_token: value });
  fs.writeFileSync(cachedFile, JSON.stringify({ fixture: rate(1), other: rate(2) }));
  fs.writeFileSync(scopedFile, JSON.stringify({ fixture: rate(3), other: rate(4) }));
  fs.writeFileSync(globalFile, JSON.stringify({ fixture: rate(5) }));

  const row = (position, { source = "claude", model = "fixture", day = 17 } = {}) => ({
    source,
    model,
    origin: source,
    position,
    time: new Date(2026, 10, day, 12).getTime(),
    session: "session",
    eventId: String(position),
    kind: "request",
    usage: { input: 10 },
  });
  const observations = [
    row(1),
    row(2, { day: 16 }),
    row(3, { model: "other" }),
    row(4, { source: "pi" }),
  ];
  for (const provider of providers) {
    if (provider.signature && provider.id !== "pi") {
      t.mock.method(provider, "discover", function* () {});
      continue;
    }
    t.mock.method(provider, "discover", function* () {
      yield { file: provider.id, origin: provider.id };
    });
    if (provider.signature) t.mock.method(provider, "signature", () => String(observations.length));
    t.mock.method(provider, "read", async function* () {
      yield* observations.filter((row) => row.source === provider.id);
    });
  }
  const config = require("../lib/source-config.js");
  t.mock.method(config, "configuredProviders", () => providers.map((provider) => ({ ...provider, format: provider.id })));
  t.mock.method(require("../lib/skills-ledger"), "syncSkills", async () => {});
  const {
    openLedger,
    get,
    latest,
    reprice,
    restoreFacts,
    sync,
    savedPrices,
  } = require("../lib/ledger-store.js");
  db = openLedger(true);
  const initial = await sync(db);
  function entries() {
    return db
      .prepare(
        "SELECT payload FROM facts WHERE until_rev IS NULL ORDER BY json_extract(payload,'$.selectedEvidenceId')",
      )
      .all()
      .map(({ payload }) => JSON.parse(payload));
  }
  const scope = { source: "claude", model: "FIXTURE", since: "20261117", prices: scopedFile };
  const preview = reprice(db, scope);
  assert.equal(preview.changed, 1);
  assert.equal(preview.knownUsdDelta, 20);
  assert.equal(preview.activatesGlobally, false);
  assert.equal(latest(db).id, initial.revision);
  assert.deepEqual(
    entries().map((f) => f.cost),
    [10, 10, 20, 10],
  );
  const rebuilt = reprice(db, { ...scope, apply: true });
  assert.equal(latest(db).id, rebuilt.revision);
  assert.equal(savedPrices(db).fixture.input_cost_per_token, 1);
  assert.deepEqual(
    entries().map((f) => f.cost),
    [30, 10, 20, 10],
  );
  const restorePreview = restoreFacts(db, initial.revision, {});
  assert.equal(restorePreview.knownUsdDelta, -20);
  assert.equal(latest(db).id, rebuilt.revision);

  observations.push(row(5));
  await sync(db);
  assert.deepEqual(
    entries().map((f) => f.cost),
    [30, 10, 20, 10, 10],
  );
  assert.throws(() => restoreFacts(db, initial.revision, { apply: true }), /no later revisions/);

  const successfulSync = get(db, "last_sync");
  const head = latest(db);
  db.prepare("UPDATE revisions SET rule=? WHERE id=?").run("prior-rule", head.id);
  const clock = t.mock.method(Date, "now", () => Number(successfulSync) + 60_000);
  observations.push(row(6, { source: "pi" }));
  const deferred = await sync(db);
  assert.equal(deferred.rulesPending, true);
  assert.deepEqual(deferred.pendingSources, ["pi"]);
  assert.equal(get(db, "rules_pending"), "1");
  assert.equal(get(db, "last_sync"), successfulSync);
  assert.equal(Number(get(db, "last_collection_attempt")), clock());
  assert.equal(entries().length, 5);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evidence").get().n, 6);

  const global = reprice(db, { prices: globalFile, apply: true });
  assert.equal(global.activatesGlobally, true);
  assert.equal(global.added, 1);
  assert.deepEqual(
    entries().map((f) => f.cost),
    [50, 50, null, 50, 50, 50],
  );
  await sync(db);
  assert.equal(get(db, "rules_pending"), "0");
  assert.equal(Number(get(db, "last_sync")), clock());
  assert.equal(latest(db).id, global.revision);
  assert.deepEqual(savedPrices(db), { fixture: rate(5) });
  restoreFacts(db, deferred.revision, { apply: true });
  assert.deepEqual(
    entries().map((f) => f.cost),
    [30, 10, 20, 10, 10],
  );
  assert.deepEqual((await sync(db)).pendingSources, ["pi"]);

  const userHomeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const home = process.env[userHomeKey];
  process.env[userHomeKey] = anotherHome;
  try {
    await assert.rejects(sync(db), /different collection account/);
    assert.equal(reprice(db, {}).added, 1);
  } finally {
    if (home == null) delete process.env[userHomeKey];
    else process.env[userHomeKey] = home;
  }
});
