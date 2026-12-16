"use strict";

const { getProvider } = require("../providers");
const { antigravityCatalog } = require("./ledger-store.js");
const { costFor, modelRates, pricingTable, resolvePriceKey } = require("./ledger-calc.js");
const { isFallback } = require("./pricing.js");
const { formatOf } = require("./source-config.js");

function emptyCache() {
  return { read: 0, input: 0, write: 0, savedUSD: null, partial: false };
}

function addCache(total, next) {
  total.read += next.read;
  total.input += next.input;
  total.write += next.write;
  if (next.savedUSD != null) total.savedUSD = (total.savedUSD ?? 0) + next.savedUSD;
  total.partial ||= next.partial;
  return total;
}

function cacheCounters(fact) {
  const cache = emptyCache();
  for (const field of ["read", "input", "write"]) {
    if (Number.isSafeInteger(fact[field])) cache[field] = fact[field];
    else cache.partial = true;
  }
  return cache;
}

function reportedCacheCounters(usage) {
  return [
    usage.cacheRead, usage.cacheWrite, usage.cumulative?.cacheRead, usage.cumulative?.cacheWrite,
    usage.cache_read_input_tokens, usage.cache_creation_input_tokens, usage.cacheReadTokens, usage.cacheWriteTokens,
  ].some(Number.isSafeInteger);
}

function priceEntry(table, fact, format, usage) {
  if (typeof fact.priceKey === "string") return table.get(fact.priceKey);
  const provider = format === "codex" || format === "opencode" ? usage.provider : undefined;
  if (format === "antigravity") {
    const entry = table.get(resolvePriceKey(table, fact.model, format));
    const displayName = entry?.price.model_display_name;
    if (!displayName || displayName === usage.raw?.modelDisplayName) return entry;
  }
  return table.get(resolvePriceKey(table, fact.model, provider));
}

const cacheRateEntries = new WeakMap();
function explicitCacheRates(entry, context, tier, time) {
  let cacheOnly = cacheRateEntries.get(entry);
  if (!cacheOnly) {
    // modelRates ordinarily fills unspecified cache rates from the input rate.
    // Keep that behavior for ledger costing and check quote coverage separately here.
    const omitInput = (rates) => Object.fromEntries(Object.entries(rates)
      .filter(([key]) => !key.startsWith("input_cost_per_token")));
    cacheOnly = { ...entry, price: omitInput(entry.price) };
    if (entry.price.effective_rates) cacheOnly.price.effective_rates = entry.price.effective_rates.map(omitInput);
    cacheRateEntries.set(entry, cacheOnly);
  }
  return modelRates(cacheOnly, context, tier, time);
}

function matchesBookedCost(fact, usage, format, entry) {
  if (!Number.isFinite(fact.cost)) return true;
  const priced = costFor({ source: format, time: fact.time, usage }, entry, fact);
  const tolerance = 8 * Number.EPSILON * Math.max(Math.abs(fact.cost), Math.abs(priced));
  return priced != null && Math.abs(priced - fact.cost) <= tolerance;
}

function netSavings(fact, usage, format, entry) {
  if (!entry || isFallback(entry.price)) return null;
  const { input, read, write, time } = fact;
  const context = input + read + write;
  const tier = format === "codex" && usage.serviceTier === "fast" ? "priority" : usage.serviceTier;
  const rates = modelRates(entry, context, tier, time);
  const longWrite = Math.min(write, usage.cacheWrite1h ?? 0);
  const shortWrite = write - longWrite;
  if (rates.input == null || (read && rates.read == null) ||
      (shortWrite && rates.write == null) || (longWrite && rates.write1h == null)) return null;
  if ((read && rates.read === rates.input) || (shortWrite && rates.write === rates.input)) {
    const explicit = explicitCacheRates(entry, context, tier, time);
    if ((read && explicit.read == null) || (shortWrite && explicit.write == null)) return null;
  }
  const saved = ((rates.input - rates.read) * read +
    (rates.input - rates.write) * shortWrite +
    (rates.input - rates.write1h) * longWrite) * (usage.speed === "fast" ? rates.fastMultiplier : 1);
  return Number.isFinite(saved) ? saved : null;
}

function cacheForFact(db) {
  const evidence = db.prepare("SELECT json_extract(payload,'$.usage') AS usage FROM evidence WHERE id=? AND source=?");
  const priceIdAt = db.prepare(`SELECT COALESCE(b.price_id,r.price_id) AS id,
    b.id IS NULL AND EXISTS (SELECT 1 FROM rebuilds WHERE id=(SELECT MAX(id) FROM revisions WHERE id<r.id)) AS mayRestore
    FROM revisions r LEFT JOIN rebuilds b ON b.id=r.id WHERE r.id=?`);
  const readPrices = db.prepare("SELECT prices FROM catalog WHERE id=?");
  // Restore copies the pre-rebuild fact verbatim into a new revision. Its booked
  // cost can still refer to a catalog older than the active pre-rebuild catalog.
  const copiedFrom = db.prepare(`SELECT prior.since_rev AS revision FROM facts f
    JOIN rebuilds b ON b.id=(SELECT MAX(id) FROM revisions WHERE id<f.since_rev)
    JOIN facts prior ON prior.source=f.source AND prior.key=f.key AND prior.payload=f.payload
      AND prior.since_rev<=b.previous_id AND (prior.until_rev IS NULL OR prior.until_rev>b.previous_id)
    WHERE f.source=? AND f.key=? AND f.since_rev=?`);

  const revisions = new Map();
  const tables = new Map();
  function tableAt(sinceRev, format) {
    if (!revisions.has(sinceRev)) revisions.set(sinceRev, priceIdAt.get(sinceRev));
    const id = revisions.get(sinceRev)?.id;
    if (id == null) return null;
    if (!tables.has(id)) {
      const row = readPrices.get(id);
      tables.set(id, { prices: row && JSON.parse(row.prices) });
    }
    const catalog = tables.get(id);
    if (format === "antigravity") {
      return catalog.antigravity ??= pricingTable(antigravityCatalog(catalog.prices ?? {}));
    }
    return catalog.standard ??= pricingTable(catalog.prices);
  }
  function quotedEntry(fact, sinceRev, usage, format) {
    const table = tableAt(sinceRev, format);
    const entry = table && priceEntry(table, fact, format, usage);
    if (matchesBookedCost(fact, usage, format, entry)) return entry;
    if (!revisions.get(sinceRev)?.mayRestore || typeof fact.key !== "string") return null;
    const prior = copiedFrom.get(fact.source, fact.key, sinceRev);
    if (!prior) return null;
    const historical = tableAt(prior.revision, format);
    const recovered = historical && priceEntry(historical, fact, format, usage);
    return matchesBookedCost(fact, usage, format, recovered) ? recovered : null;
  }

  return (fact, sinceRev, usage) => {
    const cache = cacheCounters(fact);
    const format = formatOf(fact.source);
    if (cache.partial || sinceRev == null || fact.selectedEvidenceId == null ||
        !getProvider(format)?.capabilities.catalogPrices) {
      cache.partial = true;
      return cache;
    }
    if (usage === undefined) {
      const row = evidence.get(fact.selectedEvidenceId, fact.source);
      usage = row?.usage ? JSON.parse(row.usage) : null;
    }
    if (usage && !usage.degraded && Number.isFinite(fact.cost)) {
      if (usage.billable === false || (!cache.read && !cache.write && reportedCacheCounters(usage))) {
        cache.savedUSD = 0;
      } else if ((cache.read || cache.write) && !Number.isFinite(usage.providerCost) &&
          !Number.isFinite(usage.cost?.total)) {
        const entry = quotedEntry(fact, sinceRev, usage, format);
        cache.savedUSD = netSavings(fact, usage, format, entry);
      }
    }
    cache.partial = cache.savedUSD == null;
    return cache;
  };
}

module.exports = { addCache, cacheCounters, cacheForFact, emptyCache };
