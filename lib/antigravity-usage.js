"use strict";

const fs = require("node:fs");
const { isGitPath } = require("./source-paths.js");
const os = require("node:os");
const path = require("node:path");
const { errorCode, originOf, sqliteSignature } = require("../providers/provider.js");
const { iterateRows, openSourceDatabase, hasSourceTable, sourceTableColumns } = require("./sqlite-rows.js");

function readVarint(bytes, cursor) {
  let value = 0;
  for (let shift = 0; shift <= 63 && cursor.offset < bytes.length; shift += 7) {
    const byte = bytes[cursor.offset++];
    if (shift === 63 && byte > 1) break;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return value;
  }
  throw new RangeError("Invalid protobuf varint");
}

// Only descend into the billing and timestamp messages. Other fields can
// contain prompts, responses and tool data.
function protobuf(bytes) {
  const fields = new Map();
  const cursor = { offset: 0 };
  if (bytes == null) return fields;
  if (!(bytes instanceof Uint8Array)) throw new RangeError("Expected protobuf blob");
  while (cursor.offset < bytes.length) {
    const tag = readVarint(bytes, cursor);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field < 1 || field > 0x1fffffff) throw new RangeError("Invalid protobuf tag");
    let value;
    if (wire === 0) {
      value = readVarint(bytes, cursor);
    } else {
      const length = wire === 2 ? readVarint(bytes, cursor) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (length < 0 || length > bytes.length - cursor.offset)
        throw new RangeError("Invalid protobuf field");
      if (wire === 2) value = bytes.subarray(cursor.offset, cursor.offset + length);
      cursor.offset += length;
    }
    if (value === undefined) continue;
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  }
  return fields;
}

function lastField(fields, id, type) {
  return fields.get(id)?.findLast((value) =>
    type === "number" ? typeof value === "number" : value instanceof Uint8Array,
  );
}

function message(fields, id) {
  return protobuf(lastField(fields, id, "bytes"));
}

function uint(fields, id) {
  const value = lastField(fields, id, "number");
  if (value !== undefined && !Number.isSafeInteger(value))
    throw new RangeError("Protobuf integer exceeds safe range");
  return value;
}

function identifier(fields, id) {
  const bytes = lastField(fields, id, "bytes");
  if (!bytes || bytes.length > 128) return undefined;
  const text = Buffer.from(bytes).toString("utf8");
  return /^[A-Za-z0-9][A-Za-z0-9_.:+/=-]*$/.test(text) ? text : undefined;
}

function modelDisplayName(fields) {
  const bytes = lastField(fields, 21, "bytes");
  if (!bytes || bytes.length > 128) return undefined;
  const text = Buffer.from(bytes).toString("utf8");
  return /^[A-Za-z0-9][A-Za-z0-9 ._()+/-]*$/.test(text) ? text : undefined;
}

function stepIndices(generator) {
  const out = [];
  for (const value of generator.get(2) ?? []) {
    if (typeof value === "number") {
      out.push(value);
    } else {
      const cursor = { offset: 0 };
      while (cursor.offset < value.length) out.push(readVarint(value, cursor));
    }
  }
  if (out.some((idx) => !Number.isSafeInteger(idx)))
    throw new RangeError("Invalid Antigravity step index");
  return out;
}

function timestamp(fields) {
  const seconds = uint(fields, 1);
  const nanos = uint(fields, 2) ?? 0;
  if (!seconds || seconds > 253402300799 || nanos >= 1_000_000_000) return undefined;
  return { seconds, nanos };
}

function parseRequest(row, getStep, origin, session) {
  // CortexStepGeneratorMetadata.chat_model -> ModelUsageStats.
  const generator = protobuf(row.data);
  const chat = message(generator, 1);
  const counters = message(chat, 4);
  const raw = {
    modelEnum: uint(counters, 1),
    inputTokens: uint(counters, 2),
    outputTokens: uint(counters, 3),
    cacheWriteTokens: uint(counters, 4),
    cacheReadTokens: uint(counters, 5),
    thinkingOutputTokens: uint(counters, 9),
    visibleOutputTokens: uint(counters, 10),
  };
  const input = raw.inputTokens ?? 0;
  const cacheRead = raw.cacheReadTokens ?? 0;
  const cacheWrite = raw.cacheWriteTokens ?? 0;
  const reasoning = raw.thinkingOutputTokens ?? 0;
  // Field 3 already includes reasoning. Field 10 is the visible subset.
  const output = raw.outputTokens ?? (raw.visibleOutputTokens ?? 0) + reasoning;
  if (!(input || cacheRead || cacheWrite || output || reasoning)) return null;
  if (reasoning > output || !Number.isSafeInteger(input + cacheRead + cacheWrite + output))
    throw new RangeError("Invalid Antigravity token counters");

  const indices = stepIndices(generator);
  const firstStep = indices[0];
  if (firstStep == null) throw new RangeError("Missing Antigravity step index");
  // A generation may produce several steps. Its first is the model step;
  // the others are downstream tool calls or other generated actions.
  const step = protobuf(getStep?.get(firstStep)?.metadata);
  const created = timestamp(message(step, 1));
  // Older CLI builds put the per-generation timestamp in chat metadata.
  const recorded = created ?? timestamp(message(message(chat, 9), 4));
  if (!recorded) throw new RangeError("Missing Antigravity request time");

  raw.responseModel = identifier(chat, 19);
  raw.modelDisplayName = modelDisplayName(chat);
  raw.responseId = identifier(counters, 11);
  raw.stepIndices = indices;
  if (created) raw.stepCreatedAt = created;
  else raw.generationTime = recorded;
  if (lastField(generator, 5, "bytes") !== undefined) raw.hasError = true;
  return {
    source: "antigravity",
    origin,
    position: row.idx,
    time: recorded.seconds * 1000 + Math.floor(recorded.nanos / 1_000_000),
    model: raw.responseModel || "unknown",
    session,
    eventId: JSON.stringify([session, firstStep]),
    kind: "request",
    // The provider's input field excludes cached input.
    usage: { input, output, cacheRead, cacheWrite, reasoning, raw },
  };
}

function* readDatabase(file, origin, issue) {
  const report = (code, format, count = 1) => {
    if (issue) issue({ source: "antigravity", code, origin, count });
    else console.error(format, origin, count);
  };
  const db = openSourceDatabase(file, 1000);
  try {
    const columns = (table) => sourceTableColumns(db, table);
    const stepColumns = columns("steps");
    if (!hasSourceTable(db, "gen_metadata")) {
      if (stepColumns.has("idx") && stepColumns.has("metadata"))
        report("missing-generation-metadata", "[antigravity] %s: generation metadata unavailable.");
      return;
    }
    const genColumns = columns("gen_metadata");
    if (!genColumns.has("idx") || !genColumns.has("data")) {
      report("unsupported-schema", "[antigravity] %s: unsupported generation metadata schema.");
      return;
    }
    const getStep = stepColumns.has("idx") && stepColumns.has("metadata")
      ? db.prepare("SELECT metadata FROM steps WHERE idx=?")
      : null;
    const metaColumns = columns("trajectory_meta");
    const sessionRow = metaColumns.has("cascade_id")
      ? db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 2").all()
      : [];
    const session = sessionRow.length === 1 && sessionRow[0].cascade_id
      ? sessionRow[0].cascade_id
      : path.basename(file, ".db");
    let invalid = 0;
    const rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx");
    for (const row of iterateRows(rows)) {
      try {
        const event = parseRequest(row, getStep, origin, session);
        if (event) yield event;
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        invalid++;
      }
    }
    if (invalid)
      report("invalid-generation-records", "[antigravity] %s: skipped %d invalid or incomplete generation records.", invalid);
  } finally {
    db.close();
  }
}

function* discover({ discoveryError } = {}) {
  const roots = process.env.AIUSAGE_ANTIGRAVITY_DIR
    ? [process.env.AIUSAGE_ANTIGRAVITY_DIR]
    : require("../providers/antigravity.js").paths.map((dir) => path.join(os.homedir(), dir.slice(2)));
  for (const root of roots) {
    if (isGitPath(root)) continue;
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      if (!discoveryError) throw error;
      discoveryError(error, root);
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".db")) continue;
      const file = path.resolve(root, entry.name);
      yield { file, origin: originOf(file) };
    }
  }
}

function* readAntigravity({ unchanged, issue } = {}) {
  for (const { file, origin } of discover()) {
    try {
      // Uncheckpointed commits can live in WAL without changing the database file.
      const signature = sqliteSignature(file);
      if (!signature || unchanged?.(origin, signature)) continue;
      yield* readDatabase(file, origin, issue);
    } catch (error) {
      if (!issue) throw error;
      issue({ source: "antigravity", code: errorCode(error), origin });
    }
  }
}

module.exports = { readAntigravity, readDatabase, discover, parseRequest };
