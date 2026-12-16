"use strict";

const os = require("node:os");
const path = require("node:path");
const { anthropicFields, dateMs, string } = require("./json-format.js");
const { jsonlProvider } = require("./provider.js");

function roots() {
  return process.env.AIUSAGE_QODER_DIR
    ? [process.env.AIUSAGE_QODER_DIR]
    : module.exports.paths.map((dir) => path.join(os.homedir(), dir.slice(2)));
}

// Token Plan / 自定义模型的模型 ID 是 UUID；订阅模型是 qmodel_latest 等别名。
const QODER_TOKEN_PLAN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const qoderPlan = (model) => (QODER_TOKEN_PLAN.test(model) ? "token-plan" : "subscription");

// 自定义模型 UUID → 显示名（段日志按时间配对，见 qoder-names.js）。按 qoder 目录缓存。
let _qoderNames = { key: null, resolver: null };
function qoderNameResolver() {
  const dirs = roots();
  const key = dirs.join("|");
  if (_qoderNames.key !== key)
    _qoderNames = { key, resolver: require("../lib/qoder-names.js").nameResolver(dirs) };
  return _qoderNames.resolver;
}

// ≥1.1.86 的 assistant 事件 model 恒为 auto，真实模型在 runtime-config 事件
// （state.qoderModels 时间线）。逐消息 model 为真实名时优先，否则按时间戳归因。
function qoderModel(declared, ts, state) {
  if (declared && declared !== "auto" && declared !== "<synthetic>") return declared;
  const tl = state.qoderModels;
  if (!tl?.length) return declared;
  let best = null;
  for (const r of tl) if (r.ts <= ts && (!best || r.ts >= best.ts)) best = r;
  return (best ?? tl[0]).model;
}

function qoder(d, state) {
  if (d.type === "runtime-config") {
    const ts = dateMs(d.timestamp);
    const model = string(d.model);
    if (model && Number.isFinite(ts)) (state.qoderModels ??= []).push({ ts, model });
    return;
  }
  if (d.type !== "assistant" || !d.message) return;
  const m = d.message;
  const rid = string(d.requestTokenAnchor?.requestId) || null;
  if (!m.usage) {
    // qoderclicn ≥1.1.86 删除了本地 usage/credits（消耗只在云端），assistant 事件
    // 只剩请求锚点。降级计请求数：锚点事件先挂起（同 rid 只留第一个），文件读完
    // 由 finalizeQoder 落地——旧格式 thinking 事件同 rid 无 usage、结尾事件带
    // usage，当场放行会把旧天数请求数翻倍。
    if (rid) (state.qoderPending ??= new Map()).set(rid, { d, position: state.linePosition });
    return;
  }
  const u = m.usage;
  if (rid) (state.qoderUsageRids ??= new Set()).add(rid);
  const time = dateMs(d.timestamp);
  const rawModel = qoderModel(string(m.model), time, state);
  const model = qoderNameResolver()(rawModel, time);
  return {
    time,
    session: string(d.sessionId) || state.fileSession,
    model,
    eventId: string(u.request_id) || string(m.id) || string(d.uuid),
    kind: "request",
    usage: {
      ...anthropicFields(u),
      inputIncludesCache: false,
      provider: state.qoderProvider,
      credits: u.credits,
      billable: u.billable,
      originalCredits: u.original_credits,
      plan: qoderPlan(rawModel),
      messageId: string(m.id),
      requestId: string(u.request_id),
      rowUuid: string(d.uuid),
      sidechain: d.isSidechain,
    },
  };
}

// 文件末尾落地降级请求行：锚点 rid 从未在本文件出现 usage 才计一次
// （token/credits 全 0，usage.degraded=true 标记口径）。
function finalizeQoder(state) {
  if (!state.qoderPending) return [];
  const rows = [];
  for (const { d, position } of state.qoderPending.values()) {
    const rid = string(d.requestTokenAnchor?.requestId);
    if (state.qoderUsageRids?.has(rid)) continue;
    const time = dateMs(d.timestamp);
    const rawModel = qoderModel(string(d.message?.model), time, state) || "unknown";
    const model = qoderNameResolver()(rawModel, time);
    rows.push({
      position,
      time,
      session: string(d.sessionId) || state.fileSession,
      model,
      eventId: rid || string(d.uuid),
      kind: "request",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        inputIncludesCache: false,
        provider: state.qoderProvider,
        credits: 0,
        degraded: true,
        plan: qoderPlan(rawModel),
        messageId: string(d.message?.id),
        requestId: rid,
        rowUuid: string(d.uuid),
        sidechain: d.isSidechain,
      },
    });
  }
  return rows;
}

module.exports = jsonlProvider({
  id: "qoder",
  label: "Qoder",
  paths: ["~/.qoder/projects", "~/.qoder-cn/projects"],
  versions: ["Qoder CLI JSONL", "Qoder CLI 1.1.86+ request anchors"],
  billing: ["Subscription credits when available", "Token Plan request counts"],
  gaps: ["Recent Qoder logs omit local token and credit amounts"],
  capabilities: { catalogPrices: false },
  roots,
  parse: qoder,
  finalize: finalizeQoder,
  price: () => null,
});
