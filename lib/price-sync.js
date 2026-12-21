"use strict";

const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { isFallback, num, priceFile, readPricingFile, validatePricingCache } = require("./pricing.js");
const { writeCache } = require("./update-price.js");
const seed = require("./pricing-cache.json");

const baseRates = ["input_cost_per_token", "output_cost_per_token"];
const hasBaseRates = (entry) => baseRates.some((field) => num(entry?.[field]) != null && entry[field] >= 0);
const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const validVersion = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function canonicalEntries(cache) {
  const entries = {};
  for (const key of Object.keys(cache).sort()) {
    entries[key] = cache[key];
  }
  return entries;
}

function hashEntries(entries) {
  return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function priceBundle(file = priceFile(), fallback = seed) {
  const cache = readPricingFile(file, fallback);
  const entries = canonicalEntries(cache);
  return { version: hashEntries(entries), entries };
}

function priceVersion(file = priceFile(), fallback = seed) {
  return priceBundle(file, fallback).version;
}

function safePriceVersion(file = priceFile(), fallback = seed) {
  try {
    return priceVersion(file, fallback);
  } catch {
    return null;
  }
}

function validatePriceBundle(bundle) {
  if (!isPlainObject(bundle) || !validVersion(bundle.version) || !isPlainObject(bundle.entries)) {
    throw Error("Invalid price bundle.");
  }
  validatePricingCache(bundle.entries);
  const entries = canonicalEntries(bundle.entries);
  if (hashEntries(entries) !== bundle.version) {
    throw Error("Price bundle version mismatch.");
  }
  return { version: bundle.version, entries };
}

function shouldApplyEntry(current, incoming) {
  if (incoming === undefined || isDeepStrictEqual(current, incoming)) return false;
  // Never replace a complete local rate with null or a fallback estimate.
  if (incoming === null) return !hasBaseRates(current);
  if (isFallback(incoming) && current != null && !isFallback(current) && hasBaseRates(current)) {
    return false;
  }
  return true;
}

function applyPriceBundle(bundle, { file = priceFile(), fallback = seed } = {}) {
  const validated = validatePriceBundle(bundle);
  let updatedCount = 0;
  const result = writeCache(file, (cache) => {
    let changed = false;
    for (const [model, entry] of Object.entries(validated.entries)) {
      if (!shouldApplyEntry(cache[model], entry)) continue;
      cache[model] = entry;
      updatedCount++;
      changed = true;
    }
    return { changed };
  }, fallback);
  return { changed: result.changed, updatedCount, version: validated.version };
}

module.exports = {
  applyPriceBundle,
  priceBundle,
  priceVersion,
  safePriceVersion,
  validVersion,
  validatePriceBundle,
};
