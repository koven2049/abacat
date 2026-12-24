"use strict";

const fs = require("node:fs");
const os = require("node:os");
const { dbPath, get, latest, openLedger } = require("../lib/ledger-store.js");
const { dayBounds, hourMs, hourStart, query, sourceStatus, summarizeRowCost, validReportModel } = require("../lib/ledger-query.js");
const { listPeerReports, queryPeerReport, readPeerConfig } = require("../lib/ledger-peer.js");
const { getProvider } = require("../providers");
const { configuredProviders } = require("../lib/source-config.js");
const { splitHourlyCache, validCache, validEarlierHourly, validHourly, validHourlyTools, validModelCosts } = require("../lib/snapshot.js");
const { addCache, emptyCache } = require("../lib/cache-usage.js");
const { HttpError } = require("./http.js");
const { widgetTrendDays } = require("./widgets/trends.js");
const { platformCollectors } = require("../lib/agent-platforms.js");

const dayMs = 86_400_000;
const maxRangeDays = 90;
const defaultStaleAfterSeconds = 2 * 60 * 60;
const presetDays = new Map([["today", 1], ["yesterday", 1], ["7d", 7], ["30d", 30], ["90d", maxRangeDays]]);
const emptyUsage = { totalTokens: 0, costUSD: null, costPartial: false };

function localDay(now = new Date()) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

function validateDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new RangeError("Expected a date in YYYY-MM-DD format");
  }
  const instant = new Date(date);
  if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 10) !== date) {
    throw new RangeError("Expected a valid calendar date");
  }
}

function shiftDay(date, days) {
  return new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
}

function usagePeriod({ date, preset, from, to }, today, mobile) {
  if (mobile) return { from: shiftDay(today, -59), to: today, today };
  if (preset === undefined && from === undefined && to === undefined) {
    const day = date === undefined ? today : date;
    validateDate(day);
    return { date: day };
  }
  if (date !== undefined || (preset !== undefined && (from !== undefined || to !== undefined))) {
    throw new RangeError("Choose one date selection");
  }
  if (preset !== undefined) {
    const days = presetDays.get(preset);
    if (days === undefined) throw new RangeError("Expected a supported date preset");
    const end = preset === "yesterday" ? shiftDay(today, -1) : today;
    return { from: shiftDay(end, 1 - days), to: end, today };
  }
  validateDate(from);
  validateDate(to);
  if (from > to || to > today || Date.parse(to) - Date.parse(from) >= maxRangeDays * dayMs) {
    throw new RangeError("Expected an ordered date range of up to 90 days ending no later than today");
  }
  return { from, to, today };
}

const localReports = new Map();
let localLedgerStamp;

function ledgerStamp(file, main) {
  const wal = fs.statSync(file + "-wal", { bigint: true, throwIfNoEntry: false });
  const fingerprint = stat => stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "";
  // Opening the first reader can create an empty WAL without changing any data.
  return JSON.stringify([file, fingerprint(main), wal?.size ? fingerprint(wal) : ""]);
}

function rememberLocal(key, entry) {
  localReports.delete(key);
  localReports.set(key, entry);
  if (localReports.size > 8) localReports.delete(localReports.keys().next().value);
}

function addFactCache(groups, fact, model, cache) {
  const key = JSON.stringify([fact.source, model]);
  let row = groups.get(key);
  if (!row) {
    row = { agent: fact.source, model, cache: emptyCache() };
    groups.set(key, row);
  }
  addCache(row.cache, cache);
}

function readLocalReport(db, local, file, stamp, from, to, {
  hourly, calendarHours, hourlyDay, sessions, cacheOnly, cacheWindow, cacheCountsOnly = false,
}) {
  const revision = latest(db)?.id;
  const generation = JSON.stringify([stamp, local.id, revision, local.lastSync]);
  if (localLedgerStamp !== generation) {
    localReports.clear();
    localLedgerStamp = generation;
  }
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const key = JSON.stringify([from, to, timezone, cacheCountsOnly]);
  const entry = localReports.get(key) ?? { reports: new Map() };
  const rollingKey = cacheWindow?.start;
  const getCacheRows = () => cacheWindow
    ? (entry.rolling?.start === rollingKey ? entry.rolling.rows : undefined) : entry.cacheRows;
  let cacheRows = getCacheRows();
  if (cacheOnly && cacheRows) {
    rememberLocal(key, entry);
    return { cacheRows };
  }
  const variant = sessions ? "sessions" : JSON.stringify([!!hourly, !!calendarHours, hourlyDay]);
  let result = cacheOnly ? undefined : entry.reports.get(variant);
  // The session query already aggregated every day before applying UI filters.
  // Reuse it for the same range without retaining a second copy of the sessions.
  if (!result && cacheCountsOnly && !sessions && !cacheOnly && !hourly) {
    result = entry.reports.get("sessions");
  }
  if (!result) {
    const daily = entry.cacheRows ? null : new Map();
    const rolling = cacheWindow && !cacheRows ? new Map() : null;
    const opts = { dateRange: { from, to }, hourly, calendarHours, hourlyDay, cache: true,
      cacheCountsOnly, cacheGroupsOnly: cacheOnly };
    if (daily || rolling) opts.observeFact = (fact, cache) => {
      const model = validReportModel(fact.model) ? fact.model : null;
      if (daily) addFactCache(daily, fact, model, cache);
      if (rolling && fact.time >= cacheWindow.start && fact.time < cacheWindow.end)
        addFactCache(rolling, fact, model, cache);
    };
    if (sessions) {
      const { querySessions } = require("../lib/session-report.js");
      const evidenceIndex = new Map();
      const { report } = querySessions(db, { ...opts, evidenceIndex });
      result = { report, evidenceIndex };
    } else {
      // Build only matched session buckets for the panel. Full history and
      // evidence are needed only when the user opens session analysis.
      const report = cacheOnly ? query(db, opts) :
        require("../lib/session-report.js").querySessions(db, { ...opts, entryPointsOnly: true }).report;
      result = { report: splitHourlyCache(report) };
    }
    const main = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    const dailyRows = daily && [...daily.values()];
    const rollingRows = rolling && [...rolling.values()];
    cacheRows ??= cacheWindow ? rollingRows : dailyRows;
    // A collection or history backfill can commit while this report is built.
    if (result.report.revision === revision && result.report.lastSync === local.lastSync &&
        ledgerStamp(file, main) === stamp) {
      if (dailyRows) entry.cacheRows = dailyRows;
      if (rollingRows) entry.rolling = { start: rollingKey, rows: rollingRows };
      // Session buckets and their evidence IDs can dwarf daily summaries.
      // Keep only the last session range, even when date presets overlap.
      if (sessions) {
        for (const previous of localReports.values()) previous.reports.delete("sessions");
      }
      if (!cacheOnly) entry.reports.set(variant, result);
      rememberLocal(key, entry);
    }
  } else {
    rememberLocal(key, entry);
  }
  if (cacheOnly) return { cacheRows };
  if (!sessions?.id) return result.report;
  const { readSessionEvidence } = require("../lib/session-report.js");
  return { ...result.report, selected: readSessionEvidence(db, local.id, sessions.id, result.evidenceIndex) };
}

function readLedger(from, to, options) {
  const { directory, metadataOnly, hourly, calendarHours, hourlyDay, cache, sessions, cacheOnly, device, prefs } = options;
  const local = { id: "local", kind: "local", aliases: ["local"] };
  let db;
  try {
    const file = dbPath();
    const main = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!main?.size) return { local, peers: [] };
    const stamp = cache || sessions || cacheOnly ? ledgerStamp(file, main) : null;
    db = openLedger(false);
    local.id = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
    const lastSync = get(db, "last_sync");
    if (directory || metadataOnly) {
      local.lastSync = lastSync ? new Date(Number(lastSync)).toISOString() : null;
      if (metadataOnly) local.peerPush = JSON.parse(get(db, "peer_last_push") ?? "null");
      else local.sourceStatus = sourceStatus(db);
    } else if (lastSync) {
      local.lastSync = new Date(Number(lastSync)).toISOString();
      const visible = !(sessions || cacheOnly) ||
        ((!device || device === local.id) && !summarize(local, [], { prefs }).hidden);
      if (visible) {
        if (stamp) Object.assign(local, readLocalReport(db, local, file, stamp, from, to, options));
        else Object.assign(local, query(db, { dateRange: { from, to }, hourly, calendarHours, hourlyDay }));
      }
    }
    const peerList = listPeerReports(db, { metadataOnly });
    const generation = !metadataOnly && peerList.length ? stamp ?? ledgerStamp(file, main) : undefined;
    const peers = peerList.map((metadata) => {
      const { peer } = metadata;
      const report = metadataOnly ? metadata : queryPeerReport(db, { peer, since: from, to, hourly, generation });
      return {
        ...report,
        id: report.ledger_id || `peer:${peer}`,
        peerName: peer,
        kind: "peer",
        aliases: [`peer:${peer}`],
      };
    });
    return { local, peers };
  } catch {
    throw new HttpError(503, "Check ledger.sqlite3 with abacat ledger status.", "LEDGER_UNAVAILABLE");
  } finally {
    db?.close();
  }
}

function compareSnapshots(a, b) {
  return Date.parse(a.lastSync) - Date.parse(b.lastSync) ||
    (a.revision ?? 0) - (b.revision ?? 0) ||
    Date.parse(a.receivedAt) - Date.parse(b.receivedAt);
}

function mergePeer(remotes, peer) {
  const current = remotes.get(peer.id);
  if (!current) {
    remotes.set(peer.id, peer);
    return;
  }
  // An SSH peer's reported UUID cannot replace a key-bound HTTPS snapshot.
  if (current.kind !== peer.kind) {
    const signed = current.kind === "https" ? current : peer;
    const ssh = current.kind === "peer" ? current : peer;
    remotes.set(peer.id, signed.signedAuthorized === false ? ssh : signed);
    return;
  }
  const [latest, older] = compareSnapshots(peer, current) > 0 ? [peer, current] : [current, peer];
  remotes.set(peer.id, {
    ...latest,
    peerName: latest.peerName ?? older.peerName,
    hostName: latest.hostName ?? older.hostName,
    name: latest.name ?? older.name,
    aliases: [...latest.aliases, ...older.aliases],
  });
}

function dayHourAxis(from, to, today, now) {
  if (from !== to || (from !== today && from !== shiftDay(today, -1))) return {};
  const { start, end } = dayBounds({ from, to });
  const hourStarts = Array.from({ length: Math.ceil((end - start) / hourMs) }, (_, i) =>
    new Date(start + i * hourMs).toISOString());
  const elapsedHours = hourStarts.filter(start => Date.parse(start) <= now).length;
  return { hourStarts, elapsedHours };
}

function alignDayHours({ kind, hourly, earlierHourly, lastSync, historyStart = -Infinity }, starts, now) {
  if (kind === "local") {
    const through = Math.min(now, Date.parse(lastSync));
    return hourly?.map(hour => Date.parse(hour.start) <= through ? hour : null) ?? null;
  }
  if (!validHourly(hourly, lastSync)) return null;
  const hours = validEarlierHourly(earlierHourly, hourly) ? earlierHourly.concat(hourly) : hourly;
  // Signed snapshots use zero placeholders before the permitted history starts.
  const reported = new Map();
  for (const hour of hours) {
    const time = Date.parse(hour.start);
    if (time <= now && time >= historyStart) reported.set(hour.start, hour);
  }
  return starts.map(start => reported.get(start) ?? null);
}

function projectHourTools(rows, costs) {
  return rows.map(({ source, totalTokens, costUSD, costPartial, modelTokens, requests }) => ({
    id: source, name: getProvider(source)?.label ?? source, totalTokens, costUSD, costPartial, modelTokens,
    ...(costs ? { modelCosts: costs[source] } : {}),
    ...(Number.isFinite(requests) ? { requests } : {}),
  }));
}

function comparisonHours(device, starts, now, labelTools) {
  const hours = alignDayHours(device, starts, now);
  const { hourly, hourlyTools, hourlyModelCosts } = device;
  const hasDetails = device.kind === "local" ? Array.isArray(hourlyTools)
    : validHourlyTools(hourlyTools, hourly, hourlyModelCosts);
  const detailIndex = new Map(hasDetails ? hourly?.map(({ start }, index) => [start, index]) : []);
  return starts.map((_, index) => {
    const hour = hours?.[index];
    if (!hour) return null;
    const { start, totalTokens, costUSD, costPartial } = hour;
    const detail = detailIndex.get(start);
    const result = { totalTokens, costUSD, costPartial };
    if (detail !== undefined) {
      result.tools = projectHourTools(hourlyTools[detail], hourlyModelCosts?.[detail]);
      labelTools(result.tools);
    }
    return result;
  });
}

function alignHours({ hourly, hourlyTools, hourlyModelCosts, hourlyCache, lastSync }, now, mobile) {
  if (!validHourly(hourly, lastSync)) return null;
  const end = hourStart(now);
  const offset = (end - Date.parse(hourly.at(-1).start)) / hourMs;
  if (!Number.isInteger(offset)) return null;
  const details = mobile && validHourlyTools(hourlyTools, hourly, hourlyModelCosts);
  return hourly.map((_, index) => {
    const hour = hourly[index + offset];
    if (!hour) return {
      start: new Date(end + (index - 23) * hourMs).toISOString(),
      totalTokens: null, costUSD: null, costPartial: true,
    };
    const cache = hourlyCache?.[index + offset];
    const aligned = mobile && validCache(cache) ? { ...hour, cache } : hour;
    if (!details) return aligned;
    const detail = index + offset;
    const tools = projectHourTools(hourlyTools[detail], hourlyModelCosts?.[detail]);
    return { ...aligned, tools };
  });
}

function rowCache(row) {
  if (validCache(row.cache)) return row.cache;
  // Legacy SSH reports have counter totals but no per-request rates.
  const { inputTokens: input, cacheReadTokens: read, cacheCreationTokens: write } = row;
  if ([input, read, write].every(Number.isSafeInteger)) return { input, read, write, savedUSD: null, partial: true };
}

function addPlatformUsage(tool, row) {
  if (!Array.isArray(row.sessionUsage)) return;
  for (const { entryPoint, totalTokens } of row.sessionUsage) {
    if (!platformCollectors.has(entryPoint) || !Number.isSafeInteger(totalTokens)) continue;
    const tokens = tool.platformTokens ??= Object.create(null);
    tokens[entryPoint] = (tokens[entryPoint] ?? 0) + totalTokens;
  }
}

function toolUsage(row, options) {
  const cache = options.cache && rowCache(row);
  return {
    id: row.source,
    name: getProvider(row.source)?.label ?? row.source,
    totalTokens: Number.isFinite(row.totalTokens) ? row.totalTokens : 0,
    ...summarizeRowCost(row),
    ...(cache ? { cache } : {}),
    credits: Number.isFinite(row.credits) ? row.credits : null,
    requests: Number.isFinite(row.requests) ? row.requests : null,
    tokenPlanRequests: Number.isFinite(row.tokenPlanRequests) ? row.tokenPlanRequests : null,
    modelTokens: Object.fromEntries(Object.entries(row.modelTokens ?? {}).filter(([, count]) => Number.isFinite(count))),
  };
}

function addUsage(total, part) {
  if (part.cache) {
    if (!total.cache) total.cache = { ...emptyCache(), partial: total.totalTokens !== 0 };
    addCache(total.cache, part.cache);
  } else if (total.cache && part.totalTokens) total.cache.partial = true;
  total.totalTokens += part.totalTokens;
  if (part.costUSD !== null) total.costUSD = (total.costUSD ?? 0) + part.costUSD;
  total.costPartial ||= part.costPartial;
}

function stale(lastSync, options) {
  const timestamp = Date.parse(lastSync);
  return Number.isFinite(timestamp) && options.now - timestamp > options.staleAfterSeconds * 1000;
}

function defaultDeviceName(source, external) {
  if (source.kind === "local") return external ? "本机" : os.hostname() || "本机";
  // Reported hostnames are private to administrator sessions.
  if (external) return source.id.startsWith("peer:") ? "SSH" : source.id;
  if (source.kind === "peer") return source.hostName || source.peerName.split("@").at(-1);
  return source.name || source.id;
}

function summarize(source, tools, { prefs, external, ...options }) {
  const settings = [source.id, ...source.aliases]
    .filter((id) => Object.hasOwn(prefs, id)).map((id) => prefs[id]);
  const name = settings.find((pref) => typeof pref?.name === "string")?.name;
  const hidden = settings.find((pref) => typeof pref?.hidden === "boolean")?.hidden;
  const lastSync = source.lastSync ?? null;
  const usage = { ...emptyUsage };
  for (const tool of tools) addUsage(usage, tool);
  if (lastSync && !tools.length) usage.costUSD = 0;
  return {
    id: source.id,
    name: name || defaultDeviceName(source, external),
    hidden: hidden === true,
    kind: source.kind,
    lastSync,
    stale: stale(lastSync, options),
    receivedAt: source.receivedAt ?? null,
    state: tools.length ? "ready" : lastSync ? "no_usage" : "waiting",
    ...usage,
    tools,
  };
}

function summarizeDay(source, date, options) {
  const tools = (source.rows ?? []).filter((row) => row.date === date).map(row => {
    const tool = toolUsage(row, options);
    if (options.panel) addPlatformUsage(tool, row);
    return tool;
  });
  return summarize(source, tools, options);
}

function widgetDaily(source, from, to) {
  const totals = new Map();
  for (const { date, totalTokens } of source.rows ?? []) {
    if (typeof date !== "string" || date < from || date > to || !Number.isFinite(totalTokens)) continue;
    totals.set(date, (totals.get(date) ?? 0) + totalTokens);
  }
  return Array.from(totals, ([date, totalTokens]) => ({ date, totalTokens }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function summarizeRange(source, from, to, options) {
  const tools = new Map();
  const days = new Map();
  for (const row of source.rows ?? []) {
    if (typeof row.date !== "string" || row.date < from || row.date > to) continue;
    const tool = toolUsage(row, options);
    let toolTotal = tools.get(tool.id);
    if (!toolTotal) {
      toolTotal = { ...tool, ...emptyUsage, credits: null, requests: null, tokenPlanRequests: null,
        modelTokens: Object.create(null) };
      delete toolTotal.cache;
      tools.set(tool.id, toolTotal);
    }
    addUsage(toolTotal, tool);
    if (options.panel) addPlatformUsage(toolTotal, row);
    for (const key of ["credits", "requests", "tokenPlanRequests"]) {
      if (tool[key] !== null) toolTotal[key] = (toolTotal[key] ?? 0) + tool[key];
    }
    for (const [model, count] of Object.entries(tool.modelTokens)) {
      toolTotal.modelTokens[model] = (toolTotal.modelTokens[model] ?? 0) + count;
    }

    let day = days.get(row.date);
    if (!day) {
      day = { date: row.date, ...emptyUsage, ...(options.dailyTools ? { tools: [] } : {}) };
      days.set(row.date, day);
    }
    day.tools?.push(validModelCosts(tool.modelTokens, row.modelCosts) ? { ...tool, modelCosts: row.modelCosts } : tool);
    addUsage(day, tool);
  }
  const daily = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  const totals = [...tools.values()].map((tool) => ({ ...tool, modelTokens: { ...tool.modelTokens } }));
  return { ...summarize(source, totals, options), daily };
}

function dashboardPeers() {
  try {
    return readPeerConfig();
  } catch {
    throw new HttpError(503, "Check peers.json with abacat peers.", "PEER_CONFIG_INVALID");
  }
}

function deviceReports({ from, to, incoming = [], config = dashboardPeers(), ...options }) {
  const { local, peers } = readLedger(from, to, options);
  const remotes = new Map();
  for (const peer of peers) {
    if (peer.id !== local.id) mergePeer(remotes, peer);
  }
  let snapshots;
  try {
    snapshots = typeof incoming === "function" ? incoming({ from, to }) : incoming;
  } catch {
    throw new HttpError(503, "Check JSON snapshots in the dashboard state directory.",
      "SNAPSHOT_UNAVAILABLE");
  }
  for (const snapshot of snapshots) {
    if (snapshot.ledger_id === local.id) continue;
    mergePeer(remotes, { ...snapshot, id: snapshot.ledger_id, kind: "https", aliases: [] });
  }
  for (const peer of new Set(config?.receiveFrom)) {
    if (!peers.some((source) => source.peerName === peer)) {
      const id = `peer:${peer}`;
      remotes.set(id, { id, peerName: peer, kind: "peer", aliases: [] });
    }
  }
  return [local, ...remotes.values()];
}

function readDeviceDirectory({ incoming, prefs, staleAfterSeconds = defaultStaleAfterSeconds }) {
  const config = dashboardPeers();
  const reports = deviceReports({ incoming, metadataOnly: true, config });
  const settings = { prefs, staleAfterSeconds, now: Date.now() };
  const sources = reports.map((report) => ({ ...summarize(report, [], settings), peerName: report.peerName }));
  return { sources, config, peerPush: reports[0].peerPush, staleAfterSeconds };
}

const latestSync = (devices) => devices.reduce((latest, { lastSync }) => (
  Date.parse(lastSync) > (latest ? Date.parse(latest) : -Infinity) ? lastSync : latest
), null);

function usageToolLabeler() {
  let names;
  return (tools) => {
    for (const tool of tools) {
      if (!tool.id.startsWith("custom-")) continue;
      names ??= new Map(configuredProviders().map((p) => [p.id, p.label]));
      tool.name = names.get(tool.id) ?? tool.id;
    }
  };
}

function readUsage(options = {}) {
  const { prefs = {}, incoming, autoRefreshSeconds = 0, staleAfterSeconds = defaultStaleAfterSeconds } = options;
  const mobile = !options.external && options.mobile === true;
  const widgetTrends = !options.external && !mobile && options.widgetTrends === true;
  const now = Date.now();
  const today = localDay(new Date(now));
  const period = widgetTrends ? { date: today } : usagePeriod(options, today, mobile);
  const { date, from = widgetTrends ? shiftDay(date, 1 - widgetTrendDays) : date, to = date } = period;
  const axis = options.panel && !options.external ? dayHourAxis(from, to, today, now) : {};
  const { hourStarts } = axis;
  const hourly = !!hourStarts || widgetTrends || (!options.external && options.hourly === true);
  const cache = mobile || (!options.external && options.panel === true);
  const settings = { prefs, staleAfterSeconds, now, external: options.external, dailyTools: mobile, cache,
    panel: options.panel && !options.external };
  const sources = deviceReports({ from, to, incoming, hourly, cache, calendarHours: !!hourStarts,
    cacheCountsOnly: options.cacheCountsOnly }).map((device) => {
    const source = date ? summarizeDay(device, date, settings) : summarizeRange(device, from, to, settings);
    if (widgetTrends) source.daily = widgetDaily(device, from, to);
    if (hourStarts) source.hourly = alignDayHours(device, hourStarts, now);
    else if (hourly) source.hourly = alignHours(device, now, mobile);
    return device.kind === "local" && cache ? structuredClone(source) : source;
  });
  const labelTools = usageToolLabeler();
  for (const source of sources) {
    labelTools(source.tools);
    if (mobile) {
      for (const day of source.daily) labelTools(day.tools);
      for (const hour of source.hourly ?? []) if (hour.tools) labelTools(hour.tools);
    }
  }
  return { ...period, ...axis, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, staleAfterSeconds,
    autoRefreshSeconds, lastSync: latestSync(sources), sources };
}

function readUsageComparison(options) {
  const { prefs = {}, incoming, autoRefreshSeconds = 0, staleAfterSeconds = defaultStaleAfterSeconds } = options;
  const now = Date.now();
  const { from, to, today } = usagePeriod(options, localDay(new Date(now)), false);
  const axis = dayHourAxis(from, to, today, now);
  const { hourStarts } = axis;
  const days = (Date.parse(to) - Date.parse(from)) / dayMs + 1;
  const historyFrom = days < 14
    ? new Date(Math.max(Date.parse("0000-01-01"), Date.parse(from) - days * dayMs)).toISOString().slice(0, 10)
    : from;
  const settings = { prefs, staleAfterSeconds, now, dailyTools: true };
  const labelTools = usageToolLabeler();
  const sources = [];
  const hourlyDay = hourStarts ? from : undefined;
  for (const device of deviceReports({ from: historyFrom, to, incoming, hourly: !!hourStarts, hourlyDay })) {
    const { id, name, hidden, lastSync, daily } = summarizeRange(device, historyFrom, to, settings);
    if (hidden) continue;
    for (const day of daily) labelTools(day.tools);
    sources.push({
      id, name, lastSync,
      ...(hourStarts ? { hourly: comparisonHours(device, hourStarts, now, labelTools) } : {}),
      daily: daily.map(({ date, tools }) => ({
        date,
        tools: tools.map(({ id, name, totalTokens, costUSD, costPartial, requests, modelTokens, modelCosts }) => ({
          id, name, totalTokens, costUSD, costPartial, requests, modelTokens, ...(modelCosts ? { modelCosts } : {}),
        })),
      })),
    });
  }
  return { from, to, today, ...axis, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    autoRefreshSeconds, lastSync: latestSync(sources), sources };
}

function readSourceDirectory({ prefs = {}, incoming, staleAfterSeconds = defaultStaleAfterSeconds,
  external = false, lookup } = {}) {
  const settings = { prefs, staleAfterSeconds, now: Date.now(), external };
  const to = localDay();
  const [local, ...remotes] = deviceReports({ from: shiftDay(to, 1 - maxRangeDays), to, incoming, directory: true });
  const statuses = new Map((local.sourceStatus ?? []).map((entry) => [entry.id, entry]));
  const localDevice = summarize(local, [], settings);
  const remoteDevices = remotes.map((remote) => {
    const device = summarize(remote, [], settings);
    return { ...device, supported: new Set((remote.rows ?? []).map((row) => row.source)) };
  });
  return {
    sources: configuredProviders().map((provider) => {
      const { id, label, paths, versions, billing, gaps, format, custom, overridden, disabled, defaultDb } = provider;
      const state = statuses.get(id);
      const rawTime = state?.lastCollected;
      const lastCollected = typeof rawTime === "number" ? new Date(rawTime).toISOString() : rawTime ?? null;
      const localStatus = disabled ? "disabled" : state?.status === "skipped" ? "failed"
        : ["missing", "partial"].includes(state?.status) ? state.status
        : !lastCollected ? "waiting" : stale(lastCollected, settings) ? "stale" : "ready";
      const devices = [{ id: localDevice.id, name: localDevice.name, kind: "local",
        lastSync: lastCollected, status: localStatus }];
      for (const remote of remoteDevices) {
        if (!remote.supported.has(id)) continue;
        devices.push({ id: remote.id, name: remote.name, kind: remote.kind, lastSync: remote.lastSync,
          status: remote.stale ? "stale" : "ready" });
      }
      const status = disabled ? "disabled" : ["ready", "partial", "failed", "stale", "missing", "waiting"]
        .find((value) => devices.some((device) => device.status === value));
      const details = external ? { paths: getProvider(id)?.paths ?? [] }
        : { format, paths, custom, overridden, disabled, singleDatabase: typeof defaultDb === "function",
          check: lookup?.(provider) ?? null };
      return { id, name: label, ...details, versions, billing, coverage: gaps, lastSync: latestSync(devices),
        status, devices, issues: state?.issues ?? {} };
    }),
  };
}

module.exports = { defaultStaleAfterSeconds, readDeviceDirectory, readSourceDirectory, readUsage, readUsageComparison,
  summarizeRowCost, rowCache, deviceReports, latestSync, localDay, summarize, usagePeriod };
