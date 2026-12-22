"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { antigravityModel } = require("./ledger-calc.js");
const {
  fetchPricingCatalog,
  findOpenAiPrice,
  isFallback,
  isOpenAiModel,
  lookupPrice,
  num,
  priceFile,
  readPricingFile,
  usableOpenAi,
  validatePricingCache,
} = require("./pricing.js");
const seed = require("./pricing-cache.json");

const usage = "Usage: node lib/update-price.js [MODEL]";

// Read retained facts so pricing also works after the client is removed.
function ledgerModels(source, scoped = false) {
  const { dbPath, openLedger, recordedModels } = require("./ledger-store.js");
  if (!fs.existsSync(dbPath())) return [];
  let db;
  try {
    db = openLedger();
    if (scoped) {
      return db.prepare(`SELECT DISTINCT json_extract(payload, '$.model') AS model,
        json_extract(payload, '$.provider') AS provider FROM facts
        WHERE (source = ? OR source GLOB ?) AND until_rev IS NULL
          AND (json_extract(payload, '$.cost') IS NULL OR json_extract(payload, '$.priceKey') IS NOT NULL)`)
        .all(source, "custom-" + source + "-*");
    }
    return recordedModels(db, source);
  } catch (e) {
    console.error(`[update-price] ${source} ledger model scan failed: ${e.message}`);
    return [];
  } finally {
    db?.close();
  }
}

function isPriceModel(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 256 &&
    !/[\s\p{Cc}]/u.test(name) && !name.startsWith("-") && !/^(?:\.{1,2}|unknown|undefined|null|<synthetic>)$/i.test(name);
}

async function usedModels(antigravityModels = ledgerModels("antigravity")) {
  const { providers } = require("../providers");
  const { readJsonSources } = require("./ledger-json.js");
  const models = new Map();
  function add(name) {
    if (isPriceModel(name) && !models.has(name.toLowerCase())) models.set(name.toLowerCase(), name);
  }
  for (const provider of providers) {
    if (!provider.capabilities.catalogPrices) continue;
    if (provider.id === "antigravity") antigravityModels.map(antigravityModel).forEach(add);
    else ledgerModels(provider.id).forEach(add);
    if (!provider.capabilities.live) continue;
    try {
      for await (const row of readJsonSources({ only: [provider.id] })) add(row.model);
    } catch (error) {
      console.error("[update-price] " + provider.id + " model scan failed: " + error.message);
    }
  }
  return [...models.values()];
}

const baseRates = ["input_cost_per_token", "output_cost_per_token"];
const rateIsValid = (rate) => num(rate) != null && rate >= 0;
const hasRates = (entry) => baseRates.some((field) => rateIsValid(entry?.[field]));
const fullRates = (entry) => baseRates.every((field) => rateIsValid(entry?.[field]));
const priceSources = [
  [/^claude-/, ["anthropic"]],
  [/^gemini-/, ["gemini", "vertex_ai"]],
  [/^deepseek-/, ["deepseek"]],
  [/^glm-/, ["zai", "z-ai"]],
];

function seedPrice(name) {
  if (isOpenAiModel(name)) return findOpenAiPrice(seed, name)?.entry;
  const entry = lookupPrice(seed, name);
  return hasRates(entry) ? entry : null;
}

function exactPrice(remote, name, reference, exactOnly, requireFull) {
  if (!remote) return null;
  if (isOpenAiModel(name)) return findOpenAiPrice(remote, name);
  const key = name.toLowerCase();
  const qualified = key.includes("/");
  const native = !qualified && priceSources.find(([pattern]) => pattern.test(key))?.[1];
  const provider = reference?.litellm_provider;
  const sources = native || (provider ? [provider] : exactOnly ? ["gemini", "vertex_ai"] : []);
  const candidates = [key];
  if (!qualified) {
    for (const scope of sources) candidates.push(scope + "/" + key);
  }
  const usable = requireFull ? fullRates : hasRates;
  for (const candidate of candidates) {
    const hit = remote.get(candidate);
    const entry = hit?.entry;
    if (!usable(entry) || isFallback(entry)) continue;
    if (entry.litellm_provider && sources.length && !sources.includes(entry.litellm_provider)) continue;
    return hit;
  }
  return null;
}

function withoutLocalPriceSettings(entry) {
  const next = { ...entry };
  delete next.manual_price;
  delete next.manual_price_reference_source;
  delete next.price_alias;
  return next;
}

const rateField = /^(?:input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)(?:_.+)?$/;
function refreshedPrice(entry, previous, bundled) {
  const next = withoutLocalPriceSettings(entry);
  for (const reference of [previous, bundled]) {
    if (!reference || isFallback(reference) || reference.estimated_model) continue;
    if (entry.litellm_provider && reference.litellm_provider &&
        entry.litellm_provider !== reference.litellm_provider) continue;
    // The upstream catalog may omit locally verified dated rates or tiers.
    for (const [field, value] of Object.entries(reference)) {
      if (field === "provider_specific_entry") {
        next[field] = { ...value, ...next[field] };
      } else if ((field === "effective_rates" || rateField.test(field)) && !Object.hasOwn(next, field)) {
        next[field] = value;
      }
    }
  }
  // A past, open-ended override would mask the quote just fetched. Keep it
  // for older usage and start using the observed quote on this UTC day.
  if (!Object.hasOwn(entry, "effective_rates") && next.effective_rates?.length) {
    const today = new Date().toISOString().slice(0, 10);
    const active = next.effective_rates.findLast(period => period.from <= today);
    if (active && Object.keys(active).some(field => rateField.test(field) &&
        Object.hasOwn(entry, field) && active[field] !== entry[field])) {
      const current = { ...active, from: today };
      for (const field of Object.keys(entry)) if (rateField.test(field)) delete current[field];
      next.effective_rates = [
        ...next.effective_rates.filter(period => period.from < today),
        current,
        ...next.effective_rates.filter(period => period.from > today),
      ];
    }
  }
  return next;
}

async function remotePrices(log = () => {}) {
  log("[update-price] Fetching LiteLLM prices...");
  try {
    const catalog = await fetchPricingCatalog();
    return new Map(Object.entries(catalog).map(([key, entry]) => [key.toLowerCase(), { key, entry }]));
  } catch (e) {
    log(`[update-price] LiteLLM fetch failed: ${e.message}`);
    return null;
  }
}

function readCache(file, fallback = {}) {
  return Object.assign(Object.create(null), readPricingFile(file, fallback));
}

const isPriceAlias = (entry) => entry != null && Object.hasOwn(entry, "price_alias");
const cacheKeys = (cache) => new Map(Object.keys(cache).map((key) => [key.toLowerCase(), key]));
function aliasTarget(cache, keys, name) {
  const reference = cache[name]?.price_alias;
  if (typeof reference !== "string") return null;
  const key = keys.get(reference.toLowerCase());
  return key && key.toLowerCase() !== name.toLowerCase() && !isPriceAlias(cache[key]) ? key : null;
}

function synchronizePriceAliases(cache) {
  const keys = cacheKeys(cache);
  let changed = false;
  for (const [name, previous] of Object.entries(cache)) {
    if (!isPriceAlias(previous)) continue;
    const target = aliasTarget(cache, keys, name);
    if (!target) continue;
    const entry = cache[target];
    if (!fullRates(entry) || isFallback(entry)) continue;
    if ((isOpenAiModel(target) || isOpenAiModel(name)) && !usableOpenAi(entry)) continue;
    const next = { ...withoutLocalPriceSettings(entry), price_alias: target };
    if (isDeepStrictEqual(previous, next)) continue;
    cache[name] = next;
    changed = true;
  }
  return changed;
}

function saveCache(file, cache) {
  validatePricingCache(cache);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(path.dirname(file), ".price-refresh-"));
  try {
    const temp = path.join(staging, "pricing-cache.json");
    const current = fs.statSync(file, { throwIfNoEntry: false });
    const mode = current ? current.mode & 0o777 : 0o600;
    fs.writeFileSync(temp, JSON.stringify(cache, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function createLockFile(file) {
  if (fs.existsSync(file)) return;
  const staging = fs.mkdtempSync(path.join(path.dirname(file), ".price-lock-"));
  try {
    const temp = path.join(staging, "lock");
    fs.writeFileSync(temp, "", { mode: 0o600 });
    try {
      fs.linkSync(temp, file);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function writeCache(file, mutate, fallback) {
  const seedFile = require.resolve("./pricing-cache.json");
  if (path.resolve(file) === seedFile ||
      (fs.existsSync(file) && fs.realpathSync(file) === fs.realpathSync(seedFile))) {
    throw Error("The bundled price seed is read-only. Set AIUSAGE_PRICING_CACHE to a user cache.");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // The SQLite lock serializes the short read/modify/rename phase across the
  // collector, CLI and dashboard. The OS releases it if a writer exits.
  const { DatabaseSync } = require("node:sqlite");
  const lockFile = file + ".lock";
  // Closing a raw descriptor for this inode can release SQLite's process lock.
  createLockFile(lockFile);
  const lock = new DatabaseSync(lockFile);
  try {
    lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const cache = readCache(file, fallback);
    const result = mutate(cache);
    const aliasesChanged = synchronizePriceAliases(cache);
    if (result.changed || aliasesChanged) saveCache(file, cache);
    return aliasesChanged ? { ...result, changed: true } : result;
  } finally {
    lock.close();
  }
}

function cacheFetchedPrice(file, model, price) {
  const result = writeCache(file, (cache) => {
    const current = cache[model];
    const override = lookupPrice(cache, model);
    if (current?.manual_price === true || isPriceAlias(current)) return { changed: false, price: current };
    if (override?.manual_price === true || isPriceAlias(override)) return { changed: false, price: override };
    if (fullRates(override) && !fullRates(price)) return { changed: false, price: override };
    const next = price == null ? null : withoutLocalPriceSettings(price);
    const changed = !isDeepStrictEqual(current, next);
    cache[model] = next;
    return { changed, price: next };
  });
  return result.price;
}

// Operator refreshes consult the upstream first. Scheduled backfill can use
// bundled prices without fetching the catalog.
async function refreshPrices({ models = null, exactKeys = false, seedOnMissing = false,
  manualRefresh = seedOnMissing,
  log = () => {}, beforeCommit = () => {} } = {}) {
  const file = priceFile();
  const targeted = models != null;
  const initialCache = seedOnMissing ? seed : undefined;
  const antigravityModels = ledgerModels("antigravity");
  const exactModels = new Set(antigravityModels.map((name) => antigravityModel(name).toLowerCase()));
  const used = targeted ? [...models] : await usedModels(antigravityModels);
  const trustedSeed = (name) => {
    const price = seedPrice(name);
    return exactModels.has(name.toLowerCase()) && isFallback(price) ? null : price;
  };
  const seedKey = (name) => {
    if (exactKeys) return name;
    const model = antigravityModel(name);
    const scoped = "antigravity/" + model.toLowerCase();
    return Object.hasOwn(seed, scoped) ? scoped : model;
  };
  const existing = targeted && !manualRefresh ? readCache(file, initialCache) : null;
  const fetchNeeded = manualRefresh || !targeted || used.some((name) => {
    const key = seedKey(name);
    const entry = lookupPrice(existing, key);
    return entry?.manual_price !== true && !isPriceAlias(entry) && !trustedSeed(key);
  });
  const remote = fetchNeeded ? await remotePrices(log) : null;
  // Keep a provider's quote under its qualified name. The bare name can be
  // shared by unrelated clients, or by several OpenCode providers.
  if (remote && (!targeted || !manualRefresh) && !exactKeys) {
    const requested = new Set(used.map((name) => name.toLowerCase()));
    for (const { model, provider } of ledgerModels("opencode", true)) {
      if (!provider || !isPriceModel(model) || !requested.has(model.toLowerCase())) continue;
      const key = provider + "/" + model;
      if (isPriceModel(key) && remote.has(key.toLowerCase())) used.push(key);
    }
  }
  // Read the latest cache after collection and network I/O. A scoped refresh
  // preserves unrelated entries written while those operations were running.
  beforeCommit("prepare");
  const result = writeCache(file, (cache) => {
    beforeCommit("write");
    return refreshCacheEntries({
      cache, used, targeted, manualRefresh, seedKey, trustedSeed, exactModels, remote, log,
    });
  }, initialCache);
  return { ...result, fetched: remote != null, fetchFailed: fetchNeeded && remote == null, file };
}

function refreshCacheEntries({ cache, used, targeted, manualRefresh, seedKey, trustedSeed,
  exactModels, remote, log }) {
  const cachedKeys = Object.keys(cache);
  const keys = cacheKeys(cache);
  const names = new Set();
  const unresolved = [];
  const unmatched = [];
  const models = targeted ? used : [...cachedKeys, ...used, ...(manualRefresh ? Object.keys(seed) : [])];
  for (const model of models) {
    const name = seedKey(model);
    const original = keys.get(model.toLowerCase());
    const key = keys.get(name.toLowerCase()) ?? name;
    keys.set(name.toLowerCase(), key);
    const association = isPriceAlias(cache[original]) ? original : isPriceAlias(cache[key]) ? key : null;
    if (association) {
      if (targeted) {
        const target = aliasTarget(cache, keys, association);
        if (target) names.add(target);
        else unresolved.push(association);
      }
      continue;
    }
    names.add(key);
    // A real unqualified rate may also be used by another client.
    if (!targeted && original && cache[original] && name.startsWith("antigravity/") && name !== model) {
      names.add(original);
    }
  }
  let added = 0, refilled = 0, refreshed = 0, changed = false;
  for (const name of names) {
    const previous = cache[name];
    if (previous?.manual_price === true || isPriceAlias(previous)) continue;
    const exactOnly = exactModels.has(name.toLowerCase());
    const openAi = isOpenAiModel(name);
    const exactCache = openAi ? usableOpenAi(previous) : hasRates(previous);
    const verified = exactCache && !isFallback(previous);
    const fromSeed = trustedSeed(name);
    const reference = verified && !previous.estimated_model ? previous : fromSeed;
    const hit = manualRefresh || !fromSeed
      ? exactPrice(remote, name, reference, exactOnly, manualRefresh || fullRates(previous))
      : null;
    if (manualRefresh && remote && !hit) unmatched.push(name);
    let next = previous;
    let origin;
    if (hit) {
      next = refreshedPrice(hit.entry, previous, fromSeed);
      origin = `${hit.key} @ LiteLLM`;
    } else if (fromSeed && (!manualRefresh || !exactCache)) {
      // A targeted backfill can start with an older cache that lacks the link target.
      if (isPriceAlias(fromSeed)) {
        const target = keys.get(fromSeed.price_alias.toLowerCase()) ?? fromSeed.price_alias;
        if (cache[target] == null) names.add(target);
        else if (isPriceAlias(cache[target]) || !fullRates(cache[target]) || isFallback(cache[target])) {
          unresolved.push(name);
          continue;
        }
      }
      next = fromSeed;
      origin = "seed";
    } else if (!exactCache && ((openAi && previous != null) || remote || (manualRefresh && !targeted && previous === undefined))) {
      next = null;
    }
    if (!fullRates(next) || isFallback(next)) unresolved.push(name);
    if (isDeepStrictEqual(next, previous)) continue;
    cache[name] = next;
    changed = true;
    if (next != null) {
      if (previous === undefined) added++;
      else if (previous === null) refilled++;
      else refreshed++;
      log(`  + ${name} (${origin})`);
    }
  }
  return { added, refilled, refreshed, unmatched, unresolved, changed };
}

// Import the refreshed cache so frozen facts pick the new rates up right away.
// The scheduled sync does the same, but a manual refresh should not wait 15m.
async function syncLedger() {
  const { dbPath, openLedger, sync } = require("./ledger-store.js");
  if (!fs.existsSync(dbPath())) return;
  let db;
  try {
    db = openLedger(true);
    const result = await sync(db);
    console.error(`[update-price] Ledger synced at revision ${result.revision}`);
  } catch (e) {
    console.error(`[update-price] Ledger sync failed: ${e.message}`);
  } finally {
    db?.close();
  }
}

async function main([requested, ...extra]) {
  if (requested === "-h" || requested === "--help") {
    console.log(usage + "\nRefresh cached prices from LiteLLM, with local rates as a fallback."
      + "\nSupply MODEL to refresh one model. Default: scan usage and refresh the cache."
      + "\nA refresh that changes the cache imports it into the ledger when one exists."
      + "\n\nExample: node lib/update-price.js gpt-6-luna");
    return;
  }
  if (extra.length || (requested != null && (!requested || requested.startsWith("-")))) {
    throw Error("Expected at most one model name.\n" + usage);
  }
  if (!requested) console.error("[update-price] Scanning models used locally...");
  const result = await refreshPrices({
    models: requested ? [requested] : null,
    seedOnMissing: true,
    log: (text) => console.error(text),
  });
  console.log(
    `[update-price] Added ${result.added}, filled ${result.refilled}, `
    + `refreshed ${result.refreshed} → ${result.file}`,
  );
  if (result.unresolved.length) {
    console.error(`[update-price] Prices still missing: ${result.unresolved.join(", ")}`);
    if (requested) process.exitCode = 1;
  }
  if (result.unmatched.length) console.error(`[update-price] No exact upstream quote for ${result.unmatched.length} model(s). Existing local rates retained.`);
  if (result.fetchFailed) process.exitCode = 1;
  if (result.changed) await syncLedger();
}

if (require.main === module) {
  require("./cli-io.js").handleCliOutput();
  main(process.argv.slice(2)).catch((e) => {
    console.error(`[update-price] ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { cacheFetchedPrice, isPriceModel, priceFile, readCache, refreshPrices, usedModels, writeCache };

