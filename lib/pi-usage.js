#!/usr/bin/env node
"use strict";
// pi-usage.js — pi coding agent（@earendil-works/pi-coding-agent）用量数据源。
// 扫描 ~/.pi/agent/sessions/**.jsonl（标准会话）与 ~/.multica/pi-sessions/*.jsonl
// （multica 拉起的 pi 会话，同一格式），提取 assistant 消息的 message.usage。
//
// 实测形态（session version 3）：
// {"type":"session","version":3,"id":"...","timestamp":"2026-...Z","cwd":"/path"}
// {"type":"message","timestamp":"2026-...Z","message":{"role":"assistant",
//  "model":"k3.1-pro","usage":{"input":560,"output":61,"cacheRead":768,"cacheWrite":0,
//  "totalTokens":1389,"cost":{"total":0.0629,"totalFromProvider":false}}}}
// 口径：模型名取 message.model（逐消息，会话中途切模型也能归对）；
// totalTokens=0 且无 cost 的消息是失败调用（message.errorMessage 非空），不计请求；
// cost 优先用 pi 自算的 USD（与 claude/codex「沿用工具自身计价」约定一致），
// 缺失时回落本地定价缓存，仍缺则 $0 待补。事件时间戳为 UTC ISO，按本地时区分组。
//
// CLI：node pi-usage.js [daily|monthly|models|session] [--json] [--since YYYYMMDD] [--dir PATH]
const fs = require("node:fs");
const { isGitPath } = require("./source-paths.js");
const path = require("node:path");
const { defaultDirs, parseEvent } = require("../providers/pi.js");
const { loadPricingCache, lookupPrice, computeCost } = require("./pricing.js");
const { terminalJson, terminalText } = require("./cli-io.js");
const { splitFileLinesSync } = require("./ledger-json.js");

const VERSION = "1.0.0";

// pi 自己把会话记在 ~/.pi/agent/sessions/<cwd-slug>/；multica 以 --session 指定
// 私有目录 ~/.multica/pi-sessions/ 平铺 jsonl，写入方都是 pi 本体，格式一致。
// 递归收集 *.jsonl（标准会话在 <cwd-slug>/<file>.jsonl 两层；multica 平铺一层）
function sessionFiles(dir) {
  if (isGitPath(dir)) return [];
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (isGitPath(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function sinceToMs(since) {
  if (!since) return 0;
  const s = String(since).replace(/-/g, "");
  const y = +s.slice(0, 4), m = +s.slice(4, 6), d = +s.slice(6, 8);
  if (!y || !m || !d) return 0;
  return new Date(y, m - 1, d).getTime();
}

const pad2 = (n) => String(n).padStart(2, "0");

// 单个会话文件 → { records, sessionId, cwd }。
// records 每项：{ tsMs, model, input, output, cacheRead, cacheWrite, total, costUSD }。
// costUSD 为 null 表示 pi 没自算价，由调用方回落本地缓存。
function parseSessionFile(file) {
  const records = [];
  let sessionId = "", cwd = "";
  try {
    for (const { bytes } of splitFileLinesSync(file)) {
      if (bytes?.[0] !== 123) continue;
      let ev;
      try { ev = JSON.parse(bytes.toString("utf8")); } catch { continue; }
      if (ev.type === "session") {
        sessionId = String(ev.id ?? "");
        cwd = String(ev.cwd ?? "");
        continue;
      }
      const row = parseEvent(ev);
      if (!row) continue;
      const u = row.usage;
      const input = u.input ?? 0, output = u.output ?? 0;
      const cacheRead = u.cacheRead ?? 0, cacheWrite = u.cacheWrite ?? 0;
      const total = u.totalTokens ?? input + output + cacheRead + cacheWrite;
      const selfCost = typeof u.cost?.total === "number" ? u.cost.total : null;
      // 失败调用（errorMessage 非空且零 token 零成本）不是真实请求，不计
      if (!total && !(selfCost > 0)) continue;
      records.push({ tsMs: Number.isFinite(row.time) ? row.time : 0, model: String(row.model),
        input, output, cacheRead, cacheWrite, total, costUSD: selfCost });
    }
  } catch { return null; }
  return { records, sessionId: sessionId || path.basename(file, ".jsonl"), cwd };
}

// 单条记录的计价：pi 自算价优先；缺失时按模型名查本地缓存（LiteLLM 语义）。
// 返回 { cost, priced }：priced=false 表示缓存也无价（$0 待补）。
function priceRecord(cache, unpriced, r) {
  if (typeof r.costUSD === "number") return { cost: r.costUSD, priced: true };
  const entry = lookupPrice(cache, r.model);
  if (!entry) {
    unpriced.add(r.model);
    return { cost: 0, priced: false };
  }
  return {
    cost: computeCost(entry, {
      input: r.input, output: r.output,
      cacheRead: r.cacheRead, cacheCreation: r.cacheWrite,
    }),
    priced: true,
  };
}

const periodOf = (ms, granularity) => {
  const d = new Date(ms);
  return granularity === "monthly"
    ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`
    : granularity === "hourly"
    ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:00`
    : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

function collect({ since, dir, granularity = "daily" } = {}) {
  const cache = loadPricingCache();
  const sinceMs = sinceToMs(since);
  const roots = dir ? [dir] : defaultDirs();
  const files = roots.filter((r) => fs.existsSync(r)).flatMap((r) => sessionFiles(r));
  const days = new Map();
  const unpriced = new Set();

  for (const file of files) {
    const parsed = parseSessionFile(file);
    if (!parsed) continue;
    for (const r of parsed.records) {
      if (r.tsMs < sinceMs) continue;
      const period = periodOf(r.tsMs, granularity);
      const { cost } = priceRecord(cache, unpriced, r);
      let day = days.get(period);
      if (!day) {
        day = {
          date: period,
          requests: 0, inputTokens: 0, outputTokens: 0,
          cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUSD: 0,
          models: {},
        };
        days.set(period, day);
      }
      day.requests += 1;
      day.inputTokens += r.input;
      day.outputTokens += r.output;
      day.cacheCreationTokens += r.cacheWrite;
      day.cacheReadTokens += r.cacheRead;
      day.totalTokens += r.total;
      day.costUSD += cost;
      let m = day.models[r.model];
      if (!m) {
        m = day.models[r.model] = {
          requests: 0, inputTokens: 0, outputTokens: 0,
          cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUSD: 0,
        };
      }
      m.requests += 1;
      m.inputTokens += r.input;
      m.outputTokens += r.output;
      m.cacheCreationTokens += r.cacheWrite;
      m.cacheReadTokens += r.cacheRead;
      m.totalTokens += r.total;
      m.costUSD += cost;
    }
  }

  return {
    source: "pi",
    days: [...days.values()],
    unpricedModels: [...unpriced],
    scanned: files.length,
  };
}

function listModels(dir) {
  const set = new Set();
  const roots = dir ? [dir] : defaultDirs();
  for (const root of roots) {
    for (const f of sessionFiles(root)) {
      const parsed = parseSessionFile(f);
      if (!parsed) continue;
      for (const r of parsed.records) set.add(r.model);
    }
  }
  return [...set].sort();
}

// 会话粒度：一个 jsonl = 一个会话（pi 无 sub-agent，expand 无拆分对象，收参保接口一致）。
function collectSessions({ since, dir, expand = false } = {}) {
  void expand;
  const cache = loadPricingCache();
  const sinceMs = sinceToMs(since);
  const roots = dir ? [dir] : defaultDirs();
  const sessions = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const file of sessionFiles(root)) {
      const parsed = parseSessionFile(file);
      if (!parsed) continue;
      let first = null, requests = 0, tokens = 0, cost = 0;
      for (const r of parsed.records) {
        if (r.tsMs < sinceMs) continue;
        if (first == null || r.tsMs < first) first = r.tsMs;
        const { cost: c } = priceRecord(cache, new Set(), r);
        requests += 1;
        tokens += r.total;
        cost += c;
      }
      if (requests === 0) continue;
      const d = new Date(first ?? 0);
      sessions.push({
        date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
        title: parsed.sessionId,
        directory: parsed.cwd ? path.basename(parsed.cwd) : "-",
        requests, totalTokens: tokens, costUSD: cost,
      });
    }
  }
  return sessions;
}

function parseArgs(argv) {
  const opts = { cmd: "daily", json: false, since: "", dir: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "daily" || a === "monthly" || a === "models" || a === "session") opts.cmd = a;
    else if (a === "--json") opts.json = true;
    else if (a === "--since") opts.since = argv[++i] ?? "";
    else if (a.startsWith("--since=")) opts.since = a.slice(8);
    else if (a === "--dir") opts.dir = argv[++i] ?? "";
    else if (a === "--version" || a === "-v") { console.log(VERSION); process.exit(0); }
    else {
      process.stderr.write(`未知参数: ${terminalText(a)}\n用法: node pi-usage.js [daily|monthly|models|session] [--json] [--since YYYYMMDD] [--dir PATH]\n`);
      process.exit(2);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  try {
    if (opts.cmd === "models") {
      console.log(terminalJson(listModels(opts.dir)));
      return;
    }
    if (opts.cmd === "session") {
      console.log(terminalJson(collectSessions({ since: opts.since, dir: opts.dir }), 2));
      return;
    }
    const data = collect({ since: opts.since, dir: opts.dir, granularity: opts.cmd });
    if (data.unpricedModels.length) {
      process.stderr.write(`[pi] 定价待补（pi 未自算价且缓存无条目，按 $0 计，用 abacat ui 刷新模型价格）: ${data.unpricedModels.map(terminalText).join(", ")}\n`);
    }
    console.log(terminalJson(data, 2));
  } catch (e) {
    process.stderr.write(`[pi] ${terminalText(e.message)}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { collect, collectSessions, listModels, VERSION, defaultDirs, sessionFiles };
