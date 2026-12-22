#!/usr/bin/env node
"use strict";
// dsh-usage.js — DeepSeek Harness（DSH）用量数据源。
// 扫描 ~/.dsh/sessions/**/session.v4.jsonl.zstd（标准会话）与 ~/.multica/dsh-sessions/**
// （multica 拉起的会话，同一格式），提取 assistant/message 事件的逐请求用量。
//
// 文件格式（session format v4）：**多帧 zstd**——DSH 每追加一个事件写一个 zstd 帧，
// 单次 zstdDecompressSync 只能解出第一帧（会话元数据）。必须按帧魔数 0x28B52FFD
// 解析帧结构后逐帧解压；写入中的末帧等待下次读取。node:zlib 的 zstd 需 Node ≥22.15，缺失时该源
// 报错跳过、不影响其他源。
//
// 实测形态：
// {"type":"session","version":4,"id":"session-...","createdAt":1794191015841,
//  "cwd":"/path","parentSession":"...","origin":"subagent","delegationDepth":1}
// {"type":"assistant/message","seq":28,"time":1794191032526,"data":{
//   "usage":{"inputTokens":11367,"outputTokens":1260,"cacheReadTokens":9856,
//            "cacheWriteTokens":0,"totalTokens":22483},
//   "message":{"source":{"kind":"model","provider":"deepseek-account","model":"deepseek-flash"}}}}
// 口径：inputTokens 为非缓存输入（与 projcache 的 uncachedInput 对拍相等）；模型
// 逐请求取 message.source.model；usage 全零的事件不计请求。计价走本地定价缓存
// （DSH 不自带 cost）。subagent 会话（session 事件带 parentSession）默认并入父
// 会话，--expand 拆出（与仓内 sub-agent 归并约定一致）。
//
// CLI：node dsh-usage.js [daily|monthly|models|session] [--json] [--since YYYYMMDD] [--dir PATH]
const fs = require("node:fs");
const { isGitPath } = require("./source-paths.js");
const path = require("node:path");
const { defaultDirs, parseEvent, projcacheDir, readEvents: decodeEvents, readProjectionData } = require("../providers/dsh.js");
const { loadPricingCache, lookupPrice, computeCost } = require("./pricing.js");
const { terminalJson, terminalText } = require("./cli-io.js");

const VERSION = "1.0.0";
// projcache 目录 → { id → { totals, steps, model, lastPromptMs, cwd } }（仅有用量的）
function readProjcache(dir) {
  const out = new Map();
  if (isGitPath(dir)) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".json")) continue;
    try {
      const usage = readProjectionData(path.join(dir, e.name));
      if (!usage || (!usage.totals.outputTokens && !usage.totals.uncachedInputTokens)) continue;
      out.set(e.name.replace(/\.json$/, ""), {
        totals: usage.totals,
        steps: usage.steps || usage.turns || 0,
        model: String(usage.model),
        lastPromptMs: usage.lastPromptAt || usage.lastMessageTime || usage.createdAt || 0,
        cwd: String(usage.cwd ?? ""),
      });
    } catch {}
  }
  return out;
}

// 递归收集 session.v4.jsonl.zstd（层级不定，按后缀收）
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
      else if (e.isFile() && e.name.endsWith(".jsonl.zstd")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function readEvents(file, onInvalid) {
  return Array.from(decodeEvents(file, onInvalid), ({ event }) => event);
}

function sinceToMs(since) {
  if (!since) return 0;
  const s = String(since).replace(/-/g, "");
  const y = +s.slice(0, 4), m = +s.slice(4, 6), d = +s.slice(6, 8);
  if (!y || !m || !d) return 0;
  return new Date(y, m - 1, d).getTime();
}

const pad2 = (n) => String(n).padStart(2, "0");

// 单个会话文件 → { records, sessionId, cwd, parentSession }。
// records 每项：{ tsMs, model, input, output, cacheRead, cacheWrite, total }。
function parseSessionFile(file) {
  let events;
  try { events = readEvents(file); } catch { return null; }
  const records = [];
  let sessionId = "", cwd = "", parentSession = "";
  for (const ev of events) {
    if (ev.type === "session") {
      sessionId = String(ev.id ?? "");
      cwd = String(ev.cwd ?? "");
      parentSession = String(ev.parentSession ?? "");
      continue;
    }
    const row = parseEvent(ev);
    if (!row) continue;
    const u = row.usage;
    const input = u.inputTokens ?? 0, output = u.outputTokens ?? 0;
    const cacheRead = u.cacheReadTokens ?? 0, cacheWrite = u.cacheWriteTokens ?? 0;
    const total = u.totalTokens ?? input + output + cacheRead + cacheWrite;
    if (!total) continue; // 零用量（失败调用）不计请求
    records.push({ tsMs: typeof row.time === "number" ? row.time : 0, model: String(row.model),
      input, output, cacheRead, cacheWrite, total });
  }
  return {
    records, parentSession,
    sessionId: sessionId || path.basename(path.dirname(file)),
    cwd,
  };
}

function priceRecord(cache, unpriced, r) {
  const entry = lookupPrice(cache, r.model);
  if (!entry) {
    unpriced.add(r.model);
    return 0;
  }
  return computeCost(entry, {
    input: r.input, output: r.output,
    cacheRead: r.cacheRead, cacheCreation: r.cacheWrite,
  });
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
  const seenIds = new Set(); // zstd 明细已覆盖的会话（projcache 兜底要去重）

  const addTo = (r) => {
    const period = periodOf(r.tsMs, granularity);
    const cost = priceRecord(cache, unpriced, r);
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
    const w = r.reqCount ?? 1; // archived 兜底记录带会话级请求数（steps）
    day.requests += w;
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
    m.requests += w;
    m.inputTokens += r.input;
    m.outputTokens += r.output;
    m.cacheCreationTokens += r.cacheWrite;
    m.cacheReadTokens += r.cacheRead;
    m.totalTokens += r.total;
    m.costUSD += cost;
  };

  for (const file of files) {
    const parsed = parseSessionFile(file);
    if (!parsed) continue;
    if (parsed.sessionId) seenIds.add(parsed.sessionId);
    for (const r of parsed.records) {
      if (r.tsMs < sinceMs) continue;
      addTo(r);
    }
  }

  // projcache 兜底：明细被清理的会话按累计值补一行（归到 lastPromptAt 那天/小时）；
  // 无任何时间戳的归档记录无法归期，跳过（极少见的老格式）
  const pdir = projcacheDir();
  if (pdir) {
    for (const [id, p] of readProjcache(pdir)) {
      if (seenIds.has(id) || !p.lastPromptMs || p.lastPromptMs < sinceMs) continue;
      const t = p.totals;
      addTo({
        tsMs: p.lastPromptMs, model: p.model,
        input: t.uncachedInputTokens ?? 0, output: t.outputTokens ?? 0,
        cacheRead: t.cacheReadTokens ?? 0, cacheWrite: t.cacheWriteTokens ?? 0,
        total: (t.uncachedInputTokens ?? 0) + (t.outputTokens ?? 0) + (t.cacheReadTokens ?? 0) + (t.cacheWriteTokens ?? 0),
        reqCount: p.steps || 1,
      });
    }
  }

  return {
    source: "dsh",
    days: [...days.values()],
    unpricedModels: [...unpriced],
    scanned: files.length,
  };
}

function listModels(dir) {
  const set = new Set();
  const seenIds = new Set();
  const roots = dir ? [dir] : defaultDirs();
  for (const root of roots) {
    for (const f of sessionFiles(root)) {
      const parsed = parseSessionFile(f);
      if (!parsed) continue;
      if (parsed.sessionId) seenIds.add(parsed.sessionId);
      for (const r of parsed.records) set.add(r.model);
    }
  }
  // projcache 兜底层的模型也要进 update-price 扫描集（其计价同样靠缓存）；
  // zstd 已覆盖的会话以其明细为准，projcache 的 lastUsed 不混入
  if (!dir) {
    const pdir = projcacheDir();
    if (pdir) {
      for (const [id, p] of readProjcache(pdir)) {
        if (!seenIds.has(id) && p.model !== "unknown") set.add(p.model);
      }
    }
  }
  return [...set].filter((m) => m !== "unknown").sort();
}

// 会话粒度：一个 zstd = 一个会话；subagent（session 事件带 parentSession 且父在本批
// 扫描中能找到）默认并入父会话行，--expand 时按自身 ID 独立成行。
function collectSessions({ since, dir, expand = false } = {}) {
  const cache = loadPricingCache();
  const sinceMs = sinceToMs(since);
  const roots = dir ? [dir] : defaultDirs();
  const sessions = [];
  const byId = new Map();
  const withParent = []; // { parentSession, s }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const file of sessionFiles(root)) {
      const parsed = parseSessionFile(file);
      if (!parsed) continue;
      let first = null, requests = 0, tokens = 0, cost = 0;
      for (const r of parsed.records) {
        if (r.tsMs < sinceMs) continue;
        if (first == null || r.tsMs < first) first = r.tsMs;
        cost += priceRecord(cache, new Set(), r);
        requests += 1;
        tokens += r.total;
      }
      if (requests === 0) continue;
      const d = new Date(first ?? 0);
      const s = {
        date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
        title: parsed.sessionId,
        directory: parsed.cwd ? path.basename(parsed.cwd) : "-",
        requests, totalTokens: tokens, costUSD: cost,
      };
      sessions.push(s);
      if (parsed.sessionId) byId.set(parsed.sessionId, s);
      if (parsed.parentSession) withParent.push({ parentSession: parsed.parentSession, s });
    }
  }
  // subagent 行并入父会话（父找不到则保持独立，与 qoder 的未归并策略一致）
  if (!expand) {
    for (const { parentSession, s } of withParent) {
      const parent = byId.get(parentSession);
      if (parent && parent !== s) {
        parent.requests += s.requests;
        parent.totalTokens += s.totalTokens;
        parent.costUSD += s.costUSD;
        s.dropped = true;
      }
    }
  }
  // projcache 兜底：明细被清理的会话独立成行（无 parentSession 信息，不参与归并）
  const pdir = projcacheDir();
  if (pdir) {
    for (const [id, p] of readProjcache(pdir)) {
      if (byId.has(id)) continue;
      const t = p.totals;
      const total = (t.uncachedInputTokens ?? 0) + (t.outputTokens ?? 0) + (t.cacheReadTokens ?? 0) + (t.cacheWriteTokens ?? 0);
      if (!total || !p.lastPromptMs || p.lastPromptMs < sinceMs) continue;
      const cost = priceRecord(cache, new Set(), { model: p.model, input: t.uncachedInputTokens ?? 0, output: t.outputTokens ?? 0, cacheRead: t.cacheReadTokens ?? 0, cacheWrite: t.cacheWriteTokens ?? 0 });
      const d = new Date(p.lastPromptMs);
      sessions.push({
        date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
        title: id,
        directory: p.cwd ? path.basename(p.cwd) : "-",
        requests: p.steps || 1,
        totalTokens: total,
        costUSD: cost,
        archived: true,
      });
    }
  }
  return sessions.filter((s) => !s.dropped);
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
      process.stderr.write(`未知参数: ${terminalText(a)}\n用法: node dsh-usage.js [daily|monthly|models|session] [--json] [--since YYYYMMDD] [--dir PATH]\n`);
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
      console.log(terminalJson(collectSessions({ since: opts.since, dir: opts.dir, expand: process.argv.includes("--expand") }), 2));
      return;
    }
    const data = collect({ since: opts.since, dir: opts.dir, granularity: opts.cmd });
    if (data.unpricedModels.length) {
      process.stderr.write(`[dsh] 定价待补（缓存无条目，按 $0 计，用 abacat ui 刷新模型价格）: ${data.unpricedModels.map(terminalText).join(", ")}\n`);
    }
    console.log(terminalJson(data, 2));
  } catch (e) {
    process.stderr.write(`[dsh] ${terminalText(e.message)}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { collect, collectSessions, listModels, VERSION, defaultDirs, sessionFiles, readEvents, readProjcache, projcacheDir };
