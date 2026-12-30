"use strict";

const { localDay, usagePeriod, rollingBounds, senderDates } = require("./data.js");
const { dayBounds, summarizeHour } = require("../lib/ledger-query.js");
const { readSessions } = require("./sessions.js");
const { openLedger } = require("../lib/ledger-store.js");
const { readLocalTasks } = require("../lib/task-history.js");
const { readTaskOverrides } = require("./tasks-store.js");
const { MISSING, OTHER, categories } = require("../lib/task-category.js");
const { configuredProviders } = require("../lib/source-config.js");
const { HttpError } = require("./http.js");

const selectors = new Set(["preset", "from", "to", "device", "agent"]);
const tokenless = new Set(["qoder"]);
const unassignedId = "__unassigned__";
const missingId = "__missing__";

function selection(params, now) {
  const invalid = new HttpError(400, "请选择有效的任务范围。");
  if ([...params.keys()].some((key) => !selectors.has(key) || params.getAll(key).length !== 1)) throw invalid;
  const { preset, from, to, device, agent } = Object.fromEntries(params);
  if (preset === undefined && from === undefined && to === undefined) throw invalid;
  if (device !== undefined && !/^[\w.@:-]{1,160}$/.test(device)) throw invalid;
  if (agent !== undefined && !/^[\w-]{1,64}$/.test(agent)) throw invalid;
  let period, bounds;
  try {
    period = usagePeriod({ preset, from, to }, localDay(new Date(now)), false, now);
    bounds = period.rolling ? rollingBounds(now) : dayBounds(period);
  } catch {
    throw invalid;
  }
  return { rolling: period.rolling, preset, device, agent, from: period.from, to: period.to, today: period.today, bounds };
}

function sumDays(turns, from, to) {
  let total = 0;
  for (const [date, count] of Object.entries(turns ?? {})) {
    if (date >= from && date <= to && Number.isSafeInteger(count)) total += count;
  }
  return total;
}

function readMetadata(sel, meta, taskReports = [], privateNames = false) {
  let localId = null;
  const namesByDevice = new Map();
  try {
    const db = openLedger(false);
    try {
      localId = db.prepare("SELECT ledger_id FROM identity").get()?.ledger_id ?? null;
      if (privateNames) {
        const { readPeerTaskNames } = require("../lib/peer-task-names.js");
        for (const report of taskReports) {
          if (report.peer) namesByDevice.set(report.deviceId, readPeerTaskNames(db, report));
        }
      }
      // A receiver can have peer reports before the first local collection.
      if (localId && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_sessions' AND type='table'").get()) {
        for (const [key, value] of readLocalTasks(db, localId, {
          start: sel.bounds.start, end: sel.bounds.end, includeNativeIds: privateNames,
        })) {
          meta.set(key, value);
        }
      }
    } finally { db.close(); }
  } catch { /* missing or unreadable ledger leaves sessions as missing logs */ }
  const range = sel.rolling ? senderDates(sel.bounds) : sel;
  for (const report of taskReports) {
    const names = privateNames ? namesByDevice.get(report.deviceId) ?? report.readTaskNames?.() : null;
    for (const item of report.entries ?? []) {
      if (meta.has(item.key)) continue;
      meta.set(item.key, {
        key: item.key, source: item.source, deviceId: report.deviceId,
        project: item.project, projectName: item.project ? names?.projects[item.project] ?? null : "未归属",
        projectKind: item.projectKind, projectDetail: null, category: item.category,
        title: names?.titles[item.key] ?? null, parent: item.parent,
        firstAt: item.firstAt, lastAt: item.lastAt, turnsKnown: item.turnsKnown,
        turns: item.turnsKnown && (!sel.rolling || (item.firstAt >= sel.bounds.start && item.lastAt < sel.bounds.end))
          ? sumDays(item.turns, range.from, range.to) : null,
      });
    }
  }
  return localId;
}

function canonicalProject(key, overrides) {
  let current = key;
  const seen = new Set();
  while (overrides.projects.get(current)?.mergeInto && !seen.has(current)) {
    seen.add(current);
    current = overrides.projects.get(current).mergeInto;
  }
  return current;
}

function buildRows(sel, sessions, meta, overrides) {
  const groups = new Map();
  const missing = [];
  for (const session of sessions) {
    const info = meta.get(session.id);
    if (!info) { missing.push(session); continue; }
    let rootKey = session.id;
    const visited = new Set([session.id]);
    let current = info;
    for (let depth = 0; depth < 8 && current?.parent; depth++) {
      if (visited.has(current.parent)) break;
      visited.add(current.parent);
      const parent = meta.get(current.parent);
      if (!parent) break;
      rootKey = current.parent;
      current = parent;
    }
    let group = groups.get(rootKey);
    if (!group) groups.set(rootKey, group = { rootKey, members: [] });
    group.members.push(session);
  }
  const rows = [];
  for (const group of groups.values()) {
    const root = meta.get(group.rootKey) ?? meta.get(group.members[0].id);
    const keys = new Set([group.rootKey, ...group.members.map((session) => session.id)]);
    let rounds = 0, turnsKnown = true;
    for (const key of keys) {
      const info = meta.get(key);
      if (!info || !info.turnsKnown || info.turns == null) { turnsKnown = false; break; }
      rounds += info.turns;
    }
    const { totalTokens: tokens, costUSD, costPartial } = summarizeHour(group.members);
    const lastActive = group.members.reduce((max, session) => Math.max(max, session.lastActive ?? 0), 0);
    const category = overrides.categories.has(group.rootKey) ? overrides.categories.get(group.rootKey)
      : Number.isInteger(root.category) ? root.category : OTHER;
    const projectId = root.project ? canonicalProject(root.project, overrides) : unassignedId;
    const projectOverride = root.project ? overrides.projects.get(projectId)?.name ?? null : null;
    rows.push({
      id: group.rootKey, title: root.title || null,
      projectId,
      projectName: projectOverride ?? (root.project ? (root.projectName || `项目 ${root.project.slice(0, 6)}`) : "未归属"),
      projectKind: root.project ? root.projectKind : null,
      projectDetail: root.project ? root.projectDetail : "工作目录不明确",
      deviceId: root.deviceId ?? group.members[0].deviceId ?? null,
      agentId: root.source ?? group.members[0].agentId ?? null,
      category, rounds: turnsKnown ? rounds : null, tokens, costUSD, costPartial, lastActive,
      rawCount: group.members.length, main: true, missing: false,
    });
  }
  for (const session of missing) {
    rows.push({
      id: session.id, title: null, projectId: missingId, projectName: "记录缺失",
      projectKind: null, projectDetail: "仅账本用量", deviceId: session.deviceId, agentId: session.agentId,
      category: MISSING, rounds: null, tokens: Number.isFinite(session.totalTokens) ? session.totalTokens : 0,
      lastActive: session.lastActive ?? 0, rawCount: 1, main: false, missing: true,
    });
  }
  return rows;
}

function buildReport(params, options = {}, privateNames = false) {
  const now = options.now ?? Date.now();
  const sel = selection(params, now);
  const sessionParams = new URLSearchParams({ from: sel.from, to: sel.to });
  if (sel.rolling) sessionParams.set("rolling", "1");
  if (sel.device) sessionParams.set("device", sel.device);
  const result = readSessions(sessionParams, {
    incoming: options.incoming ?? [], prefs: options.prefs ?? {}, now,
    includeScope: true, cacheCountsOnly: true, includeTasks: true, includeLastSync: privateNames,
    staleAfterSeconds: options.staleAfterSeconds,
  });
  const overrides = options.dataDir ? readTaskOverrides(options.dataDir)
    : { categories: new Map(), projects: new Map() };
  const meta = new Map();
  const localId = readMetadata(sel, meta, result.taskSessions, privateNames);
  const rows = buildRows(sel, result.sessions ?? [], meta, overrides);
  const scope = result.scope ?? { today: sel.today, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, devices: [] };
  const devices = (scope.devices ?? []).filter((device) => !device.hidden).map(({ id, name }) => ({ id, name }));
  const providerNames = new Map(configuredProviders().map((provider) => [provider.id, provider.label]));

  const agents = new Map();
  for (const row of rows) {
    if (!row.agentId) continue;
    let agent = agents.get(row.agentId);
    if (!agent) agents.set(row.agentId, agent = { id: row.agentId, name: providerNames.get(row.agentId) ?? row.agentId,
      projects: new Set(), sessions: 0, tokensKnown: !tokenless.has(row.agentId) });
    if (row.main) {
      agent.sessions++;
      if (row.projectId !== unassignedId && row.projectId !== missingId) agent.projects.add(row.projectId);
    }
  }
  const order = [...providerNames.keys()];
  const agentList = [...agents.values()]
    .map((agent) => ({ ...agent, projects: agent.projects.size }))
    .sort((a, b) => {
      const left = order.indexOf(a.id), right = order.indexOf(b.id);
      return (left < 0 ? 999 : left) - (right < 0 ? 999 : right) || a.id.localeCompare(b.id);
    });

  const selected = sel.agent ? rows.filter((row) => row.agentId === sel.agent) : rows;
  const mainRows = selected.filter((row) => row.main);
  const categoryRows = categories.map((category) => ({ id: category.id, sessions: 0, tokens: 0 }));
  for (const row of selected) {
    const target = categoryRows[row.category];
    if (!target) continue;
    target.tokens += row.tokens;
    if (row.main) target.sessions++;
  }
  const projectCount = new Set(mainRows
    .filter((row) => row.projectId !== unassignedId && row.projectId !== missingId)
    .map((row) => row.projectId)).size;
  const sessionCount = mainRows.length;
  const rounds = mainRows.reduce((sum, row) => sum + (row.rounds ?? 0), 0);
  const roundsPartial = mainRows.some((row) => row.rounds == null);
  const tokens = selected.reduce((sum, row) => sum + row.tokens, 0);
  const tokenKnown = sel.agent ? !tokenless.has(sel.agent)
    : !(selected.length && selected.every((row) => tokenless.has(row.agentId)));

  const projects = new Map();
  for (const row of selected) {
    let project = projects.get(row.projectId);
    if (!project) projects.set(row.projectId, project = {
      id: row.projectId, names: new Map(), localName: null, kind: row.projectKind, detail: row.projectDetail,
      sessions: 0, rounds: 0, roundsPartial: false, tokens: 0,
    });
    project.names.set(row.projectName, (project.names.get(row.projectName) ?? 0) + 1);
    if (row.deviceId === localId && !project.localName) project.localName = row.projectName;
    if (!project.kind && row.projectKind) { project.kind = row.projectKind; project.detail = row.projectDetail; }
    if (row.main) {
      project.sessions++;
      project.rounds += row.rounds ?? 0;
      if (row.rounds == null) project.roundsPartial = true;
    }
    project.tokens += row.tokens;
  }
  const projectList = [...projects.values()].map((project) => {
    const override = overrides.projects.get(project.id)?.name ?? null;
    const top = [...project.names.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    return {
      id: project.id, name: override ?? project.localName ?? top ?? project.id,
      kind: project.kind ?? (project.id === missingId || project.id === unassignedId ? null : "dir"),
      detail: project.detail ?? (project.id === missingId ? "仅账本用量" : project.id === unassignedId ? "工作目录不明确" : null),
      sessions: project.sessions, rounds: project.rounds, roundsPartial: project.roundsPartial, tokens: project.tokens,
    };
  }).sort((a, b) => b.sessions - a.sessions || b.tokens - a.tokens || a.id.localeCompare(b.id));
  const nameCounts = new Map();
  for (const project of projectList) nameCounts.set(project.name, (nameCounts.get(project.name) ?? 0) + 1);
  const seenNames = new Map();
  for (const project of projectList) {
    if (nameCounts.get(project.name) <= 1) continue;
    const index = (seenNames.get(project.name) ?? 0) + 1;
    seenNames.set(project.name, index);
    if (index > 1) project.name = project.name + " · " + index;
  }

  return {
    selection: sel, localId, result, devices, agents: agentList, rows, selected, mainRows,
    categories: categoryRows, projects: projectList,
    summary: { projectCount, sessionCount, rounds, roundsPartial, tokens, tokenKnown },
  };
}

function publicSummary(params, options = {}) {
  const report = buildReport(params, options);
  return {
    from: report.selection.from, to: report.selection.to, today: report.selection.today,
    timezone: report.result.scope?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    projectCount: report.summary.projectCount,
    sessionCount: report.summary.sessionCount,
    tokenKnown: report.summary.tokenKnown,
    categories: report.categories,
  };
}

function adminReport(params, options = {}) {
  const report = buildReport(params, options, true);
  const deviceNames = new Map(report.devices.map((device) => [device.id, device.name]));
  const agentNames = new Map(report.agents.map((agent) => [agent.id, agent.name]));
  const projectNames = new Map(report.projects.map((project) => [project.id, project.name]));
  return {
    from: report.selection.from, to: report.selection.to, today: report.selection.today,
    timezone: report.result.scope?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    lastSync: report.result.lastSync,
    partial: report.result.partial === true,
    devices: report.devices,
    agents: report.agents,
    tokenKnown: report.summary.tokenKnown,
    summary: report.summary,
    categories: report.categories,
    projects: report.projects,
    sessions: report.mainRows.map((row) => ({
      id: row.id, title: row.title, projectId: row.projectId,
      projectName: projectNames.get(row.projectId) ?? row.projectName,
      deviceId: row.deviceId, deviceName: deviceNames.get(row.deviceId) ?? row.deviceId,
      agentId: row.agentId, agentName: agentNames.get(row.agentId) ?? row.agentId,
      category: row.category, rounds: row.rounds, tokens: row.tokens, lastActive: row.lastActive,
      costUSD: row.costUSD, costPartial: row.costPartial, rawCount: row.rawCount,
    })).sort((a, b) => b.lastActive - a.lastActive || a.id.localeCompare(b.id)),
  };
}

module.exports = { adminReport, publicSummary, selection, readMetadata, canonicalProject };
