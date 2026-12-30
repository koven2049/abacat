"use strict";

const { readMetadata, canonicalProject } = require("./tasks.js");
const { readTaskOverrides } = require("./tasks-store.js");
const { readSessions, selection } = require("./sessions.js");
const { sessionSignals } = require("./tools.js");
const { HttpError } = require("./http.js");

// Match the task view's ancestry without merging billing rows. Only return display fields.
function namedSessions(params, options) {
  const now = options.now ?? Date.now();
  const sel = selection(params, now);
  if (sel.id) throw new HttpError(400, "请选择会话列表。");
  const { sessions, taskSessions, ...rest } = readSessions(params, { ...options, now, includeTasks: true });
  const meta = new Map();
  const localId = readMetadata(sel, meta, taskSessions, true);
  const overrides = readTaskOverrides(options.dataDir);
  const names = new Map(), localNames = new Map();
  for (const row of sessions) {
    const item = meta.get(row.id);
    const seen = new Set([row.id]);
    let root = item;
    for (let depth = 0; depth < 8 && root?.parent && !seen.has(root.parent); depth++) {
      const parent = meta.get(root.parent);
      if (!parent || parent.deviceId !== row.deviceId) break;
      seen.add(root.parent);
      root = parent;
    }
    const project = root?.project ? root : item;
    const projectId = project?.project ? canonicalProject(project.project, overrides) : null;
    const preferredNames = project?.deviceId === localId ? localNames : names;
    if (projectId && project.projectName && !preferredNames.has(projectId)) preferredNames.set(projectId, project.projectName);
    const parentId = item?.parent && item.parent !== row.id ? item.parent : null;
    const parent = parentId && meta.get(parentId);
    const local = row.deviceId === localId && item?.deviceId === localId;
    row.identity = {
      projectId, projectName: null, title: item?.title ?? null,
      parentId, parentTitle: parent?.deviceId === row.deviceId ? parent.title ?? null : null,
      nativeId: local ? item.nativeId ?? null : null,
      // The child records the native ID even if the parent log is missing.
      parentNativeId: local && parentId ? item.parentNativeId ?? null : null,
      rootTitle: root && root !== item && root !== parent ? root.title ?? null : null,
    };
  }
  for (const { identity } of sessions) {
    const id = identity.projectId;
    if (id) identity.projectName = overrides.projects.get(id)?.name ?? localNames.get(id) ?? names.get(id) ?? null;
  }
  return { ...rest, sessions };
}

function diagnosis(params, options) {
  const now = options.now ?? Date.now();
  const { id, from, to, rolling } = selection(params, now);
  if (!id) throw new HttpError(400, "请指定要分析的会话。");
  const { session, toolPeers, profile } = readSessions(params, { ...options, now, cacheCountsOnly: true,
    includeToolPeers: true, includeProfile: true });
  const tools = sessionSignals(session, { from, to, rolling: !!rolling, now, toolPeers });
  const byCost = (a, b) => (b.costUSD ?? -Infinity) - (a.costUSD ?? -Infinity) || b.totalTokens - a.totalTokens;
  const models = [...profile.models].map(([model, values]) => ({ model, ...values })).sort(byCost);
  const peak = profile.hours.size > 1
    ? [...profile.hours].map(([start, values]) => ({ start, ...values })).sort(byCost)[0] : null;
  // Construct the provider payload from an explicit list. Never serialize session, device or model labels.
  const { totalTokens, outputTokens, requests, costUSD, costPartial, cache } = session;
  const summary = {
    totalTokens, outputTokens, reasoningTokens: session.reasoningTokens ?? null,
    uncachedInputTokens: cache.input, cacheReadTokens: cache.read, cacheWriteTokens: cache.write,
    requests, costUSD, costPartial, modelCount: models.length,
    highestModelCostUSD: models[0]?.costUSD ?? null, tools,
    activeHours: profile.hours.size, peakHourCostUSD: peak?.costUSD ?? null, peakHourRequests: peak?.requests ?? null,
  };
  return { models, summary, peak };
}

function analysisCost({ model, cached, inputTokens, outputTokens }) {
  if (cached) return 0;
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)) return null;
  const { loadPricingCache } = require("../lib/pricing.js");
  const { pricingTable, costFor } = require("../lib/ledger-calc.js");
  try {
    const entry = pricingTable(loadPricingCache()).get(model.toLowerCase());
    return costFor({ time: Date.now(), usage: {} }, entry, { input: inputTokens, output: outputTokens, read: 0, write: 0 });
  } catch {
    // A missing or unreadable local catalog must not discard a paid response.
    return null;
  }
}

module.exports = { namedSessions, diagnosis, analysisCost };
