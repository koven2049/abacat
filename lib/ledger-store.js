"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { isFallback, isOpenAiModel, loadPricingCache, usableOpenAi } = require("./pricing.js");
const { antigravityModel, pricingTable, resolvePriceKey } = require("./ledger-calc.js");
const { getProvider, readProvider, sources } = require("../providers");
const { configuredProviders, formatOf } = require("./source-config.js");
const { logIssue } = require("../providers/provider.js");
const { moduleFingerprint } = require("./ledger-fingerprint.js");
const { iterateRows } = require("./sqlite-rows.js");
const { platformCollectors } = require("./agent-platforms.js");

const dbPath = () =>
  process.env.AIUSAGE_LEDGER_DB || path.join(os.homedir(), ".ai", "aiusage", "ledger.sqlite3");
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const databaseVersion = 2;

// A database is bound to one local tenant and installation. Every fact and
// revision can therefore be exported with the same two stable UUIDs.
function openLedger(writable = false) {
  const file = dbPath();
  if (writable) {
    process.umask(0o077);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file, { readOnly: !writable });
  db.exec("PRAGMA busy_timeout=30000; PRAGMA foreign_keys=ON");
  if (writable && db.prepare("PRAGMA user_version").get().user_version < databaseVersion) {
    db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
    try {
      const { user_version: version } = db.prepare("PRAGMA user_version").get();
      if (version < 1) initializeLedger(db);
      if (version < databaseVersion) {
        db.exec(`CREATE INDEX IF NOT EXISTS facts_current_time
          ON facts(json_extract(payload,'$.time')) WHERE until_rev IS NULL;
          PRAGMA user_version=${databaseVersion}`);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      db.close();
      throw err;
    }
  }
  db.function("aiusage_fact_key", { deterministic: true }, (payload) => {
    const row = JSON.parse(payload);
    return getProvider(formatOf(row.source)).dedupe(row);
  });
  const identity = db.prepare("SELECT * FROM identity").get();
  if (identity?.schema_version !== 1) throw Error("Unsupported ledger schema");
  return db;
}

function initializeLedger(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), tenant_id TEXT NOT NULL,
      ledger_id TEXT NOT NULL, schema_version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS catalog (id TEXT PRIMARY KEY, prices TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS revisions (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, reason TEXT NOT NULL,
      rule TEXT NOT NULL, price_id TEXT NOT NULL REFERENCES catalog(id));
    CREATE TABLE IF NOT EXISTS evidence (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, locator TEXT NOT NULL,
      digest TEXT NOT NULL, payload TEXT NOT NULL, first_rev INTEGER NOT NULL,
      UNIQUE(source,locator,digest));
    CREATE TABLE IF NOT EXISTS active_evidence (
      source TEXT NOT NULL, locator TEXT NOT NULL, id INTEGER NOT NULL REFERENCES evidence(id),
      PRIMARY KEY(source,locator));
    CREATE TABLE IF NOT EXISTS files (origin TEXT PRIMARY KEY, signature TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS facts (
      source TEXT NOT NULL, key TEXT NOT NULL, since_rev INTEGER NOT NULL REFERENCES revisions(id),
      until_rev INTEGER REFERENCES revisions(id), payload TEXT NOT NULL,
      PRIMARY KEY(source,key,since_rev));
    CREATE UNIQUE INDEX IF NOT EXISTS facts_current ON facts(source,key) WHERE until_rev IS NULL;
    CREATE TABLE IF NOT EXISTS adjustments (
      id INTEGER PRIMARY KEY REFERENCES revisions(id), source TEXT NOT NULL,
      fact_key TEXT, payload TEXT NOT NULL, reason TEXT NOT NULL,
      undone INTEGER REFERENCES revisions(id));
    CREATE VIEW IF NOT EXISTS tenant_entries AS
      SELECT identity.tenant_id,identity.ledger_id,facts.* FROM identity CROSS JOIN facts;
    CREATE VIEW IF NOT EXISTS tenant_evidence AS
      SELECT identity.tenant_id,identity.ledger_id,evidence.* FROM identity CROSS JOIN evidence;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pending_sources (source TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS file_cursors (origin TEXT PRIMARY KEY, cursor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS collector_sources (
      id TEXT PRIMARY KEY, last_collected INTEGER, status TEXT NOT NULL, issues TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS scoped_facts (
      source TEXT NOT NULL, key TEXT NOT NULL, basis TEXT,
      PRIMARY KEY(source,key));
    CREATE TABLE IF NOT EXISTS rebuilds (
      id INTEGER PRIMARY KEY REFERENCES revisions(id), previous_id INTEGER REFERENCES revisions(id),
      scope TEXT NOT NULL, rule TEXT NOT NULL, price_id TEXT NOT NULL REFERENCES catalog(id),
      prior_overrides TEXT NOT NULL, prior_pending TEXT NOT NULL,
      prior_catalog_locked TEXT NOT NULL);
  `);
  if (
    !db
      .prepare("PRAGMA table_info(rebuilds)")
      .all()
      .some((c) => c.name === "prior_catalog_locked")
  )
    db.exec("ALTER TABLE rebuilds ADD COLUMN prior_catalog_locked TEXT NOT NULL DEFAULT '0'");
  db.prepare("INSERT OR IGNORE INTO identity VALUES(1,?,?,1)").run(
    crypto.randomUUID(),
    crypto.randomUUID(),
  );
  require("./skills-ledger.js").initSkillsSchema(db);
}

const get = (db, k) => db.prepare("SELECT value FROM settings WHERE key=?").get(k)?.value;
const put = (db, k, v) =>
  db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)").run(k, String(v));
const latest = (db) => db.prepare("SELECT * FROM revisions ORDER BY id DESC LIMIT 1").get();
function ruleId(db) {
  const id = moduleFingerprint(db, "ledger-rules", [
    "./ledger-calc.js", "./pricing.js", "../providers/provider.js", "../providers/index.js",
    ...sources.map((id) => "../providers/" + id + ".js"),
  ]);
  // v1.1.6 only excludes Git metadata during discovery. Keep v1.1.5's billing
  // rule ID for this exact module set so an upgrade never pauses uploads.
  return id === "3f00265697ce3f36d93c5475b55a117e3eecb85f412ca0f00d73c32ca8972f3d"
    ? "f6842b90ce497e880ca6a1990eb566ae61c1d44e22f62ad7acede6c95cf3b9da" : id;
}
const cachedPrices = loadPricingCache;

function mergeCachedPrices(active, cache = cachedPrices()) {
  const merged = { ...active };
  const keys = new Map(Object.keys(active).map((name) => [name.toLowerCase(), name]));
  for (const [name, price] of Object.entries(cache)) {
    if (!price || (isOpenAiModel(name) && !usableOpenAi(price))) continue;
    const key = keys.get(name.toLowerCase()) ?? name;
    Object.defineProperty(merged, key, { value: price, enumerable: true, configurable: true, writable: true });
    keys.set(name.toLowerCase(), key);
  }
  return merged;
}

function sourcesReferencingPrices(db, keys) {
  const selected = new Set();
  if (!keys.size) return selected;
  const models = db.prepare(`SELECT DISTINCT source, json_extract(payload,'$.model') AS model,
    json_extract(payload,'$.provider') AS provider FROM facts WHERE until_rev IS NULL`);
  for (const row of iterateRows(models)) {
    const format = formatOf(row.source);
    if (!row.model || selected.has(row.source) || !getProvider(format)?.capabilities.catalogPrices) continue;
    const model = String(row.model).toLowerCase();
    const candidates = [model];
    if ((format === "codex" || format === "opencode") && row.provider)
      candidates.push(String(row.provider).toLowerCase() + "/" + model);
    if (isOpenAiModel(model)) candidates.push(model.startsWith("openai/") ? model.slice(7) : "openai/" + model);
    if (format === "antigravity") {
      const normalized = antigravityModel(model);
      candidates.push(normalized, "antigravity/" + normalized, "gemini/" + normalized);
    }
    if (candidates.some((key) => keys.has(key))) selected.add(row.source);
  }
  return selected;
}

function saveCatalog(db, prices) {
  const json = JSON.stringify(prices);
  const catalog = hash(json);
  db.prepare("INSERT OR IGNORE INTO catalog VALUES(?,?)").run(catalog, json);
  return catalog;
}
function revision(db, reason, prices, rule) {
  return Number(
    db
      .prepare("INSERT INTO revisions(at,reason,rule,price_id) VALUES(?,?,?,?)")
      .run(Date.now(), reason, rule, saveCatalog(db, prices)).lastInsertRowid,
  );
}
function savedPrices(db) {
  const row = db
    .prepare(
      "SELECT prices FROM revisions JOIN catalog ON catalog.id=revisions.price_id ORDER BY revisions.id DESC LIMIT 1",
    )
    .get();
  return row ? JSON.parse(row.prices) : {};
}
function evidenceWriter(db, rev) {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO evidence(source,locator,digest,payload,first_rev) VALUES(?,?,?,?,?)",
  );
  const activate = db.prepare(`INSERT INTO active_evidence
    SELECT source,locator,id FROM evidence WHERE source=? AND locator=? AND digest=?
    ON CONFLICT(source,locator) DO UPDATE SET id=excluded.id WHERE active_evidence.id!=excluded.id`);
  const removeZcodeAliases = db.prepare(`DELETE FROM active_evidence WHERE source=?
    AND locator>=? AND locator<? AND locator<>?`);
  return (row) => {
    const format = formatOf(row.source);
    if (
      !format ||
      !row.origin ||
      row.position == null ||
      !Number.isFinite(row.time)
    )
      throw Error("Invalid source observation: " + row.source);
    const json = JSON.stringify(row);
    const digest = hash(json);
    const locator = JSON.stringify(format === "opencode" ? [row.origin, row.position] : [
      row.origin,
      row.position,
      ["codex", "kimi"].includes(format) ? row.time : row.eventId || row.time,
      row.session,
    ]);
    if (format === "zcode") {
      const prefix = JSON.stringify([row.origin, row.position]).slice(0, -1);
      removeZcodeAliases.run(row.source, prefix + ",", prefix + "-", locator);
    }
    insert.run(row.source, locator, digest, json, rev);
    return activate.run(row.source, locator, digest).changes;
  };
}

function currentFacts(db, source) {
  return new Map(
    db
      .prepare("SELECT key,payload FROM facts WHERE source=? AND until_rev IS NULL")
      .all(source)
      .map((row) => [row.key, row.payload]),
  );
}

function recordedModels(db, source, except = false) {
  return db.prepare(
    `SELECT DISTINCT json_extract(payload, '$.model') AS model FROM facts
     WHERE ${except ? "NOT" : ""} (source = ? OR source GLOB ?)`,
  ).all(source, "custom-" + source + "-*").map((row) => row.model);
}

// Antigravity records the response model. Qualifying its exact Google API
// price is safe, while a guessed price for a different model is not.
function antigravityCatalog(prices) {
  const catalog = Object.create(null);
  for (const [name, price] of Object.entries(prices)) {
    if (!price || isFallback(price)) continue;
    catalog[name.toLowerCase()] = price;
  }
  for (const name of Object.keys(catalog)) {
    if (name.startsWith("gemini/")) catalog[name.slice(7)] ??= catalog[name];
  }
  return catalog;
}

// Each call handles one agent. Its parser defines accounting semantics while
// the original ID owns every persisted observation, fact and correction.
function* calculateSource(source, rows, prices, options) {
  const { calculate } = require("./ledger-calc.js");
  const format = formatOf(source);
  function* observations() {
    for (const row of rows) yield { ...row, source: format };
  }
  const catalog = format === "antigravity" ? antigravityCatalog(prices) : prices;
  for (const fact of calculate(format === source ? rows : observations(), catalog, options)) {
    if (format !== source) {
      const key = JSON.parse(fact.key);
      key[0] = source;
      fact.key = JSON.stringify(key);
      fact.source = source;
    }
    yield fact;
  }
}

function* calculatedFacts(db, source, prices) {
  const grouped = !getProvider(formatOf(source)).capabilities.ordered;
  // Some identities survive a copy to another session. Group by the stable
  // identity rather than session to bound memory without counting copies twice.
  const order = grouped ? "aiusage_fact_key(e.payload), e.id" : "e.id";
  const query = db.prepare(`SELECT e.id,e.payload FROM active_evidence a JOIN evidence e ON a.id=e.id
    WHERE a.source=? ORDER BY ${order}`);
  const rows = iterateRows(query, source);
  function* observations() {
    for (const row of rows) yield { ...JSON.parse(row.payload), _id: row.id };
  }
  for (const fact of calculateSource(source, observations(), prices, { grouped })) {
    if (
      typeof fact.key !== "string" ||
      !Number.isFinite(fact.total) ||
      fact.total < 0 ||
      (fact.cost !== null && !Number.isFinite(fact.cost))
    )
      throw Error("Invalid calculated fact for " + source);
    yield fact;
  }
}

// Ignore catalog changes when deciding if new evidence supersedes a scoped fact.
// All derived fields count, including deltas that depend on other observations.
function evidenceBasis(payload) {
  if (!payload) return null;
  const fact = JSON.parse(payload);
  delete fact.cost;
  delete fact.priceKey;
  delete fact.estimatedModel;
  delete fact.provider; // The selected evidence ID already identifies the provider.
  return hash(JSON.stringify(fact));
}

function factWriter(db, rev) {
  const close = db.prepare(
    "UPDATE facts SET until_rev=? WHERE source=? AND key=? AND until_rev IS NULL",
  );
  const insert = db.prepare("INSERT INTO facts VALUES(?,?,?,NULL,?)");
  const adjustments = new Set(
    db
      .prepare(
        "SELECT source,fact_key FROM adjustments WHERE undone IS NULL AND fact_key IS NOT NULL",
      )
      .all()
      .map((row) => JSON.stringify([row.source, row.fact_key])),
  );
  const diff = {
    changed: 0,
    added: 0,
    removed: 0,
    tokensDelta: 0,
    knownUsdDelta: 0,
    creditsDelta: {},
    conflicts: [],
    examples: [],
  };
  function change(source, key, before, after) {
    if (before === after) return;
    if (before) close.run(rev, source, key);
    if (after) insert.run(source, key, rev, after);
    before = before && JSON.parse(before);
    after = after && JSON.parse(after);
    diff[!before ? "added" : !after ? "removed" : "changed"]++;
    diff.tokensDelta += (after?.total || 0) - (before?.total || 0);
    diff.knownUsdDelta += (after?.cost || 0) - (before?.cost || 0);
    const credits = (after?.credits || 0) - (before?.credits || 0);
    if (credits) diff.creditsDelta[source] = (diff.creditsDelta[source] || 0) + credits;
    if (adjustments.has(JSON.stringify([source, key]))) diff.conflicts.push({ source, key });
    if (diff.examples.length < 3)
      diff.examples.push({ source, key, before: before?.total, after: after?.total });
  }
  return { diff, change };
}

function recalculate(
  db,
  rev,
  prices,
  selected,
  { scope, keepOverrides = false, rulesChanged = false } = {},
) {
  const { diff, change } = factWriter(db, rev);
  const readOverrides = db.prepare("SELECT key,basis FROM scoped_facts WHERE source=?");
  const saveOverride = db.prepare("INSERT OR REPLACE INTO scoped_facts VALUES(?,?,?)");
  const deleteOverride = db.prepare("DELETE FROM scoped_facts WHERE source=? AND key=?");
  for (const source of selected) {
    const existing = currentFacts(db, source);
    const overrides = keepOverrides
      ? new Map(readOverrides.all(source).map((row) => [row.key, row.basis]))
      : null;
    const apply = (key, before, after) => {
      if (scope && !scope(before ?? after)) return;
      if (overrides?.has(key)) {
        const basis = overrides.get(key);
        overrides.delete(key);
        if (basis === evidenceBasis(after)) return;
        deleteOverride.run(source, key);
      }
      change(source, key, before, after);
      if (scope && before !== after)
        saveOverride.run(source, key, evidenceBasis(rulesChanged ? before : after));
    };
    for (const fact of calculatedFacts(db, source, prices)) {
      const before = existing.get(fact.key);
      existing.delete(fact.key);
      apply(fact.key, before, JSON.stringify(fact));
    }
    for (const [key, before] of existing) apply(key, before, undefined);
    if (overrides) {
      for (const [key] of overrides) apply(key, undefined, undefined);
    }
  }
  return diff;
}

// Rebuild and restore must also cover agents whose configuration was removed.
function storedSources(db) {
  return db.prepare("SELECT source FROM active_evidence UNION SELECT source FROM facts")
    .all().map((row) => row.source);
}

function rebuildScope(opts) {
  if (opts.source && !formatOf(opts.source)) throw Error("Unknown source");
  const rawDate = opts.since?.replaceAll("-", "");
  let cutoff;
  if (rawDate != null) {
    if (!/^\d{8}$/.test(rawDate)) throw Error("Expected --since YYYYMMDD");
    const year = Number(rawDate.slice(0, 4));
    const month = Number(rawDate.slice(4, 6)) - 1;
    const day = Number(rawDate.slice(6));
    const date = new Date(0);
    date.setFullYear(year, month, day);
    date.setHours(0, 0, 0, 0);
    if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day)
      throw Error("Invalid --since date");
    cutoff = date.getTime();
  }
  const model = opts.model?.toLowerCase();
  const scope = { source: opts.source ?? null, model: opts.model ?? null, since: rawDate ?? null };
  const predicate =
    opts.source || model || cutoff != null
      ? (payload) => {
          if (!payload) return false;
          const fact = JSON.parse(payload);
          return (
            (!model || String(fact.model).toLowerCase() === model) &&
            (cutoff == null || fact.time >= cutoff)
          );
        }
      : null;
  return { scope, predicate };
}

const priceBackfillRetryMs = 24 * 60 * 60 * 1000;

// Models in current facts that carry no cost and that the local price cache
// cannot price either. A renamed or synthetic model name has no rate to fetch.
function unpricedModels(db, prices) {
  const table = pricingTable(prices);
  let googleTable;
  const missing = new Map();
  const rows = db.prepare(
    `SELECT DISTINCT source, json_extract(payload,'$.model') AS model,
        json_extract(payload,'$.provider') AS provider
       FROM facts WHERE until_rev IS NULL AND json_extract(payload,'$.cost') IS NULL`,
  );
  for (const row of iterateRows(rows)) {
    const model = row.model;
    if (typeof model !== "string" || !model || model === "unknown" || model === "<synthetic>")
      continue;
    const format = formatOf(row.source);
    if (!getProvider(format)?.capabilities.catalogPrices) continue;
    const rates = format === "antigravity"
      ? (googleTable ??= pricingTable(antigravityCatalog(prices)))
      : table;
    if (resolvePriceKey(rates, model, format === "antigravity" ? format : row.provider)) continue;
    missing.set(model.toLowerCase(), model);
  }
  return [...missing.values()];
}

function backfillAttempts(db) {
  try {
    const stored = JSON.parse(get(db, "price_backfill") || "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch {
    return {};
  }
}

// Price the models the cache cannot price, then replay the import so the facts
// written above pick the new rates up in this run. A model that stays unpriced
// is retried at most once a day instead of fetching the catalog every 15 minutes.
async function backfillPrices(db, passed) {
  if (passed.rulesPending || get(db, "catalog_locked") === "1") return null;
  const missing = unpricedModels(db, cachedPrices());
  if (!missing.length) return null;
  const attempts = backfillAttempts(db);
  const now = Date.now();
  const due = missing.filter(
    (model) => !(Number(attempts[model.toLowerCase()]) > now - priceBackfillRetryMs),
  );
  if (!due.length) return null;
  const { refreshPrices } = require("./update-price.js");
  const refreshed = await refreshPrices({
    models: due,
    log: () => {},
  });
  const pass = refreshed.changed ? await syncPass(db, "Price backfill") : null;
  if (pass && refreshed.unresolved.length) {
    // A provider-scoped quote can resolve a fact even when the bare model
    // has no quote. Only throttle models that are still missing.
    const missing = new Set(unpricedModels(db, cachedPrices()).map((name) => name.toLowerCase()));
    refreshed.unresolved = refreshed.unresolved.filter((name) => missing.has(name.toLowerCase()));
  }
  if (refreshed.unresolved.length)
    logIssue({ source: "collector", code: "unpriced-models", count: refreshed.unresolved.length });
  if (refreshed.fetched && refreshed.unresolved.length) {
    const next = {};
    for (const [model, at] of Object.entries(attempts))
      if (now - Number(at) < 30 * priceBackfillRetryMs) next[model] = at;
    for (const model of refreshed.unresolved) next[model.toLowerCase()] = now;
    put(db, "price_backfill", JSON.stringify(next));
  }
  return { models: due, unresolved: refreshed.unresolved, revision: pass?.revision ?? null };
}

async function sync(db) {
  const { sessionHistoryInput, syncSessionHistory } = require("./session-history.js");
  const metrics = sessionHistoryInput();
  const result = await syncPass(db, "Source import", metrics);
  for (const [id, collector] of platformCollectors) {
    try {
      collector.sync(db);
    } catch {
      logIssue({ source: "collector", code: id + "-sessions-failed" });
    }
  }
  try {
    await syncSessionHistory(db, metrics);
  } catch {
    logIssue({ source: "collector", code: "session-history-failed" });
  }
  try {
    await require("./task-history.js").syncTaskHistory(db);
  } catch {
    logIssue({ source: "collector", code: "task-history-failed" });
  }
  try {
    await require("./tool-history.js").syncToolHistory(db);
  } catch {
    logIssue({ source: "collector", code: "tool-history-failed" });
  }
  try {
    const backfill = await backfillPrices(db, result);
    if (backfill) result.priceBackfill = backfill;
  } catch {
    logIssue({ source: "collector", code: "price-backfill-failed" });
  }
  return result;
}

async function syncPass(db, reason = "Source import", metrics) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const collector = hash(JSON.stringify([os.hostname(), process.getuid?.(), os.homedir()]));
    const boundCollector = get(db, "collector");
    if (boundCollector && boundCollector !== collector)
      throw Error("Ledger is bound to a different collection account");
    if (!boundCollector) put(db, "collector", collector);
    // The prototype used hashes of cumulative/copy-prefix counters in locators.
    // An in-place correction must supersede the prior observation at that position.
    if (!get(db, "snapshot_locator_v2")) {
      const expression =
        "json_array(json_extract(payload,'$.origin'),json_extract(payload,'$.position'),json_extract(payload,'$.time'),json_extract(payload,'$.session'))";
      db.exec("UPDATE evidence SET locator=" + expression + " WHERE source IN ('kimi','codex')");
      db.exec(
        "UPDATE active_evidence SET locator=(SELECT e.locator FROM evidence e WHERE e.id=active_evidence.id) WHERE source IN ('kimi','codex')",
      );
      put(db, "snapshot_locator_v2", "1");
    }
    const previous = latest(db);
    const prices = savedPrices(db);
    const currentRule = ruleId(db);
    const rulesPending = !!previous && previous.rule !== currentRule;
    const addedPrices = new Set();
    if (!rulesPending && get(db, "catalog_locked") !== "1") {
      const keys = new Map(Object.keys(prices).map((name) => [name.toLowerCase(), name]));
      let antigravityModels;
      for (const [name, price] of Object.entries(cachedPrices())) {
        const existing = keys.get(name.toLowerCase());
        if (!price || (isOpenAiModel(name) && !usableOpenAi(price))) continue;
        if (existing && prices[existing] && (!isOpenAiModel(name) || usableOpenAi(prices[existing]))) {
          if (!isFallback(prices[existing]) || isFallback(price)) continue;
          antigravityModels ??= new Set(recordedModels(db, "antigravity").map((m) => m.toLowerCase()));
          if (!antigravityModels.has(name.toLowerCase())) continue;
        }
        Object.defineProperty(prices, existing ?? name, { value: price, enumerable: true, configurable: true });
        keys.set(name.toLowerCase(), existing ?? name);
        addedPrices.add(name.toLowerCase());
      }
    }
    const rev = revision(db, reason, prices, previous?.rule ?? currentRule);
    const write = evidenceWriter(db, rev);
    const find = db.prepare("SELECT signature, cursor FROM files LEFT JOIN file_cursors USING (origin) WHERE origin=?");
    const save = db.prepare("INSERT OR REPLACE INTO files VALUES(?,?)");
    const saveCursor = db.prepare("INSERT OR REPLACE INTO file_cursors VALUES(?,?)");
    const clearCursor = db.prepare("DELETE FROM file_cursors WHERE origin=?");
    const saveStatus = db.prepare(`INSERT INTO collector_sources VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET last_collected=coalesce(excluded.last_collected,collector_sources.last_collected),
        status=excluded.status, issues=excluded.issues`);
    const counts = {};
    const markPending = db.prepare("INSERT OR IGNORE INTO pending_sources VALUES(?)");
    const shared = ["../providers/provider.js", "../providers/index.js"];
    const seenJson = new Set();
    const sourceIssues = {};
    for (const provider of configuredProviders()) {
      if (provider.disabled) continue;
      const { id, format } = provider;
      const files = [...shared, "../providers/" + format + ".js"];
      if (provider.roots || format === "dsh" || format === "pi") files.push("./ledger-json.js");
      if (provider.roots) files.push("../providers/json-format.js");
      if (format === "qoder") files.push("./qoder-names.js");
      if (format === "antigravity") files.push("./antigravity-usage.js");
      const version = moduleFingerprint(db, "source:" + format, files) + ":";
      // A path can be reassigned to another agent with an identical parser.
      const fileKey = (origin) => id === format ? origin : JSON.stringify([id, origin]);
      let inputs = 0, successful = 0, priorPosition = 0, priorOrigin, priorSignature;
      const issues = {};
      function addIssue(issue) {
        logIssue(issue);
        issues[issue.code] = (issues[issue.code] ?? 0) + issue.count;
      }
      const reader = readProvider(provider, {
        ...(provider.roots ? { seen: seenJson } : {}),
        found: () => { inputs++; },
        issue: addIssue,
        checkpoint(origin, signature) {
          priorOrigin = origin;
          priorSignature = signature;
          priorPosition = 0;
          metrics?.add(provider, origin, signature);
          const prior = find.get(fileKey(origin));
          if (!prior?.signature.startsWith(version)) return {};
          const cursor = prior.cursor ? JSON.parse(prior.cursor) : null;
          priorPosition = cursor?.position ?? 0;
          if (prior.signature === version + signature) {
            successful++;
            if (cursor?.lineTooLarge) addIssue({ source: id, code: "line-too-large", origin, count: cursor.lineTooLarge });
            return { unchanged: true };
          }
          return { cursor };
        },
        completed(origin, signature, cursor) {
          metrics?.add(provider, origin, signature);
          successful++;
          const key = fileKey(origin);
          save.run(key, version + signature);
          if (cursor) saveCursor.run(key, JSON.stringify(cursor));
          else clearCursor.run(key);
        },
      });
      for await (const row of reader) {
        if (metrics && priorPosition && row.origin === priorOrigin && row.position <= priorPosition) {
          // The provider reverified the full prefix and replayed earlier rows.
          metrics.add(provider, row.origin, priorSignature, true);
          priorPosition = 0;
        }
        if (write(row)) {
          markPending.run(row.source);
          counts[row.source] = (counts[row.source] || 0) + 1;
        }
      }
      const issueCodes = Object.keys(issues);
      // line-too-large lines are skipped while reading and carry no usage
      // rows -- a pathological tool dump must not degrade the whole source
      // (and the daily report's failed list) forever
      const blocking = issueCodes.filter((code) => code !== "line-too-large");
      if (issueCodes.length) sourceIssues[id] = issues;
      saveStatus.run(id, successful ? Date.now() : null,
        blocking.length ? (successful ? "partial" : "skipped") : (inputs ? "ready" : "missing"),
        JSON.stringify(issues));
    }
    const pending = db
      .prepare("SELECT source FROM pending_sources ORDER BY source")
      .all()
      .map((row) => row.source);
    const selected = rulesPending ? [] : [...new Set([
      ...pending, ...sourcesReferencingPrices(db, addedPrices),
    ])];
    const diff = recalculate(db, rev, prices, selected, { keepOverrides: true });
    if (!rulesPending) db.exec("DELETE FROM pending_sources");
    if (!selected.length && !Object.keys(counts).length && !addedPrices.size && previous)
      db.prepare("DELETE FROM revisions WHERE id=?").run(rev);
    await require("./skills-ledger").syncSkills(db);
    const collectedAt = Date.now();
    if (metrics) metrics.span.updatedAt = collectedAt;
    put(db, "last_collection_attempt", collectedAt);
    put(db, "rules_pending", rulesPending ? "1" : "0");
    if (!rulesPending) put(db, "last_sync", collectedAt);
    db.exec("COMMIT");
    return {
      revision: latest(db).id,
      observationsChanged: counts,
      sourceIssues,
      rulesPending,
      pendingSources: rulesPending ? pending : [],
      ...diff,
    };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function checkConflicts(diff, opts) {
  if (opts.apply && diff.conflicts.length && !opts.acceptConflicts)
    throw Error(
      "Manual corrections affected. Review preview; pass --accept-conflicts to retain those adjustments.",
    );
}

function reprice(db, opts) {
  const { scope, predicate } = rebuildScope(opts);
  db.exec("BEGIN IMMEDIATE");
  try {
    const previous = latest(db);
    if (!previous) throw Error("Import evidence first");
    const activePrices = savedPrices(db);
    const prices = opts.prices ? JSON.parse(fs.readFileSync(opts.prices, "utf8"))
      : opts.useCache ? mergeCachedPrices(activePrices) : activePrices;
    if (!prices || typeof prices !== "object" || Array.isArray(prices))
      throw Error("Pricing catalog must be a JSON object");
    const rule = ruleId(db);
    const reason = opts.reason || "Recompute saved evidence";
    const priceId = saveCatalog(db, prices);
    const rev = revision(
      db,
      reason,
      predicate ? activePrices : prices,
      predicate ? previous.rule : rule,
    );
    const priorOverrides = JSON.stringify(db.prepare("SELECT * FROM scoped_facts").all());
    const priorPending = JSON.stringify(db.prepare("SELECT source FROM pending_sources").all());
    const wasLocked = get(db, "catalog_locked") ?? "0";
    db.prepare("INSERT INTO rebuilds VALUES(?,?,?,?,?,?,?,?)").run(
      rev,
      previous.id,
      JSON.stringify(scope),
      rule,
      priceId,
      priorOverrides,
      priorPending,
      wasLocked,
    );
    const selected = opts.source ? [opts.source] : storedSources(db);
    const diff = recalculate(db, rev, prices, selected, {
      scope: predicate,
      rulesChanged: previous.rule !== rule,
    });
    if (!predicate) {
      db.exec("DELETE FROM scoped_facts; DELETE FROM pending_sources");
      put(db, "rules_pending", "0");
      if (opts.prices) put(db, "catalog_locked", "1");
    }
    checkConflicts(diff, opts);
    db.exec(opts.apply ? "COMMIT" : "ROLLBACK");
    return {
      applied: !!opts.apply,
      revision: opts.apply ? rev : null,
      scope,
      rule,
      priceId,
      activatesGlobally: !predicate,
      ...diff,
    };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function restoreFacts(db, target, opts) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const head = latest(db);
    const rebuild = head && db.prepare("SELECT * FROM rebuilds WHERE id=?").get(head.id);
    if (!rebuild || Number(target) !== rebuild.previous_id)
      throw Error(
        "Restore requires the revision immediately before the latest rebuild, with no later revisions",
      );
    const previous = db
      .prepare(
        "SELECT revisions.rule,catalog.prices FROM revisions JOIN catalog ON catalog.id=revisions.price_id WHERE revisions.id=?",
      )
      .get(rebuild.previous_id);
    const rev = revision(
      db,
      opts.reason || "Restore facts before rebuild",
      JSON.parse(previous.prices),
      previous.rule,
    );
    const { diff, change } = factWriter(db, rev);
    const historical = db.prepare(
      "SELECT key,payload FROM facts WHERE source=? AND since_rev<=? AND (until_rev IS NULL OR until_rev>?)",
    );
    for (const source of storedSources(db)) {
      const current = currentFacts(db, source);
      const prior = new Map(
        historical
          .all(source, rebuild.previous_id, rebuild.previous_id)
          .map((row) => [row.key, row.payload]),
      );
      for (const key of new Set([...current.keys(), ...prior.keys()]))
        change(source, key, current.get(key), prior.get(key));
    }
    checkConflicts(diff, opts);
    db.exec("DELETE FROM scoped_facts; DELETE FROM pending_sources");
    const override = db.prepare("INSERT INTO scoped_facts VALUES(?,?,?)");
    for (const row of JSON.parse(rebuild.prior_overrides))
      override.run(row.source, row.key, row.basis);
    const pending = db.prepare("INSERT INTO pending_sources VALUES(?)");
    for (const row of JSON.parse(rebuild.prior_pending)) pending.run(row.source);
    put(db, "catalog_locked", rebuild.prior_catalog_locked);
    put(db, "rules_pending", previous.rule === ruleId(db) ? "0" : "1");
    db.exec(opts.apply ? "COMMIT" : "ROLLBACK");
    return {
      applied: !!opts.apply,
      revision: opts.apply ? rev : null,
      restored: rebuild.previous_id,
      ...diff,
    };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

module.exports = {
  antigravityCatalog,
  openLedger,
  dbPath,
  sources,
  recordedModels,
  calculateSource,
  sync,
  reprice,
  restoreFacts,
  get,
  put,
  latest,
  cachedPrices,
  mergeCachedPrices,
  savedPrices,
  revision,
};
