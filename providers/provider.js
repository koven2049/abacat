"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

const { isGitPath } = require("../lib/source-paths.js");

const originHash = (origin) => createHash("sha256").update(origin).digest("hex").slice(0, 16);

function logIssue({ source, code, origin, count = 1 }) {
  console.error(JSON.stringify({
    component: "ledger",
    source,
    code,
    count,
    ...(origin ? { origin: originHash(origin) } : {}),
  }));
}

function reportIssue(context, source, code, origin, count = 1) {
  const issue = { source, code, origin, count };
  (context.issue ?? logIssue)(issue);
}

function errorCode(error) {
  switch (error?.code) {
    case "ENOENT": return "file-disappeared";
    case "EACCES":
    case "EPERM": return "permission-denied";
    case "ERR_UNKNOWN_BUILTIN_MODULE":
    case "ERR_AIUSAGE_RUNTIME": return "runtime-unavailable";
    case "ERR_AIUSAGE_SCHEMA": return "unsupported-schema";
    case "ERR_AIUSAGE_TRUNCATED": return "incomplete-file";
    case "ERR_AIUSAGE_CHANGED": return "file-changed";
    case "ERR_SQLITE_ERROR": return "sqlite-read-failed";
    case "EEXIST":
    case "ENOTDIR":
    case "EISDIR": return "invalid-path";
    default: return error instanceof SyntaxError ? "invalid-json" : "read-failed";
  }
}

function originOf(file) {
  const relative = path.relative(os.homedir(), file);
  return relative.startsWith(".." + path.sep) || path.isAbsolute(relative)
    ? path.resolve(file) : `~/${relative}`;
}

function statSignature(s) {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

function fileSignature(file) {
  const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return s ? statSignature(s) : "";
}

function sqliteSignature(file) {
  const signature = fileSignature(file);
  if (!signature) return "";
  // A read-only SQLite connection can create an empty WAL or touch its ctime.
  const wal = fs.statSync(file + "-wal", { bigint: true, throwIfNoEntry: false });
  const frames = wal?.size ? [wal.dev, wal.ino, wal.size, wal.mtimeNs].join(":") : "";
  return signature + "|" + frames;
}

async function* walk(dir, filename, onError, isRoot = true) {
  if (isGitPath(dir)) return;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isRoot && error.code === "ENOENT") return;
    if (!onError) throw error;
    onError(error, dir);
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (isGitPath(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(file, filename, onError, false);
    else if (entry.isFile() && filename(entry.name)) yield file;
  }
}

function recordKey(row) {
  return JSON.stringify([row.source, "record", row.origin, row.position]);
}

function eventKey(row, sessionScoped = false) {
  if (row.eventId == null || row.eventId === "") return recordKey(row);
  return JSON.stringify([
    row.source, ...(sessionScoped ? [row.session] : []), "event", row.eventId,
  ]);
}

const countedFields = [
  "input", "output", "total", "cacheRead", "cacheWrite", "reasoning", "cacheWrite1h", "cacheWrite5m",
  "web_search_requests", "web_fetch_requests",
  "input_tokens", "output_tokens", "reasoning_tokens", "cache_read_input_tokens",
  "cache_creation_input_tokens", "provider_total_tokens", "computed_total_tokens",
  "inputTokens", "uncachedInputTokens", "outputTokens", "totalTokens", "cacheReadTokens",
  "cacheWriteTokens", "reasoningTokens", "steps", "turns",
];

const validCount = (value) => value == null || (Number.isSafeInteger(value) && value >= 0);

function validCounters(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return false;
  return countedFields.every((key) => validCount(usage[key]) && validCount(usage.cumulative?.[key]));
}

function normalize(row) {
  if (!Number.isFinite(row.time)) return { ...row, time: 0, usage: { ...row.usage, timeUnknown: true } };
  return row;
}

function provider(definition) {
  return {
    normalize,
    dedupe: (row) => eventKey(row),
    price: (row, entry, tokens) => require("../lib/ledger-calc.js").costFor(row, entry, tokens),
    ...definition,
    capabilities: {
      live: false,
      incremental: false,
      ordered: false,
      catalogPrices: true,
      ...definition.capabilities,
    },
  };
}

function jsonlProvider(definition) {
  const { id, roots, filename } = definition;
  return provider({
    ...definition,
    roots: () => roots().map((dir) => ({ source: id, dir: path.resolve(dir), filename })),
    async *discover(context) {
      const matches = (name) => filename ? name === filename
        : name.endsWith(".jsonl") || (id === "codex" && context.includeZstd && name.endsWith(".jsonl.zst"));
      for (const dir of roots()) {
        for await (const file of walk(path.resolve(dir), matches, (error, origin) =>
          reportIssue(context, id, errorCode(error), origin))) {
          yield { file, origin: path.relative(os.homedir(), file) };
        }
      }
    },
    read: (input, context) => require("../lib/ledger-json.js").readFile(input, context),
  });
}

function fileProvider(definition) {
  return provider({
    signature: (input) => fileSignature(input.file),
    read: (input, { provider: current, ...context }) => current.parse(input, context),
    ...definition,
  });
}

module.exports = {
  errorCode, eventKey, fileProvider, fileSignature, jsonlProvider, logIssue, originOf,
  recordKey, reportIssue, sqliteSignature, statSignature, validCounters, walk,
};
