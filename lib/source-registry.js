"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const zlib = require("node:zlib");
const { getProvider } = require("../providers");
const { errorCode, originOf, validCounters } = require("../providers/provider.js");
const { absolute, blockedPath, inHome, inspectPath, pathError, sourceReadFlags, sqliteSidecars } = require("./source-paths.js");
const { iterateRows, openSourceDatabase, hasSourceTable, sourceTableColumns } = require("./sqlite-rows.js");

const kimiDesktopSessions = "kimi-desktop/daimon-share/daimon/runtime/kimi-code/home/sessions";

function stockPaths(base, platform = process.platform) {
  if (base.id !== "kimi" || platform === "darwin") return base.paths;
  const paths = base.paths.filter((value) => !value.startsWith("~/Library/"));
  if (platform === "win32") paths.splice(1, 0, "~/AppData/Roaming/" + kimiDesktopSessions);
  return paths;
}

function kimiPaths(base) {
  const paths = stockPaths(base).map((value) => {
    if (value === "~/.kimi-code/sessions" && process.env.KIMI_CODE_HOME) return path.join(process.env.KIMI_CODE_HOME, "sessions");
    if (value === "~/.kimi/sessions" && process.env.KIMI_SHARE_DIR) return path.join(process.env.KIMI_SHARE_DIR, "sessions");
    return value;
  });
  const appData = process.platform === "win32" && process.env.APPDATA;
  if (appData && path.isAbsolute(appData) && inHome(path.resolve(appData))) {
    const target = path.join(appData, kimiDesktopSessions);
    if (!paths.some((value) => path.relative(absolute(value), target) === "")) paths.push(target);
  }
  return paths;
}

function defaultPaths(provider) {
  const base = getProvider(provider.format ?? provider.id);
  let paths = base.paths;
  if (base.id === "kimi" && !process.env.AIUSAGE_KIMI_DIR) paths = kimiPaths(base);
  else if (base.roots) paths = base.roots().map(({ dir }) => dir);
  else if (base.defaultDb) paths = [base.defaultDb()];
  else if (base.defaultDirs) paths = [...base.defaultDirs(), base.projcacheDir?.()].filter(Boolean);
  else if (process.env.AIUSAGE_ANTIGRAVITY_DIR) paths = [process.env.AIUSAGE_ANTIGRAVITY_DIR];
  return paths.map((value) => originOf(absolute(value)).split(path.sep).join("/"));
}

const options = new WeakMap();

function probeOptions(provider) {
  return options.get(provider) ?? { id: provider.id, format: provider.format, paths: provider.paths };
}

function rootSpecs(base, paths, defaults) {
  const projection = defaults && base.id === "dsh" && base.projcacheDir();
  return paths.map((value) => ({
    value,
    ...(defaults && base.id === "antigravity" ? { shallow: true } : {}),
    ...(defaults && base.id === "dsh" ? { projection: !!projection && absolute(value) === path.resolve(projection) } : {}),
  }));
}

function inspect(spec, file = absolute(spec.value)) {
  if (spec.blocked) throw pathError();
  return inspectPath(file, { external: spec.external, legacyAlias: spec.legacyAlias });
}

function inspectFile(base, spec, file, device) {
  const stat = inspect(spec, file);
  if (!stat.isFile() || (device !== undefined && stat.dev !== device)) throw pathError();
  if (base.defaultDb || base.id === "antigravity") sqliteSidecars(file);
}

function matches(base, name, projection, includeZstd = false) {
  if (base.id === "dsh")
    return (projection !== true && name.endsWith(".jsonl.zstd")) ||
      (projection !== false && name.endsWith(".json"));
  if (base.id === "antigravity") return name.endsWith(".db");
  return base.filename ? name === base.filename
    : name.endsWith(".jsonl") || (base.id === "codex" && includeZstd && name.endsWith(".jsonl.zst"));
}

async function* sourceFiles(base, spec, dir, device, context) {
  let entries;
  try {
    const stat = inspect(spec, dir);
    if (!stat.isDirectory() || stat.dev !== device) return;
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    context.discoveryError(error, dir);
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (blockedPath(file)) continue;
    if (entry.isDirectory() && !spec.shallow) yield* sourceFiles(base, spec, file, device, context);
    else if (entry.isFile() && matches(base, entry.name, spec.projection, context.includeZstd)) yield file;
  }
}

async function* discover(base, specs, context) {
  for (const spec of specs) {
    const root = absolute(spec.value);
    try {
      const stat = inspect(spec);
      if (base.defaultDb) {
        const validate = () => inspectFile(base, spec, root, stat.dev);
        validate();
        yield { file: root, origin: originOf(root), validate };
        continue;
      }
      if (!stat.isDirectory()) throw pathError();
      for await (const file of sourceFiles(base, spec, root, stat.dev, context)) {
        try {
          const validate = () => inspectFile(base, spec, file, stat.dev);
          validate();
          const origin = base.roots ? path.relative(os.homedir(), file) : originOf(file);
          yield { file, origin, validate, projection: base.id === "dsh" && file.endsWith(".json") };
        } catch (error) {
          context.discoveryError(error, file);
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") context.discoveryError(error, root);
    }
  }
}

function buildProvider({ id, name, format, paths, localPaths }) {
  const base = getProvider(format);
  if (!base) throw new Error("Unknown source format");
  const defaults = defaultPaths(base);
  const configured = paths != null;
  paths ??= defaults;
  const useDefaults = id === format && paths.length === defaults.length &&
    paths.every((value, i) => absolute(value) === absolute(defaults[i]));
  const specs = localPaths ?? rootSpecs(base, paths, useDefaults);
  const provider = { ...base, id, label: name ?? base.label, format, paths, useDefaults };
  options.set(provider, { id, format, paths, localPaths });
  const guarded = Boolean(localPaths || !useDefaults);
  if (guarded) {
    provider.discover = (context) => discover(base, specs, context);
    if (base.signature) provider.signature = (input) => {
      input.validate();
      return base.signature(input);
    };
    provider.read = async function* (input, context) {
      input.validate();
      if (id !== format && !base.roots) {
        // File parsers predate configured sources and publish their built-in ID.
        const issue = (value) => context.issue({ ...value, source: id });
        for await (const row of base.read(input, { ...context, issue })) yield { ...row, source: id };
      } else yield* base.read(input, context);
    };
  }
  if (base.roots && (localPaths || configured || !useDefaults)) {
    // Skills asks for roots directly and never passes through discover().
    provider.roots = () => specs.flatMap((spec) => {
      try {
        return inspect(spec).isDirectory() ? [{ source: id, dir: absolute(spec.value), filename: base.filename }] : [];
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code)) return [];
        throw error;
      }
    });
  }
  if (format === "qoder" && (localPaths || !useDefaults)) {
    const { scopedReader } = require("./qoder-names.js");
    const roots = specs.filter((spec) => !spec.external && !spec.blocked).map(({ value }) => absolute(value));
    const scoped = scopedReader(roots, id);
    provider.parse = (event, state) => scoped(base.parse, event, state);
    provider.finalize = (state) => scoped(base.finalize, state);
  }
  return provider;
}

const sampleSize = 256 * 1024;
const countFields = ["input", "output", "cacheRead", "cacheWrite", "inputTokens", "uncachedInputTokens",
  "outputTokens", "cacheReadTokens", "cacheWriteTokens", "credits", "providerCost"];

function hasUsage(usage) {
  if (!validCounters(usage)) return false;
  const positive = (value) => Number.isFinite(value) && value > 0;
  return positive(usage.cost?.total) || countFields.some((key) =>
    positive(usage[key]) || positive(usage.cumulative?.[key]));
}

const codexMetadata = new Set(["session_meta", "turn_context", "response_item"]);
const transcriptMetadata = new Map([
  ["claude", ({ type, message }) => type === "user" && message?.role === "user"],
  ["codex", ({ type, payload }) => codexMetadata.has(type) && payload && typeof payload === "object"],
  ["workbuddy", ({ type }) => type === "session"],
  ["kimi", ({ type, event }) => type === "context.append_loop_event" && typeof event?.type === "string"],
  ["qoder", ({ type, message }) => type === "user" && message?.role === "user"],
  ["pi", ({ type, id }) => type === "session" && typeof id === "string"],
  ["dsh", ({ type, id }) => type === "session" && typeof id === "string"],
]);

function transcriptStatus(base, text, projection) {
  if (projection) {
    const totals = JSON.parse(text)?.record?.rows?.tokenUsage?.val?.totals;
    if (!validCounters(totals)) return "invalid-format";
    return hasUsage(totals) ? "ok" : "empty";
  }
  const state = {};
  let metadata = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== "object") continue;
    metadata ||= Boolean(transcriptMetadata.get(base.id)?.(event));
    if (base.id === "qoder") {
      // The regular parser builds a model-name cache. Probes must never write it.
      if (event.type !== "assistant" || !event.message) continue;
      const rid = event.requestTokenAnchor?.requestId;
      if (!event.message.usage && typeof rid === "string" && rid.length) return "ok";
      const usage = event.message.usage;
      if (validCounters(usage) && ["input_tokens", "output_tokens", "cache_read_input_tokens",
        "cache_creation_input_tokens", "credits"].some((key) => Number.isFinite(usage[key]) && usage[key] > 0))
        return "ok";
      continue;
    }
    try {
      const row = base.parseEvent ? base.parseEvent(event) : base.parse(event, state);
      if (hasUsage(row?.usage)) return "ok";
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
    }
  }
  return metadata ? "empty" : "invalid-format";
}

function decodeFrames(bytes) {
  if (!zlib.zstdDecompressSync)
    throw Object.assign(new Error("Missing zstd support"), { code: "ERR_AIUSAGE_RUNTIME" });
  const chunks = [];
  let remaining = 4 * sampleSize;
  for (let offset = 0; offset < bytes.length && remaining > 0 && chunks.length < 256;) {
    try {
      // Node stops at the first frame, even when a session appends many.
      const { buffer, engine } = zlib.zstdDecompressSync(bytes.subarray(offset),
        { info: true, maxOutputLength: remaining });
      if (!engine.bytesWritten) break;
      chunks.push(buffer);
      remaining -= buffer.length;
      offset += engine.bytesWritten;
    } catch { break; }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function sampleFile(base, file, budget) {
  const handle = await fs.promises.open(file, sourceReadFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw pathError();
    const { size } = stat;
    if (!size) return "empty";
    const buffer = Buffer.alloc(Math.min(size, sampleSize));
    const projection = base.id === "dsh" && file.endsWith(".json");
    const offsets = size > sampleSize && base.id !== "dsh" ? [size - sampleSize, 0] : [0];
    let result = "invalid-format";
    for (const offset of offsets) {
      if (!budget.bytes) break;
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, budget.bytes), offset);
      budget.bytes -= bytesRead;
      const bytes = buffer.subarray(0, bytesRead);
      const text = base.id === "dsh" && !projection ? decodeFrames(bytes) : bytes.toString("utf8");
      if (text.includes("\0")) continue;
      const status = transcriptStatus(base, text, projection);
      if (status === "ok") return "ok";
      if (status === "empty") result = status;
    }
    return result;
  } finally {
    await handle.close();
  }
}

function sampleDatabase(base, file) {
  fs.accessSync(file, fs.constants.R_OK);
  // Opening a dormant WAL database in read-only mode can create sidecars.
  const [wal, shm] = sqliteSidecars(file);
  if (wal?.size && !shm) return "read-failed";
  const uri = wal?.size ? file : pathToFileURL(file).href + "?immutable=1";
  const db = openSourceDatabase(uri, 100);
  try {
    if (base.sampleDatabase) return base.sampleDatabase(db);
    const table = base.id === "zcode" ? "model_usage" : "gen_metadata";
    if (!hasSourceTable(db, table)) return "invalid-format";
    if (base.id === "zcode") {
      // Check required columns without joining the whole session table.
      base.usageQuery(db);
      const rows = db.prepare("SELECT id, input_tokens, output_tokens, reasoning_tokens, " +
        "cache_read_input_tokens, cache_creation_input_tokens FROM model_usage LIMIT 32");
      let result = "empty";
      for (const row of iterateRows(rows)) {
        if (row.id != null && validCounters(row) && Object.entries(row).some(([key, value]) =>
          key !== "id" && Number.isFinite(value))) return "ok";
        result = "invalid-format";
      }
      return result;
    }
    const { parseRequest } = require("./antigravity-usage.js");
    const columns = sourceTableColumns(db, "steps");
    const step = columns.has("idx") && columns.has("metadata")
      ? db.prepare("SELECT substr(metadata, 1, ?) AS metadata FROM steps WHERE idx=? LIMIT 1") : null;
    const getStep = step && { get: (idx) => step.get(sampleSize, idx) };
    let result = "empty";
    const rows = db.prepare("SELECT idx, substr(data, 1, ?) AS data FROM gen_metadata LIMIT 32");
    for (const row of iterateRows(rows, sampleSize)) {
      try {
        if (parseRequest(row, getStep, "", "")) return "ok";
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
      result = "invalid-format";
    }
    return result;
  } finally {
    db.close();
  }
}

function failure(error) {
  if (error.code === "ENOENT") return "missing";
  if (error.code === "ERR_SQLITE_ERROR") {
    if (error.errcode === 14) return "permission-denied";
    return [5, 6, 10].includes(error.errcode) ? "read-failed" : "invalid-format";
  }
  const code = errorCode(error);
  if (["invalid-json", "unsupported-schema"].includes(code)) return "invalid-format";
  return code;
}

async function probe(provider, { reportRoot } = {}) {
  const base = getProvider(provider.format ?? provider.id);
  const defaults = provider.useDefaults ?? true;
  const specs = probeOptions(provider).localPaths ?? rootSpecs(base, defaults ? defaultPaths(base) : provider.paths, defaults);
  const deadline = Date.now() + 2500;
  const priority = ["missing", "empty", "invalid-format", "invalid-path", "read-failed",
    "permission-denied", "runtime-unavailable", "timeout", "ok"];
  let overall = "missing", result = "missing";
  const stronger = (left, right) => priority.indexOf(left) >= priority.indexOf(right) ? left : right;
  const note = (code) => { result = stronger(result, code); };
  async function sample(spec, file, budget, device) {
    try {
      const stat = inspect(spec, file);
      if (!stat.isFile() || stat.dev !== device) throw pathError();
      note(base.defaultDb || base.id === "antigravity"
        ? sampleDatabase(base, file) : await sampleFile(base, file, budget));
    } catch (error) { note(failure(error)); }
  }
  for (const candidate of specs) {
    const spec = { ...candidate, legacyAlias: false };
    const root = absolute(spec.value);
    if (overall === "ok" && !reportRoot) break;
    if (Date.now() > deadline) { overall = stronger(overall, "timeout"); break; }
    result = "missing";
    try {
      const stat = inspect(spec);
      if (base.defaultDb) {
        if (!stat.isFile()) throw pathError();
        await sample(spec, root, undefined, stat.dev);
        continue;
      }
      if (!stat.isDirectory()) throw pathError();
      note("empty");
      // WorkBuddy can put dozens of tiny metadata logs before its first usage
      // transcript. Sample more files without exceeding 24 head/tail pairs.
      const budget = { bytes: 24 * 2 * sampleSize };
      let entries = 4096, files = base.id === "workbuddy" ? 128 : 24;
      async function visit(dir, depth) {
        try {
          for await (const entry of await fs.promises.opendir(dir)) {
            if (result === "ok" || !files || !entries || !budget.bytes) break;
            if (Date.now() > deadline) { note("timeout"); break; }
            entries--;
            const file = path.join(dir, entry.name);
            if (blockedPath(file)) continue;
            if (entry.isDirectory() && depth < 24 && !spec.shallow) {
              const child = inspect(spec, file);
              if (child.isDirectory() && child.dev === stat.dev) await visit(file, depth + 1);
            } else if (entry.isFile() && matches(base, entry.name, spec.projection)) {
              files--;
              await sample(spec, file, budget, stat.dev);
            }
          }
        } catch (error) { note(failure(error)); }
      }
      await visit(root, 0);
    } catch (error) { note(failure(error)); }
    finally {
      overall = stronger(overall, result);
      reportRoot?.(candidate, result);
    }
  }
  return { ok: overall === "ok", code: overall, checkedAt: new Date().toISOString() };
}

module.exports = { buildProvider, defaultPaths, probe, probeOptions, rootSpecs, stockPaths };
