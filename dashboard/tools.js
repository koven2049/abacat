"use strict";

const { localDay, usagePeriod } = require("./data.js");
const { dayBounds } = require("../lib/ledger-query.js");
const { readSessions } = require("./sessions.js");
const fs = require("node:fs");
const { dbPath, openLedger } = require("../lib/ledger-store.js");
const { readLocalTools } = require("../lib/tool-history.js");
const { readMetadata, canonicalProject } = require("./tasks.js");
const { readTaskOverrides } = require("./tasks-store.js");
const { readToolActions } = require("./tools-store.js");
const { buildRankings, buildRecommendations, evaluateImpacts } = require("../lib/tool-advisor.js");
const { sessionId } = require("../lib/session-report.js");
const { HttpError } = require("./http.js");

const selectors = new Set(["preset", "from", "to", "device", "agent", "project", "diagnose", "format"]);
const dayMs = 86_400_000;

function parseSelection(params, now, guest) {
  const invalid = new HttpError(400, "请选择有效的工具分析范围。");
  if ([...params.keys()].some((key) => !selectors.has(key) || params.getAll(key).length !== 1)) throw invalid;
  const { from, to, device, agent, project, diagnose, format } = Object.fromEntries(params);
  if (format !== undefined && format !== "mobile") throw invalid;
  const rankingsOnly = guest || format === "mobile";
  if (rankingsOnly && (diagnose === "1" || project !== undefined)) {
    if (guest) throw new HttpError(403, "匿名模式下不允许此操作。");
    throw invalid;
  }
  const preset = params.get("preset") ?? (from === undefined && to === undefined ? "30d" : undefined);
  if (device !== undefined && !/^[\w.@:-]{1,160}$/.test(device)) throw invalid;
  if (agent !== undefined && !/^[\w-]{1,64}$/.test(agent)) throw invalid;
  if (project !== undefined && !/^[0-9a-f]{16}$/.test(project)) throw invalid;
  if (diagnose !== undefined && diagnose !== "0" && diagnose !== "1") throw invalid;
  let period, bounds;
  try {
    period = usagePeriod({ preset, from, to }, localDay(new Date(now)));
    bounds = dayBounds(period);
  } catch {
    throw invalid;
  }
  return { preset: preset ?? null, from: period.from, to: period.to, device, agent, project,
    diagnose: diagnose === "1", rankingsOnly, bounds };
}

function readSkillEvents(db, deviceId, bounds) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='skill_events'").get()) return [];
  const rows = db.prepare(`SELECT source, kind, name, session, COUNT(*) AS count
    FROM skill_events WHERE time >= ? AND time < ? AND name IS NOT NULL
    GROUP BY source, kind, name, session`).all(bounds.start, bounds.end);
  return rows.map((row) => ({
    deviceId, source: row.source, name: row.name, inferred: row.kind === "inferred", count: row.count,
    sessionKey: row.session ? sessionId(deviceId, row.source, sessionId(deviceId, row.source, row.session)) : null,
  }));
}

function querySessions(sel, options) {
  const params = new URLSearchParams({ from: sel.from, to: sel.to });
  if (sel.device) params.set("device", sel.device);
  return readSessions(params, { ...options, includeScope: true, includeTasks: !sel.rankingsOnly,
    includeToolPeers: true, includeLastSync: !sel.rankingsOnly });
}

// Resolve child sessions like the task view, including project merges and manual categories.
function applyOverrides(meta, overrides) {
  for (const item of meta.values()) {
    let root = item;
    const seen = new Set([item.key]);
    while (seen.size <= 8 && root.parent && !seen.has(root.parent) && meta.has(root.parent)) {
      if (meta.get(root.parent).deviceId !== item.deviceId) break;
      seen.add(root.parent);
      root = meta.get(root.parent);
    }
    const project = canonicalProject(root.project ?? item.project, overrides);
    item.project = project;
    item.projectName = overrides.projects.get(project)?.name ?? root.projectName ?? item.projectName;
    item.category = overrides.categories.get(root.key) ?? root.category;
  }
}

function reportData(sel, fullData, overrides) {
  let taskMeta, localId = null;
  if (!sel.rankingsOnly) {
    taskMeta = new Map();
    localId = readMetadata(sel, taskMeta, fullData.taskSessions, true);
    applyOverrides(taskMeta, overrides);
  }
  const visible = new Set(fullData.scope.devices.map(device => device.id)
    .filter(id => !sel.device || id === sel.device));
  const result = { localId, visible, taskMeta, sessions: new Map(), calls: [], skillEvents: [] };
  if ((!sel.rankingsOnly && !visible.has(localId) && !fullData.toolPeers.length) ||
      !fs.statSync(dbPath(), { throwIfNoEntry: false })?.size) return result;
  const db = openLedger(false);
  try {
    if (sel.rankingsOnly) {
      localId = db.prepare("SELECT ledger_id FROM identity").get()?.ledger_id ?? null;
      result.localId = localId;
    }
    if (visible.has(localId)) {
      Object.assign(result, readLocalTools(db, localId, sel));
      result.skillEvents = readSkillEvents(db, localId, sel.bounds);
    }
    for (const peer of fullData.toolPeers) {
      if (!visible.has(peer.deviceId) || peer.deviceId === localId) continue;
      const rows = require("../lib/peer-tools.js").readPeerTools(db, peer, sel);
      if (!rows) continue;
      for (const [id, session] of rows.sessions) result.sessions.set(id, session);
      for (const row of rows.calls) result.calls.push(row);
      for (const event of rows.skillEvents) result.skillEvents.push(event);
    }
    return result;
  } finally {
    db.close();
  }
}

function scopedActions(saved, sel, data, overrides) {
  const actions = new Map();
  for (const [key, value] of saved) {
    // Markers saved before device selection was recorded could only refer to this ledger.
    const deviceId = value.deviceId ?? data.localId;
    const projectKey = canonicalProject(value.projectKey, overrides);
    if (!data.visible.has(deviceId) || (sel.agent && value.agent && value.agent !== sel.agent) ||
        (sel.project && projectKey && projectKey !== sel.project)) continue;
    const cohort = value.cohort && { ...value.cohort, projectKey };
    actions.set(key, { ...value, projectKey, deviceId, cohort });
  }
  return actions;
}

// Group nearby markers to avoid a full ledger query per card. Each comparison
// still uses its own cutoff and never expands the dates of the main report.
function impactWindows(actions, now) {
  const windows = [];
  const optimized = [...actions.values()].filter(action => action.status === "optimized")
    .sort((a, b) => a.markedAt - b.markedAt);
  for (const action of optimized) {
    const cutoff = Math.min(action.markedAt, now);
    const from = localDay(new Date(cutoff - 30 * dayMs));
    const to = localDay(new Date(Math.min(now, cutoff + 30 * dayMs)));
    let group = windows.at(-1);
    if (!group || Date.parse(to) - Date.parse(group.from) >= 90 * dayMs) {
      group = { from, to, actions: new Map() };
      windows.push(group);
    }
    group.to = to;
    group.actions.set(action.key, action);
  }
  return windows;
}

function compactRankings({ mcpServers, skills, builtins }) {
  const compact = ({ sessionKeys, agents, ...row }) => row;
  return {
    mcpServers: mcpServers.map(({ tools, ...server }) => ({ ...compact(server), tools: tools.map(compact) })),
    skills: skills.map(compact),
    builtins: builtins.map(compact),
  };
}

function toolsReport(params, options = {}) {
  const { now = Date.now(), dataDir } = options;
  const sel = parseSelection(params, now, options.guest);
  const queryOptions = { ...options, now };
  const fullData = querySessions(sel, queryOptions);
  const overrides = sel.rankingsOnly ? null : readTaskOverrides(dataDir);
  const data = reportData(sel, fullData, overrides);
  const { taskMeta, localId } = data;
  const devices = fullData.scope.devices.map(({ id, name }) => ({ id, name }));
  const agentMap = new Map();
  const projectMap = new Map();
  function option(source, key, label) {
    if (!agentMap.has(source)) agentMap.set(source, label || source);
    const meta = taskMeta?.get(key);
    if (meta?.project) projectMap.set(meta.project, meta.projectName || meta.project.slice(0, 6));
  }
  for (const s of fullData.sessions) option(s.agentId, s.id, s.agentName);
  for (const row of [...data.calls, ...data.skillEvents]) option(row.source, row.sessionKey);
  const matches = (source, key, meta = taskMeta) => (!sel.agent || source === sel.agent) &&
    (!sel.project || meta.get(key)?.project === sel.project);
  // readSessions already uses the calendar dates on each sender. Rechecking
  // lastActive in the receiver's time zone would drop boundary sessions.
  const rangeSessions = fullData.sessions.filter(s => matches(s.agentId, s.id));
  const rangeCalls = data.calls.filter(row => matches(row.source, row.sessionKey));
  const rangeSkillEvents = data.skillEvents.filter(row => matches(row.source, row.sessionKey));
  const keys = new Set(rangeSessions.map(s => s.id));
  for (const call of rangeCalls) keys.add(call.sessionKey);
  const toolSessions = [...data.sessions.values()].filter(s => keys.has(s.key) ||
    (s.lastAt >= sel.bounds.start && s.lastAt < sel.bounds.end && matches(s.source, s.key)));

  let analyzedSessions = 0, missingLogSessions = 0, remoteSessionsWithoutToolLogs = 0;
  for (const s of rangeSessions) {
    if (data.sessions.has(s.id)) analyzedSessions++;
    else if (s.deviceId !== localId) remoteSessionsWithoutToolLogs++;
    else missingLogSessions++;
  }

  const rankings = buildRankings(rangeCalls, rangeSkillEvents);
  const range = { preset: sel.preset, from: sel.from, to: sel.to,
    today: fullData.scope.today, timezone: fullData.scope.timezone };
  const filters = {
    devices,
    agents: [...agentMap.entries()].map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" })),
  };
  const coverage = {
    ledgerSessions: rangeSessions.length,
    analyzedSessions,
    missingLogSessions,
    remoteSessionsWithoutToolLogs,
    localToolSessions: toolSessions.filter(s => s.deviceId === localId).length,
  };
  const summary = {
    totalToolCalls: rangeCalls.reduce((sum, r) => sum + r.calls, 0),
    totalErrors: rangeCalls.reduce((sum, r) => sum + r.errors, 0),
    totalBytes: rangeCalls.reduce((sum, r) => sum + r.resultBytes, 0),
    mcpServers: rankings.mcpServers.length,
    skills: rankings.skills.length,
    totalTokens: rangeSessions.reduce((sum, s) => sum + s.totalTokens, 0),
  };
  if (sel.rankingsOnly) return { range, filters, coverage, summary, rankings: compactRankings(rankings) };

  const actions = scopedActions(readToolActions(dataDir), sel, data, overrides);
  const recommendations = sel.diagnose
    ? buildRecommendations({
      toolSessions, callRows: rangeCalls, skillEvents: rangeSkillEvents, rankings,
      ledgerSessions: rangeSessions.filter(s => s.deviceId === localId || data.sessions.has(s.id)), taskMeta, actions, now,
    })
    : null;
  const impacts = [];
  for (const { from, to, actions: group } of impactWindows(actions, now)) {
    const inside = from === sel.from && to === sel.to;
    const window = { ...sel, from, to, bounds: dayBounds({ from, to }) };
    const history = inside ? fullData : querySessions(window, queryOptions);
    const logs = inside ? data : reportData(window, history, overrides);
    impacts.push(...evaluateImpacts({
      actions: group,
      ledgerSessions: history.sessions.filter(s => (s.deviceId === logs.localId || logs.sessions.has(s.id)) &&
        matches(s.agentId, s.id, logs.taskMeta)),
      toolSessionMap: logs.sessions, callRows: logs.calls, taskMeta: logs.taskMeta,
    }));
  }
  impacts.sort((a, b) => b.markedAt - a.markedAt);

  return {
    range: { ...range, lastSync: fullData.lastSync },
    diagnosed: sel.diagnose,
    filters: {
      ...filters,
      projects: [...projectMap.entries()].map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true, sensitivity: "base" })),
    },
    coverage,
    summary,
    recommendations,
    rankings: {
      mcpServers: rankings.mcpServers,
      skills: rankings.skills,
      builtins: rankings.builtins,
    },
    impacts,
  };
}

module.exports = { toolsReport, parseSelection };
