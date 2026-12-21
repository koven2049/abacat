"use strict";

const { createHash } = require("node:crypto");
const { query, validReportModel } = require("./ledger-query.js");
const { addCache, emptyCache } = require("./cache-usage.js");
const { platformsByAgent } = require("./agent-platforms.js");

// Quarter hours keep rolling boundaries aligned across sender time zones.
const segmentMs = 15 * 60_000;

// A session can move between models and cross midnight. Only send the counters
// needed to reconstruct a selection, never the transcript, title or source ID.
function sessionId(device, source, key) {
  return createHash("sha256").update(JSON.stringify([device, source, key])).digest("hex").slice(0, 32);
}

function dayOf(time) {
  const d = new Date(time);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, "0")).join("-");
}

function counters() {
  return { totalTokens: 0, outputTokens: 0, requests: 0, costUSD: null, costPartial: false, cache: emptyCache() };
}

function addCounters(sum, row) {
  sum.totalTokens += row.totalTokens;
  sum.outputTokens += row.outputTokens;
  sum.requests += row.requests;
  if (row.costUSD != null) sum.costUSD = (sum.costUSD ?? 0) + row.costUSD;
  sum.costPartial ||= row.costPartial;
  if (row.reasoningTokens != null) sum.reasoningTokens = (sum.reasoningTokens ?? 0) + row.reasoningTokens;
  addCache(sum.cache, row.cache);
}

// The same session can have hundreds of model/time buckets. Attach its daily
// diagnostics once, and only if that day's billed usage is in the selection.
function attachHistory(db, rows, range) {
  if (!rows.length) return;
  const { readSessionHistory } = require("./session-history.js");
  const { validSessionMetrics } = require("./snapshot.js");
  const byDay = new Map();
  for (const row of rows) {
    if (!row.sessionUsage) continue;
    byDay.set(row.date + ":" + row.source, { row, keys: new Set(row.sessionUsage.map(item => item.key)) });
  }
  if (!byDay.size) return;
  const dates = range ?? { from: rows[0].date, to: rows.at(-1).date };
  for (const { date, source, ...item } of readSessionHistory(db, dates)) {
    const day = byDay.get(date + ":" + source);
    if (day?.keys.delete(item.key)) (day.row.sessionMetrics ??= []).push(item);
  }
  for (const { row } of byDay.values()) {
    if (row.sessionMetrics && !validSessionMetrics(row.sessionMetrics, row)) delete row.sessionMetrics;
  }
}

function readSessionEvidence(db, device, selectedId, evidence) {
  const entry = evidence?.get(selectedId);
  if (!entry) return;
  const { source, ids } = entry;
  const sql = "SELECT DISTINCT json_extract(payload,'$.origin') AS origin, json_extract(payload,'$.session') AS session " +
    "FROM evidence WHERE id IN (SELECT value FROM json_each(?)) AND source = ?";
  let session;
  const origins = [];
  for (const row of db.prepare(sql).all(JSON.stringify([...ids]), source)) {
    if (typeof row.origin !== "string" || typeof row.session !== "string" ||
        sessionId(device, source, sessionId(device, source, row.session)) !== selectedId) continue;
    session = row.session;
    origins.push(row.origin);
  }
  if (session) return { source, session, origins };
}

function querySessions(db, options = {}, selectedId) {
  const device = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  const platforms = platformsByAgent(db);
  if (options.entryPointsOnly && !platforms.size) return { report: query(db, options) };
  const days = new Map();
  const evidence = new Set();
  const sessionKeys = new Map();
  const { observeFact: observe, evidenceIndex } = options;
  let selected;
  function observeFact(fact, cache, usage) {
    observe?.(fact, cache, usage);
    // Signed manual adjustments contribute to the same session as the original usage.
    if (typeof fact.session !== "string" || !fact.session || !cache ||
        ![cache.input, cache.read, cache.write, fact.output, fact.requests ?? 1].every(Number.isSafeInteger) ||
        cache.input + cache.read + cache.write + fact.output !== fact.total ||
        !Number.isSafeInteger(fact.time) || fact.time < 0) return;
    const source = fact.source;
    if (options.entryPointsOnly && !platforms.has(source)) return;
    let keys = sessionKeys.get(source);
    if (!keys) sessionKeys.set(source, keys = new Map());
    let indexed = keys.get(fact.session);
    if (!indexed) {
      const key = sessionId(device, source, fact.session);
      // A session gets at most one platform, even across days and models.
      const entryPoint = platforms.get(source)?.find(platform => platform.keys.has(key))?.id;
      indexed = { key, entryPoint, id: selectedId || evidenceIndex ? sessionId(device, source, key) : null };
      keys.set(fact.session, indexed);
    }
    const { key, id, entryPoint } = indexed;
    if (options.entryPointsOnly && !entryPoint) return;
    const model = validReportModel(fact.model) ? fact.model : null;
    const day = dayOf(fact.time) + ":" + source;
    let groups = days.get(day);
    if (!groups) days.set(day, groups = new Map());
    const group = JSON.stringify([key, model, Math.floor(fact.time / segmentMs)]);
    let row = groups.get(group);
    if (!row) {
      row = { key, model, lastActive: fact.time, ...counters() };
      if (entryPoint) row.entryPoint = entryPoint;
      groups.set(group, row);
    }
    row.lastActive = Math.max(row.lastActive, fact.time);
    const reasoning = usage?.reasoning ?? usage?.reasoning_tokens ?? usage?.reasoningTokens;
    addCounters(row, {
      totalTokens: fact.total, outputTokens: fact.output ?? 0, requests: fact.requests ?? 1,
      costUSD: fact.cost, costPartial: fact.cost == null, cache,
      reasoningTokens: Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= fact.output ? reasoning : null,
    });
    if (evidenceIndex && Number.isSafeInteger(fact.selectedEvidenceId)) {
      let entry = evidenceIndex.get(id);
      if (!entry) evidenceIndex.set(id, entry = { source, ids: new Set() });
      entry.ids.add(fact.selectedEvidenceId);
    }
    if (selectedId && id === selectedId) {
      selected = { source, session: fact.session };
      if (fact.selectedEvidenceId != null) evidence.add(fact.selectedEvidenceId);
    }
  }
  const report = query(db, { ...options, cache: true, includeReasoning: !options.entryPointsOnly, observeFact });
  for (const row of report.rows) {
    const group = days.get(row.date + ":" + row.source);
    if (group) {
      row.sessionUsage = [...group.values()];
      for (const item of row.sessionUsage) {
        if (item.reasoningTokens > item.outputTokens) delete item.reasoningTokens;
      }
    }
  }
  if (!options.entryPointsOnly) attachHistory(db, report.rows, options.dateRange);
  if (selected) {
    const sql = "SELECT DISTINCT json_extract(payload,'$.origin') AS origin FROM evidence " +
      "WHERE id IN (SELECT value FROM json_each(?)) AND source = ? AND json_extract(payload,'$.session') = ?";
    selected.origins = db.prepare(sql).all(JSON.stringify([...evidence]), selected.source, selected.session)
      .map(({ origin }) => origin).filter(name => typeof name === "string");
  }
  return { report, selected };
}

// Count a missing session once even when multiple models or days contribute.
function recentTaskCoverage(db, now = Date.now()) {
  const { listPeerReports, queryPeerReport } = require("./ledger-peer.js");
  const { validSessionUsage } = require("./snapshot.js");
  const start = new Date(now);
  start.setDate(start.getDate() - 2);
  const from = dayOf(start), to = dayOf(now);
  const gaps = [];
  function inspect(report, known, peer = null) {
    const groups = new Map();
    for (const row of report.rows) {
      let gap = groups.get(row.source);
      if (!gap) groups.set(row.source, gap = { sessions: new Set(), missingTokens: 0, ungroupedTokens: 0 });
      let remainder = row.totalTokens;
      if (validSessionUsage(row.sessionUsage, row.date)) {
        for (const entry of row.sessionUsage) {
          remainder -= entry.totalTokens;
          const key = sessionId(report.ledger_id, row.source, entry.key);
          if (known.has(key)) continue;
          gap.sessions.add(key);
          gap.missingTokens += entry.totalTokens;
        }
      }
      gap.ungroupedTokens += remainder;
    }
    for (const [source, { sessions, missingTokens, ungroupedTokens }] of groups) {
      if (sessions.size || ungroupedTokens)
        gaps.push({ peer, source, missingSessions: sessions.size, missingTokens, ungroupedTokens });
    }
  }
  if (db.prepare("SELECT 1 FROM revisions LIMIT 1").get()) {
    const { report } = querySessions(db, { dateRange: { from, to }, cacheCountsOnly: true });
    const known = new Set();
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_sessions'").get()) {
      for (const { source, session } of db.prepare("SELECT DISTINCT source,session FROM task_sessions").iterate()) {
        const key = sessionId(report.ledger_id, source, session);
        known.add(sessionId(report.ledger_id, source, key));
      }
    }
    inspect(report, known);
  }
  for (const { peer } of listPeerReports(db)) {
    const remote = queryPeerReport(db, { peer, since: from.replaceAll("-", ""), to: to.replaceAll("-", "") });
    inspect(remote, new Set(remote.taskSessions?.map(item => item.key)), peer);
  }
  return { from, to, gaps };
}

module.exports = { querySessions, readSessionEvidence, recentTaskCoverage, sessionId, addCounters, counters };
