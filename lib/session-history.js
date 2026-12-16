"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { pipeline } = require("node:stream/promises");
const { createZstdDecompress, constants: zstd } = require("node:zlib");
const { fileSignature, logIssue, sqliteSignature } = require("../providers/provider.js");
const { probeOptions } = require("./source-registry.js");
const { configuredProviders } = require("./source-config.js");
const { sourceReadFlags } = require("./source-paths.js");
const { iterateRows, openSourceDatabase } = require("./sqlite-rows.js");
const { dshReader } = require("./session-dsh-metrics.js");
const { boundedLines } = require("./ledger-json.js");
const {
  maxRecords, mergeTimingPhases, phaseOrder, projectionMetrics, sourceFile, zcodeMetrics,
} = require("./session-metrics.js");

const formats = new Set(["codex", "claude", "dsh", "zcode"]);
const chunkBytes = 64 * 1024;
const maxLineBytes = 32 * 1024 * 1024;
const defaultBatchBytes = 16 * 1024 * 1024;
const defaultRunBytes = 64 * 1024 * 1024;
const maxMs = 1000;
const completeRead = 1;
const deferredRead = 2;
const unsupportedRead = 3;
const dshAutomaticBytes = 64 * 1024 * 1024;
const dshMaintenanceBytes = 256 * 1024 * 1024;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const isTime = (n) => positive(n) && n <= 8.64e15;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const validId = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024;
const timeOf = (value) => typeof value === "number" ? Math.round(value) :
  typeof value === "string" ? Date.parse(value) : NaN;

function localWindow(at, shift = 0) {
  if (!isTime(at)) return {};
  const instant = new Date(at);
  const year = instant.getFullYear(), month = instant.getMonth(), dateOfMonth = instant.getDate() + shift;
  const day = new Date(year, month, dateOfMonth);
  const date = [day.getFullYear(), day.getMonth() + 1, day.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
  const from = day.getTime();
  return { date, from, to: +new Date(year, month, dateOfMonth + 1) };
}

function schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_history_files (
      file_id TEXT PRIMARY KEY, signature TEXT NOT NULL, complete INTEGER NOT NULL,
      progress TEXT NOT NULL, checked_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS session_history_days (
      file_id TEXT NOT NULL, date TEXT NOT NULL, source TEXT NOT NULL, key TEXT NOT NULL,
      day_start INTEGER NOT NULL, day_end INTEGER NOT NULL, rank INTEGER NOT NULL, metrics TEXT NOT NULL,
      PRIMARY KEY(file_id,date,source,key));
    CREATE INDEX IF NOT EXISTS session_history_range ON session_history_days(date,source,key);
    CREATE TABLE IF NOT EXISTS session_history_changes (
      date TEXT PRIMARY KEY, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS session_history_update ON session_history_changes(updated_at,date);
  `);
}

function sessionHistoryChangedOutside(db, { from, to, since }) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_history_changes'").get()) return false;
  return !!db.prepare(`SELECT 1 FROM session_history_changes
    WHERE updated_at>? AND (date<? OR date>?) LIMIT 1`).get(since, from, to);
}

function* readSessionHistory(db, { from, to }) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_history_days'").get()) return;
  const rows = db.prepare(`SELECT date,source,key,day_start AS dayStart,day_end AS dayEnd,metrics
    FROM session_history_days WHERE date BETWEEN ? AND ?
    ORDER BY date,source,key,rank DESC,file_id`);
  let group;
  for (const { metrics, ...row } of iterateRows(rows, from, to)) {
    if (!group || group.date !== row.date || group.source !== row.source || group.key !== row.key) {
      if (group) yield group;
      group = row;
    }
    const { context, ...timing } = JSON.parse(metrics);
    if (!group.durationMs && !group.phases && Object.keys(timing).length) Object.assign(group, timing);
    if (context && context.at >= group.dayStart && context.at < group.dayEnd &&
        (!group.context || context.at > group.context.at)) group.context = context;
  }
  if (group) yield group;
}

function dailyClocks(state, span) {
  function get(key, at) {
    const local = localWindow(at);
    const days = state[key] ??= {};
    return days[local.date] ??= { start: local.from, end: local.to, phases: {} };
  }
  function split(begin, finish, observe) {
    if (!isTime(begin) || !isTime(finish)) return;
    const until = Math.min(span.to, finish);
    for (let at = Math.max(begin, span.from); at < until;) {
      const end = Math.min(until, localWindow(at).to);
      observe(at, end);
      at = end;
    }
  }
  return (key) => {
    function add(kind, start, end) {
      split(timeOf(start), timeOf(end), (from, to) => {
        const bucket = get(key, from);
        (bucket.phases[kind] ??= []).push([from, to]);
      });
    }
    function generation(start, end, tokens) {
      if (!positive(tokens)) return;
      start = timeOf(start);
      end = timeOf(end);
      split(start, end, (from, to) => {
        const bucket = get(key, from);
        bucket.decodeMs = (bucket.decodeMs ?? 0) + to - from;
        const proportional = (at) => Math.floor(tokens * ((at - start) / (end - start)));
        bucket.decodeTokens = (bucket.decodeTokens ?? 0) + proportional(to) - proportional(from);
      });
    }
    function context(at, used, limit) {
      at = timeOf(at);
      if (!isTime(at) || at < span.from || at >= span.to || !Number.isSafeInteger(used) || used < 0) return;
      const day = get(key, at);
      if (!day.context || at >= day.context.at)
        day.context = { at, used, ...(positive(limit) ? { limit } : {}) };
    }
    return { add, generation, context, result: () => ({}) };
  };
}

function compactRanges(ranges) {
  ranges.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [start, end] of ranges) {
    const previous = out.at(-1);
    if (previous && previous[1] >= start) previous[1] = Math.max(previous[1], end);
    else out.push([start, end]);
  }
  return out;
}

function summarize(day, turnsRequired) {
  const boundaries = [];
  for (const [kind, ranges] of Object.entries(day.phases)) {
    const id = phaseOrder.indexOf(kind);
    for (const [start, end] of ranges) boundaries.push([start, id, 1], [end, id, -1]);
  }
  const { phases, durationMs } = mergeTimingPhases(boundaries);
  const waitMs = day.phases.wait?.reduce((sum, [start, end]) => sum + end - start, 0);
  const context = day.context ? { context: day.context } : {};
  if (turnsRequired && !day.phases.other)
    return { ...context, ...(phases.tool ? {
      phases: { tool: phases.tool }, startMs: boundaries[0][0], endMs: boundaries.at(-1)[0],
    } : {}) };
  return {
    ...context,
    ...(durationMs ? {
      durationMs, phases, startMs: boundaries[0][0], endMs: boundaries.at(-1)[0],
    } : {}),
    ...(waitMs ? { waitMs } : {}),
    ...(day.decodeMs ? { decodeMs: day.decodeMs, decodeTokens: day.decodeTokens } : {}),
  };
}

function fileState(state, key) {
  return state.parsers[key] ??= { turns: {}, calls: {} };
}

function parseJsonEvents(input, keyOf, state, track, since) {
  const fallback = path.basename(input.file, ".jsonl");
  let lastId, lastKey;
  const keyFor = (id) => {
    if (!validId(id)) return;
    if (id !== lastId) [lastId, lastKey] = [id, keyOf(id)];
    return lastKey;
  };
  function tool(kind, id, at, parser, clock) {
    if (!validId(id) || !isTime(at)) return;
    const ref = hash(id);
    const start = parser.calls[ref];
    if (kind === "start") {
      if (start === undefined) parser.calls[ref] = at;
    } else if (start > 0 && at >= start) {
      parser.calls[ref] = -at;
      clock.add("tool", start, at);
    }
  }
  function turn(ref, at, duration, wait, parser, clock) {
    duration = typeof duration === "number" ? Math.round(duration) : NaN;
    wait = typeof wait === "number" ? Math.round(wait) : NaN;
    if (!positive(duration) || !isTime(at) || at < since) return;
    if (validId(ref)) {
      const key = hash(ref);
      if (parser.turns[key]) return;
      parser.turns[key] = at;
    }
    const start = at - duration;
    clock.add("other", start, at);
    if (positive(wait) && wait <= duration) clock.add("wait", start, start + wait);
  }
  return (event) => {
    const type = event?.type;
    const at = timeOf(event?.timestamp);
    if (input.format === "codex") {
      const data = event?.payload;
      if (type === "session_meta") {
        state.session = keyFor(data?.id ?? data?.session_id) ?? state.session;
        return;
      }
      if (!isTime(at) || (type !== "event_msg" && type !== "response_item")) return;
      const key = state.session ?? keyFor(fallback);
      const parser = fileState(state, key);
      const clock = track(key);
      switch (data?.type) {
        case "function_call":
        case "custom_tool_call":
          if (type === "response_item") tool("start", data.call_id, at, parser, clock);
          break;
        case "function_call_output":
        case "custom_tool_call_output":
          if (type === "response_item") tool("end", data.call_id, at, parser, clock);
          break;
        case "task_complete":
          if (type === "event_msg") turn(data.turn_id, at, data.duration_ms, data.time_to_first_token_ms, parser, clock);
          break;
        case "token_count": {
          if (type !== "event_msg") break;
          const total = data.info?.total_token_usage;
          const counters = total && [total.input_tokens, total.cached_input_tokens, total.output_tokens,
            total.reasoning_output_tokens, total.total_tokens].map((n) => positive(n) ? n : 0).join("/");
          if (counters && counters === parser.previousUsage) break;
          parser.previousUsage = counters ?? null;
          clock.context(at, data.info?.last_token_usage?.input_tokens, data.info?.model_context_window);
          break;
        }
        default:
          break;
      }
    } else {
      if (!isTime(at) || event.isSidechain || !["assistant", "user", "system"].includes(type)) return;
      const key = keyFor(event.sessionId ?? fallback);
      if (!key) return;
      const parser = fileState(state, key);
      const clock = track(key);
      if (type === "system" && event.subtype === "turn_duration")
        turn(event.uuid, at, event.durationMs ?? event.duration_ms, 0, parser, clock);
      const usage = event.message?.usage;
      if (type === "assistant" && usage && Number.isSafeInteger(usage.input_tokens)) {
        const amounts = [usage.input_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0];
        if (amounts.every((n) => Number.isSafeInteger(n) && n >= 0))
          clock.context(at, amounts.reduce((sum, count) => sum + count, 0));
      }
      if ((type === "assistant" || type === "user") && Array.isArray(event.message?.content)) {
        for (const item of event.message.content) {
          if (type === "assistant" && item?.type === "tool_use") tool("start", item.id, at, parser, clock);
          if (type === "user" && item?.type === "tool_result") tool("end", item.tool_use_id, at, parser, clock);
        }
      }
    }
  };
}

async function prefixProbe(handle, offset) {
  const sample = 4096;
  const bytes = Buffer.alloc(Math.min(offset, sample * 2));
  const head = Math.min(bytes.length, sample);
  const tail = bytes.length - head;
  const read = async (start, length, at) => {
    if (!length) return;
    if ((await handle.read(bytes, start, length, at)).bytesRead !== length) throw new Error("short transcript read");
  };
  await read(0, head, 0);
  await read(head, tail, offset - tail);
  return hash(bytes);
}

function parseLine(pieces, length, observe) {
  if (!length || length > maxLineBytes) return;
  let event;
  try {
    const bytes = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, length);
    event = JSON.parse(bytes.toString("utf8"));
  } catch {
    return;
  }
  observe(event);
}

async function readJsonChunk(input, previous, span, keyOf, budget, bytes) {
  const handle = await fs.promises.open(input.file, sourceReadFlags);
  try {
    const stat = await handle.stat({ bigint: true });
    const [device, inode] = input.signature.split(":");
    if (!stat.isFile() || String(stat.dev) !== device || String(stat.ino) !== inode)
      throw new Error("transcript changed");
    const { dev, ino } = stat;
    const size = Number(stat.size);
    let prior = previous?.cursor;
    if (!prior || input.rewrite || prior.dev !== String(dev) || prior.ino !== String(ino) ||
        prior.offset > size || (previous.signature !== input.signature && size <= prior.size) ||
        await prefixProbe(handle, prior.offset) !== prior.probe) prior = undefined;
    const state = prior?.state ?? { parsers: {}, days: {} };
    let offset = prior?.offset ?? 0, skipping = prior?.skipping ?? false;
    const observe = parseJsonEvents(input, keyOf, state, dailyClocks(state.days, span), span.from);
    let position = offset, pieces = [], length = 0;
    const target = offset + bytes;
    while (position < size && (position < target && budget() || length > 0)) {
      const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, size - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) throw new Error("short transcript read");
      const chunk = buffer.subarray(0, bytesRead);
      let start = 0, stopped = false;
      for (let lf = chunk.indexOf(10); lf >= 0; lf = chunk.indexOf(10, start)) {
        if (!skipping) {
          if (lf > start) pieces.push(chunk.subarray(start, lf));
          parseLine(pieces, length + lf - start, observe);
        }
        start = lf + 1;
        pieces = [];
        length = 0;
        skipping = false;
        offset = position + start;
        if (offset >= target || !budget()) {
          stopped = true;
          break;
        }
      }
      if (stopped) {
        position = offset;
        break;
      }
      position += bytesRead;
      if (start < chunk.length && !skipping) {
        length += chunk.length - start;
        if (length <= maxLineBytes) pieces.push(chunk.subarray(start));
        else { pieces = []; length = 0; skipping = true; }
      }
      if (skipping) offset = position;
    }
    const after = await handle.stat({ bigint: true });
    if (after.size < stat.size || (after.size === stat.size && after.mtimeNs !== stat.mtimeNs))
      throw new Error("transcript changed");
    if (position >= size && length) {
      // A valid final line is visible before the writer appends LF. Keep the
      // cursor at the previous LF so an extended tail can be replayed.
      const published = structuredClone(state);
      parseLine(pieces, length, parseJsonEvents(input, keyOf, published, dailyClocks(published.days, span), span.from));
      return { state: published, cursorState: state, stat, offset, skipping, read: position - (prior?.offset ?? 0),
        probe: await prefixProbe(handle, offset), complete: true };
    }
    return { state, cursorState: state, stat, offset, skipping, read: position - (prior?.offset ?? 0),
      probe: await prefixProbe(handle, offset), complete: position >= size };
  } finally {
    await handle.close();
  }
}

async function readDsh(input, span, keyOf, budget, maintenance) {
  const days = {};
  if (input.projection) {
    const session = path.basename(input.file, ".json");
    let window;
    let metrics;
    try {
      metrics = projectionMetrics(input.file, { session, window(at) {
        window = localWindow(at);
        return window;
      } });
    } catch (error) {
      if (error instanceof SyntaxError) return { complete: unsupportedRead };
      throw error;
    }
    const { from: start, to: end, date } = window ?? {};
    // The projection lacks dated spans. Its lifetime measure only belongs
    // to one day when creation and last activity are within the same day.
    if (start >= span.from && start < span.to) {
      const { context, durationMs, waitMs, decodeMs, decodeTokens } = metrics;
      days[keyOf(session)] = { [date]: { start, end, projected: {
        ...(context ? { context: { at: context.at, used: context.used,
          ...(context.limit ? { limit: context.limit } : {}) } } : {}),
        ...(durationMs ? { durationMs } : {}),
        ...(waitMs ? { waitMs } : {}),
        ...(decodeMs && decodeTokens ? { decodeMs, decodeTokens } : {}),
      } } };
    }
    return { days };
  }
  const track = dailyClocks(days, span);
  let clock;
  const reader = dshReader({
    ...span,
    matchSession(id) {
      if (!validId(id)) return false;
      clock = track(keyOf(id));
      return true;
    },
    collectContext: (...args) => clock.context(...args),
  }, {
    add: (...args) => clock.add(...args),
    generation: (...args) => clock.generation(...args),
    result: () => ({}),
  });
  const allowed = maintenance ? dshMaintenanceBytes : dshAutomaticBytes;
  const maxEvents = maintenance ? 500_000 : maxRecords;
  const limit = { complete: maintenance ? unsupportedRead : deferredRead };
  const lines = boundedLines();
  let decoded = 0, records = 0;
  function handleLine({ bytes }) {
    if (!bytes) return true;
    const text = bytes.toString("utf8").trim();
    if (!text) return true;
    if (++records > maxEvents) return false;
    const event = JSON.parse(text);
    if (!event || typeof event !== "object" || !reader.observe(event))
      throw new SyntaxError("invalid DSH event");
    return true;
  }
  const file = await fs.promises.open(input.file, sourceReadFlags);
  let stream, decode, run;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return { complete: unsupportedRead };
    if (stat.size > allowed) return limit;
    stream = file.createReadStream({ autoClose: false });
    decode = createZstdDecompress({ params: { [zstd.ZSTD_d_windowLogMax]: 25 } });
    run = pipeline(stream, decode);
    run.catch(() => {});
    for await (const chunk of decode) {
      decoded += chunk.length;
      if (decoded > allowed) return limit;
      if (!budget()) return { complete: deferredRead };
      for (const line of lines.push(chunk)) {
        if (!handleLine(line)) return limit;
      }
    }
    await run;
    for (const line of lines.finish()) {
      if (!handleLine(line)) return limit;
    }
    return clock ? { days } : { complete: unsupportedRead };
  } catch (error) {
    if (error instanceof SyntaxError || error.code === "Z_BUF_ERROR" || error.code?.startsWith("ZSTD"))
      return { complete: unsupportedRead };
    throw error;
  } finally {
    stream?.destroy();
    decode?.destroy();
    await run?.catch(() => {});
    await file.close();
  }
}

function zcodeSessions(file, { from, to }, offset) {
  const db = openSourceDatabase(file, 75);
  try {
    return db.prepare(`SELECT DISTINCT session_id AS session FROM model_usage
      WHERE started_at>=? AND started_at<? AND session_id IS NOT NULL
      ORDER BY session_id LIMIT 16 OFFSET ?`).all(from, to, offset);
  } finally {
    db.close();
  }
}

function readZcode(input, previous, span, keyOf, budget) {
  const offset = previous?.complete ? 0 : previous?.offset ?? 0;
  const generation = offset > 0 ? previous.generation : input.signature;
  const sessions = zcodeSessions(input.file, span, offset);
  const days = {};
  let processed = 0;
  for (const { session } of sessions) {
    if (!budget()) break;
    processed++;
    if (!validId(session)) continue;
    const key = keyOf(session);
    const clock = dailyClocks(days, span)(key);
    let records = 0, exhausted = false;
    zcodeMetrics(input.file, { session, ...span }, clock, () => !(exhausted ||= !budget() || ++records > maxRecords));
    // Avoid publishing a truncated session. A session we started near the
    // deadline gets a fresh budget on the next run.
    if (exhausted) {
      delete days[key];
      if (processed > 1 && !budget()) {
        processed--;
        break;
      }
    } else days[key] ??= {};
  }
  const end = processed === sessions.length && sessions.length < 16;
  return { days, offset: end ? 0 : offset + processed,
    complete: end && generation === input.signature, generation };
}

function prune(state, span) {
  const { from, date } = span;
  for (const [key, days] of Object.entries(state.days)) {
    for (const [day, bucket] of Object.entries(days)) {
      if (day < date) delete days[day];
      else for (const [phase, ranges] of Object.entries(bucket.phases)) bucket.phases[phase] = compactRanges(ranges);
    }
    if (!Object.keys(days).length) delete state.days[key];
  }
  for (const parser of Object.values(state.parsers)) {
    for (const [key, at] of Object.entries(parser.turns)) {
      if (at < from) delete parser.turns[key];
    }
    for (const [key, at] of Object.entries(parser.calls)) {
      if (Math.abs(at) < from) delete parser.calls[key];
    }
  }
}

function write(db, id, source, prior, progress, days, span, format, projection, bySession = false) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db.prepare("SELECT * FROM session_history_files WHERE file_id=?").get(id);
    if (current?.checked_at !== prior?.checked_at || current?.signature !== prior?.signature ||
        current?.complete !== prior?.complete || current?.progress !== prior?.progress) {
      db.exec("ROLLBACK");
      return;
    }
    if (days) {
      const previous = db.prepare(`SELECT date,key,day_start,day_end,rank,metrics
        FROM session_history_days WHERE file_id=? AND date>=?`).all(id, span.date);
      const stale = new Map(previous.filter(({ key }) => !bySession || Object.hasOwn(days, key))
        .map((row) => [row.date + ":" + row.key, row]));
      const save = db.prepare("INSERT OR REPLACE INTO session_history_days VALUES(?,?,?,?,?,?,?,?)");
      const remove = db.prepare("DELETE FROM session_history_days WHERE file_id=? AND date=? AND source=? AND key=?");
      const mark = db.prepare(`INSERT INTO session_history_changes VALUES(?,?)
        ON CONFLICT(date) DO UPDATE SET updated_at=max(updated_at,excluded.updated_at)`);
      const updatedAt = Number(db.prepare("SELECT value FROM settings WHERE key='last_sync'").get()?.value ?? 0);
      const stamp = span.updatedAt ? Math.max(span.updatedAt, updatedAt) : Date.now();
      for (const [key, buckets] of Object.entries(days)) {
        for (const [date, day] of Object.entries(buckets)) {
          const metrics = day.projected ?? summarize(day, format === "codex" || format === "claude");
          if (!Object.keys(metrics).length) continue;
          const rank = projection ? 0 : (metrics.durationMs ?? metrics.phases?.tool ?? 0) + 1;
          const payload = JSON.stringify(metrics);
          const rowKey = date + ":" + key;
          const old = stale.get(rowKey);
          stale.delete(rowKey);
          if (old?.day_start === day.start && old.day_end === day.end && old.rank === rank && old.metrics === payload) continue;
          save.run(id, date, source, key, day.start, day.end, rank, payload);
          mark.run(date, stamp);
        }
      }
      for (const row of stale.values()) {
        remove.run(id, row.date, source, row.key);
        mark.run(row.date, stamp);
      }
    }
    const { signature, complete, ...state } = progress;
    db.prepare("INSERT OR REPLACE INTO session_history_files VALUES(?,?,?,?,?)")
      .run(id, signature, Number(complete), JSON.stringify(state), Date.now());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function sessionHistoryInput(now = Date.now()) {
  const inputs = new Map();
  const start = localWindow(now, -89);
  const span = { date: start.date, from: start.from, to: localWindow(now).to };
  function add(provider, origin, signature, rewrite = false) {
    const { id: source, format } = provider;
    if (!formats.has(format) || !signature) return;
    const [dev, ino, size, modified, changed] = signature.split("|")[0].split(":");
    if (![dev, ino, size, modified, changed].every((part) => /^\d+$/.test(part ?? ""))) return;
    if (format !== "zcode" && Math.max(Number(modified), Number(changed)) / 1e6 < span.from) return;
    const key = JSON.stringify([source, origin]);
    const prior = inputs.get(key);
    inputs.set(key, { provider, origin, signature, rewrite: rewrite || prior?.rewrite, source, format });
  }
  return { add, span, inputs };
}

async function syncSessionHistory(db, pending, {
  time = maxMs, bytes = defaultRunBytes, batch = defaultBatchBytes, maintenance = false,
} = {}) {
  if (!pending.inputs.size) return;
  const { sessionId } = require("./session-report.js");
  const device = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  const wait = db.prepare("PRAGMA busy_timeout").get().timeout;
  db.exec("PRAGMA busy_timeout=0");
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_history_changes'").get()) schema(db);
    const settled = (row, signature) => row?.signature === signature &&
      (row.complete === completeRead || row.complete === unsupportedRead ||
        (row.complete === deferredRead && !maintenance));
    const status = db.prepare("SELECT signature,complete,checked_at FROM session_history_files WHERE file_id=?");
    const candidates = [];
    for (const [identity, input] of pending.inputs) {
      const id = hash(identity);
      const prior = status.get(id);
      if (settled(prior, input.signature)) continue;
      candidates.push({ id, input, checkedAt: prior?.checked_at ?? 0 });
    }
    candidates.sort((a, b) => a.checkedAt - b.checkedAt);
    const find = db.prepare("SELECT * FROM session_history_files WHERE file_id=?");
    const postpone = db.prepare(`INSERT INTO session_history_files VALUES(?,'',0,'{}',?)
      ON CONFLICT(file_id) DO UPDATE SET checked_at=excluded.checked_at
      WHERE session_history_files.checked_at=?`);
    const expires = performance.now() + time;
    const budget = () => performance.now() < expires;
    for (const { id, input } of candidates) {
      if (!budget() || bytes <= 0) break;
      const { source, format, origin, provider, signature } = input;
      const prior = find.get(id);
      if (settled(prior, signature)) continue;
      try {
        const file = sourceFile(origin, probeOptions(provider).localPaths ?? [], format, true);
        if (!file) continue;
        const keyOf = (session) => sessionId(device, source, session);
        const previous = prior && { ...JSON.parse(prior.progress), signature: prior.signature, complete: !!prior.complete };
        let days, progress, more = false;
        if (format === "dsh") {
          if (expires - performance.now() < 200) break;
          const result = await readDsh({ ...input, ...file }, pending.span, keyOf, budget, maintenance);
          if (fileSignature(file.file) !== signature) {
            postpone.run(id, Date.now(), prior?.checked_at ?? 0);
            continue;
          }
          days = result.days;
          progress = { signature, complete: result.complete ?? completeRead };
        } else if (format === "zcode") {
          const next = readZcode({ ...input, ...file }, previous, pending.span, keyOf, budget);
          if (sqliteSignature(file.file) !== signature) {
            postpone.run(id, Date.now(), prior?.checked_at ?? 0);
            continue;
          }
          days = next.days;
          more = !next.complete && next.offset > (previous?.offset ?? 0);
          progress = { signature, complete: next.complete, offset: next.offset, generation: next.generation };
        } else {
          const next = await readJsonChunk({ ...input, ...file }, previous, pending.span, keyOf, budget, Math.min(bytes, batch));
          bytes -= next.read;
          more = next.read > 0 && !next.complete;
          const { offset, skipping, complete, probe } = next;
          const { dev, ino, size } = next.stat;
          prune(next.cursorState, pending.span);
          if (complete) {
            if (next.state !== next.cursorState) prune(next.state, pending.span);
            days = next.state.days;
          }
          progress = { signature, complete, cursor: { dev: String(dev), ino: String(ino), size: Number(size),
            offset, skipping, probe, state: next.cursorState } };
        }
        write(db, id, source, prior, progress, days, pending.span, format, file.projection, format === "zcode");
        // Let other files take their turn, then use any remaining byte and time
        // budget on another chunk of this transcript.
        if (more) candidates.push({ id, input: { ...input, rewrite: false } });
      } catch {
        // A diagnostic failure must leave the existing metrics and token ledger intact.
        logIssue({ source, code: "session-history-read-failed" });
        postpone.run(id, Date.now(), prior?.checked_at ?? 0);
      }
    }
  } finally {
    db.exec("PRAGMA busy_timeout=" + wait);
  }
}

// A local maintenance run uses only diagnostics readers. It does not replay
// token evidence, run price lookups, or update the collection timestamp.
async function backfillSessionHistory(db, { time = 60_000, bytes = 1024 * 1024 * 1024 } = {}) {
  const pending = sessionHistoryInput();
  for (const provider of configuredProviders()) {
    if (provider.disabled || !formats.has(provider.format)) continue;
    const discoveryError = () => logIssue({ source: provider.id, code: "session-history-discovery-failed" });
    try {
      for await (const input of provider.discover({ discoveryError })) {
        try {
          input.validate?.();
          pending.add(provider, input.origin, provider.signature ? provider.signature(input) : fileSignature(input.file));
        } catch {
          discoveryError();
        }
      }
    } catch {
      discoveryError();
    }
  }
  await syncSessionHistory(db, pending, { time, bytes, maintenance: true });
  const discovered = pending.inputs.size;
  const hasHistory = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_history_files'").get();
  if (!hasHistory) return { discovered, completed: 0, pending: discovered, unsupported: 0, coverage: [] };
  const status = db.prepare("SELECT signature,complete FROM session_history_files WHERE file_id=?");
  let completed = 0, unsupported = 0;
  for (const [identity, input] of pending.inputs) {
    const row = status.get(hash(identity));
    if (row?.signature !== input.signature) continue;
    if (row.complete === completeRead) completed++;
    if (row.complete === unsupportedRead) unsupported++;
  }
  const coverage = db.prepare(`SELECT source, MIN(date) AS firstDay, MAX(date) AS lastDay,
    COUNT(DISTINCT date) AS days, COUNT(DISTINCT key) AS sessions, COUNT(*) AS sessionDays
    FROM session_history_days GROUP BY source ORDER BY source`).all();
  return { discovered, completed, pending: discovered - completed - unsupported, unsupported, coverage };
}

module.exports = {
  readSessionHistory, sessionHistoryChangedOutside, sessionHistoryInput, syncSessionHistory, backfillSessionHistory,
};
