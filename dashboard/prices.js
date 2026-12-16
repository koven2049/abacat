"use strict";

const fs = require("node:fs");
const threads = require("node:worker_threads");
const { isMainThread, parentPort, workerData } = threads;
const { isDeepStrictEqual } = require("node:util");
const { isFallback, isOpenAiModel, num, priceFile, readPricingFile, usableOpenAi } = require("../lib/pricing.js");
const { pricingTable, resolvePriceKey } = require("../lib/ledger-calc.js");
const { formatOf } = require("../lib/source-config.js");
const { getProvider } = require("../providers");
const { isPriceModel, refreshPrices, writeCache } = require("../lib/update-price.js");
const { HttpError } = require("./http.js");
const seed = require("../lib/pricing-cache.json");

const fields = {
  input: "input_cost_per_token",
  output: "output_cost_per_token",
  cacheRead: "cache_read_input_token_cost",
  cacheWrite: "cache_creation_input_token_cost",
  cacheWrite1h: "cache_creation_input_token_cost_above_1hr",
};
const million = 1_000_000;

function requestError(message, status = 400) {
  return Object.assign(new HttpError(status, message), { status });
}

function modelName(model) {
  if (typeof model !== "string") throw requestError("A model name is required.");
  const name = model.trim();
  if (!name || name.length > 256 || /[\s\p{Cc}]/u.test(name) || name.startsWith("-") || name === "." || name === "..") {
    throw requestError("Enter a valid model name of at most 256 characters.");
  }
  return name;
}

function priceItem(model, price) {
  const rates = {};
  for (const [key, field] of Object.entries(fields)) {
    const stored = num(price?.[field]);
    const value = stored == null ? null : num(stored * million);
    rates[key] = value == null ? null : Number(value.toPrecision(15));
  }
  const hasEffectiveRates = Boolean(price?.effective_rates?.length);
  return {
    model,
    rates,
    manual: price?.manual_price === true,
    ...(price?.price_alias ? { aliasOf: price.price_alias } : {}),
    source: typeof price?.source === "string" ? price.source : null,
    provider: typeof price?.litellm_provider === "string" ? price.litellm_provider : null,
    estimatedModel: typeof price?.estimated_model === "string" ? price.estimated_model : null,
    hasVariants: hasEffectiveRates || price?.provider_specific_entry?.fast != null ||
      Object.keys(price ?? {}).some((key) => /_(?:priority|ultrafast|flex|batches|\d+k_tokens)$/.test(key)),
    hasEffectiveRates,
  };
}

function pagination(value, name, fallback, min) {
  if (value == null) return fallback;
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < min) throw requestError(`Invalid ${name}.`);
  return value;
}

function localPrices() {
  try {
    return readPricingFile(priceFile(), seed);
  } catch {
    throw new HttpError(503, "Check pricing-cache.json, then refresh prices in the dashboard.", "PRICE_CACHE_INVALID");
  }
}

let priceIndex;
function entriesByModel(cache) {
  if (priceIndex?.cache === cache) return priceIndex.entries;
  const models = new Map();
  for (const model of Object.keys(cache)) {
    const key = model.toLowerCase();
    if (!models.has(key)) models.set(key, model);
  }
  const entries = [...models.values()].sort((a, b) => a.localeCompare(b)).map((model) => ({
    model, search: [model, cache[model]?.litellm_provider, cache[model]?.estimated_model, cache[model]?.price_alias]
      .filter((value) => typeof value === "string").map((value) => value.toLowerCase()),
  }));
  priceIndex = { cache, entries };
  return entries;
}

function complete(name, entry) {
  return !isFallback(entry) && (!isOpenAiModel(name) || usableOpenAi(entry)) &&
    [entry?.input_cost_per_token, entry?.output_cost_per_token].every(rate => num(rate) != null && rate >= 0);
}

// Price edits do not change the ledger revision. Cache only the source observations.
let observed;
function ledgerModels() {
  const { dbPath, openLedger, latest, savedPrices } = require("../lib/ledger-store.js");
  const file = dbPath();
  if (!fs.statSync(file, { throwIfNoEntry: false })?.size) return [];
  let db;
  try {
    db = openLedger();
    db.exec("BEGIN");
    const revision = latest(db)?.id;
    const ledger = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
    if (observed?.ledger === ledger && observed.revision === revision) return observed.rows;
    const previous = pricingTable(savedPrices(db));
    const rows = db.prepare(`SELECT DISTINCT source, json_extract(payload,'$.model') model,
        json_extract(payload,'$.provider') provider, json_extract(payload,'$.cost') IS NULL missing
      FROM facts WHERE until_rev IS NULL`).all().filter(row =>
      getProvider(formatOf(row.source))?.capabilities.catalogPrices && isPriceModel(row.model));
    for (const row of rows) {
      if (formatOf(row.source) === "antigravity") row.provider = "antigravity";
      // A cleared cache can hide models already priced in the frozen ledger.
      // Leave client-billed rows alone when no catalog price was involved.
      row.usesCatalog = row.missing || !!resolvePriceKey(previous, row.model, row.provider);
    }
    observed = { ledger, revision, rows };
    return rows;
  } catch {
    throw new HttpError(503, "Check ledger.sqlite3 with abacat ledger status.", "LEDGER_UNAVAILABLE");
  } finally {
    db?.close();
  }
}

function reviewPrices(cache, entries) {
  const table = pricingTable(cache);
  const pending = new Map();
  const detected = new Set();
  for (const { model, provider, usesCatalog } of ledgerModels()) {
    const key = model.toLowerCase();
    detected.add(key);
    if (!usesCatalog) continue;
    const resolved = resolvePriceKey(table, model, provider)
      ?? (provider === "antigravity" && table.has("gemini/" + key) ? "gemini/" + key : null);
    // Existing partial rates already appear under their actual pricing key.
    if (!resolved) pending.set(key, model);
  }
  const priced = [];
  const needs = [];
  for (const entry of entries) {
    const key = entry.model.toLowerCase();
    const price = cache[entry.model];
    if ((pending.has(key) || !complete(entry.model, price)) && isPriceModel(key)) {
      needs.push({ ...entry, needsPrice: true });
    } else priced.push(entry);
    pending.delete(key);
  }
  for (const [key, model] of pending) needs.push({ model, search: [key], needsPrice: true });
  needs.sort((a, b) => a.model.localeCompare(b.model));
  return { needs, priced, summary: { detected: detected.size, pending: needs.length } };
}

function listPrices({ q = "", limit, offset, review } = {}) {
  if (typeof q !== "string" || q.length > 256) throw requestError("Invalid search query.");
  const count = Math.min(pagination(limit, "limit", 50, 1), 200);
  const start = pagination(offset, "offset", 0, 0);
  const search = q.trim().toLowerCase();
  const cache = localPrices();
  let entries = entriesByModel(cache);
  let summary;
  if (review != null) {
    if (!["all", "pending"].includes(review)) throw requestError("Invalid price review filter.");
    const report = reviewPrices(cache, entries);
    summary = report.summary;
    entries = review === "pending" ? report.needs : report.needs.concat(report.priced);
  }
  const matches = entries.filter((entry) => entry.search.some((value) => value.includes(search)));
  const items = matches.slice(start, start + count).map(({ model, needsPrice }) => {
    const item = priceItem(model, Object.hasOwn(cache, model) ? cache[model] : null);
    if (needsPrice) item.needsPrice = true;
    return item;
  });
  return { items, total: matches.length, ...(summary ? { review: summary } : {}) };
}

function eligibleTargets(cache, model) {
  const candidates = new Map();
  for (const catalog of [seed, cache]) {
    for (const [name, entry] of Object.entries(catalog)) {
      const key = name.toLowerCase();
      if (key === model.toLowerCase() || !isPriceModel(key)) continue;
      if (complete(name, entry) && !entry.price_alias && (!isOpenAiModel(model) || usableOpenAi(entry))) {
        candidates.set(key, { name, entry });
      } else candidates.delete(key);
    }
  }
  return candidates;
}

function priceTargets(model, q = "") {
  const requested = modelName(model);
  if (typeof q !== "string" || q.length > 256) throw requestError("Invalid search query.");
  const query = q.trim().toLowerCase();
  const words = new Set(requested.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const score = name => name.toLowerCase().split(/[^a-z0-9]+/).filter(word => words.has(word)).length;
  const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  const matches = [...eligibleTargets(localPrices(), requested).values()]
    .filter(({ name, entry }) => [name, entry.litellm_provider].some(v => typeof v === "string" && v.toLowerCase().includes(query)))
    .sort((a, b) => score(b.name) - score(a.name) || order.compare(a.name, b.name));
  return { items: matches.slice(0, 20).map(({ name, entry }) => priceItem(name, entry)), total: matches.length };
}

let compareKey;
function repriceNeeded() {
  const { dbPath, latest, mergeCachedPrices, openLedger, savedPrices } = require("../lib/ledger-store.js");
  const file = dbPath();
  if (!fs.statSync(file, { throwIfNoEntry: false })?.size) return false;
  const cache = localPrices();
  let db;
  try {
    db = openLedger();
    const priceId = latest(db)?.price_id;
    if (!priceId) return false;
    if (compareKey?.cache === cache && compareKey.priceId === priceId) return compareKey.needed;
    const active = savedPrices(db);
    const needed = !isDeepStrictEqual(active, mergeCachedPrices(active, cache));
    compareKey = { cache, priceId, needed };
    return needed;
  } catch {
    throw new HttpError(503, "Check ledger.sqlite3 with abacat ledger status.", "LEDGER_UNAVAILABLE");
  } finally {
    db?.close();
  }
}

function ratePatch(rates) {
  if (!rates || typeof rates !== "object" || Array.isArray(rates) || !Object.keys(rates).length) {
    throw requestError("At least one rate is required.");
  }
  const patch = {};
  for (const [key, value] of Object.entries(rates)) {
    if (!Object.hasOwn(fields, key)) throw requestError("Unknown rate field.");
    if (value === null && key.startsWith("cache")) {
      patch[fields[key]] = null;
    } else if (num(value) == null || value < 0 || (value > 0 && value / million === 0)) {
      throw requestError("Rates must be finite, non-negative numbers in USD per million tokens.");
    } else {
      patch[fields[key]] = value / million;
    }
  }
  return patch;
}

function updatePrice(model, rates) {
  const requested = modelName(model);
  const linking = rates != null && Object.hasOwn(rates, "aliasOf");
  const target = linking ? modelName(rates.aliasOf) : null;
  if (linking && (Object.keys(rates).length !== 1 || !isPriceModel(requested))) throw requestError("Invalid price link.");
  const patch = linking ? null : ratePatch(rates);
  const file = priceFile();
  const { item } = writeCache(file, (cache) => {
    const matches = Object.keys(cache).filter((key) => key.toLowerCase() === requested.toLowerCase());
    const key = matches[0] ?? requested;
    if (linking) {
      const choice = eligibleTargets(cache, key).get(target.toLowerCase());
      if (!choice || Object.values(cache).some(p => p?.price_alias?.toLowerCase() === key.toLowerCase())) {
        throw requestError("Choose a priced model without another link.");
      }
      const next = { ...choice.entry, price_alias: choice.name };
      delete next.manual_price;
      delete next.manual_price_reference_source;
      if (!Object.hasOwn(cache, choice.name)) cache[choice.name] = choice.entry;
      for (const name of matches.length ? matches : [key]) cache[name] = next;
      return { changed: true, item: priceItem(key, next) };
    }
    const next = cache[key]?.price_alias ? { manual_price: true } : { ...cache[key], manual_price: true };
    if (isOpenAiModel(key) && next.litellm_provider != null && next.litellm_provider !== "openai") {
      throw requestError("Use a provider-qualified model name for GPT rates outside OpenAI.");
    }
    if (isFallback(next)) {
      if (!Object.hasOwn(patch, fields.input) || !Object.hasOwn(patch, fields.output)) {
        throw requestError("Both input and output rates are required to replace an estimated rate.");
      }
      next.manual_price_reference_source = next.source;
      delete next.source;
    }
    for (const [field, value] of Object.entries(patch)) {
      if (value === null) delete next[field];
      else next[field] = value;
    }
    if (![next.input_cost_per_token, next.output_cost_per_token].every((rate) => num(rate) != null && rate >= 0)) {
      throw requestError("Both input and output rates are required.");
    }
    let changed = !isDeepStrictEqual(cache[key], next);
    cache[key] = next;
    for (const duplicate of matches.slice(1)) {
      const alias = cache[duplicate]?.price_alias ? { manual_price: true } : { ...cache[duplicate], manual_price: true };
      if (isFallback(alias)) {
        alias.manual_price_reference_source = alias.source;
        delete alias.source;
      }
      for (const field of Object.values(fields)) {
        if (Object.hasOwn(next, field)) alias[field] = next[field];
        else delete alias[field];
      }
      changed ||= !isDeepStrictEqual(cache[duplicate], alias);
      cache[duplicate] = alias;
    }
    return { changed, item: priceItem(key, next) };
  }, seed);
  return item;
}

let refresh = { status: "idle", model: null, startedAt: null, finishedAt: null, result: null, error: null };
let running;
const REFRESH_TIMEOUT = 120_000;
const WORKING = 0;
const CANCELLED = 1;
const WAITING_FOR_LOCK = 2;
const WRITING = 3;

function refreshStatus() {
  return { ...refresh };
}

function stopRefresh(status, error = null) {
  if (!running) return false;
  const { gate, worker, finish } = running;
  const phase = Atomics.compareExchange(gate, 0, WORKING, CANCELLED);
  if (phase !== WORKING && (phase !== WAITING_FOR_LOCK ||
      Atomics.compareExchange(gate, 0, WAITING_FOR_LOCK, CANCELLED) !== WAITING_FOR_LOCK)) return false;
  finish(status, null, error);
  // A worker already near the cache lock must release it normally.
  if (phase === WORKING) worker?.terminate().catch(() => {});
  return true;
}

function cancelRefresh() {
  if (running && !stopRefresh("cancelled")) {
    throw requestError("The price cache is being written. Check its status shortly.", 409);
  }
  return refreshStatus();
}

function startRefresh(model, { timeoutMs = REFRESH_TIMEOUT } = {}) {
  const requested = model == null ? null : modelName(model);
  if (refresh.status === "running") throw requestError("A price refresh is already running.", 409);

  const active = { status: "running", model: requested, startedAt: new Date().toISOString(),
    finishedAt: null, result: null, error: null };
  refresh = active;
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const timer = setTimeout(() => stopRefresh("failed", "Price refresh timed out. Try again shortly."), timeoutMs);
  timer.unref();
  function finish(status, result, error) {
    if (refresh !== active) return;
    clearTimeout(timer);
    running = undefined;
    refresh = { ...active, status, finishedAt: new Date().toISOString(), result, error };
  }
  running = { gate, finish };
  const failed = "Could not refresh prices. Check pricing-cache.json and network access.";
  try {
    const worker = new threads.Worker(__filename, { workerData: { task: "refresh-prices", model: requested, gate },
      stdout: true, stderr: true });
    worker.stdout.resume();
    worker.stderr.resume();
    running.worker = worker;
    worker.once("message", ({ result, error }) => finish(error ? "failed" : "succeeded", result, error));
    worker.once("error", () => finish("failed", null, failed));
    worker.once("exit", () => finish("failed", null, failed));
  } catch {
    finish("failed", null, failed);
  }
  return refreshStatus();
}

if (!isMainThread && workerData?.task === "refresh-prices") {
  const { model, gate } = workerData;
  refreshPrices({
    models: model == null ? null : [model], exactKeys: model != null, seedOnMissing: true,
    beforeCommit(phase) {
      const preparing = phase === "prepare";
      const from = preparing ? WORKING : WAITING_FOR_LOCK;
      const to = preparing ? WAITING_FOR_LOCK : WRITING;
      if (Atomics.compareExchange(gate, 0, from, to) !== from) throw Error("Refresh stopped");
    },
  })
    .then(({ added, refilled, refreshed, unresolved, unmatched, changed, fetched, fetchFailed }) => {
      let error = null;
      if (fetchFailed) error = "Could not fetch the upstream price catalog.";
      else if (model && unresolved.length) error = `No price found for ${model}.`;
      const result = { added, refilled, refreshed, unresolved, unmatched, changed, fetched, fetchFailed };
      parentPort.postMessage({ result, error });
    })
    .catch((error) => {
      const message = error.code === "ERR_AIUSAGE_PRICE_CACHE"
        ? "Invalid local price cache. Check pricing-cache.json."
        : "Could not refresh prices. Check pricing-cache.json and network access.";
      parentPort.postMessage({ result: null, error: message });
    });
}

module.exports = { cancelRefresh, listPrices, priceTargets, repriceNeeded, refreshStatus, startRefresh, updatePrice };
