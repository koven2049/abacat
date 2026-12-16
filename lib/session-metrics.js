"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { splitFileLinesSync } = require("./ledger-json.js");
const { configuredProviders, formatOf } = require("./source-config.js");
const { probeOptions } = require("./source-registry.js");
const { absolute, inspectPath, sourceReadFlags, sqliteSidecars } = require("./source-paths.js");
const { iterateRows, openSourceDatabase, sourceTableColumns } = require("./sqlite-rows.js");
const { dshTranscript, dshProjection } = require("./session-dsh-metrics.js");

const formats = new Set(["codex", "claude", "dsh", "zcode"]);
const phaseOrder = ["reasoning", "arguments", "reply", "tool", "wait", "other"];
const maxTranscriptBytes = 64 * 1024 * 1024;
const maxProjectionBytes = 8 * 1024 * 1024;
const maxRecords = 100_000;
const maxSources = 4;

function inside(root, file) {
  const relative = path.relative(root, file);
  return !!relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function sourceFile(origin, specs, format, historical = false) {
  if (typeof origin !== "string" || !origin || origin.length > 1024 || /[\x00-\x1f\x7f]/.test(origin))
    return;
  // JSONL evidence stores home-relative paths, including legitimate overrides
  // outside home. The resolved file still has to belong to a configured root.
  const file = path.resolve(os.homedir(), origin.startsWith("~/") ? origin.slice(2) : origin);
  const projection = format === "dsh" && file.endsWith(".json");
  const suffix = format === "dsh" && !projection ? ".jsonl.zstd" : projection ? ".json" : ".jsonl";
  if (format !== "zcode" && !file.endsWith(suffix)) return;
  for (const spec of specs) {
    const root = absolute(spec.value);
    if (spec.blocked || (format === "zcode" ? root !== file : !inside(root, file))) continue;
    if (format === "dsh" && spec.projection !== undefined && spec.projection !== projection) continue;
    try {
      const opts = { external: spec.external, legacyAlias: spec.legacyAlias };
      const rootStat = inspectPath(root, opts);
      const stat = root === file ? rootStat : inspectPath(file, opts);
      if (!stat.isFile() || stat.dev !== rootStat.dev || (root !== file && !rootStat.isDirectory())) continue;
      if (format !== "zcode" && (!historical || projection) &&
          stat.size > (projection ? maxProjectionBytes : maxTranscriptBytes)) continue;
      if (format === "zcode") sqliteSidecars(file);
      return { file, projection };
    } catch {
      // Missing, replaced, or inaccessible source files leave diagnostics empty.
    }
  }
}

function* jsonl(file, budget) {
  for (const { bytes } of splitFileLinesSync(file)) {
    if (!budget()) return;
    if (!bytes) continue;
    try { yield JSON.parse(bytes.toString("utf8")); }
    catch { /* A running client may leave a partially written line. */ }
  }
}

const positive = (n) => Number.isFinite(n) && n > 0;
const integer = (n) => Number.isSafeInteger(n) && n >= 0;
const timestamp = (value) => typeof value === "number" ? value : Date.parse(value);
const inRange = (at, from, to) => Number.isFinite(at) && at >= from && at < to;

function mergeTimingPhases(boundaries, detailed = false) {
  const phases = {};
  const timeline = [];
  const counts = phaseOrder.map(() => 0);
  let durationMs = 0, previous = 0;
  boundaries.sort((a, b) => a[0] - b[0]);
  for (const [at, index, change] of boundaries) {
    const ms = at - previous;
    const kind = phaseOrder[counts.findIndex((count) => count > 0)];
    if (ms > 0 && kind) {
      phases[kind] = (phases[kind] ?? 0) + ms;
      durationMs += ms;
      if (detailed) {
        const last = timeline.at(-1);
        if (last?.[0] === kind) last[1] += ms;
        else if (timeline.length <= 512) timeline.push([kind, ms]);
      }
    }
    counts[index] += change;
    previous = at;
  }
  return { phases, timeline, durationMs };
}

function timing(from, to) {
  const boundaries = [];
  let waitMs = 0, decodeMs = 0, decodeTokens = 0, hasTurnRange = false;
  function add(kind, start, end) {
    if (!positive(start) || !positive(end)) return;
    start = Math.max(from, start);
    end = Math.min(to, end);
    if (end <= start) return;
    if (kind === "wait") waitMs += end - start;
    if (kind === "other") hasTurnRange = true;
    const entry = phaseOrder.indexOf(kind);
    boundaries.push([start, entry, 1], [end, entry, -1]);
  }
  function generation(start, end, tokens) {
    if (start >= from && end <= to && positive(start) && end > start && integer(tokens)) {
      decodeTokens += tokens;
      decodeMs += end - start;
    }
  }
  function result({ requireTurnRange = false } = {}) {
    const { phases, timeline, durationMs } = mergeTimingPhases(boundaries, true);
    if (requireTurnRange && !hasTurnRange) return phases.tool ? { phases: { tool: phases.tool } } : {};
    const detailed = phases.tool || phases.reasoning || phases.arguments || phases.reply;
    return {
      ...(durationMs ? { durationMs } : {}),
      ...(waitMs ? { waitMs } : {}),
      ...(decodeMs && decodeTokens ? { speed: Math.round(decodeTokens * 10_000 / decodeMs) / 10 } : {}),
      ...(detailed ? { phases, ...(timeline.length <= 512 ? { timeline } : {}) } : {}),
    };
  }
  return { add, generation, result };
}

function toolTiming(clock) {
  const starts = new Map(), completed = new Set();
  function start(id, at) {
    if (typeof id === "string" && id && positive(at) && !starts.has(id) && !completed.has(id)) starts.set(id, at);
  }
  function finish(id, at) {
    const begin = starts.get(id);
    if (begin === undefined || !positive(at) || at < begin) return false;
    starts.delete(id);
    completed.add(id);
    clock.add("tool", begin, at);
    return true;
  }
  return { start, finish };
}

function codexMetrics(file, { session, from, to }, clock, budget) {
  let matched = path.basename(file, ".jsonl") === session, eligible = 0, context;
  let previousUsage;
  const turns = new Set();
  const tools = toolTiming(clock);
  for (const event of jsonl(file, budget)) {
    const payload = event?.payload;
    if (event?.type === "session_meta") {
      matched = (payload?.id ?? payload?.session_id) === session;
      if (!matched) return {};
    }
    const at = timestamp(event?.timestamp);
    if (!matched || !Number.isFinite(at)) continue;
    if (event.type === "response_item") {
      switch (payload?.type) {
        case "function_call":
        case "custom_tool_call":
          tools.start(payload.call_id, at);
          break;
        case "function_call_output":
        case "custom_tool_call_output":
          if (tools.finish(payload.call_id, at) && inRange(at, from, to)) eligible++;
          break;
        default:
          break;
      }
    }
    if (event.type !== "event_msg") continue;
    if (payload?.type === "task_complete" && !turns.has(payload.turn_id)) {
      if (payload.turn_id) turns.add(payload.turn_id);
      if (positive(payload.duration_ms)) {
        const start = at - payload.duration_ms;
        if (start < to && at > from) eligible++;
        clock.add("other", start, at);
        if (positive(payload.time_to_first_token_ms) && payload.time_to_first_token_ms <= payload.duration_ms)
          clock.add("wait", start, start + payload.time_to_first_token_ms);
      }
    }
    if (payload?.type !== "token_count") continue;
    const info = payload.info;
    const total = info?.total_token_usage;
    const usage = total && [total.input_tokens, total.cached_input_tokens, total.output_tokens,
      total.reasoning_output_tokens, total.total_tokens].join("/");
    if (usage && usage === previousUsage) continue;
    const used = info?.last_token_usage?.input_tokens;
    const limit = info?.model_context_window;
    previousUsage = usage;
    if (!inRange(at, from, to)) continue;
    eligible++;
    if (integer(used) && (!context || at >= context.at))
      context = { used, at, ...(positive(limit) ? { limit } : {}) };
  }
  const metrics = { ...clock.result({ requireTurnRange: true }), ...(context ? { context } : {}) };
  return matched ? { eligible, metrics } : {};
}

function claudeMetrics(file, { session, from, to }, clock, budget) {
  let matched = false, eligible = 0;
  const turns = new Set();
  const tools = toolTiming(clock);
  for (const event of jsonl(file, budget)) {
    if (event?.isSidechain || (event?.sessionId ?? path.basename(file, ".jsonl")) !== session) continue;
    matched = true;
    const end = timestamp(event?.timestamp);
    if ((event?.type === "assistant" || event?.type === "user") && Array.isArray(event.message?.content)) {
      for (const item of event.message.content) {
        if (event.type === "assistant" && item?.type === "tool_use") tools.start(item.id, end);
        if (event.type === "user" && item?.type === "tool_result" && tools.finish(item.tool_use_id, end) &&
            inRange(end, from, to)) eligible++;
      }
    }
    if (event?.type !== "system" || event.subtype !== "turn_duration") continue;
    const duration = event.durationMs ?? event.duration_ms;
    if (!positive(duration) || !positive(end) || end <= from || end - duration >= to ||
        (event.uuid && turns.has(event.uuid))) continue;
    if (event.uuid) turns.add(event.uuid);
    clock.add("other", end - duration, end);
    eligible++;
  }
  return matched ? { eligible, metrics: clock.result({ requireTurnRange: true }) } : {};
}

function* usageRows(db, table, { session, to }, budget) {
  const columns = sourceTableColumns(db, table);
  if (!columns.has("session_id") || !columns.has("started_at")) return;
  const optional = ["turn_id", "completed_at", "duration_ms", "first_token_at", "time_to_first_token_ms", "output_tokens"];
  if (table === "model_usage") optional.push("input_tokens");
  const select = optional.map((field) => columns.has(field) ? field : "NULL AS " + field);
  // Session ID is bound as a value. Restrict both iteration and returned
  // columns so rows elsewhere in the database or text payloads stay private.
  const rows = db.prepare(`SELECT started_at, ${select.join(", ")} FROM ${table}
    WHERE session_id=? AND started_at<? LIMIT ${maxRecords}`);
  for (const row of iterateRows(rows, session, to)) {
    if (!budget()) return;
    yield row;
  }
}

function zcodeParts(db, { session, from, to }, clock, budget) {
  const columns = sourceTableColumns(db, "part");
  if (!["session_id", "time_created", "data"].every((key) => columns.has(key))) return;
  const message = sourceTableColumns(db, "message");
  const canCheckRole = columns.has("message_id") && ["id", "session_id", "data"].every((key) => message.has(key));
  const join = canCheckRole ? "JOIN message m ON m.id=p.message_id AND m.session_id=p.session_id" : "";
  const assistantOnly = canCheckRole ? `AND json_extract(CASE WHEN json_valid(m.data) THEN m.data END,'$.role')='assistant'
    AND json_extract(CASE WHEN json_valid(m.data) THEN m.data END,'$.metadata.forkOrigin') IS NULL` : "";
  const rows = db.prepare(`WITH scoped AS (
    SELECT CASE WHEN length(p.data)<4194304 AND json_valid(p.data) THEN p.data END AS data
    FROM part p ${join} WHERE p.session_id=? AND p.time_created<? ${assistantOnly}
  ) SELECT json_extract(data,'$.type') AS type,
      json_extract(data,'$.time.start') AS start, json_extract(data,'$.time.end') AS finish
    FROM scoped WHERE type IN ('text', 'reasoning') AND finish>? LIMIT ${maxRecords}`);
  for (const row of iterateRows(rows, session, to, from)) {
    if (!budget()) return;
    clock.add(row.type === "reasoning" ? "reasoning" : "reply", row.start, row.finish);
  }
}

function zcodeMetrics(file, input, clock, budget) {
  const db = openSourceDatabase(file, 75);
  try {
    let eligible = 0, context;
    const modelWait = new Set();
    for (const table of ["model_usage", "turn_usage", "tool_usage"]) {
      for (const row of usageRows(db, table, input, budget)) {
        const start = row.started_at;
        const hasContext = table === "model_usage" && integer(row.input_tokens) && inRange(start, input.from, input.to);
        if (hasContext) {
          // The ZCode total already includes cache reads and writes.
          clock.context?.(start, row.input_tokens);
          if (!context || start >= context.at) context = { at: start, used: row.input_tokens };
          eligible++;
        }
        const end = row.completed_at ?? (positive(row.duration_ms) ? start + row.duration_ms : undefined);
        if (!positive(start) || !positive(end) || end < start || end <= input.from) continue;
        clock.add(table === "tool_usage" ? "tool" : "other", start, end);
        if (!hasContext) eligible++;
        if (table === "tool_usage") continue;
        const first = row.first_token_at ?? (positive(row.time_to_first_token_ms) ?
          start + row.time_to_first_token_ms : undefined);
        if (positive(first) && first >= start && first <= end) {
          if (table === "model_usage") {
            if (row.turn_id) modelWait.add(row.turn_id);
            clock.add("wait", start, first);
            clock.generation(first, end, row.output_tokens);
          } else if (!modelWait.has(row.turn_id) && row.turn_id) clock.add("wait", start, first);
        }
      }
    }
    if (eligible) zcodeParts(db, input, clock, budget);
    return { eligible, metrics: { ...clock.result(), ...(context ? { context } : {}) } };
  } finally {
    db.close();
  }
}

function projectionMetrics(file, input) {
  if (path.basename(file, ".json") !== input.session) return {};
  const fd = fs.openSync(file, sourceReadFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxProjectionBytes) return {};
    const buffer = Buffer.alloc(stat.size);
    for (let i = 0; i < buffer.length;) {
      const count = fs.readSync(fd, buffer, i, buffer.length - i, i);
      if (!count) return {};
      i += count;
    }
    const record = JSON.parse(buffer.toString("utf8"))?.record;
    return dshProjection(record, typeof input.window === "function" ?
      { ...input, ...input.window(record?.rows?.timeContext?.val?.lastMessageTime) } : input);
  } finally {
    fs.closeSync(fd);
  }
}

const readers = { codex: codexMetrics, claude: claudeMetrics, dsh: dshTranscript, zcode: zcodeMetrics };

function enrichSession({ source, session, from = 0, to = Number.MAX_SAFE_INTEGER, origins, totalTokens } = {}) {
  const format = formatOf(source);
  if (!formats.has(format) || typeof session !== "string" || !session || session.length > 1024 ||
      !Number.isFinite(from) || !Number.isFinite(to) || from >= to || !Array.isArray(origins) || !origins.length)
    return {};
  let specs;
  try {
    const provider = configuredProviders().find((item) => item.id === source && !item.disabled);
    if (!provider) return {};
    specs = probeOptions(provider).localPaths ?? [];
  } catch {
    return {};
  }
  const input = { session, from, to, totalTokens };
  const deadline = performance.now() + 1000;
  let records = 0, exhausted = false;
  const budget = () => {
    exhausted ||= ++records > maxRecords || performance.now() >= deadline;
    return !exhausted;
  };
  let best, projection;
  const seen = new Set();
  const files = [];
  for (const origin of origins.slice(0, 24)) {
    if (seen.size >= maxSources) break;
    const source = sourceFile(origin, specs, format);
    if (!source || seen.has(source.file)) continue;
    seen.add(source.file);
    files.push(source);
  }
  files.sort((a, b) => Number(b.projection) - Number(a.projection));
  for (const source of files) {
    if (exhausted) break;
    try {
      if (source.projection) {
        const candidate = projectionMetrics(source.file, input);
        if (!projection || (candidate.context?.at ?? 0) >= (projection.context?.at ?? 0)) projection = candidate;
        continue;
      }
      const candidate = readers[format](source.file, input, timing(from, to), budget);
      if (!exhausted && candidate.metrics && (!best || candidate.eligible > best.eligible)) best = candidate;
    } catch {
      // This is optional data. Source parser errors can contain local paths or
      // strings copied from transcripts, so they should not reach the caller.
    }
  }
  return { ...projection, ...best?.metrics };
}

module.exports = {
  enrichSession, sourceFile, mergeTimingPhases, phaseOrder, zcodeMetrics, projectionMetrics,
  maxRecords,
};
