#!/usr/bin/env node
"use strict";
// zcode-usage.js — ZCode 用量数据源。
// 只读打开 ~/.zcode/cli/db/db.sqlite（WAL 库，busy_timeout 5s，绝不写），
// 把 model_usage 聚合成 daily / monthly / session / models 四种视图。
//
// ZCode 原始 input 包含缓存读写，output 包含 reasoning；报表按互斥项汇总和计价。
// 时间戳为毫秒 epoch，按天分组转本地时区。
// schema 是 ZCode 内部库、无稳定性承诺：缺表/缺列、node 缺 node:sqlite 时降级报错，
// 由调用方（report.js / update-price）决定跳过该源。
//
// CLI：
//   node zcode-usage.js [daily|monthly|session|models] [--json] [--since YYYYMMDD] [--db PATH]
const path = require("node:path");
const { defaultDb, openReadOnly, usageQuery } = require("../providers/zcode.js");
const { loadPricingCache, lookupPrice, computeCost } = require("./pricing.js");
const { requireSourceTable } = require("./sqlite-rows.js");

const VERSION = "1.0.0";

function sinceToMs(since) {
  if (!since) return 0;
  const s = String(since).replace(/-/g, "");
  const y = +s.slice(0, 4), m = +s.slice(4, 6), d = +s.slice(6, 8);
  if (!y || !m || !d) return 0;
  return new Date(y, m - 1, d).getTime();
}

const TOKEN_SUMS = `
  COUNT(*) AS requests,
  SUM(input_tokens - cache_read_input_tokens - cache_creation_input_tokens) AS input,
  SUM(output_tokens) AS output,
  SUM(reasoning_tokens) AS reasoning,
  SUM(cache_creation_input_tokens) AS cache_creation,
  SUM(cache_read_input_tokens) AS cache_read`;

// SQL 聚合行 → 计价/累加用的 token 形态（字段名与 computeCost 入参对齐）
const normTok = (r) => ({
  input: r.input ?? 0,
  output: r.output ?? 0,
  cacheRead: r.cache_read ?? 0,
  cacheCreation: r.cache_creation ?? 0,
});

// 走 model_usage_started_model_idx(started_at, ...) 的范围扫描；上限取巨值避免 NULL 语义问题
function aggRows(dbPath, sinceMs, granularity) {
  const fmt = granularity === "monthly" ? "%Y-%m"
    : granularity === "hourly" ? "%Y-%m-%d %H:00"
    : "%Y-%m-%d";
  const db = openReadOnly(dbPath);
  try {
    const sql = `
    SELECT strftime('${fmt}', started_at/1000, 'unixepoch', 'localtime') AS period,
           model_id AS model,
           ${TOKEN_SUMS}
    FROM (${usageQuery(db, { legacy: true })})
    WHERE started_at >= ? AND started_at < ?
    GROUP BY period, model
    ORDER BY period, model`;
    return db.prepare(sql).all(sinceMs, Number.MAX_SAFE_INTEGER);
  } finally {
    db.close();
  }
}

// 统一产出：{ source, days:[{date, requests, inputTokens, ..., costUSD, models:{...}}], unpricedModels }
function collect({ since, dbPath, granularity = "daily" } = {}) {
  const cache = loadPricingCache();
  const days = new Map();
  const unpriced = new Set();
  for (const r of aggRows(dbPath || defaultDb(), sinceToMs(since), granularity)) {
    const entry = lookupPrice(cache, r.model);
    if (!entry) unpriced.add(r.model);
    const t = normTok(r);
    const cost = computeCost(entry, t);
    const total = t.input + t.output + t.cacheCreation + t.cacheRead;
    let day = days.get(r.period);
    if (!day) {
      day = {
        date: r.period,
        requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0,
        cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUSD: 0,
        models: {},
      };
      days.set(r.period, day);
    }
    day.requests += r.requests;
    day.inputTokens += t.input;
    day.outputTokens += t.output;
    day.reasoningTokens += r.reasoning ?? 0;
    day.cacheCreationTokens += t.cacheCreation;
    day.cacheReadTokens += t.cacheRead;
    day.totalTokens += total;
    day.costUSD += cost;
    day.models[r.model] = {
      requests: r.requests, inputTokens: t.input, outputTokens: t.output,
      reasoningTokens: r.reasoning ?? 0, cacheCreationTokens: t.cacheCreation,
      cacheReadTokens: t.cacheRead, totalTokens: total,
      costUSD: cost,
    };
  }
  return { source: "zcode", days: [...days.values()], unpricedModels: [...unpriced] };
}

// 会话粒度。subagent 会话（session.parent_id 指向父会话）默认并入父会话统计，
// expand=true 时按每个会话单独一行（保留 agent 会话明细）。
function collectSessions({ since, dbPath, expand = false } = {}) {
  const cache = loadPricingCache();
  const db = openReadOnly(dbPath || defaultDb());
  const sessions = new Map();
  try {
    requireSourceTable(db, "session");
    const sql = `
    SELECT strftime('%Y-%m-%d', MIN(m.started_at)/1000, 'unixepoch', 'localtime') AS day,
           COALESCE(p.id, s.id) AS session,
           CASE WHEN p.id IS NULL THEN s.title ELSE p.title END AS title,
           CASE WHEN p.id IS NULL THEN s.directory ELSE p.directory END AS directory,
           m.model_id AS model,
           ${TOKEN_SUMS}
    FROM (${usageQuery(db, { legacy: true })}) m
    JOIN session s ON s.id = m.session_id
    LEFT JOIN session p ON p.id = s.parent_id AND ? = 0
    WHERE m.started_at >= ? AND m.started_at < ?
    GROUP BY COALESCE(p.id, s.id), m.model_id
    ORDER BY day`;
    for (const r of db.prepare(sql).all(Number(expand), sinceToMs(since), Number.MAX_SAFE_INTEGER)) {
      let s = sessions.get(r.session);
      if (!s) {
        s = {
          date: r.day, session: r.session,
          title: r.title || "(无标题)", directory: r.directory ? path.basename(r.directory) : "-",
          requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0,
          cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUSD: 0, models: {},
        };
        sessions.set(r.session, s);
      }
      const entry = lookupPrice(cache, r.model);
      const t = normTok(r);
      const cost = computeCost(entry, t);
      s.requests += r.requests;
      s.inputTokens += t.input;
      s.outputTokens += t.output;
      s.reasoningTokens += r.reasoning ?? 0;
      s.cacheCreationTokens += t.cacheCreation;
      s.cacheReadTokens += t.cacheRead;
      s.totalTokens += t.input + t.output + t.cacheCreation + t.cacheRead;
      s.costUSD += cost;
      s.models[r.model] = true;
    }
  } finally {
    db.close();
  }
  return [...sessions.values()].map((s) => ({ ...s, models: Object.keys(s.models) }));
}

function listModels(dbPath) {
  const db = openReadOnly(dbPath || defaultDb());
  try {
    requireSourceTable(db, "model_usage");
    return db.prepare("SELECT DISTINCT model_id FROM model_usage ORDER BY 1").all().map((r) => r.model_id);
  } finally {
    db.close();
  }
}

function parseArgs(argv) {
  const opts = { cmd: "daily", json: false, since: "", db: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--since") opts.since = argv[++i] ?? "";
    else if (a.startsWith("--since=")) opts.since = a.slice(8);
    else if (a === "--db") opts.db = argv[++i] ?? "";
    else if (a === "--version" || a === "-v") { console.log(VERSION); process.exit(0); }
    else if (a === "daily" || a === "monthly" || a === "session" || a === "models") opts.cmd = a;
    else {
      process.stderr.write(`未知参数: ${a}\n用法: node zcode-usage.js [daily|monthly|session|models] [--json] [--since YYYYMMDD] [--db PATH]\n`);
      process.exit(2);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  try {
    if (opts.cmd === "models") {
      console.log(JSON.stringify(listModels(opts.db)));
      return;
    }
    if (opts.cmd === "session") {
      // 表格渲染统一在 report.js（node report.js zsession）；这里只出数据
      console.log(JSON.stringify(collectSessions({ since: opts.since, dbPath: opts.db }), null, 2));
      return;
    }
    const data = collect({ since: opts.since, dbPath: opts.db, granularity: opts.cmd });
    if (data.unpricedModels.length) {
      process.stderr.write(`[zcode] 定价待补（按 $0 计，用 abacat ui 刷新模型价格）: ${data.unpricedModels.join(", ")}\n`);
    }
    if (!opts.json && process.stdout.isTTY) {
      process.stderr.write("[zcode] 表格视图请用: abacat zcode（经 report.js 渲染）\n");
    }
    console.log(JSON.stringify(data, null, 2));
  } catch (e) {
    process.stderr.write(`[zcode] ${e.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { collect, collectSessions, defaultDb, openReadOnly };
