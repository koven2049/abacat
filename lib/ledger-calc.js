"use strict";

const { num, isOpenAiModel, isPricingEntry, usableOpenAi } = require("./pricing.js");

const { getProvider } = require("../providers");

function snapshotSize(u) {
  return (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

function prefer(candidate, current) {
  if (candidate.source === "codex") {
    const hasDelta = candidate.usage.hasLast !== false;
    const otherHasDelta = current.usage.hasLast !== false;
    if (hasDelta !== otherHasDelta) return hasDelta;
    const hasUsage = snapshotSize(candidate.usage) > 0;
    const otherHasUsage = snapshotSize(current.usage) > 0;
    if (hasUsage !== otherHasUsage) return hasUsage;
    // Keep the original event's billing time on a repeated quota snapshot.
    if (candidate.time !== current.time) return candidate.time < current.time;
  } else {
    if (candidate.source === "claude") {
      const n = snapshotSize(candidate.usage),
        m = snapshotSize(current.usage);
      if (n > 0 !== m > 0) return n > 0;
      if (candidate.time === current.time && n !== m) return n > m;
    }
    if (candidate.time !== current.time) return candidate.time > current.time;
  }
  if (candidate.origin !== current.origin) return candidate.origin < current.origin;
  return candidate.position > current.position;
}

function counters(source, kind, u) {
  if (source === "zcode")
    return {
      input: u.input_tokens,
      output: u.output_tokens,
      cacheRead: u.cache_read_input_tokens,
      cacheWrite: u.cache_creation_input_tokens,
      inputIncludesCache: true,
    };
  if (source === "dsh")
    return {
      input: kind === "projection" ? u.uncachedInputTokens : u.inputTokens,
      output: u.outputTokens,
      cacheRead: u.cacheReadTokens,
      cacheWrite: u.cacheWriteTokens,
    };
  return u;
}

function antigravityModel(model) {
  if (model?.toLowerCase() === "gemini-pro-orchestrator-neon") return "gemini-4-neon";
  return model;
}

function pricingTable(prices) {
  const table = new Map();
  for (const [name, price] of Object.entries(prices ?? {})) {
    if (!isPricingEntry(price)) continue;
    if (isOpenAiModel(name) && !usableOpenAi(price)) continue;
    if (!Object.keys(price).some((k) => k.includes("_cost_per_token") && num(price[k]) != null)) continue;
    const thresholds = [];
    for (const key of Object.keys(price)) {
      const match = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key);
      if (match && Number.isSafeInteger(Number(match[1]) * 1000)) thresholds.push(Number(match[1]));
    }
    table.set(name.toLowerCase(), { price, thresholds: thresholds.sort((a, b) => b - a) });
  }
  return table;
}

function resolvePriceKey(table, model, provider) {
  const key = String(model).toLowerCase();
  const suffix = "-tiered-high";
  const candidates = key.endsWith(suffix) && key.length > suffix.length
    ? [key, key.slice(0, -suffix.length)]
    : [key];
  for (const candidate of candidates) {
    const qualified = provider && provider.toLowerCase() + "/" + candidate;
    if (qualified && table.has(qualified)) return qualified;
    if (table.has(candidate)) return candidate;
    if (isOpenAiModel(candidate)) {
      const alias = candidate.startsWith("openai/") ? candidate.slice(7) : "openai/" + candidate;
      if (table.has(alias)) return alias;
    }
  }
  return null;
}

const serviceTierSuffixes = new Map([
  ["priority", "_priority"],
  ["ultrafast", "_ultrafast"],
  ["flex", "_flex"],
  ["batch", "_batches"],
]);

function modelRates({ price, thresholds }, context, serviceTier, at = Date.now()) {
  // Effective dates are inclusive UTC dates in chronological order.
  const period = price.effective_rates?.findLast((p) => Date.parse(p.from) <= at);
  if (period) price = { ...price, ...period };
  const tier = serviceTierSuffixes.get(serviceTier === "ultra_fast" ? "ultrafast" : serviceTier) ?? "";
  const threshold = thresholds.find((k) => context > k * 1000);
  const contextSuffix = threshold ? "_above_" + threshold + "k_tokens" : "";
  const rate = (field) => num(price[field + contextSuffix + tier]) ?? num(price[field + tier]);
  const input = rate("input_cost_per_token");
  return {
    input,
    output: rate("output_cost_per_token"),
    read: rate("cache_read_input_token_cost") ?? input,
    write: rate("cache_creation_input_token_cost") ?? input,
    write1h: rate("cache_creation_input_token_cost_above_1hr"),
    fastMultiplier: num(price.provider_specific_entry?.fast) ?? 1,
  };
}

function costFor(row, entry, tokens) {
  const u = row.usage;
  if (u.billable === false) return 0;
  const provided = num(u.providerCost) ?? num(u.cost?.total);
  if (provided != null) return provided;
  if (!entry) return null;

  const { input, read, write, output } = tokens;
  const serviceTier = row.source === "codex" && u.serviceTier === "fast" ? "priority" : u.serviceTier;
  const rates = modelRates(entry, input + read + write, serviceTier, row.time);
  const longWrite = Math.min(write, u.cacheWrite1h ?? 0);
  const portions = [
    [input, rates.input],
    [output, rates.output],
    [read, rates.read],
    [write - longWrite, rates.write],
    [longWrite, rates.write1h],
  ];
  if (portions.some(([count, value]) => count > 0 && value == null)) return null;
  const cost = portions.reduce((sum, [count, value]) => sum + count * (value ?? 0), 0);
  return num(cost * (u.speed === "fast" ? rates.fastMultiplier : 1));
}

function addEvidence(group, row) {
  if (row._id != null) group.evidenceIds.push(row._id);
  if (prefer(row, group.row)) group.row = row;
}

function newGroup(key, row) {
  return { key, row, evidenceIds: row._id == null ? [] : [row._id] };
}

function* consecutiveGroups(rows) {
  let group;
  for (const row of rows) {
    const key = getProvider(row.source).dedupe(row);
    if (group?.key === key) addEvidence(group, row);
    else {
      if (group) yield group;
      group = newGroup(key, row);
    }
  }
  if (group) yield group;
}

function orderedGroups(rows) {
  const byKey = new Map();
  for (const row of rows) {
    const key = getProvider(row.source).dedupe(row);
    const group = byKey.get(key);
    if (group) addEvidence(group, row);
    else byKey.set(key, newGroup(key, row));
  }
  return [...byKey.values()].sort(
    (a, b) =>
      a.row.time - b.row.time || a.row.position - b.row.position || a.key.localeCompare(b.key),
  );
}

function* calculate(rows, prices, { grouped = false } = {}) {
  const groups = grouped ? consecutiveGroups(rows) : orderedGroups(rows);
  const priceMap = pricingTable(prices);
  const previous = new Map();
  const detailBySession = new Map();
  const dshCounters = ["input", "output", "cacheRead", "cacheWrite"];
  for (const { row, evidenceIds } of grouped ? [] : groups) {
    if (row.source !== "dsh" || row.kind !== "request") continue;
    const usage = counters(row.source, row.kind, row.usage);
    if (!dshCounters.some((field) => usage[field] > 0)) continue;
    let detail = detailBySession.get(row.session);
    if (!detail) {
      detail = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, evidenceIds: [] };
      detailBySession.set(row.session, detail);
    }
    for (const field of dshCounters) detail[field] += usage[field] ?? 0;
    for (const id of evidenceIds) detail.evidenceIds.push(id);
    detail.requests++;
  }
  for (const { row, key, evidenceIds } of groups) {
    const { source, time, model: responseModel, session, kind, usage } = row;
    const model = source === "antigravity" ? antigravityModel(responseModel) : responseModel;
    let u = counters(source, kind, usage);
    let requests = 1;
    let provenance = evidenceIds;
    if (source === "dsh" && kind === "projection") {
      const detail = detailBySession.get(session);
      // A projection can be older than the detail. A deficit in any category
      // makes the projection unsafe to use as a cumulative billing snapshot.
      if (detail && dshCounters.some((field) => (u[field] ?? 0) < detail[field])) continue;
      if (detail) {
        for (const field of dshCounters) u[field] = (u[field] ?? 0) - detail[field];
        provenance = evidenceIds.concat(detail.evidenceIds);
      }
      requests = Math.max(0, (usage.steps || 1) - (detail?.requests ?? 0));
    }
    if (source === "codex" && usage.cumulative) {
      const cumulative = usage.cumulative;
      const prior = previous.get(session);
      if (usage.hasLast === false) {
        // A new sequence can start after a reset. A negative delta is never billable.
        const baseline = prior && cumulative.total >= prior.total ? prior : {};
        u = { ...usage };
        for (const field of ["input", "output", "cacheRead", "cacheWrite"])
          u[field] = Math.max(0, (cumulative[field] ?? 0) - (baseline[field] ?? 0));
      }
      previous.set(session, cumulative);
    }
    let input = u.input ?? 0,
      read = u.cacheRead ?? 0,
      write = u.cacheWrite ?? 0;
    if (u.inputIncludesCache || source === "codex" || source === "workbuddy") {
      read = Math.min(read, input);
      write = Math.min(write, input - read);
      input -= read + write;
    }
    const output = u.output ?? 0;
    const total = input + read + write + output;
    const credits = num(usage.credits) ?? 0;
    // 空/失败记录不落账；例外：qoder ≥1.1.86 降级行（usage.degraded）本地无
    // token/credits，只有请求数有意义，不能当空行丢弃。
    if (
      total === 0 &&
      credits === 0 &&
      !(usage.providerCost > 0 || usage.cost?.total > 0) &&
      source !== "zcode" &&
      !usage.degraded
    )
      continue;
    const providerPricing = source === "codex" || source === "opencode";
    const provider = providerPricing ? usage.provider : undefined;
    let priceKey = resolvePriceKey(priceMap, model, source === "antigravity" ? source : provider);
    let entry = priceMap.get(priceKey);
    const displayName = entry?.price.model_display_name;
    // Orchestrator IDs describe a role and can outlive its underlying model.
    if (source === "antigravity" && displayName && usage.raw?.modelDisplayName !== displayName) {
      priceKey = resolvePriceKey(priceMap, model);
      entry = priceMap.get(priceKey);
    }
    const cost = getProvider(source).price(row, entry, {
      input,
      read,
      write,
      output,
    });
    const usesCatalog = cost != null && usage.billable !== false &&
      num(usage.providerCost) == null && num(usage.cost?.total) == null;
    yield {
      key,
      source,
      time,
      model,
      ...(model !== responseModel ? { responseModel } : {}),
      session,
      kind,
      input,
      output,
      read,
      write,
      total,
      cost,
      ...(providerPricing ? { provider, priceKey: usesCatalog ? priceKey : null } : {}),
      ...(source === "antigravity" && usesCatalog && (model !== responseModel || entry?.price.estimated_model)
        ? { priceKey, estimatedModel: entry.price.estimated_model ?? model } : {}),
      credits,
      plan: usage.plan,
      parentSession: usage.parentSession,
      agent: usage.agent,
      sidechain: usage.sidechain,
      requests,
      ...(kind === "projection" ? { estimatedGranularity: "session" } : {}),
      selectedEvidenceId: row._id ?? null,
      evidenceIds: provenance.sort((a, b) => a - b),
    };
  }
}

module.exports = { antigravityModel, calculate, costFor, pricingTable, resolvePriceKey, modelRates, serviceTierSuffixes };
