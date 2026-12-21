"use strict";

const { dayBounds, hourMs, hourStart, validReportModel } = require("../lib/ledger-query.js");
const { sessionId, counters, addCounters } = require("../lib/session-report.js");
const { addCache, emptyCache } = require("../lib/cache-usage.js");
const { validSessionUsage, validSessionMetrics } = require("../lib/snapshot.js");
const { configuredProviders } = require("../lib/source-config.js");
const { defaultStaleAfterSeconds, deviceReports, latestSync, localDay, rowCache, summarize, usagePeriod } = require("./data.js");
const { HttpError } = require("./http.js");

const selectors = new Set(["from", "to", "rolling", "device", "agent", "model", "id"]);
const scopeSelectors = new Set(["preset", "from", "to", "scope", "device"]);

function selection(params, now, cacheOnly = false) {
  const today = localDay(new Date(now));
  const query = Object.fromEntries(params);
  const { preset, scope, id, agent, device, model, rolling } = query;
  const scoped = !cacheOnly && (preset !== undefined || scope !== undefined);
  const allowed = scoped ? scopeSelectors : selectors;
  const invalid = new HttpError(400, "请选择有效的会话范围。");
  if ([...params.keys()].some(key => !allowed.has(key) || params.getAll(key).length !== 1) ||
      (scope !== undefined && (scope !== "1" || preset !== undefined)) ||
      (cacheOnly && ["agent", "model", "id"].some(key => params.has(key))) ||
      (id !== undefined && !/^[a-f0-9]{32}$/.test(id)) || (model && !validReportModel(model)) ||
      (rolling !== undefined && rolling !== "1")) throw invalid;
  let period;
  try {
    period = usagePeriod(query, today);
  } catch {
    throw invalid;
  }
  const { from, to } = period;
  if (!from || !to) throw invalid;
  const end = hourStart(now) + hourMs;
  const bounds = rolling ? { start: end - 24 * hourMs, end } : dayBounds({ from, to });
  // Calendar dates follow the same sender-local labels as the daily report.
  // A rolling window instead selects absolute hours, across sender time zones.
  const range = rolling ? {
    from: new Date(bounds.start - 12 * hourMs).toISOString().slice(0, 10),
    to: new Date(bounds.end - 1 + 14 * hourMs).toISOString().slice(0, 10),
  } : { from, to };
  return { id, agent, device, model, rolling, range, bounds, from, to, today, scoped };
}

// Group before a session can span multiple models. Keep local counters separate
// until the same visibility and device checks as the session list have run.
function readCache(params, { incoming, prefs = {}, now = Date.now(), cacheCountsOnly } = {}) {
  const { device, rolling, range, bounds } = selection(params, now, true);
  const names = new Map(configuredProviders().map(p => [p.id, p.label]));
  const groups = new Map();
  const inWindow = time => !rolling || (time >= bounds.start && time < bounds.end);
  function add(target, agent, model, cache) {
    const key = JSON.stringify([agent, model]);
    if (!target.has(key)) target.set(key, {
      agent, agentName: names.get(agent) ?? agent, model, cache: emptyCache(),
    });
    addCache(target.get(key).cache, cache);
  }
  const reports = deviceReports({ ...range, incoming, device, prefs, cacheOnly: true,
    cacheCountsOnly, cacheWindow: rolling ? bounds : null });
  let partial = false;
  for (const report of reports) {
    if (device && device !== report.id) continue;
    if (!device && report.kind === "local" && report.id === "local" && reports.length > 1) continue;
    const source = summarize(report, [], { prefs, now });
    if (source.hidden) continue;
    if (!source.lastSync || (rolling && Date.parse(source.lastSync) < bounds.end - hourMs)) partial = true;
    if (report.kind === "local") {
      for (const { agent, model, cache } of report.cacheRows ?? []) add(groups, agent, model, cache);
      continue;
    }
    for (const row of report.rows ?? []) {
      if (row.date < range.from || row.date > range.to) continue;
      const entries = validSessionUsage(row.sessionUsage, row.date) ? row.sessionUsage : [];
      const measured = emptyCache();
      let tokens = 0, requests = 0;
      for (const entry of entries) {
        tokens += entry.totalTokens;
        requests += entry.requests;
        addCache(measured, entry.cache);
        if (inWindow(entry.lastActive)) add(groups, row.source, entry.model, entry.cache);
      }
      const complete = tokens === row.totalTokens && (row.requests == null || requests === row.requests);
      const daily = rowCache(row);
      const countersMatch = !daily || ["input", "read", "write"].every(k => measured[k] === daily[k]);
      if (complete && countersMatch) continue;
      partial = true;
      // A legacy summary can close the daily gap for this Agent. It cannot
      // assign reads to a particular hour or split a multi-model total.
      if (!daily || rolling) continue;
      const residual = emptyCache();
      for (const field of ["read", "write", "input"]) residual[field] = daily[field] - measured[field];
      if (daily.savedUSD != null) residual.savedUSD = daily.savedUSD - (measured.savedUSD ?? 0);
      residual.partial = daily.partial || measured.partial;
      const models = Object.keys(row.modelTokens ?? {});
      const model = models.length === 1 && validReportModel(models[0]) &&
        row.modelTokens[models[0]] === row.totalTokens ? models[0] : null;
      add(groups, row.source, model, residual);
    }
  }
  return { rows: [...groups.values()], partial };
}

function addMetrics(group, item, bounds, detail, date, range) {
  if (!item) {
    group.timingPartial = true;
    return;
  }
  const { context } = item;
  if (detail && context && (!bounds || (context.at >= bounds.start && context.at < bounds.end)) &&
      (!group.context || context.at > group.context.at)) group.context = { ...context };
  // A day summary straddling the rolling cutoff cannot be prorated.
  if (bounds && ((item.startMs ?? item.dayStart) < bounds.start || (item.endMs ?? item.dayEnd) > bounds.end)) {
    group.timingPartial = true;
    return;
  }
  if (!item.durationMs) group.timingPartial = true;
  // A turn can cross midnight even when only one day has a billable event.
  // Pair both halves if available, and flag any gap inside the selected range.
  const boundary = at => {
    const edges = group.edges ??= new Set();
    if (!edges.delete(at)) edges.add(at);
  };
  if (item.startMs === item.dayStart && (bounds ? item.dayStart > bounds.start : date > range.from))
    boundary(item.dayStart);
  if (item.endMs === item.dayEnd && (bounds ? item.dayEnd < bounds.end : date < range.to))
    boundary(item.dayEnd);
  if (item.durationMs) group.durationMs = (group.durationMs ?? 0) + item.durationMs;
  if (!detail) return;
  for (const key of ["waitMs", "decodeMs", "decodeTokens"]) {
    if (item[key]) group[key] = (group[key] ?? 0) + item[key];
  }
  if (item.phases) {
    group.phases ??= {};
    for (const [key, ms] of Object.entries(item.phases)) group.phases[key] = (group.phases[key] ?? 0) + ms;
  }
}

function prepareSessionRow(row) {
  if (!validSessionUsage(row.sessionUsage, row.date))
    return { row, partial: !!(row.totalTokens || row.requests), entries: [] };
  const metrics = row.sessionMetrics && validSessionMetrics(row.sessionMetrics, row)
    ? new Map(row.sessionMetrics.map(item => [item.key, item])) : null;
  let totalTokens = 0, requests = 0;
  for (const entry of row.sessionUsage) {
    totalTokens += entry.totalTokens;
    requests += entry.requests;
  }
  const partial = totalTokens !== row.totalTokens || (row.requests != null && requests !== row.requests);
  return { row, partial, metrics, entries: row.sessionUsage };
}

const localSessionRows = new WeakMap();

function indexLocalSessions(report) {
  let index = localSessionRows.get(report.rows);
  if (index) return index;
  index = { rows: [], byId: new Map(), ids: new Map() };
  for (const row of report.rows) {
    const prepared = prepareSessionRow(row);
    index.rows.push(prepared);
    for (const entry of prepared.entries) {
      let key = index.ids.get(entry.key);
      if (!key) index.ids.set(entry.key, key = sessionId(report.id, row.source, entry.key));
      let matches = index.byId.get(key);
      if (!matches) index.byId.set(key, matches = []);
      let match = matches.at(-1);
      if (match?.row !== row) matches.push(match = { ...prepared, entries: [] });
      match.entries.push(entry);
    }
  }
  localSessionRows.set(report.rows, index);
  return index;
}

function readSessions(params, { incoming, prefs = {}, now = Date.now(), includeScope = false, cacheCountsOnly,
  staleAfterSeconds = defaultStaleAfterSeconds, includeTasks = false, includeToolPeers = false,
  includeLastSync = false } = {}) {
  const { id, agent, device, model, rolling, range, bounds, from, to, today, scoped } = selection(params, now);
  includeScope ||= scoped;
  const reports = deviceReports({ ...range, incoming, device, prefs, sessions: { id },
    cacheCountsOnly, cacheWindow: rolling ? bounds : null });
  const names = new Map(configuredProviders().map(p => [p.id, p.label]));
  const groups = new Map();
  const devices = [];
  const taskSessions = [];
  const toolPeers = [];
  const syncSources = [];
  let selected, partial = false;
  for (const report of reports) {
    const source = summarize(report, [], { prefs, now, staleAfterSeconds });
    if (source.hidden) continue;
    if (includeScope) {
      const { id, name, hidden, stale } = source;
      devices.push({ id, name, hidden, stale });
    }
    if (device && report.id !== device) continue;
    if (!device && report.kind === "local" && report.id === "local" && reports.length > 1) continue;
    if (includeLastSync) syncSources.push(source);
    if (includeToolPeers && report.kind === "peer" && report.peerName && report.lastSync) {
      toolPeers.push({ deviceId: report.id, peer: report.peerName, revision: report.revision, lastSync: report.lastSync });
    }
    if (includeTasks && report.kind !== "local" && Array.isArray(report.taskSessions)) {
      taskSessions.push({ deviceId: report.id, entries: report.taskSessions,
        ...(report.kind === "peer" ? { peer: report.peerName, revision: report.revision, lastSync: report.lastSync } : {}) });
    }
    if (!source.lastSync) partial = true;
    const index = report.kind === "local" && report.rows ? indexLocalSessions(report) : null;
    const rows = index ? (id ? index.byId.get(id) ?? [] : index.rows)
      : (report.rows ?? []).filter(row => row.date >= range.from && row.date <= range.to &&
        (!agent || row.source === agent)).map(prepareSessionRow);
    for (const { row, partial: rowPartial, metrics, entries } of rows) {
      if (agent && row.source !== agent) continue;
      partial ||= rowPartial;
      const counted = new Set();
      for (const entry of entries) {
        if (rolling && (entry.lastActive < bounds.start || entry.lastActive >= bounds.end)) continue;
        const key = index?.ids.get(entry.key) ?? sessionId(report.id, row.source, entry.key);
        if (id && key !== id) continue;
        let group = groups.get(key);
        if (!group) {
          group = { id: key, deviceId: report.id, deviceName: source.name, agentId: row.source,
            agentName: names.get(row.source) ?? row.source, models: new Set(), model: null,
            lastActive: 0, ...counters() };
          groups.set(key, group);
        }
        if (entry.entryPoint === "orca") group.entryPoint = "orca";
        if (entry.model) group.models.add(entry.model);
        if (entry.lastActive >= group.lastActive) {
          group.lastActive = entry.lastActive;
          group.model = entry.model ?? group.model;
        }
        addCounters(group, entry);
        if (!counted.has(entry.key)) {
          counted.add(entry.key);
          addMetrics(group, metrics?.get(entry.key), rolling ? bounds : null, !!id, row.date, range);
        }
        if (id && report.kind === "local") selected = report.selected;
      }
    }
  }
  for (const group of groups.values()) {
    if (group.edges?.size) group.timingPartial = true;
    delete group.edges;
    if (!group.durationMs && !group.phases) delete group.timingPartial;
  }
  const sessions = [...groups.values()].filter(row => !model || row.models.has(model))
    .map(row => ({ ...row, models: [...row.models].sort(), inputTokens: row.totalTokens - row.outputTokens }))
    .sort((a, b) => b.lastActive - a.lastActive || a.id.localeCompare(b.id));
  if (!id) {
    const sync = latestSync(syncSources);
    return { sessions, partial, ...(includeScope ? { scope: {
      from, to, today, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, devices,
    } } : {}), ...(includeTasks ? { taskSessions } : {}), ...(includeToolPeers ? { toolPeers } : {}),
    ...(includeLastSync ? { lastSync: sync === null ? null : new Date(sync).toISOString() } : {}) };
  }
  const session = sessions[0];
  if (!session) throw new HttpError(404, "找不到所选会话。");
  if (session.decodeMs && session.decodeTokens)
    session.speed = Math.round(session.decodeTokens * 10_000 / session.decodeMs) / 10;
  delete session.decodeMs;
  delete session.decodeTokens;
  if (session.reasoningTokens > session.outputTokens) delete session.reasoningTokens;
  if (selected) {
    const { enrichSession } = require("../lib/session-metrics.js");
    const details = enrichSession({ ...selected, from: bounds.start, to: bounds.end,
      totalTokens: session.totalTokens, outputTokens: session.outputTokens });
    // The short on-demand read can see only a subset of the saved files.
    if (session.context && (!details.context || details.context.at < session.context.at))
      delete details.context;
    if (session.durationMs && !(details.durationMs >= session.durationMs)) {
      for (const key of ["durationMs", "timeline", "phases", "speed", "waitMs"]) delete details[key];
    } else if (details.durationMs > (session.durationMs ?? 0)) {
      delete session.timingPartial;
    }
    Object.assign(session, details);
  }
  return { session };
}

module.exports = { readSessions, readCache };
