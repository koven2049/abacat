"use strict";

// Pure rankings, 12-rule token-saving advisor, and before/after impact
// evaluator. Never invents exact per-tool token billing: request associations
// are explicitly labeled as overlapping slices and ledger totals stay intact.

const { createHash } = require("node:crypto");
const { MISSING } = require("./task-category.js");

const dayMs = 86_400_000;
const priorityRank = { P0: 0, P1: 1, P2: 2 };
const ruleGroup = {
  "large-tool-output": "mcp",
  "duplicate-reads": "mcp",
  "failure-retries": "mcp",
  "low-use-mcp": "mcp",
  "cache-rebuild": "context",
  "trim-startup": "context",
  "long-context-sessions": "context",
  "isolate-research": "context",
  "shorten-search": "context",
  "split-session": "context",
  "stage-compact": "context",
  "extract-skill": "skills",
  "model-tiering": "cost",
};
const editingTools = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"]);
const schemaSearchTools = new Set(["ToolSearch", "tool_search"]);

function median(values) {
  const nums = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function percentile(values, rank) {
  const nums = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const pos = (nums.length - 1) * rank;
  const idx = Math.floor(pos);
  const next = nums[idx + 1] ?? nums[idx];
  return nums[idx] + (next - nums[idx]) * (pos - idx);
}

function mergeSizes(counts, sizes) {
  const bins = sizes?.hist;
  if (Array.isArray(bins) && bins.length) {
    for (const bin of bins) {
      if (!Array.isArray(bin)) continue;
      const [size, count] = bin;
      if (Number.isFinite(size) && size >= 0 && Number.isSafeInteger(count) && count > 0) {
        counts.set(size, (counts.get(size) ?? 0) + count);
      }
    }
    return;
  }
  for (const size of Array.isArray(sizes?.s) ? sizes.s : []) {
    if (Number.isFinite(size) && size >= 0) counts.set(size, (counts.get(size) ?? 0) + 1);
  }
}

function sizeQuantile(counts, quantile) {
  if (!counts.size) return null;
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const rank = Math.ceil(total * quantile);
  const interpolateMedian = quantile === 0.5 && total % 2 === 0;
  let cumulative = 0;
  let lower = null;
  for (const [size, count] of [...counts].sort(([a], [b]) => a - b)) {
    cumulative += count;
    if (cumulative < rank) continue;
    lower ??= size;
    if (!interpolateMedian || cumulative > rank) return (lower + size) / 2;
  }
}

function formatBytesShort(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatPct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function newAgg(key, extra = {}) {
  return {
    ...key,
    ...extra,
    calls: 0,
    errors: 0,
    retryStreaks: 0,
    retryCalls: 0,
    dupReads: 0,
    dupBytes: 0,
    resultBytes: 0,
    imageCount: 0,
    schemaLoads: 0,
    assocRequests: 0,
    assocInput: 0,
    assocCacheRead: 0,
    assocCacheWrite: 0,
    assocOutput: 0,
    sizeCounts: new Map(),
    top5: [],
    sessions: new Set(),
    agents: new Set(),
  };
}

function mergeBucket(target, row) {
  target.calls += row.calls || 0;
  target.errors += row.errors || 0;
  target.retryStreaks += row.retryStreaks || 0;
  target.retryCalls += row.retryCalls || 0;
  target.dupReads += row.dupReads || 0;
  target.dupBytes += row.dupBytes || 0;
  target.resultBytes += row.resultBytes || 0;
  target.imageCount += row.imageCount || 0;
  target.schemaLoads += row.schemaLoads || 0;
  target.assocRequests += row.assocRequests || 0;
  target.assocInput += row.assocInput || 0;
  target.assocCacheRead += row.assocCacheRead || 0;
  target.assocCacheWrite += row.assocCacheWrite || 0;
  target.assocOutput += row.assocOutput || 0;
  if (row.sessionKey) target.sessions.add(row.sessionKey);
  if (row.source) target.agents.add(row.source);
  mergeSizes(target.sizeCounts, row.sizes);
  const top5 = row.sizes?.top5;
  if (Array.isArray(top5)) {
    for (const v of top5) {
      if (Number.isFinite(v) && (target.top5.length < 5 || v > target.top5[4])) {
        target.top5.push(v);
        target.top5.sort((a, b) => b - a);
        if (target.top5.length > 5) target.top5.length = 5;
      }
    }
  }
}

function finalizeAgg(agg) {
  const top5Sum = agg.top5.reduce((sum, v) => sum + v, 0);
  const totalBytes = agg.resultBytes;
  const top5Share = totalBytes > 0 ? Math.min(1, top5Sum / totalBytes) : 0;
  const assocTokens = agg.assocInput + agg.assocCacheRead + agg.assocCacheWrite + agg.assocOutput;
  return {
    ...(agg.server ? { server: agg.server } : {}),
    name: agg.name,
    calls: agg.calls,
    errors: agg.errors,
    retryStreaks: agg.retryStreaks,
    retryCalls: agg.retryCalls,
    dupReads: agg.dupReads,
    dupBytes: agg.dupBytes,
    totalBytes,
    medianBytes: Math.round(sizeQuantile(agg.sizeCounts, 0.5) ?? 0),
    p90Bytes: sizeQuantile(agg.sizeCounts, 0.9) ?? 0,
    top5Share: Number(top5Share.toFixed(4)),
    imageCount: agg.imageCount,
    schemaLoads: agg.schemaLoads,
    assocRequests: agg.assocRequests,
    assocTokens,
    sessions: agg.sessions.size,
    sessionKeys: [...agg.sessions],
    agents: [...agg.agents].sort(),
  };
}

function buildRankings(callRows, skillEvents = []) {
  const mcpServerMap = new Map();
  const mcpToolMap = new Map();
  const builtinMap = new Map();
  const skillMap = new Map();

  function getSkill(name) {
    if (!skillMap.has(name)) {
      skillMap.set(name, {
        ...newAgg({ name }),
        explicitCalls: 0,
        inferredCalls: 0,
        explicitSessions: new Set(),
        sources: new Set(),
      });
    }
    return skillMap.get(name);
  }

  for (const ev of skillEvents) {
    const item = getSkill(ev.name || "unknown");
    if (ev.inferred) item.inferredCalls += ev.count || 0;
    else {
      item.explicitCalls += ev.count || 0;
      if (ev.sessionKey) item.explicitSessions.add(ev.sessionKey);
    }
    if (ev.source) item.sources.add(ev.source);
    if (ev.sessionKey) item.sessions.add(ev.sessionKey);
  }

  for (const row of callRows) {
    if (row.kind === "mcp") {
      const serverName = row.server || String(row.name).split("/")[0];
      if (!mcpServerMap.has(serverName)) mcpServerMap.set(serverName, newAgg({ server: serverName, name: serverName }));
      mergeBucket(mcpServerMap.get(serverName), row);

      if (!mcpToolMap.has(row.name)) mcpToolMap.set(row.name, newAgg({ server: serverName, name: row.name }));
      mergeBucket(mcpToolMap.get(row.name), row);
    } else if (row.kind === "skill") {
      const item = getSkill(row.name);
      mergeBucket(item, row);
      if (!item.explicitSessions.has(row.sessionKey)) item.explicitCalls += row.calls || 0;
    } else {
      if (!builtinMap.has(row.name)) builtinMap.set(row.name, newAgg({ name: row.name }));
      mergeBucket(builtinMap.get(row.name), row);
    }
  }

  const toolsByServer = new Map();
  for (const raw of mcpToolMap.values()) {
    const item = finalizeAgg(raw);
    const list = toolsByServer.get(item.server) ?? [];
    list.push(item);
    toolsByServer.set(item.server, list);
  }

  const mcpServers = [...mcpServerMap.values()].map((raw) => {
    const item = finalizeAgg(raw);
    const tools = (toolsByServer.get(item.server) ?? [])
      .sort((a, b) => b.totalBytes - a.totalBytes || b.calls - a.calls);
    return { ...item, tools };
  }).sort((a, b) => b.totalBytes - a.totalBytes || b.calls - a.calls);

  const skills = [...skillMap.values()].map((raw) => {
    const base = finalizeAgg(raw);
    const explicitCalls = raw.explicitCalls;
    const inferredCalls = raw.inferredCalls;
    return {
      ...base,
      explicitCalls,
      inferredCalls,
      totalCalls: explicitCalls + inferredCalls,
      assocTokens: base.assocRequests ? base.assocTokens : null,
      assocRequests: base.assocRequests || null,
      sources: [...new Set([...raw.sources, ...base.agents])].sort(),
    };
  }).sort((a, b) => (b.assocTokens ?? -1) - (a.assocTokens ?? -1) || b.totalCalls - a.totalCalls);

  const builtins = [...builtinMap.values()].map(finalizeAgg)
    .sort((a, b) => b.totalBytes - a.totalBytes || b.calls - a.calls);

  const mcpTools = [...mcpToolMap.values()].map(finalizeAgg)
    .sort((a, b) => b.totalBytes - a.totalBytes || b.calls - a.calls);

  return { mcpServers, mcpTools, skills, builtins };
}

function makeRec({ actionKey, ruleId, priority, impactScore, projectKey = null, projectName = null,
  agent = null, targetName = null, targetKind = null, sessionKeys = [], titleZh, titleEn, obsZh, obsEn, actZh, actEn }) {
  return {
    actionKey,
    ruleId,
    group: ruleGroup[ruleId] ?? "context",
    priority,
    impactScore,
    projectKey,
    projectName,
    agent,
    targetName,
    targetKind,
    sessionKeys: [...new Set(sessionKeys)],
    title: { zh: titleZh, en: titleEn },
    observation: { zh: obsZh, en: obsEn },
    action: { zh: actZh, en: actEn },
  };
}

function safeActionKey(ruleId, target) {
  const clean = String(target || "global").replace(/[^\w.:/-]/g, "_").slice(0, 100);
  return `${ruleId}:${clean}`;
}

function isTrivialWorkflow(sig) {
  if (!sig || !sig.includes("|")) return true;
  const label = sig.split("|").slice(1).join("|");
  const parts = label.split(">").filter(Boolean);
  if (parts.length < 3) return true;
  const hasMcp = parts.some((p) => p.startsWith("mcp:"));
  if (hasMcp) return false;
  if (parts.length >= 4) return false;
  return true;
}

function taskScope(session, toolSession, meta) {
  return {
    deviceId: session?.deviceId ?? toolSession?.deviceId ?? meta?.deviceId ?? null,
    projectKey: meta?.project ?? null,
    agent: session?.agentId ?? session?.agent ?? toolSession?.source ?? meta?.source ?? null,
    category: Number.isInteger(meta?.category) && meta.category >= 0 && meta.category < MISSING ? meta.category : null,
  };
}

function scopeKey(scope) {
  if (!scope.deviceId || !scope.projectKey || !scope.agent || scope.category == null) return null;
  return JSON.stringify([scope.deviceId, scope.projectKey, scope.agent, scope.category]);
}

function mostCommonScope(scopes) {
  const groups = new Map();
  for (const scope of scopes) {
    const key = scopeKey(scope);
    if (!key) continue;
    const group = groups.get(key) ?? { scope, count: 0 };
    group.count++;
    groups.set(key, group);
  }
  return [...groups.entries()].sort(([aKey, a], [bKey, b]) =>
    b.count - a.count || aKey.localeCompare(bKey))[0]?.[1].scope ?? null;
}

function shortToolName(fullName, server) {
  const prefix = `${server}/`;
  return fullName.startsWith(prefix) ? fullName.slice(prefix.length) : fullName;
}

function buildRecommendations({ toolSessions, callRows, rankings, ledgerSessions, taskMeta, actions, skillEvents = [], now = Date.now() }) {
  const candidates = [];
  const ledgerByKey = new Map(ledgerSessions.map((s) => [s.id, s]));
  const toolByKey = new Map(toolSessions.map((s) => [s.key, s]));
  const callByKey = new Map(callRows.map((row) => [row.sessionKey, row]));
  const recentCutoff = now - 7 * dayMs;
  const sessionLastAt = new Map();
  for (const s of toolSessions) {
    if (Number.isFinite(s.lastAt) && s.lastAt > 0) sessionLastAt.set(s.key, s.lastAt);
  }
  for (const s of ledgerSessions) {
    if (Number.isFinite(s.lastActive) && s.lastActive > 0) {
      const prev = sessionLastAt.get(s.id) ?? 0;
      if (s.lastActive > prev) sessionLastAt.set(s.id, s.lastActive);
    }
  }
  const hasRecentActivity = [...sessionLastAt.values()].some((t) => t >= recentCutoff);
  const isStale = (keys) => {
    if (!hasRecentActivity || !keys.length) return false;
    let known = 0;
    for (const key of keys) {
      const t = sessionLastAt.get(key);
      if (t != null) {
        known++;
        if (t >= recentCutoff) return false;
      }
    }
    return known > 0;
  };
  const toolEvidence = new Map();
  const edits = new Set();
  for (const row of callRows) {
    if (row.kind === "skill") continue;
    const kind = row.kind === "mcp" ? "mcp" : "builtin";
    const key = `${kind}\0${row.name}`;
    if (!toolEvidence.has(key)) toolEvidence.set(key, []);
    toolEvidence.get(key).push(row);
    if (hasEdit(row)) edits.add(row.sessionKey);
  }
  const evidenceFor = (tool, matches) =>
    (toolEvidence.get(`${tool.server ? "mcp" : "builtin"}\0${tool.name}`) ?? [])
      .filter(matches).map((row) => row.sessionKey);

  // --- 1: Large or concentrated MCP output (grouped by MCP server) ---
  const largeByServer = new Map();
  for (const tool of rankings.mcpTools) {
    if (tool.totalBytes < 32_768 || tool.calls < 3) continue;
    if (tool.p90Bytes < 8_192 && tool.top5Share < 0.55) continue;
    const server = tool.server || String(tool.name).split("/")[0];
    const list = largeByServer.get(server) ?? [];
    list.push(tool);
    largeByServer.set(server, list);
  }
  for (const [server, tools] of largeByServer) {
    tools.sort((a, b) => b.totalBytes - a.totalBytes);
    const sessionKeys = [...new Set(tools.flatMap((t) => evidenceFor(t, (row) => row.resultBytes > 0)))];
    if (isStale(sessionKeys)) continue;
    if (tools.length === 1) {
      const tool = tools[0];
      const isConcentrated = tool.top5Share >= 0.55 && tool.calls >= 6;
      candidates.push(makeRec({
        actionKey: safeActionKey("large-tool-output", tool.name),
        ruleId: "large-tool-output",
        priority: "P0",
        impactScore: tool.totalBytes,
        targetName: tool.name,
        targetKind: "mcp",
        sessionKeys,
        titleZh: isConcentrated ? `${tool.name} 的返回集中在少数调用` : `${tool.name} 单次返回偏大`,
        titleEn: isConcentrated ? `${tool.name} output concentrates in a few calls` : `${tool.name} returns large outputs`,
        obsZh: `共调用 ${tool.calls} 次（${tool.sessions} 个会话），累计返回 ${formatBytesShort(tool.totalBytes)}，P90 为 ${formatBytesShort(tool.p90Bytes)}，最大 5 次占 ${formatPct(tool.top5Share)}。`,
        obsEn: `${tool.calls} calls across ${tool.sessions} sessions returned ${formatBytesShort(tool.totalBytes)} (P90 ${formatBytesShort(tool.p90Bytes)}, top 5 share ${formatPct(tool.top5Share)}).`,
        actZh: `限制该 MCP 工具的输出字段、行数或开启摘要模式，完整结果改为按需拉取。`,
        actEn: `Limit returned fields or lines in this MCP tool, and fetch full payloads only on demand.`,
      }));
    } else {
      const totalBytes = tools.reduce((sum, t) => sum + t.totalBytes, 0);
      const totalCalls = tools.reduce((sum, t) => sum + t.calls, 0);
      const maxP90 = Math.max(...tools.map((t) => t.p90Bytes));
      const names = tools.slice(0, 3).map((t) => shortToolName(t.name, server)).join("、");
      const namesEn = tools.slice(0, 3).map((t) => shortToolName(t.name, server)).join(", ");
      const more = tools.length > 3 ? ` 等 ${tools.length} 个工具` : "";
      const moreEn = tools.length > 3 ? ` (+${tools.length - 3} more)` : "";
      candidates.push(makeRec({
        actionKey: safeActionKey("large-tool-output", server),
        ruleId: "large-tool-output",
        priority: "P0",
        impactScore: totalBytes,
        targetName: server,
        targetKind: "server",
        sessionKeys,
        titleZh: `MCP 服务 ${server} 返回体积偏大`,
        titleEn: `MCP server ${server} returns large outputs`,
        obsZh: `涉及 ${names}${more}，共 ${totalCalls} 次调用，累计返回 ${formatBytesShort(totalBytes)}，最高 P90 为 ${formatBytesShort(maxP90)}。`,
        obsEn: `${namesEn}${moreEn} totaled ${formatBytesShort(totalBytes)} across ${totalCalls} calls (peak P90 ${formatBytesShort(maxP90)}).`,
        actZh: `在对应 Skill 或调用参数中收紧返回字段与行数，避免每次把完整页面或长正文塞进上下文。`,
        actEn: `Tighten fields or line limits in your Skill/MCP calls so full payloads are fetched only when needed.`,
      }));
    }
  }

  // --- 2: Duplicate identical reads within the same session (MCP + extreme built-in) ---
  for (const tool of [...rankings.mcpTools, ...rankings.builtins]) {
    const isMcp = Boolean(tool.server);
    if (isMcp ? (tool.dupReads < 3 || tool.dupBytes < 16_384) : (tool.dupReads < 6 || tool.dupBytes < 65_536)) continue;
    const sessionKeys = evidenceFor(tool, (row) => row.dupReads > 0);
    if (isStale(sessionKeys)) continue;
    candidates.push(makeRec({
      actionKey: safeActionKey("duplicate-reads", tool.name),
      ruleId: "duplicate-reads",
      priority: "P0",
      impactScore: tool.dupBytes * 1.2,
      targetName: tool.name,
      targetKind: isMcp ? "mcp" : "builtin",
      sessionKeys,
      titleZh: `${tool.name} 存在同会话重复读取`,
      titleEn: `Duplicate reads in ${tool.name}`,
      obsZh: `同一会话内检测到 ${tool.dupReads} 次完全相同的返回（≥1 KB），合计重复 ${formatBytesShort(tool.dupBytes)}。`,
      obsEn: `Detected ${tool.dupReads} identical repeated returns (≥1 KB) in the same session (${formatBytesShort(tool.dupBytes)} total).`,
      actZh: `读取后保留关键摘要或行号，确认内容未变更时直接复用，减少重复全文拉取。`,
      actEn: `Keep key excerpts or line references in scope and skip re-reading unchanged content.`,
    }));
  }

  // --- 3: Repeated MCP failure retries (excludes built-in dev-loop tools, grouped by server) ---
  const retryByServer = new Map();
  for (const tool of rankings.mcpTools) {
    if (tool.errors < 5 || tool.retryCalls < 4) continue;
    const retryRate = tool.calls > 0 ? tool.retryCalls / tool.calls : 0;
    if (retryRate < 0.15) continue;
    const server = tool.server || String(tool.name).split("/")[0];
    const list = retryByServer.get(server) ?? [];
    list.push({ ...tool, retryRate });
    retryByServer.set(server, list);
  }
  for (const [server, tools] of retryByServer) {
    tools.sort((a, b) => b.retryCalls - a.retryCalls);
    const sessionKeys = [...new Set(tools.flatMap((t) => evidenceFor(t, (row) => row.retryCalls > 0)))];
    if (isStale(sessionKeys)) continue;
    const totalErrors = tools.reduce((sum, t) => sum + t.errors, 0);
    const totalRetries = tools.reduce((sum, t) => sum + t.retryCalls, 0);
    const totalCalls = tools.reduce((sum, t) => sum + t.calls, 0);
    const rate = totalCalls > 0 ? totalRetries / totalCalls : 0;
    const target = tools.length === 1 ? tools[0].name : server;
    const names = tools.slice(0, 3).map((t) => shortToolName(t.name, server)).join("、");
    const namesEn = tools.slice(0, 3).map((t) => shortToolName(t.name, server)).join(", ");
    candidates.push(makeRec({
      actionKey: safeActionKey("failure-retries", target),
      ruleId: "failure-retries",
      priority: "P0",
      impactScore: totalRetries * 50_000,
      targetName: target,
      targetKind: tools.length === 1 ? "mcp" : "server",
      sessionKeys,
      titleZh: tools.length === 1 ? `${target} 失败后反复重试` : `MCP 服务 ${server} 失败重试偏多`,
      titleEn: tools.length === 1 ? `Repeated retries after ${target} errors` : `Frequent retries in MCP server ${server}`,
      obsZh: tools.length === 1
        ? `共失败 ${totalErrors} 次，触发 ${totalRetries} 次连续重试（占比 ${formatPct(rate)}）。`
        : `涉及 ${names}，共失败 ${totalErrors} 次，触发 ${totalRetries} 次连续重试（占比 ${formatPct(rate)}）。`,
      obsEn: tools.length === 1
        ? `${totalErrors} errors triggered ${totalRetries} retries (${formatPct(rate)} of calls).`
        : `${namesEn} had ${totalErrors} errors and ${totalRetries} retries (${formatPct(rate)} of calls).`,
      actZh: `检查该 MCP 服务的认证状态、参数约束或超时配置，避免调用方在同一报错上反复盲试。`,
      actEn: `Check auth, argument schema, or timeouts on this MCP server to stop blind retry loops.`,
    }));
  }

  // --- 4: Short-interval cache rebuild anomalies (excludes >5m idle TTL expiry) ---
  const rebuildSessions = toolSessions.filter((s) => s.cacheRebuilds > 0);
  if (rebuildSessions.length > 0) {
    const totalRebuilds = rebuildSessions.reduce((sum, s) => sum + s.cacheRebuilds, 0);
    const totalTokens = rebuildSessions.reduce((sum, s) => sum + s.cacheRebuildTokens, 0);
    const switches = rebuildSessions.reduce((sum, s) => sum + s.modelSwitches, 0);
    const keys = rebuildSessions.map((s) => s.key);
    if ((totalRebuilds >= 3 || totalTokens >= 100_000) && !isStale(keys)) {
      candidates.push(makeRec({
        actionKey: "cache-rebuild:global",
        ruleId: "cache-rebuild",
        priority: "P0",
        impactScore: totalTokens,
        sessionKeys: keys,
        titleZh: `短间隔内发生 ${totalRebuilds} 次缓存重建`,
        titleEn: `${totalRebuilds} mid-session cache rebuilds`,
        obsZh: `涉及 ${rebuildSessions.length} 个会话，5 分钟内缓存读取骤降并重建约 ${totalTokens.toLocaleString()} Token${switches ? `（期间切模型 ${switches} 次）` : ""}。`,
        obsEn: `Across ${rebuildSessions.length} sessions, cache reads dropped within 5 min and rebuilt ~${totalTokens.toLocaleString()} tokens${switches ? ` (${switches} model switches)` : ""}.`,
        actZh: `尽量不在长会话中途切模型或改动全局规则文件，减少提示词前缀失效。`,
        actEn: `Avoid switching models or editing global rules mid-session to preserve prompt cache prefixes.`,
      }));
    }
  }

  // --- 5: Repeated distinctive workflow -> extract into Skill ---
  const skillSessions = new Set([
    ...callRows.filter((r) => r.kind === "skill").map((r) => r.sessionKey),
    ...skillEvents.filter((event) => event.count > 0).map((event) => event.sessionKey),
  ]);
  const wfGroups = new Map();
  for (const s of toolSessions) {
    if (!s.workflowSig || isTrivialWorkflow(s.workflowSig)) continue;
    if (skillSessions.has(s.key)) continue;
    const meta = taskMeta.get(s.key);
    const projectKey = meta?.project ?? "unassigned";
    const category = meta?.category ?? -1;
    const [hash, label] = s.workflowSig.split("|");
    const groupKey = `${s.deviceId}\0${projectKey}\0${s.source}\0${category}\0${hash}`;
    const group = wfGroups.get(groupKey) ?? {
      projectKey: meta?.project ?? null,
      projectName: meta?.projectName ?? null,
      agent: s.source,
      hash,
      label,
      sessions: [],
    };
    group.sessions.push(s.key);
    wfGroups.set(groupKey, group);
  }
  for (const group of wfGroups.values()) {
    if (group.sessions.length < 3 || isStale(group.sessions)) continue;
    const scopeText = group.projectName ? `项目「${group.projectName}」` : "当前范围";
    const scopeEn = group.projectName ? `project "${group.projectName}"` : "this scope";
    candidates.push(makeRec({
      actionKey: safeActionKey("extract-skill", `${group.projectKey ?? "all"}:${group.hash}`),
      ruleId: "extract-skill",
      priority: "P1",
      impactScore: group.sessions.length * 40_000,
      projectKey: group.projectKey,
      projectName: group.projectName,
      agent: group.agent,
      targetName: group.label,
      targetKind: "workflow",
      sessionKeys: group.sessions,
      titleZh: `可将重复流程沉淀为 Skill`,
      titleEn: `Extract a recurring workflow into a Skill`,
      obsZh: `${scopeText}有 ${group.sessions.length} 个独立会话重复出现组合「${group.label}」，且未使用 Skill。`,
      obsEn: `${group.sessions.length} sessions in ${scopeEn} repeat "${group.label}" without using a Skill.`,
      actZh: `将固定步骤脚本化，封装成按需加载的 Skill，只把触发条件与例外说明放进 SKILL.md。`,
      actEn: `Move deterministic steps into a script and wrap triggers/exceptions in an on-demand Skill.`,
    }));
  }

  // --- 6: Heavy startup baseline (Turn-1 input >= 50k) ---
  const turn1s = toolSessions.map((s) => s.turn1Input).filter((n) => Number.isFinite(n) && n > 0);
  if (turn1s.length >= 3) {
    const medTurn1 = Math.round(median(turn1s));
    const heavyKeys = toolSessions.filter((s) => (s.turn1Input ?? 0) >= 50_000).map((s) => s.key);
    if (medTurn1 >= 50_000 && !isStale(heavyKeys)) {
      candidates.push(makeRec({
        actionKey: "trim-startup:global",
        ruleId: "trim-startup",
        priority: "P1",
        impactScore: medTurn1 * turn1s.length * 0.2,
        sessionKeys: heavyKeys,
        titleZh: `新会话首轮输入底座偏高`,
        titleEn: `High turn-1 baseline input`,
        obsZh: `${turn1s.length} 个会话首轮总输入中位数为 ${medTurn1.toLocaleString()} Token（含规则、技能列表与工具定义）。`,
        obsEn: `Median first-request input across ${turn1s.length} sessions is ${medTurn1.toLocaleString()} tokens (rules, skills, and tool definitions).`,
        actZh: `精简全局规则文件，将低频规范下沉到按需加载的 Skill 或子目录规则中。`,
        actEn: `Slim global instruction files and move niche rules into on-demand Skills or subdirectory docs.`,
      }));
    }
  }

  // --- 7: Low-use / schema-heavy MCP ---
  for (const server of rankings.mcpServers) {
    const keys = callRows.filter((row) => row.kind === "mcp" && row.server === server.server && row.schemaLoads > 0)
      .map((row) => row.sessionKey);
    if (server.calls <= 2 && server.schemaLoads > 0 && !isStale(keys)) {
      candidates.push(makeRec({
        actionKey: safeActionKey("low-use-mcp", server.server),
        ruleId: "low-use-mcp",
        priority: "P1",
        impactScore: 60_000,
        targetName: server.server,
        targetKind: "server",
        sessionKeys: keys,
        titleZh: `检查低频 MCP 服务 ${server.server}`,
        titleEn: `Review low-use MCP server ${server.server}`,
        obsZh: `当前周期仅调用 ${server.calls} 次（${server.sessions} 个会话），但加载定义 ${server.schemaLoads} 次。`,
        obsEn: `Only ${server.calls} calls and ${server.schemaLoads} schema loads across ${server.sessions} sessions.`,
        actZh: `在不需要该服务的项目中按需停用，减少首轮上下文开销。`,
        actEn: `Disable this server in projects that do not need it to cut turn-1 overhead.`,
      }));
    }
  }

  // --- 8: Consolidated long-context session hygiene ---
  const uncompacted = toolSessions.filter((s) => (s.maxInput ?? 0) >= 120_000 && s.compactDrops === 0);
  const splitSessions = toolSessions.filter((s) => s.requests >= 45 && (s.maxInput ?? 0) >= 100_000);
  const heavyNoSub = toolSessions.filter((s) => s.requests >= 20 && (s.maxInput ?? 0) >= 80_000 && s.subagentCalls === 0 && s.preEditSearchTurns >= 6);
  const longSearch = toolSessions.filter((s) => s.preEditSearchTurns >= 8 && edits.has(s.key));
  const longContextKeys = [...new Set([
    ...uncompacted.map((s) => s.key),
    ...splitSessions.map((s) => s.key),
    ...heavyNoSub.map((s) => s.key),
    ...longSearch.map((s) => s.key),
  ])];
  if (longContextKeys.length >= 3 && !isStale(longContextKeys)) {
    const partsZh = [];
    const partsEn = [];
    if (uncompacted.length >= 2) {
      partsZh.push(`${uncompacted.length} 个会话上下文超 120k 未压缩`);
      partsEn.push(`${uncompacted.length} exceeded 120k tokens without compaction`);
    }
    if (splitSessions.length >= 2) {
      partsZh.push(`${splitSessions.length} 个达 45+ 轮请求`);
      partsEn.push(`${splitSessions.length} ran 45+ requests`);
    }
    if (heavyNoSub.length >= 2) {
      partsZh.push(`${heavyNoSub.length} 个重度检索未用子 Agent`);
      partsEn.push(`${heavyNoSub.length} did heavy search without subagents`);
    } else if (longSearch.length >= 2) {
      partsZh.push(`${longSearch.length} 个编辑前检索 ≥8 轮`);
      partsEn.push(`${longSearch.length} spent 8+ search turns before editing`);
    }
    if (partsZh.length > 0) {
      candidates.push(makeRec({
        actionKey: "long-context-sessions:global",
        ruleId: "long-context-sessions",
        priority: "P1",
        impactScore: longContextKeys.length * 35_000,
        sessionKeys: longContextKeys,
        titleZh: `长会话上下文偏高`,
        titleEn: `Long high-context sessions`,
        obsZh: `共涉及 ${longContextKeys.length} 个会话：${partsZh.join("，")}。`,
        obsEn: `${longContextKeys.length} sessions affected: ${partsEn.join("; ")}.`,
        actZh: `切换目标时新开会话，阶段节点主动压缩上下文，大范围检索可交由子 Agent 或提问时附目标路径。`,
        actEn: `Start a fresh session on goal switches, compact at phase boundaries, and isolate wide searches or pass target paths.`,
      }));
    }
  }

  // --- 9: Expensive model running tiny sessions ---
  const expensiveShort = ledgerSessions.filter((s) =>
    s.requests > 0 && s.requests <= 3 && !s.costPartial && s.costUSD >= 0.15 && s.outputTokens <= 1500);
  const costSum = expensiveShort.reduce((sum, s) => sum + s.costUSD, 0);
  const shortKeys = expensiveShort.map((s) => s.id);
  if (expensiveShort.length >= 5 && costSum >= 2.0 && !isStale(shortKeys)) {
    candidates.push(makeRec({
      actionKey: "model-tiering:global",
      ruleId: "model-tiering",
      priority: "P2",
      impactScore: costSum * 100_000,
      sessionKeys: shortKeys,
      titleZh: `轻量短会话可试跑低价模型`,
      titleEn: `Trial lower-cost models for small tasks`,
      obsZh: `${expensiveShort.length} 个 ≤3 次请求的短会话累计约 $${costSum.toFixed(2)}，输出不超过 1,500 Token。`,
      obsEn: `${expensiveShort.length} short sessions (≤3 requests, ≤1,500 output tokens) totaled ~$${costSum.toFixed(2)}.`,
      actZh: `挑选边界清晰、可自动验收的小任务试跑轻量模型，对比质量与重试率后再扩大范围。`,
      actEn: `Pilot a lower-cost model on well-scoped, verifiable tasks and compare quality and retries first.`,
    }));
  }

  // Sort by priority (P0 < P1 < P2), then impact score descending.
  candidates.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority] || b.impactScore - a.impactScore);

  const active = [];
  const dismissed = [];
  const seen = new Set();
  for (const item of candidates) {
    const legacyKey = item.actionKey;
    const cohort = mostCommonScope(item.sessionKeys.filter((key) => ledgerByKey.has(key)).map((key) =>
      taskScope(ledgerByKey.get(key), toolByKey.get(key), taskMeta.get(key))));
    item.cohort = cohort;
    if (cohort) {
      Object.assign(item, cohort);
      item.projectName = item.sessionKeys.map((key) => taskMeta.get(key))
        .find((meta) => meta?.project === cohort.projectKey && meta.projectName)?.projectName ?? null;
    } else {
      const scopes = item.sessionKeys.map((key) => {
        const source = callByKey.get(key);
        return taskScope(ledgerByKey.get(key), toolByKey.get(key) ?? source, taskMeta.get(key));
      });
      for (const dimension of ["deviceId", "projectKey", "agent", "category"]) {
        const value = scopes[0]?.[dimension] ?? null;
        item[dimension] = scopes.every((scope) => scope[dimension] === value) ? value : null;
      }
    }
    item.sessionKeys = item.sessionKeys.filter((key) => ledgerByKey.has(key));
    // Marking a tool on another device or project must not overwrite its first comparison.
    const identity = [item.targetKind, item.targetName, item.deviceId, item.projectKey, item.agent, item.category];
    item.actionKey = legacyKey + ":" + createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
    if (seen.has(item.actionKey)) continue;
    seen.add(item.actionKey);
    const state = actions.get(item.actionKey) ?? actions.get(legacyKey);
    if (state?.status === "optimized") continue;
    if (state?.status === "dismissed" || (state?.status === "snoozed" && state.snoozeUntil && state.snoozeUntil > now)) {
      dismissed.push({ ...item, actionKey: state.key });
      continue;
    }
    active.push(item);
  }

  return {
    top: active.slice(0, 3),
    additional: active.slice(3),
    dismissed,
  };
}

function summarizeTaskWindow(entries, targetKind) {
  const calls = entries.flatMap((entry) => entry.calls);
  const sessions = entries.map((entry) => entry.session);
  const logs = entries.map((entry) => entry.toolSession).filter(Boolean);
  const costs = sessions.map((session) => session.costUSD).filter(Number.isFinite);
  const totalCalls = calls.reduce((sum, row) => sum + (row.calls || 0), 0);
  const ratio = (numerator, denominator) => denominator > 0 ? Number((numerator / denominator).toFixed(4)) : null;
  const callRate = (key) => calls.every((row) => Number.isFinite(row[key]))
    ? ratio(calls.reduce((sum, row) => sum + row[key], 0), totalCalls) : null;
  const sizeCounts = new Map();
  for (const row of calls) mergeSizes(sizeCounts, row.sizes);

  const inputs = sessions.map((session) => session.inputTokens).filter(Number.isFinite);
  const turn1s = logs.map((log) => log.turn1Input).filter((n) => Number.isFinite(n) && n > 0);
  const peaks = logs.map((log) => log.maxInput).filter(Number.isFinite);
  const searchTurns = logs.map((log) => log.preEditSearchTurns).filter(Number.isFinite);
  const rebuilds = logs.reduce((sum, log) => sum + (log.cacheRebuilds || 0), 0);
  const rebuildTokens = logs.reduce((sum, log) => sum + (log.cacheRebuildTokens || 0), 0);
  const inputSum = inputs.reduce((sum, n) => sum + n, 0);
  const highContexts = logs.filter((log) => log.maxInput >= 120_000 && Number.isFinite(log.compactDrops));
  const sizedSessions = logs.filter((log) => Number.isFinite(log.maxInput) && log.requests > 0);
  return {
    tasks: entries.length,
    medianRequests: entries.length ? Number(median(sessions.map((session) => session.requests)).toFixed(1)) : null,
    medianInputTokens: inputs.length ? Math.round(median(inputs)) : null,
    medianCostUSD: costs.length ? Number(median(costs).toFixed(4)) : null,
    errorRate: callRate("errors"),
    retryRate: callRate("retryCalls"),
    p90Bytes: sizeQuantile(sizeCounts, 0.9),
    dupReadRate: callRate("dupReads"),
    medianTurn1Input: turn1s.length ? Math.round(median(turn1s)) : null,
    cacheRebuilds: logs.length ? rebuilds : null,
    cacheRebuildShare: logs.length ? ratio(rebuildTokens, inputSum) : null,
    schemaLoadsPerTask: targetKind === "server" && logs.length
      ? ratio(calls.reduce((sum, row) => sum + (row.schemaLoads || 0), 0), logs.length) : null,
    medianPeakInput: peaks.length ? Math.round(median(peaks)) : null,
    medianPreEditSearchTurns: searchTurns.length ? median(searchTurns) : null,
    longSessionShare: ratio(sizedSessions.filter((log) => log.requests >= 45 && log.maxInput >= 100_000).length, sizedSessions.length),
    uncompactedShare: ratio(highContexts.filter((log) => log.compactDrops === 0).length, highContexts.length),
  };
}

const primaryMetrics = {
  "large-tool-output": ["p90Bytes", "P90 返回字节", "P90 output bytes"],
  "duplicate-reads": ["dupReadRate", "重复读取率", "Duplicate read rate"],
  "failure-retries": ["retryRate", "重试率", "Retry rate"],
  "cache-rebuild": ["cacheRebuildShare", "缓存重建占比", "Cache rebuild share"],
  "extract-skill": ["medianRequests", "单任务请求中位数", "Median requests per task"],
  "trim-startup": ["medianTurn1Input", "首轮输入中位数", "Median turn-1 input"],
  "low-use-mcp": ["schemaLoadsPerTask", "单任务定义加载次数", "Schema loads per task"],
  "long-context-sessions": ["medianPeakInput", "峰值输入中位数", "Median peak input"],
  "isolate-research": ["medianPeakInput", "峰值输入中位数", "Median peak input"],
  "shorten-search": ["medianPreEditSearchTurns", "编辑前检索轮数中位数", "Median search turns before edits"],
  "split-session": ["longSessionShare", "超长会话占比", "Share of very long sessions"],
  "stage-compact": ["uncompactedShare", "未压缩高水位会话占比", "Share of high-context sessions without compaction"],
  "model-tiering": ["medianCostUSD", "单任务费用中位数", "Median cost per task"],
};

const targetRules = new Set(["large-tool-output", "duplicate-reads", "failure-retries"]);

function hasEdit(row) {
  return row.kind === "builtin" && editingTools.has(row.name) && row.assocRequests > 0;
}

function actionTarget(action) {
  if (action.ruleId === "extract-skill") return { name: action.targetName, kind: "workflow" };
  if (!targetRules.has(action.ruleId) && action.ruleId !== "low-use-mcp") return { name: null, kind: null };
  const name = action.targetName ?? action.key?.slice(action.ruleId.length + 1);
  const kind = action.targetKind ?? (action.ruleId === "low-use-mcp" ? "server" : null);
  return { name: name || null, kind };
}

function matchesTarget(row, target) {
  if (!target.name || target.kind === "workflow") return true;
  if (target.kind === "server") return row.kind === "mcp" && row.server === target.name;
  if (target.kind === "builtin" && (row.kind === "mcp" || row.kind === "skill")) return false;
  if (target.kind === "mcp" && row.kind !== "mcp") return false;
  return row.name === target.name;
}

function hasRuleSample(entry, action, after) {
  const { session, toolSession: log, calls, allCalls } = entry;
  if (!(session.requests > 0)) return false;
  if (action.ruleId === "model-tiering") {
    return Number.isFinite(session.costUSD) && !session.costPartial &&
      (after || session.requests <= 3 && session.outputTokens <= 1500);
  }
  if (!log) return false;

  switch (action.ruleId) {
    case "large-tool-output": {
      const sizeCounts = new Map();
      for (const row of calls) mergeSizes(sizeCounts, row.sizes);
      return calls.some((row) => row.calls > 0) && sizeCounts.size > 0;
    }
    case "duplicate-reads":
    case "failure-retries": {
      const field = action.ruleId === "duplicate-reads" ? "dupReads" : "retryCalls";
      return calls.some((row) => row.calls > 0) && calls.every((row) => Number.isFinite(row[field]));
    }
    case "cache-rebuild":
      return log.requests >= 2 && Number.isFinite(log.cacheRebuildTokens) && session.inputTokens > 0;
    case "extract-skill":
      return after || (action.targetName
        ? log.workflowSig?.split("|").slice(1).join("|") === action.targetName
        : log.workflowSig?.split("|")[0] === action.key?.split(":").at(-1));
    case "trim-startup":
      return log.turn1Input > 0;
    case "low-use-mcp": {
      const hasLoad = calls.some((row) => row.schemaLoads > 0);
      const hasSchemaSearch = allCalls.some((row) => row.kind === "builtin" && schemaSearchTools.has(row.name) && row.calls > 0);
      return log.requests > 0 && (hasLoad || !hasSchemaSearch);
    }
    case "isolate-research":
    case "split-session":
      return Number.isFinite(log.maxInput) && log.requests > 0;
    case "shorten-search":
      return Number.isFinite(log.preEditSearchTurns) &&
        calls.some(hasEdit);
    case "stage-compact":
      return log.requests >= 2 && log.maxInput >= 120_000 && Number.isFinite(log.compactDrops);
    default:
      return false;
  }
}

function evaluateImpacts({ actions, ledgerSessions, toolSessionMap, callRows, taskMeta }) {
  const callsByKey = new Map();
  for (const row of callRows) {
    if (!callsByKey.has(row.sessionKey)) callsByKey.set(row.sessionKey, []);
    callsByKey.get(row.sessionKey).push(row);
  }

  const impacts = [];
  for (const action of actions.values()) {
    if (action.status !== "optimized") continue;
    const cutoff = action.markedAt;
    const target = actionTarget(action);
    const baseline = [];
    const followup = [];

    for (const session of ledgerSessions) {
      const toolSession = toolSessionMap.get(session.id);
      const meta = taskMeta.get(session.id);
      const scope = taskScope(session, toolSession, meta);
      if (action.deviceId && action.deviceId !== scope.deviceId ||
          action.projectKey && action.projectKey !== scope.projectKey ||
          action.agent && action.agent !== scope.agent ||
          action.category != null && action.category !== scope.category) continue;

      const firstAt = toolSession?.firstAt || meta?.firstAt || session.firstActive || session.lastActive || 0;
      const lastAt = Math.max(toolSession?.lastAt || 0, session.lastActive || 0);
      const before = lastAt < cutoff && lastAt >= cutoff - 30 * dayMs;
      const after = firstAt >= cutoff && lastAt < cutoff + 30 * dayMs;
      if (!before && !after) continue;

      const allCalls = callsByKey.get(session.id) ?? [];
      const calls = allCalls.filter((row) => matchesTarget(row, target));
      const entry = { session, toolSession, calls, allCalls, scope };
      if (hasRuleSample(entry, action, after)) (before ? baseline : followup).push(entry);
    }

    const cohort = action.cohort ?? (action.scopeTracked ? null : mostCommonScope(baseline.map((entry) => entry.scope)));
    const cohortKey = cohort && scopeKey(cohort);
    const select = (entries) => cohortKey ? entries.filter((entry) => scopeKey(entry.scope) === cohortKey) : [];
    const before = summarizeTaskWindow(select(baseline), target.kind);
    const after = summarizeTaskWindow(select(followup), target.kind);
    const [key, zh, en] = Object.hasOwn(primaryMetrics, action.ruleId) ? primaryMetrics[action.ruleId]
      : [null, "无可比较指标", "No comparable metric"];
    const mechanism = { key, label: { zh, en }, before: before[key] ?? null, after: after[key] ?? null };

    let verdict = "collecting";
    if (before.tasks >= 1 && after.tasks >= 2 && mechanism.before != null && mechanism.after != null) {
      const retryWorse = before.retryRate != null && after.retryRate != null && after.retryRate > before.retryRate + 0.02;
      const requestsWorse = before.medianRequests > 0 && after.medianRequests > before.medianRequests * 1.1;
      const primaryImproved = mechanism.before > 0 && mechanism.after <= mechanism.before * 0.95;
      if (retryWorse || requestsWorse) verdict = "mixed";
      else if (primaryImproved) verdict = "improved";
      else verdict = "unchanged";
    }

    impacts.push({
      actionKey: action.key,
      ruleId: action.ruleId,
      targetName: action.targetName,
      targetKind: target.kind,
      projectKey: action.projectKey ?? cohort?.projectKey ?? null,
      agent: action.agent ?? cohort?.agent ?? null,
      deviceId: action.deviceId ?? cohort?.deviceId ?? null,
      category: action.category ?? cohort?.category ?? null,
      cohort,
      markedAt: cutoff,
      verdict,
      mechanism,
      before,
      after,
    });
  }
  return impacts.sort((a, b) => b.markedAt - a.markedAt);
}

module.exports = {
  buildRecommendations,
  buildRankings,
  evaluateImpacts,
  median,
  percentile,
};
