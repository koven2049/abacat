"use strict";
// qoder-names.js — 把 Qoder 自定义模型的 UUID 解析成显示名（如 Qwen-4.0-Max-Preview）。
//
// 自定义模型（「自定义」页，uid_customs）在转录里只记 UUID 配置 ID，显示名落在加密配置
// （~/.qoder-cn/.models/<uid>/customs，读不出）和段日志里。段日志
// logs/sessions/<cwd-slug>/<sessionId>/segments/*.jsonl 中：
//   - turn.started / loop.iteration.started 的 data.model 是 UUID；
//   - hook.started 的 data.hook_input.model 是显示名。
// 按时间把两者配对（同一 UUID 会随用户改配指向不同模型，故按时间归因，不做静态映射）。
//
// 索引按段日志文件签名（size+mtime）增量缓存到 ~/.cache/aiusage/qoder-model-names.json；
// 段日志缺失（被清理）的会话回落 UUID 原样。只读，不改任何 Qoder 数据。

const fs = require("node:fs");
const { isGitPath } = require("./source-paths.js");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const activeResolver = new AsyncLocalStorage();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cacheFile = (suffix) =>
  path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "aiusage", "qoder-model-names" + suffix + ".json");

function segmentRoots(projectsDirs) {
  // projects 目录 → 同根下的 logs/sessions
  return projectsDirs
    .map((d) => path.join(path.dirname(d), "logs", "sessions"))
    .filter((dir) => {
      if (isGitPath(dir)) return false;
      try {
        return fs.lstatSync(path.dirname(dir)).isDirectory() && fs.lstatSync(dir).isDirectory();
      } catch { return false; }
    });
}

function* segmentFiles(root) {
  if (isGitPath(root)) return;
  const walk = function* (dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (isGitPath(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) yield* walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) yield p;
    }
  };
  yield* walk(root);
}

// 单个段日志 → { uuids: [[ts, uuid]], names: [[ts, name]] }（只解析相关行）
function extractEvents(file) {
  const uuids = [], names = [];
  function readLine(line) {
    const isName = line.includes('"hook_input"');
    const isUuid = line.includes('"turn.started"') || line.includes('"loop.iteration.started"');
    if (!isName && !isUuid) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    const ts = Date.parse(ev?.ts ?? ev?.timestamp ?? "");
    if (!Number.isFinite(ts)) return;
    if (isUuid) {
      const m = ev.data?.model;
      if (typeof m === "string" && UUID.test(m)) uuids.push([ts, m]);
    }
    if (isName) {
      const m = ev.data?.hook_input?.model;
      if (typeof m === "string" && m && m !== "auto" && !UUID.test(m)) names.push([ts, m]);
    }
  }
  const { splitFileLinesSync } = require("./ledger-json.js");
  try {
    for (const { bytes } of splitFileLinesSync(file)) {
      if (bytes) readLine(bytes.toString("utf8"));
    }
  } catch { return null; }
  uuids.sort((a, b) => a[0] - b[0]);
  names.sort((a, b) => a[0] - b[0]);
  return { uuids, names };
}

function privateCacheDirectory(file, create) {
  const dir = path.dirname(file);
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return false;
  if (process.getuid && (stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return true;
}

function readCache(file) {
  if (!privateCacheDirectory(file, false)) return;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (fs.lstatSync(file).isSymbolicLink()) return;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) return;
    if (process.getuid && (stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function writeCache(file, cache) {
  if (!privateCacheDirectory(file, true)) return;
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(cache), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function signature(file) {
  try {
    const s = fs.statSync(file);
    return `${s.size}:${Math.round(s.mtimeMs)}`;
  } catch { return null; }
}

// 构建/复用索引，返回 resolver(uuid, tsMs) → 显示名（缺映射回落 UUID）。
function buildIndex(projectsDirs, suffix = "") {
  const roots = segmentRoots(projectsDirs);
  const cachePath = cacheFile(suffix);
  let cache = { files: {} };
  try { cache = readCache(cachePath) ?? cache; } catch { /* 新建 */ }
  if (!cache.files || typeof cache.files !== "object" || Array.isArray(cache.files)) cache = { files: {} };

  const seen = new Set();
  let dirty = false;
  for (const root of roots) {
    for (const file of segmentFiles(root)) {
      seen.add(file);
      const sig = signature(file);
      if (!sig) continue;
      const hit = cache.files[file];
      if (hit && hit.sig === sig) continue;
      const ev = extractEvents(file);
      if (ev) { cache.files[file] = { sig, ...ev }; dirty = true; }
    }
  }
  // 清理已删除段日志的缓存条目
  for (const f of Object.keys(cache.files)) {
    if (!seen.has(f)) { delete cache.files[f]; dirty = true; }
  }

  // 合并：每个段日志内按时间把 name 配给当时生效的 UUID，再汇总 uuid → [{ts, name}]
  const byUuid = new Map();
  for (const { uuids, names } of Object.values(cache.files)) {
    if (!uuids?.length || !names?.length) continue;
    for (const [ts, name] of names) {
      let uuid = null;
      for (const [uts, u] of uuids) { if (uts <= ts) uuid = u; else break; }
      uuid = uuid ?? uuids[0][1];
      if (!byUuid.has(uuid)) byUuid.set(uuid, []);
      byUuid.get(uuid).push({ ts, name });
    }
  }
  for (const list of byUuid.values()) list.sort((a, b) => a.ts - b.ts);

  if (dirty) {
    try { writeCache(cachePath, cache); } catch { /* 缓存写失败不影响解析 */ }
  }

  return (uuid, tsMs) => {
    const list = byUuid.get(uuid);
    if (!list?.length) return uuid;
    let name = null;
    for (const e of list) { if (e.ts <= tsMs) name = e.name; else break; }
    return name ?? list[list.length - 1].name;
  };
}

// The parser caches its default resolver. Bind directory overrides to the
// current parse/finalize call so interleaved agents cannot share UUID mappings.
function nameResolver(projectsDirs) {
  let defaults;
  return (uuid, time) => {
    if (!UUID.test(uuid)) return uuid;
    const resolve = activeResolver.getStore() ?? (defaults ??= buildIndex(projectsDirs));
    return resolve(uuid, time);
  };
}

function scopedReader(roots, id) {
  let index;
  const resolve = (uuid, time) => (index ??= buildIndex(roots, "-" + id))(uuid, time);
  return (read, ...args) => activeResolver.run(resolve, read, ...args);
}

module.exports = { nameResolver, scopedReader, UUID };
