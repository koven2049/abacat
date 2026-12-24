"use strict";

const { latest, get } = require("./ledger-store.js");
const { configuredProviders, formatOf } = require("./source-config.js");
const { isModelIdentifier } = require("./pricing.js");
const { isDisplayIdentifier } = require("./cli-io.js");
const { iterateRows } = require("./sqlite-rows.js");
const { addCache, cacheCounters, cacheForFact, emptyCache } = require("./cache-usage.js");
const observedUsage = Symbol("observedUsage");

const hourMs = 3_600_000;

function hourStart(ms) {
  // Setting local minutes would select the first of two repeated fall-back hours.
  const date = new Date(ms);
  return ms - date.getMinutes() * 60_000 - date.getSeconds() * 1000 - date.getMilliseconds();
}

function summarizeRowCost(row) {
  const dollarCost = Number.isFinite(row.costUSD) ? row.costUSD : null;
  if (typeof row.costPartial === "boolean") {
    return { costUSD: dollarCost, costPartial: row.costPartial };
  }
  const creditBased = ["qoder", "workbuddy"].includes(formatOf(row.source));
  const unknown = row.unknownPriceRequests ?? 0;
  // The ledger starts USD sums at zero, including rows with no dollar-priced requests.
  const knownZero = !creditBased && (unknown === 0 || row.requests > unknown);
  const costUSD = dollarCost === 0 && !knownZero ? null : dollarCost;
  return { costUSD, costPartial: creditBased || unknown > 0 || dollarCost === null };
}

function addTotals(row, fact, format) {
  row.requests += fact.requests ?? 1;
  row.totalTokens += fact.total;
  if (row.modelUsage) addModelUsage(row.modelUsage, fact);
  if (row.cache && fact.cache) addCache(row.cache, fact.cache);
  if (fact.cost != null) row.costUSD += fact.cost;
  else if (format !== "qoder" && format !== "workbuddy")
    row.unknownPriceRequests += Math.max(1, fact.requests ?? 1);
}

function validReportModel(model) {
  return isDisplayIdentifier(model) && isModelIdentifier(model) &&
    !/(?:^file:|(?:^|\/)\.{1,2}(?:\/|$)|\.(?:gguf|ggml|safetensors|onnx)$)/i.test(model.trim());
}

function validModelLabel(model) {
  return model === "unknown" || model === "<synthetic>" || validReportModel(model);
}

function addModelUsage(models, fact) {
  if (!Number.isSafeInteger(fact.total) || !validReportModel(fact.model)) return;
  let usage = models.get(fact.model);
  if (!usage) {
    usage = { totalTokens: 0, costUSD: null, costPartial: false };
    models.set(fact.model, usage);
  }
  usage.totalTokens += fact.total;
  if (Number.isFinite(fact.cost)) usage.costUSD = (usage.costUSD ?? 0) + fact.cost;
  else usage.costPartial = true;
}

function summarizeModels(models) {
  const tokens = [];
  const costs = [];
  for (const [model, usage] of models) {
    if (!Number.isSafeInteger(usage.totalTokens)) continue;
    const costUSD = Number.isFinite(usage.costUSD) ? usage.costUSD : null;
    tokens.push([model, usage.totalTokens]);
    costs.push([model, { costUSD, costPartial: costUSD === null || usage.costPartial }]);
  }
  return { modelTokens: Object.fromEntries(tokens), modelCosts: Object.fromEntries(costs) };
}

function summarizeHour(tools, includeCache = false) {
  let totalTokens = 0;
  let costUSD = tools.length ? null : 0;
  let costPartial = false;
  const cache = includeCache ? emptyCache() : null;
  if (cache && !tools.length) cache.savedUSD = 0;
  for (const tool of tools) {
    totalTokens += tool.totalTokens;
    if (tool.costUSD !== null) costUSD = (costUSD ?? 0) + tool.costUSD;
    costPartial ||= tool.costPartial;
    if (cache && tool.cache) addCache(cache, tool.cache);
  }
  return { totalTokens, costUSD, costPartial, ...(cache ? { cache } : {}) };
}

function hourlyTotals(sync, includeEarlier, cache = false) {
  const earlier = includeEarlier === true ? 25 : 0;
  const end = hourStart(sync) + hourMs;
  return hourBuckets({ start: end - (24 + earlier) * hourMs, end }, earlier, cache);
}

function hourBuckets({ start, end }, detailStart, cache, includeRequests = false) {
  const groups = Array.from({ length: Math.ceil((end - start) / hourMs) }, () => new Map());
  function add(fact) {
    const index = Math.floor((fact.time - start) / hourMs);
    const group = groups[index];
    if (!group) return;
    const { source } = fact;
    if (!group.has(source)) {
      group.set(source, { source, requests: 0, totalTokens: 0, costUSD: 0, unknownPriceRequests: 0,
        modelUsage: detailStart != null && index >= detailStart ? new Map() : undefined,
        cache: cache ? emptyCache() : null });
    }
    addTotals(group.get(source), fact, formatOf(source));
  }
  function toolTotals(row) {
    return { totalTokens: row.totalTokens, ...summarizeRowCost(row), ...(row.cache ? { cache: row.cache } : {}) };
  }
  function totals(group, index) {
    return {
      start: new Date(start + index * hourMs).toISOString(),
      ...summarizeHour(Array.from(group.values(), toolTotals), cache),
    };
  }
  function rows() {
    if (detailStart == null) return { hourly: groups.map(totals) };
    // Keep per-model prices alongside tool rows for snapshot compatibility.
    const recent = groups.slice(detailStart);
    const hourlyModelCosts = recent.map(() => ({}));
    const hourlyTools = recent.map((group, index) => Array.from(group.values(), (row) => {
      const { modelTokens, modelCosts } = summarizeModels(row.modelUsage);
      hourlyModelCosts[index][row.source] = modelCosts;
      return { source: row.source, ...toolTotals(row), modelTokens,
        ...(includeRequests ? { requests: row.requests } : {}) };
    }));
    const hourly = hourlyTools.map((tools, index) => ({
      start: new Date(start + (detailStart + index) * hourMs).toISOString(), ...summarizeHour(tools, cache),
    }));
    const result = { hourly, hourlyTools, hourlyModelCosts };
    if (detailStart) result.earlierHourly = groups.slice(0, detailStart).map(totals);
    return result;
  }
  return { start, end, add, rows };
}

function revisionAt(db, requested) {
  const rev = requested == null ? latest(db)?.id : Number(requested);
  if (!Number.isSafeInteger(rev) || !db.prepare("SELECT id FROM revisions WHERE id=?").get(rev))
    throw Error("No such ledger revision");
  return rev;
}
function normalizeSince(since) {
  const norm = since.replaceAll("-", "");
  if (norm && !/^\d{8}$/.test(norm)) throw Error("Expected --since YYYYMMDD");
  return norm;
}
function aggregateFacts(facts, {
  cmd = "daily", since = "", only, expand = false, cache = false, observeFact,
} = {}) {
  const filter = only ? new Set(only) : null;
  const groups = new Map();
  const days = new Map();
  const norm = normalizeSince(since);
  const formatDay = (ms) => {
    const d = new Date(ms),
      pad = (n) => String(n).padStart(2, "0");
    return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join("-");
  };
  function add(f) {
    if (filter && !filter.has(f.source)) return;
    const date = formatDay(f.time);
    if (date.replaceAll("-", "") < norm) return;
    if (!days.has(f.source)) days.set(f.source, new Set());
    days.get(f.source).add(date);
    if (cmd === "days") return;
    if (cache === true) observeFact?.(f, f.cache, f[observedUsage] ?? null);
    let period = date;
    if (cmd === "monthly") period = date.slice(0, 7);
    if (cmd === "hourly")
      period = date + " " + String(new Date(f.time).getHours()).padStart(2, "0") + ":00";
    const base = f.session || "(unknown)";
    const child = f.agent || (f.sidechain ? "sidechain" : "");
    const session = expand && child ? base + "/" + child : (!expand && f.parentSession) || base;
    const key = JSON.stringify([f.source, cmd === "session" ? session : period]);
    let row = groups.get(key);
    if (!row) {
      row = {
        source: f.source,
        date: period,
        models: new Set(),
        requests: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        costUSD: 0,
        unknownPriceRequests: 0,
      };
      if (cache === true) row.cache = emptyCache();
      if (cmd === "daily") row.modelUsage = new Map();
      if (cmd === "hourly") row.hour = period;
      if (cmd === "session") Object.assign(row, { session, title: session, directory: "-" });
      groups.set(key, row);
    }
    if (cmd === "session" && row.date < date) row.date = date;
    if (cmd !== "daily" || validModelLabel(f.model)) row.models.add(f.model);
    const format = formatOf(f.source);
    addTotals(row, f, format);
    row.inputTokens += f.input;
    row.outputTokens += f.output;
    row.cacheCreationTokens += f.write;
    row.cacheReadTokens += f.read;
    if (f.cost != null) {
      // Older Codex facts predate priceKey and used the model catalog.
      if ((format === "codex" && f.kind === "token_count" && f.priceKey !== null) ||
          (format === "opencode" && f.priceKey != null) ||
          (format === "antigravity" && f.kind === "request"))
        row.costBasis = "model-price-estimate";
    }
    if (f.credits != null) row.credits = (row.credits || 0) + f.credits;
    if (format === "qoder" && f.plan === "token-plan")
      row.tokenPlanRequests = (row.tokenPlanRequests || 0) + Math.max(1, f.requests ?? 1);
  }
  for (const fact of facts) add(fact);
  if (cmd === "days") {
    const all = [...new Set([...days.values()].flatMap((s) => [...s]))].sort();
    return {
      rows: [...days].map(([source, set]) => {
        const d = [...set].sort();
        return { source, days: d.length, first: d[0], last: d.at(-1) };
      }),
      unionDays: all.length,
      first: all[0] || "-",
      last: all.at(-1) || "-",
    };
  }
  const rows = [...groups.values()]
    .map(({ modelUsage, models, ...row }) => ({
      ...row,
      models: [...models].sort(),
      ...(modelUsage ? summarizeModels(modelUsage) : {}),
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source));
  return { rows };
}

function* readFacts(db, table, filter, bindings, { readCache, evidence, observe }, order = "") {
  const withEvidence = table === "facts" && evidence;
  const columns = withEvidence
    ? "facts.payload, facts.since_rev, json_extract(e.payload,'$.usage') AS usage" : table + ".payload";
  const join = withEvidence
    ? " LEFT JOIN evidence e ON e.id=json_extract(facts.payload,'$.selectedEvidenceId') AND e.source=facts.source" : "";
  const rows = db.prepare(`SELECT ${columns} FROM ${table}${join} WHERE ${filter}${order}`);
  for (const row of iterateRows(rows, ...bindings)) {
    const fact = JSON.parse(row.payload);
    if (readCache) {
      const usage = row.usage ? JSON.parse(row.usage) : null;
      fact.cache = readCache(fact, row.since_rev, usage);
      if (observe) fact[observedUsage] = usage;
    }
    yield fact;
  }
}

function* factsAt(db, revision, projection) {
  yield* readFacts(db, "facts", "since_rev<=? AND (until_rev IS NULL OR until_rev>?)",
    [revision, revision], projection);
  yield* readFacts(db, "adjustments", "id<=? AND (undone IS NULL OR undone>?)",
    [revision, revision], projection);
}

function dayBounds({ from, to }) {
  // Local calendar days can be 23 or 25 hours. Compare both local midnights.
  const start = Date.parse(from + "T00:00:00");
  const nextDay = new Date(Date.parse(to) + 86_400_000).toISOString().slice(0, 10);
  const end = Date.parse(nextDay + "T00:00:00");
  return { start, end };
}

function* factsWithin(db, { start, end }, hours, projection) {
  // A one-day or historical report can still request the current hourly series.
  const extra = hours && (hours.end < start || hours.start > end);
  if (hours && !extra) {
    start = Math.min(start, hours.start);
    end = Math.max(end, hours.end);
  }
  const bounds = extra ? [start, end, hours.start, hours.end] : [start, end];
  for (const [table, status] of [["facts", "until_rev"], ["adjustments", "undone"]]) {
    const time = `json_extract(${table}.payload,'$.time')`;
    // Each arm must imply the partial index predicate for SQLite's OR planner.
    const within = `${status} IS NULL AND ${time}>=? AND ${time}<?`;
    const filter = extra ? `(${within}) OR (${within})` : within;
    yield* readFacts(db, table, filter, bounds, projection,
      ` ORDER BY ${table}.rowid`);
  }
}

function* collectHours(facts, hours, range) {
  for (const fact of facts) {
    hours.add(fact);
    if (!range || (fact.time >= range.start && fact.time < range.end)) yield fact;
  }
}

function query(db, opts = {}) {
  const { cmd = "daily", since = "", asOf, day, dateRange = day ? { from: day, to: day } : null } = opts;
  db.exec("BEGIN");
  try {
    const revision = revisionAt(db, asOf);
    const sync = Number(get(db, "last_sync"));
    const range = dateRange && asOf == null ? dayBounds(dateRange) : null;
    const cache = opts.cache === true && cmd !== "days";
    const countsOnly = cache && opts.cacheCountsOnly === true;
    const observe = cache && typeof opts.observeFact === "function";
    const projection = {
      readCache: !cache ? null : countsOnly ? cacheCounters : cacheForFact(db),
      // Session diagnostics still need reasoning tokens from the usage evidence.
      evidence: cache && (!countsOnly || opts.includeReasoning),
      observe,
    };
    let hours;
    if (opts.hourlyDay) {
      const day = { from: opts.hourlyDay, to: opts.hourlyDay };
      hours = hourBuckets(dayBounds(day), 0, cache, true);
    } else if (opts.calendarHours && range) {
      hours = hourBuckets(range, null, cache);
    } else if (opts.hourly) {
      hours = hourlyTotals(sync, opts.earlierHourly, cache);
    }
    const facts = range ? factsWithin(db, range, hours, projection) : factsAt(db, revision, projection);
    let result;
    if (opts.cacheGroupsOnly && observe && range && !hours) {
      for (const fact of facts) opts.observeFact(fact, fact.cache);
      result = { rows: [] };
    } else {
      result = aggregateFacts(hours ? collectHours(facts, hours, range) : facts, opts);
    }
    if (cmd === "days") return result;
    const identity = db.prepare("SELECT tenant_id,ledger_id FROM identity").get();
    return {
      generatedAt: new Date().toISOString(),
      granularity: cmd,
      since: since || null,
      revision,
      ...identity,
      lastSync: new Date(sync).toISOString(),
      ...(hours ? hours.rows() : {}),
      ...(get(db, "rules_pending") === "1" ? { rulesPending: true } : {}),
      rows: result.rows,
      failed: [],
    };
  } finally {
    db.exec("COMMIT");
  }
}
function sourceStatus(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='collector_sources'").get();
  const reports = exists ? db.prepare("SELECT * FROM collector_sources").all() : [];
  const byId = new Map(reports.map((row) => [row.id, row]));
  const configured = new Map(configuredProviders().map((provider) => [provider.id, provider]));
  const ids = new Set([...configured.keys(), ...byId.keys()]);
  return [...ids].map((id) => {
    const row = byId.get(id);
    const disabled = configured.get(id)?.disabled ?? !configured.has(id);
    return {
      id, lastCollected: row?.last_collected ?? null,
      status: disabled ? "disabled" : row?.status ?? "waiting",
      issues: row && !disabled ? JSON.parse(row.issues) : {},
    };
  });
}

module.exports = {
  aggregateFacts, dayBounds, hourlyTotals, hourMs, hourStart, normalizeSince, query, revisionAt, sourceStatus,
  summarizeHour, summarizeRowCost, validModelLabel, validReportModel,
};
