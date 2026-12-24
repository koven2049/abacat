"use strict";

const { createHash } = require("node:crypto");
const { platformCollectors } = require("./agent-platforms.js");

const maxSnapshotBytes = 16 * 1024 * 1024;
const snapshotDays = 90;
const maxTaskSessions = 20000;
const dayMs = 86_400_000;
const fullEveryMs = 7 * dayMs;
const hourMs = 3_600_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isLedgerId = (id) => typeof id === "string" && uuid.test(id);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function isDay(day) {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

function validCost(row) {
  return typeof row.costPartial === "boolean" &&
    (Number.isFinite(row.costUSD) || (row.costUSD === null && row.costPartial));
}

function validAmounts(row) {
  return Number.isSafeInteger(row.totalTokens) && validCost(row);
}

function validCache(value) {
  return isObject(value) && Object.keys(value).length === 5 && typeof value.partial === "boolean" &&
    [value.input, value.read, value.write].every(Number.isSafeInteger) &&
    (Number.isFinite(value.savedUSD) || value.savedUSD === null);
}

const sessionFields = new Set(["key", "model", "lastActive", "totalTokens", "outputTokens",
  "requests", "costUSD", "costPartial", "cache", "reasoningTokens", "entryPoint"]);

function validSessionUsage(entries, date) {
  const { validReportModel } = require("./ledger-query.js");
  const midnight = Date.parse(date);
  // Days are local to the sender. A UTC timestamp can lie on an adjacent day.
  return Array.isArray(entries) && entries.every(row =>
    isObject(row) && Object.keys(row).every(key => sessionFields.has(key)) &&
    (row.entryPoint === undefined || platformCollectors.has(row.entryPoint)) &&
    typeof row.key === "string" && /^[0-9a-f]{32}$/.test(row.key) &&
    (row.model === null || validReportModel(row.model)) &&
    Number.isSafeInteger(row.lastActive) && row.lastActive >= midnight - 14 * hourMs &&
    row.lastActive < midnight + 36 * hourMs && validAmounts(row) && validCache(row.cache) &&
    [row.outputTokens, row.requests].every(Number.isSafeInteger) &&
    row.cache.input + row.cache.read + row.cache.write + row.outputTokens === row.totalTokens &&
    (row.reasoningTokens === undefined || (Number.isSafeInteger(row.reasoningTokens) &&
      row.reasoningTokens >= 0 && row.reasoningTokens <= row.outputTokens)));
}

const metricKeys = new Set(["key", "dayStart", "dayEnd", "startMs", "endMs", "durationMs",
  "waitMs", "decodeMs", "decodeTokens", "phases", "context"]);
const phaseKeys = new Set(["tool", "wait", "reasoning", "arguments", "reply", "other"]);
const nonnegative = n => Number.isSafeInteger(n) && n >= 0;

function validSessionMetrics(metrics, row) {
  if (!Array.isArray(metrics) || !Array.isArray(row.sessionUsage)) return false;
  const keys = new Set(row.sessionUsage.map(s => s.key));
  const midnight = Date.parse(row.date);
  return metrics.every(item => {
    if (!isObject(item) || !Object.keys(item).every(key => metricKeys.has(key)) || !keys.delete(item.key)) return false;
    const { dayStart, dayEnd, startMs, endMs, context, phases } = item;
    if (!Number.isSafeInteger(dayStart) || !Number.isSafeInteger(dayEnd) ||
        dayStart < midnight - 14 * hourMs || dayStart > midnight + 12 * hourMs ||
        dayEnd - dayStart < 22 * hourMs || dayEnd - dayStart > 26 * hourMs) return false;
    if ((startMs !== undefined || endMs !== undefined) &&
        (!nonnegative(startMs) || !nonnegative(endMs) || startMs < dayStart || endMs > dayEnd || endMs <= startMs))
      return false;
    for (const key of ["durationMs", "waitMs", "decodeMs", "decodeTokens"])
      if (item[key] !== undefined && !nonnegative(item[key])) return false;
    if ((item.decodeMs === undefined) !== (item.decodeTokens === undefined)) return false;
    if (phases !== undefined && (!isObject(phases) ||
        !Object.entries(phases).every(([name, ms]) => phaseKeys.has(name) && nonnegative(ms)))) return false;
    return context === undefined || (isObject(context) && Object.keys(context).every(k => ["at", "used", "limit"].includes(k))
      && nonnegative(context.used) && nonnegative(context.at) && context.at >= dayStart && context.at < dayEnd
      && (context.limit === undefined || (nonnegative(context.limit) && context.limit > 0)));
  });
}

const taskKeys = new Set(["key", "source", "project", "projectKind",
  "category", "parent", "firstAt", "lastAt", "turnsKnown", "turns"]);
const taskKey = /^[0-9a-f]{32}$/;
const projectKey = /^[0-9a-f]{16}$/;

// Task metadata crosses devices without titles, paths or prompt text.
function validTaskSessions(list) {
  if (!Array.isArray(list) || list.length > maxTaskSessions) return false;
  const seen = new Set();
  for (const item of list) {
    if (!isObject(item) || Object.keys(item).some(key => !taskKeys.has(key))) return false;
    if (typeof item.key !== "string" || !taskKey.test(item.key) || seen.has(item.key)) return false;
    if (typeof item.source !== "string" || !/^[\w-]{1,40}$/.test(item.source)) return false;
    if (item.project === null) {
      if (item.projectKind !== null) return false;
    } else if (typeof item.project !== "string" || !projectKey.test(item.project) ||
      !["git", "dir"].includes(item.projectKind)) return false;
    if (!Number.isInteger(item.category) || item.category < 0 || item.category > 6) return false;
    if (item.parent !== null && (typeof item.parent !== "string" || !taskKey.test(item.parent))) return false;
    if (!Number.isSafeInteger(item.firstAt) || item.firstAt < 0 ||
        !Number.isSafeInteger(item.lastAt) || item.lastAt < item.firstAt) return false;
    if (typeof item.turnsKnown !== "boolean" || !isObject(item.turns)) return false;
    const days = Object.entries(item.turns);
    if (days.length > 400 || !days.every(([day, count]) => isDay(day) &&
      Number.isSafeInteger(count) && count >= 0 && count < 1_000_000)) return false;
    seen.add(item.key);
  }
  return true;
}

function validModels(models, legacyLabels = false) {
  const { validReportModel } = require("./ledger-query.js");
  return isObject(models) &&
    Object.entries(models).every(([model, count]) => Number.isSafeInteger(count) &&
      (legacyLabels || validReportModel(model)));
}

function validModelCosts(modelTokens, modelCosts) {
  return isObject(modelTokens) && isObject(modelCosts) &&
    Object.keys(modelCosts).length === Object.keys(modelTokens).length &&
    Object.entries(modelCosts).every(([id, cost]) => Object.hasOwn(modelTokens, id) &&
      isObject(cost) && Object.keys(cost).length === 2 && validCost(cost));
}

function validHourRows(rows, start, length) {
  if (!Array.isArray(rows) || rows.length !== length) return false;
  for (const [index, row] of rows.entries()) {
    if (!isObject(row) || Object.keys(row).length !== 4 || typeof row.start !== "string" ||
        Date.parse(row.start) !== start + index * hourMs || row.start !== new Date(row.start).toISOString() ||
        !validAmounts(row)) return false;
  }
  return true;
}

function validHourly(hourly, lastSync) {
  if (!Array.isArray(hourly) || hourly.length !== 24 || typeof hourly.at(-1)?.start !== "string" ||
      typeof lastSync !== "string") return false;
  const end = Date.parse(hourly.at(-1).start);
  const sync = Date.parse(lastSync);
  // UTC hour starts can fall on quarter-hour boundaries in the sender's time zone.
  if (!(end <= sync && sync < end + hourMs) || end % (hourMs / 4) !== 0) return false;
  return validHourRows(hourly, end - 23 * hourMs, 24);
}

function validEarlierHourly(earlierHourly, hourly) {
  return validHourRows(earlierHourly, Date.parse(hourly?.[0]?.start) - 25 * hourMs, 25);
}

function validHourlyTools(hourlyTools, hourly, hourlyModelCosts) {
  if (!Array.isArray(hourlyTools) || hourlyTools.length !== 24 || !Array.isArray(hourly) || hourly.length !== 24)
    return false;
  if (hourlyModelCosts !== undefined && (!Array.isArray(hourlyModelCosts) || hourlyModelCosts.length !== 24))
    return false;
  const { formatOf } = require("./source-config.js");
  const { summarizeHour } = require("./ledger-query.js");
  return hourlyTools.every((tools, index) => {
    const hour = hourly[index];
    if (!Array.isArray(tools) || !isObject(hour)) return false;
    const costs = hourlyModelCosts?.[index];
    if (hourlyModelCosts && (!isObject(costs) || Object.keys(costs).length !== tools.length)) return false;
    const seen = new Set();
    for (const tool of tools) {
      if (!isObject(tool) || Object.keys(tool).length !== 5 || !formatOf(tool.source) || seen.has(tool.source) ||
          !validAmounts(tool) || !validModels(tool.modelTokens) ||
          (costs && !validModelCosts(tool.modelTokens, costs[tool.source]))) return false;
      seen.add(tool.source);
    }
    // Corrections and facts without a known model can leave some tokens unattributed.
    const totals = summarizeHour(tools);
    return totals.totalTokens === hour.totalTokens && totals.costUSD === hour.costUSD &&
      totals.costPartial === hour.costPartial;
  });
}

function checkSnapshot(report, { version, ledgerId, localId, ssh = false } = {}, legacyDailyLabels = false) {
  const valid = isObject(report) && isLedgerId(report.ledger_id) &&
    (ledgerId === undefined || report.ledger_id === ledgerId) && report.ledger_id !== localId &&
    typeof report.lastSync === "string" && Number.isFinite(Date.parse(report.lastSync)) &&
    Number.isSafeInteger(report.revision) && report.revision >= 1 && Array.isArray(report.rows);
  if (!valid || (![1, 2, 3].includes(version)) || (ssh &&
      (report.granularity !== "daily" || report.since !== null || !isLedgerId(report.tenant_id)))) {
    throw new Error("Invalid daily snapshot.");
  }
  const window = version >= 2 ? report.window : undefined;
  if (window !== undefined && window !== null &&
      (!isObject(window) || !isDay(window.from) || !isDay(window.to) || window.from > window.to)) {
    throw new Error("Invalid daily snapshot window.");
  }
  if (version >= 2 && window === undefined) throw new Error("Missing daily snapshot window.");
  const part = version === 3 ? report.part : undefined;
  if (version === 3 && (!window || !report.rows.length || !isObject(part) ||
      !Number.isSafeInteger(part.count) || part.count < 2 ||
      !Number.isSafeInteger(part.index) || part.index < 0 || part.index >= part.count)) {
    throw new Error("Invalid daily snapshot part.");
  }
  const details = report.hourlyTools !== undefined || report.hourlyModelCosts !== undefined;
  const earlier = report.earlierHourly !== undefined;
  const cache = report.hourlyCache;
  if ((report.hourly !== undefined || details || earlier || cache !== undefined) &&
      (version === 1 || (part && part.index !== part.count - 1) || !validHourly(report.hourly, report.lastSync) ||
       (cache !== undefined && (!Array.isArray(cache) || cache.length !== 24 ||
         !cache.every(row => row === null || validCache(row)))) ||
       (earlier && !validEarlierHourly(report.earlierHourly, report.hourly)) ||
       (details && !validHourlyTools(report.hourlyTools, report.hourly, report.hourlyModelCosts)))) {
    throw new Error("Invalid hourly snapshot.");
  }

  if (report.taskSessions !== undefined && !validTaskSessions(report.taskSessions)) {
    throw new Error("Invalid task metadata.");
  }
  const { formatOf } = require("./source-config.js");
  const { validModelLabel } = require("./ledger-query.js");
  const seen = new Set();
  for (const row of report.rows) {
    if (!isObject(row) || !isDay(row.date) || !formatOf(row.source) ||
        !Number.isSafeInteger(row.totalTokens) || !(row.costUSD === null || Number.isFinite(row.costUSD)) ||
        (row.costPartial !== undefined && !validCost(row)) ||
        (window && (row.date < window.from || row.date > window.to)) ||
        ((ssh || row.models !== undefined) &&
         (!Array.isArray(row.models) || !row.models.every((name) =>
           legacyDailyLabels ? typeof name === "string" : validModelLabel(name))))) {
      throw new Error("Invalid daily snapshot row.");
    }
    if (row.credits !== undefined && !Number.isFinite(row.credits)) throw new Error("Invalid daily snapshot count.");
    for (const key of ["requests", "tokenPlanRequests", "unknownPriceRequests", "inputTokens", "outputTokens",
      "cacheCreationTokens", "cacheReadTokens", "cacheWrite1hTokens"]) {
      if (row[key] !== undefined && !Number.isSafeInteger(row[key])) throw new Error("Invalid daily snapshot count.");
    }
    if (row.modelTokens !== undefined && !validModels(row.modelTokens, legacyDailyLabels)) {
      throw new Error("Invalid daily snapshot model counts.");
    }
    if (row.modelCosts !== undefined && !validModelCosts(row.modelTokens, row.modelCosts)) {
      throw new Error("Invalid daily snapshot model costs.");
    }
    if (row.cache !== undefined && !validCache(row.cache)) throw new Error("Invalid daily cache totals.");
    if (row.sessionUsage !== undefined && !validSessionUsage(row.sessionUsage, row.date))
      throw new Error("Invalid session totals.");
    if (row.sessionMetrics !== undefined && !validSessionMetrics(row.sessionMetrics, row))
      throw new Error("Invalid session metrics.");
    const key = row.date + ":" + row.source;
    if (seen.has(key)) throw new Error("Duplicate daily snapshot row.");
    seen.add(key);
  }
  return { window, part };
}

function validateSnapshot(report, options) {
  return checkSnapshot(report, options);
}

// Use after authenticating the sender. acceptSnapshot strips legacy daily labels before writing.
function validateReceivedSnapshot(report, options) {
  if (report?.taskNames !== undefined || report?.toolStats !== undefined)
    throw Error("Invalid private snapshot fields.");
  return checkSnapshot(report, options, true);
}

function redactModelMap(models) {
  const { validReportModel } = require("./ledger-query.js");
  return Object.fromEntries(Object.entries(models).filter(([name]) => validReportModel(name)));
}

function redactModelRow(row) {
  const { validModelLabel } = require("./ledger-query.js");
  const { cache, sessionUsage, sessionMetrics, ...base } = row;
  const sessions = sessionUsage && validSessionUsage(sessionUsage, row.date);
  return {
    ...base,
    ...(validCache(cache) ? { cache } : {}),
    ...(sessions ? { sessionUsage } : {}),
    ...(sessions && sessionMetrics && validSessionMetrics(sessionMetrics, row) ? { sessionMetrics } : {}),
    ...(Array.isArray(row.models) ? { models: row.models.filter(validModelLabel) } : {}),
    ...(isObject(row.modelTokens) ? { modelTokens: redactModelMap(row.modelTokens) } : {}),
    ...(isObject(row.modelCosts) ? { modelCosts: redactModelMap(row.modelCosts) } : {}),
  };
}

// Reports accepted by older receivers can also contain private model names in hourly detail.
function redactSnapshotModels(report) {
  const { hourlyCache, ...base } = report;
  return {
    ...base,
    ...(Array.isArray(hourlyCache) && hourlyCache.length === 24 &&
      hourlyCache.every(row => row === null || validCache(row)) ? { hourlyCache } : {}),
    rows: report.rows.map(redactModelRow),
    ...(report.hourlyTools ? { hourlyTools: report.hourlyTools.map((tools) => tools.map(redactModelRow)) } : {}),
    ...(report.hourlyModelCosts ? {
      hourlyModelCosts: report.hourlyModelCosts.map((costs) =>
        Object.fromEntries(Object.entries(costs).map(([source, models]) => [source, redactModelMap(models)]))),
    } : {}),
  };
}

function compareVersion(a, b) {
  return Date.parse(a.lastSync) - Date.parse(b.lastSync) || a.revision - b.revision;
}

function mergeRows(previous, current, window) {
  if (window === null || !previous?.length) return current.map(redactModelRow);
  const rows = new Map();
  for (const row of previous) {
    if (!window || row.date < window.from || row.date > window.to) {
      rows.set(row.date + ":" + row.source, row);
    }
  }
  for (const row of current) rows.set(row.date + ":" + row.source, row);
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source))
    .map(redactModelRow);
}

// Sources can rotate while their billed usage is still in the snapshot.
// New records win. Only recover anonymous entries matching recent usage.
function mergeTasks(previous, report, rows) {
  if (!previous?.taskSessions?.length || previous.ledger_id !== report.ledger_id) return {};
  // Older clients and size-limited payloads may omit both optional lists.
  if (report.taskSessions === undefined) return { taskSessions: previous.taskSessions };
  const current = report.taskSessions;
  const missing = new Map(previous.taskSessions.map(item => [item.key, item]));
  for (const item of current) missing.delete(item.key);
  if (!missing.size || current.length >= maxTaskSessions) return {};
  const { sessionId } = require("./session-report.js");
  const cutoff = Date.parse(report.lastSync) - snapshotDays * 24 * hourMs;
  const retained = [];
  for (const row of rows) {
    if (!row.sessionUsage || Date.parse(row.date) + 24 * hourMs < cutoff) continue;
    for (const entry of row.sessionUsage) {
      const key = sessionId(report.ledger_id, row.source, entry.key);
      const item = missing.get(key);
      if (item?.source !== row.source) continue;
      retained.push(item);
      missing.delete(key);
    }
    if (!missing.size) break;
  }
  if (!retained.length) return {};
  retained.sort((a, b) => b.lastAt - a.lastAt);
  return { taskSessions: current.concat(retained.slice(0, maxTaskSessions - current.length)) };
}

// Keep multipart data separate from the visible report until the final receipt.
function acceptSnapshot(previous, staged, report, { window, part }) {
  const order = previous ? compareVersion(report, previous) : 1;
  const stageOrder = staged ? compareVersion(report, staged) : 1;
  if (!part) {
    if (stageOrder < 0 || (stageOrder === 0 && window !== null)) {
      throw new SnapshotConflict("A newer complete snapshot is still being uploaded.");
    }
    if (order < 0 || (order === 0 && (window !== null || previous._snapshot?.full))) return {};
    const rows = mergeRows(previous?.rows, report.rows, window);
    return { report: { ...report, ...mergeTasks(previous, report, rows), rows,
      _snapshot: { full: window === null } }, stage: null };
  }
  if (order < 0 || stageOrder < 0) return { accepted: false, complete: false };
  // Keep the digest compatible with parts staged before model labels were filtered.
  const content = [window, report.rows];
  if (report.hourly) content.push(report.hourly);
  if (report.hourlyTools) content.push(report.hourlyTools);
  if (report.hourlyModelCosts) content.push(report.hourlyModelCosts);
  if (report.earlierHourly) content.push(report.earlierHourly);
  if (report.hourlyCache) content.push(report.hourlyCache);
  const digest = createHash("sha256").update(JSON.stringify(content)).digest("hex");
  if (order === 0 && previous._snapshot?.parts) {
    const parts = previous._snapshot.parts;
    if (parts.length !== part.count || parts[part.index].digest !== digest) {
      throw new SnapshotConflict("Snapshot conflicts with a completed upload.");
    }
    return { accepted: true, complete: true };
  }
  const stage = stageOrder === 0 ? staged : { ledger_id: report.ledger_id, lastSync: report.lastSync,
    revision: report.revision, count: part.count, parts: [], rows: [] };
  if (stage.count !== part.count || stage.ledger_id !== report.ledger_id ||
      part.index > stage.parts.length) {
    throw new SnapshotConflict("Snapshot part does not match the current upload.");
  }
  if (part.index < stage.parts.length) {
    if (stage.parts[part.index].digest !== digest) throw new SnapshotConflict("Snapshot part has changed.");
    return { accepted: true, complete: false };
  }
  if (stage.parts.at(-1)?.to >= window.from) throw new SnapshotConflict("Snapshot windows overlap.");
  const parts = [...stage.parts, { to: window.to, digest }];
  const rows = [...stage.rows, ...report.rows].map(redactModelRow);
  if (parts.length < part.count) {
    return { accepted: true, complete: false, stage: { ...stage, parts, rows } };
  }
  return { accepted: true, complete: true, stage: null,
    report: { ...report, ...mergeTasks(previous, report, rows), rows, _snapshot: { full: true, parts } } };
}

class SnapshotConflict extends Error {}

const localDate = (day) => [
  day.getFullYear(), String(day.getMonth() + 1).padStart(2, "0"),
  String(day.getDate()).padStart(2, "0"),
].join("-");

function recentStart(sync) {
  return new Date(sync.getFullYear(), sync.getMonth(), sync.getDate() + 1 - snapshotDays);
}

function reportWindow(db, previous, now = Date.now()) {
  if (!previous?.fullAt || !Number.isFinite(Date.parse(previous.lastSync)) ||
      !Number.isSafeInteger(previous.revision) || now - previous.fullAt >= fullEveryMs) return null;
  const { get } = require("./ledger-store.js");
  const sync = new Date(Number(get(db, "last_sync")));
  const from = recentStart(sync);
  const to = new Date(sync.getFullYear(), sync.getMonth(), sync.getDate() + 1);
  const changedOutside = "json_extract(payload,'$.time') NOT BETWEEN ? AND ?";
  if (Number.isSafeInteger(previous.revision) && (
    db.prepare("SELECT 1 FROM facts WHERE (since_rev > ? OR until_rev > ?) AND " + changedOutside + " LIMIT 1")
      .get(previous.revision, previous.revision, +from, +to - 1) ||
    db.prepare("SELECT 1 FROM adjustments WHERE (id > ? OR undone > ?) AND " + changedOutside + " LIMIT 1")
      .get(previous.revision, previous.revision, +from, +to - 1))) {
    return null;
  }
  const window = { from: localDate(from), to: localDate(sync) };
  // A collector can learn timings for older days without changing token revisions.
  const { sessionHistoryChangedOutside } = require("./session-history.js");
  if (sessionHistoryChangedOutside(db, { ...window, since: Date.parse(previous.lastSync) })) return null;
  return window;
}

function recentDays(lastSync) {
  const start = Date.parse(localDate(recentStart(new Date(lastSync))));
  return Array.from({ length: snapshotDays }, (_, index) =>
    new Date(start + index * dayMs).toISOString().slice(0, 10));
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validDigest = (value) => value === null || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));

function validCheckpoint({ checkpoint, lastSync }) {
  return isObject(checkpoint) && Object.keys(checkpoint).length === 2 &&
    validDigest(checkpoint.taskSessions) && isObject(checkpoint.days) &&
    Object.keys(checkpoint.days).length === snapshotDays &&
    recentDays(lastSync).every(day => validDigest(checkpoint.days[day]));
}

function dailyDigests(rows, days) {
  const daily = new Map(days.map(day => [day, []]));
  for (const row of rows) daily.get(row.date)?.push(row);
  return Object.fromEntries([...daily].map(([day, entries]) => [day, entries.length ? digest(entries) : null]));
}

function compactWindow(report, previous) {
  const days = recentDays(report.lastSync);
  const current = dailyDigests(report.rows, days);
  const changed = days.filter(day => current[day] !== previous.checkpoint.days[day]);
  if (changed.length) return { window: { from: changed[0], to: changed.at(-1) } };
  // A v2 window replaces whole days, so an empty list is only safe for a known empty day.
  const day = days.findLast(day => current[day] === null) ?? days.at(-1);
  // Sending the list lets the receiver prune retained tasks when its usage cutoff moves.
  const sameTaskCutoff = Math.ceil(Date.parse(report.lastSync) / dayMs) ===
    Math.ceil(Date.parse(previous.lastSync) / dayMs);
  const omitTasks = sameTaskCutoff && report.taskSessions !== undefined &&
    digest(report.taskSessions) === previous.checkpoint.taskSessions;
  return { window: { from: day, to: day }, omitTasks };
}

function snapshotCheckpoint(report, window, known, sentTasks, omitTasks) {
  const dates = recentDays(report.lastSync);
  const days = dailyDigests(report.rows, dates);
  if (known && window) {
    for (const day of dates) {
      if (day < window.from || day > window.to) days[day] = known.days[day];
    }
  }
  const taskSessions = sentTasks !== undefined ? digest(sentTasks) : omitTasks ? known.taskSessions : null;
  return { days, taskSessions };
}

// Optional details yield to hourly totals, which in turn yield to daily rows.
function fitSnapshot(report, encode, limit) {
  const body = encode(report);
  if (body.length <= limit) return { report, body };
  const { hourlyModelCosts, hourlyTools, earlierHourly, hourly, hourlyCache, taskSessions } = report;
  if (taskSessions !== undefined && body.length - Buffer.byteLength(JSON.stringify({ taskSessions })) <= limit) {
    const compact = { ...report };
    delete compact.taskSessions;
    return { report: compact, body: encode(compact) };
  }
  if (!hourly || body.length - Buffer.byteLength(JSON.stringify({ hourly, earlierHourly, hourlyTools, hourlyModelCosts, hourlyCache, taskSessions })) > limit)
    return null;
  const compact = { ...report };
  for (const field of ["taskSessions", "hourlyModelCosts", "hourlyTools", "earlierHourly", "hourlyCache", "hourly"]) {
    if (compact[field] === undefined) continue;
    delete compact[field];
    const body = encode(compact);
    if (body.length <= limit) return { report: compact, body };
  }
  return null;
}

function multipart({ hourly, hourlyTools, hourlyModelCosts, earlierHourly, hourlyCache, taskSessions, ...report }, encode, limit) {
  const boundary = [0];
  for (let i = 1; i < report.rows.length; i++) {
    if (report.rows[i].date !== report.rows[i - 1].date) boundary.push(i);
  }
  boundary.push(report.rows.length);
  const chunks = [];
  function partition(start, end) {
    const rows = report.rows.slice(boundary[start], boundary[end]);
    if (!rows.length) throw new Error("Daily snapshot metadata exceeds 16 MiB.");
    const window = { from: rows[0].date, to: rows.at(-1).date };
    const upper = boundary.length;
    if (encode({ ...report, rows }, 3, window, { index: upper, count: upper }).length <= limit) {
      chunks.push({ rows, window });
      return;
    }
    if (end - start < 2) throw new Error("A single snapshot day exceeds 16 MiB.");
    const middle = Math.floor((start + end) / 2);
    partition(start, middle);
    partition(middle, end);
  }
  // A v3 payload adds metadata, so an oversized v2 full report needs at least two parts.
  partition(0, boundary.length - 1);
  let sentTasks;
  const parts = chunks.map(({ rows, window }, index) => {
    const part = { index, count: chunks.length };
    const chunk = { ...report, rows };
    if (index === chunks.length - 1) Object.assign(chunk, { hourly, hourlyTools, hourlyModelCosts, earlierHourly, hourlyCache, taskSessions });
    const { body, report: fit } = fitSnapshot(chunk, (value) => encode(value, 3, window, part), limit);
    if (index === chunks.length - 1) sentTasks = fit.taskSessions;
    return { body };
  });
  return { parts, sentTasks };
}

// Older receivers require exact hourly object shapes. Keep the optional
// extension parallel to the totals, after applying signed history limits.
function splitHourlyCache(report) {
  if (!report.hourly) return report;
  const strip = ({ cache, ...row }) => row;
  report.hourlyCache = report.hourly.map(hour => hour.totalTokens ? hour.cache ?? null : null);
  report.hourly = report.hourly.map(strip);
  if (report.earlierHourly) report.earlierHourly = report.earlierHourly.map(strip);
  if (report.hourlyTools) report.hourlyTools = report.hourlyTools.map(tools => tools.map(strip));
  return report;
}

function snapshotPayload(db, previous, encode, version = 2, limit = maxSnapshotBytes, filterReport = (report) => report,
  { compact = false } = {}) {
  const { query } = require("./ledger-query.js");
  const { latest, get } = require("./ledger-store.js");
  const revision = latest(db)?.id;
  const lastSync = Number(get(db, "last_sync"));
  let window = version === 1 || previous?.revision > revision ? null : reportWindow(db, previous);
  function read() {
    if (version === 1) return filterReport(query(db, { dateRange: window }));
    const { querySessions } = require("./session-report.js");
    const { report } = querySessions(db, { dateRange: window, hourly: true, earlierHourly: true });
    if (version >= 2) {
      try {
        const { taskSnapshot } = require("./task-history.js");
        const taskSessions = taskSnapshot(db);
        if (taskSessions.length) report.taskSessions = taskSessions;
      } catch { /* task metadata is optional for older ledgers */ }
    }
    return splitHourlyCache(filterReport(report));
  }
  let report = read();
  // A ledger writer can commit while planning the window. Pin the checkpoint
  // to the returned snapshot or re-read the full ledger if the plan went stale.
  if (window && (report.revision !== revision || Date.parse(report.lastSync) !== lastSync)) {
    window = null;
    report = read();
  }
  const track = compact && version === 2;
  const known = track && window && validCheckpoint(previous) ? previous.checkpoint : null;
  let omitTasks = false;
  if (known) {
    ({ window, omitTasks = false } = compactWindow(report, previous));
    report.rows = report.rows.filter(row => row.date >= window.from && row.date <= window.to);
    if (omitTasks) delete report.taskSessions;
  }
  function single() {
    const full = window === null;
    const encodeReport = (value) => encode(value, version, window);
    let fit = fitSnapshot(report, encodeReport, limit);
    if (!fit && report.rows.some(row => row.sessionMetrics)) {
      report = { ...report, rows: report.rows.map(({ sessionMetrics, ...row }) => row) };
      fit = fitSnapshot(report, encodeReport, limit);
    }
    if (!fit && report.rows.some(row => row.sessionUsage)) {
      // A busy session must not prevent a device from reporting its daily usage.
      report = { ...report, rows: report.rows.map(({ sessionUsage, ...row }) => row) };
      fit = fitSnapshot(report, encodeReport, limit);
    }
    if (fit) return { report: fit.report, parts: [{ body: fit.body }], full, version,
      ...(track ? { checkpoint: snapshotCheckpoint(fit.report, window, known, fit.report.taskSessions, omitTasks) } : {}) };
    if (version === 1) throw new Error("A legacy receiver cannot accept a full snapshot over 16 MiB.");
    return null;
  }
  let payload = single();
  if (!payload && window) {
    window = null;
    omitTasks = false;
    report = read();
    payload = single();
  }
  if (payload) return payload;
  const { parts, sentTasks } = multipart(report, encode, limit);
  return { report, parts, full: true, version: 3,
    ...(track ? { checkpoint: snapshotCheckpoint(report, null, null, sentTasks, false) } : {}) };
}

module.exports = {
  acceptSnapshot, compareVersion, isLedgerId, maxSnapshotBytes, redactSnapshotModels, snapshotPayload, SnapshotConflict,
  splitHourlyCache, validCache, validSessionUsage, validSessionMetrics, validTaskSessions, validEarlierHourly, validHourly, validHourlyTools, validModelCosts,
  validateReceivedSnapshot, validateSnapshot,
};
