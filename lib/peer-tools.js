"use strict";

const path = require("node:path");
const { createHash } = require("node:crypto");
const { dbPath } = require("./ledger-store.js");
const { dayBounds } = require("./ledger-query.js");
const { createSecretBox } = require("./linked-vault.js");
const { sessionId } = require("./session-report.js");
const { isLedgerId } = require("./snapshot.js");
const { formatOf } = require("./source-config.js");
const { localDate } = require("./task-history.js");
const { iterateRows } = require("./sqlite-rows.js");

const dayMs = 86_400_000;
const maxBytes = 6 * 1024 * 1024;
const maxRows = 60_000;
const maxBins = 4096;
const kinds = ["builtin", "mcp", "skill", "subagent"];
const slug = /^[\w.:-]+$/;
const serverSlug = /^[\w.-]+$/;
const skillSlug = /^[\p{L}\p{M}\p{N}_.:-]+$/u;
const callFields = {
  calls: "calls", errors: "errors", retryStreaks: "retry_streaks", retryCalls: "retry_calls",
  dupReads: "dup_reads", dupBytes: "dup_bytes", resultBytes: "result_bytes", imageCount: "image_count",
  schemaLoads: "schema_loads", assocRequests: "assoc_requests", assocInput: "assoc_input",
  assocCacheRead: "assoc_cache_read", assocCacheWrite: "assoc_cache_write", assocOutput: "assoc_output",
};
const sessionFields = {
  firstAt: "first_at", lastAt: "last_at", turn1Input: "turn1_input", maxInput: "max_input",
  requests: "requests", compactDrops: "compact_drops", cacheRebuilds: "cache_rebuilds",
  cacheRebuildTokens: "cache_rebuild_tokens", modelSwitches: "model_switches",
  preEditSearchTurns: "pre_edit_search_turns", subagentCalls: "subagent_calls", workflowSig: "workflow_sig",
};
const sessionColumns = Object.values(sessionFields);
const totalSessionColumns = ["requests", "compact_drops", "cache_rebuilds", "cache_rebuild_tokens",
  "model_switches", "subagent_calls"];

const invalid = () => new Error("Invalid private tool statistics.");
const oversized = () => new Error("Private tool statistics exceed the snapshot budget.");
const tuple = (value, length) => Array.isArray(value) && value.length === length;
const count = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000_000;
const day = (time) => new Date(time).toISOString().slice(0, 10);
const sourceId = (value) => typeof value === "string" && /^[a-z0-9-]{1,64}$/.test(value) && Boolean(formatOf(value));
const sessionHash = (value) => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const insideDays = (value, from, to) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  value >= from && value <= to && Number.isFinite(Date.parse(value)) && day(Date.parse(value)) === value;

function hasTable(db, table) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

function reportTime(report) {
  const { ledger_id: ledgerId, lastSync, revision } = report ?? {};
  const at = typeof lastSync === "string" && Date.parse(lastSync);
  if (!isLedgerId(ledgerId) || !Number.isSafeInteger(at) || at <= 0 || !Number.isSafeInteger(revision) || revision < 1)
    throw invalid();
  return at;
}

function identifier(value, pattern, maxLength) {
  return typeof value === "string" && value.length <= maxLength && value === value.trim() &&
    value !== "." && value !== ".." && pattern.test(value);
}

function mcpName(value) {
  if (typeof value !== "string" || value.length > 201) return false;
  const [server, tool, extra] = value.split("/");
  return extra === undefined && identifier(server, serverSlug, 80) && identifier(tool, slug, 120);
}

function toolName(kind, value) {
  if (kind === 1) return mcpName(value);
  if (kind === 2) return identifier(value, skillSlug, 128);
  return (kind === 0 || kind === 3) && identifier(value, slug, 160);
}

function workflowPart(part, truncated) {
  if (part.startsWith("mcp:")) {
    const name = part.slice(4);
    return mcpName(name) || (truncated && (!name || identifier(name.replace(/\/$/, ""), serverSlug, 80)));
  }
  if (part.startsWith("skill:")) return identifier(part.slice(6), skillSlug, 128) || (truncated && part === "skill:");
  return identifier(part, slug, 160) || (truncated && !part);
}

function workflow(value) {
  if (value === null) return true;
  if (typeof value !== "string" || value.length > 157) return false;
  const [hash, label, extra] = value.split("|");
  if (extra !== undefined || !/^[0-9a-f]{16}$/.test(hash) || !label) return false;
  const parts = label.split(">");
  if (parts.length > 6 || !parts.every((part, i) => workflowPart(part, label.length === 140 && i === parts.length - 1)))
    return false;
  return createHash("sha256").update(label).digest("hex").slice(0, 16) === hash;
}

function validHistogram(hist) {
  if (!Array.isArray(hist) || hist.length > maxBins) return false;
  let previous = -1;
  for (const bin of hist) {
    if (!tuple(bin, 2) || !count(bin[0]) || bin[0] <= previous || !count(bin[1]) || !bin[1]) return false;
    previous = bin[0];
  }
  return true;
}

function validTop(top) {
  return Array.isArray(top) && top.length <= 5 && [...top].every((size, i) => count(size) && (!i || top[i - 1] >= size));
}

function validSession(values, minTime, at) {
  const [firstAt, lastAt, firstInput, maxInput, ...stats] = values;
  const signature = stats.pop();
  return Number.isSafeInteger(firstAt) && firstAt >= 0 && firstAt <= lastAt &&
    Number.isSafeInteger(lastAt) && lastAt >= minTime && lastAt <= at &&
    (firstInput === null || count(firstInput)) && (maxInput === null || count(maxInput)) &&
    stats.every(count) && workflow(signature);
}

function knownOnce(seen, row, n) {
  const key = JSON.stringify(row.slice(0, n));
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

function checkPeerTools(payload, report) {
  const at = reportTime(report);
  if (!tuple(payload, 5)) throw invalid();
  const [version, to, sessions, calls, skillEvents] = payload;
  if (version !== 1 || !insideDays(to, day(at - 12 * 3_600_000), day(at + 14 * 3_600_000)) ||
      ![sessions, calls, skillEvents].every(Array.isArray)) throw invalid();
  if (sessions.length + calls.length + skillEvents.length > maxRows) throw oversized();
  const fromTime = Date.parse(to) - 89 * dayMs;
  const from = day(fromTime);
  // A sender's local midnight may precede that day's UTC midnight by up to 14 hours.
  const minTime = fromTime - 14 * 3_600_000;
  const seen = new Set();
  for (const row of sessions) {
    if (!tuple(row, 14) || !sourceId(row[0]) || !sessionHash(row[1]) ||
        !validSession(row.slice(2), minTime, at) || !knownOnce(seen, row, 2)) throw invalid();
  }
  seen.clear();
  for (const row of calls) {
    if (!tuple(row, 21) || !sourceId(row[0]) || !sessionHash(row[1]) || !insideDays(row[2], from, to) ||
        !toolName(row[3], row[4]) || ![...row.slice(5, 19)].every(count) || !validHistogram(row[19]) ||
        !validTop(row[20]) || !knownOnce(seen, row, 5)) throw invalid();
  }
  seen.clear();
  for (const row of skillEvents) {
    if (!tuple(row, 6) || !sourceId(row[0]) || (row[1] !== null && !sessionHash(row[1])) ||
        !insideDays(row[2], from, to) || (row[3] !== 0 && row[3] !== 1) ||
        !identifier(row[4], skillSlug, 128) || !count(row[5]) || !row[5] || !knownOnce(seen, row, 5)) throw invalid();
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > maxBytes) throw oversized();
}

function toolSessions(db, ledgerId, start, at) {
  const sessions = new Map();
  if (!hasTable(db, "tool_sessions")) return sessions;
  const columns = sessionColumns.join(",");
  const rows = iterateRows(db.prepare(`SELECT source,session,${columns} FROM tool_sessions
    WHERE last_at BETWEEN ? AND ? ORDER BY first_at,file_id`), start, at);
  for (const row of rows) {
    if (!sourceId(row.source) || typeof row.session !== "string" || !row.session) continue;
    if (!workflow(row.workflow_sig)) row.workflow_sig = null;
    const values = sessionColumns.map((column) => row[column]);
    if (!validSession(values, start, at)) continue;
    const hash = sessionId(ledgerId, row.source, row.session);
    const key = `${row.source}:${hash}`;
    const previous = sessions.get(key);
    if (!previous) {
      if (sessions.size >= maxRows) throw oversized();
      sessions.set(key, { ...row, hash });
      continue;
    }
    if (!previous.first_at && row.first_at > 0) {
      previous.first_at = row.first_at;
      previous.turn1_input = row.turn1_input;
    }
    previous.last_at = Math.max(previous.last_at, row.last_at);
    if (row.max_input !== null) previous.max_input = Math.max(previous.max_input ?? 0, row.max_input);
    for (const column of totalSessionColumns) previous[column] += row[column];
    previous.pre_edit_search_turns = Math.max(previous.pre_edit_search_turns, row.pre_edit_search_turns);
    previous.workflow_sig ??= row.workflow_sig;
  }
  return sessions;
}

function readSizes(json) {
  let values;
  try { values = JSON.parse(json); } catch { return { hist: [], top: [] }; }
  const top = validTop(values?.top5) ? values.top5 : [];
  if (validHistogram(values?.hist) && values.hist.length) return { hist: values.hist, top };
  const sizes = Array.isArray(values?.s) && values.s.length <= 64 ? values.s : [];
  return { hist: sizes.filter(count).map((size) => [size, 1]), top };
}

function toolCalls(db, ledgerId, from, to, budget) {
  const calls = new Map();
  if (!hasTable(db, "tool_calls")) return calls;
  const columns = Object.values(callFields);
  const rows = iterateRows(db.prepare(`SELECT source,session,day,kind,server,name,${columns.join(",")},sizes_json
    FROM tool_calls WHERE day BETWEEN ? AND ?`), from, to);
  for (const row of rows) {
    const kind = kinds.indexOf(row.kind);
    if (!sourceId(row.source) || typeof row.session !== "string" || !row.session ||
        !insideDays(row.day, from, to) || !toolName(kind, row.name) ||
        (kind === 1 && !row.name.startsWith(row.server + "/"))) continue;
    const values = columns.map((column) => row[column]);
    if (!values.every(count)) continue;
    const identity = [row.source, sessionId(ledgerId, row.source, row.session), row.day, kind, row.name];
    const key = JSON.stringify(identity);
    let previous = calls.get(key);
    if (!previous) {
      if (calls.size >= budget) throw oversized();
      previous = [...identity, ...values, new Map(), []];
      calls.set(key, previous);
    } else {
      for (const [i, value] of values.entries()) previous[i + 5] += value;
    }
    const { hist, top } = readSizes(row.sizes_json);
    for (const [size, amount] of hist) previous[19].set(size, (previous[19].get(size) ?? 0) + amount);
    previous[20] = previous[20].concat(top).sort((a, b) => b - a).slice(0, 5);
  }
  for (const call of calls.values()) call[19] = [...call[19]].sort(([a], [b]) => a - b);
  return calls;
}

function skillCalls(db, ledgerId, start, at, budget) {
  const events = [];
  if (!hasTable(db, "skill_events")) return events;
  const rows = iterateRows(db.prepare(`SELECT source,NULLIF(session,'') AS session_key,kind,name,COUNT(*) AS count,
      date(time / 1000,'unixepoch','localtime') AS day FROM skill_events
    WHERE time BETWEEN ? AND ? AND name IS NOT NULL
    GROUP BY source,session_key,kind,name,day`), start, at);
  for (const row of rows) {
    if (!sourceId(row.source) || !identifier(row.name, skillSlug, 128) ||
        (row.kind !== "explicit" && row.kind !== "inferred")) continue;
    if (events.length >= budget) throw oversized();
    const hash = row.session_key === null ? null : sessionId(ledgerId, row.source, row.session_key);
    events.push([row.source, hash, row.day, Number(row.kind === "inferred"), row.name, row.count]);
  }
  return events;
}

function toolSnapshot(db, report) {
  const at = reportTime(report);
  const to = localDate(at);
  const from = day(Date.parse(to) - 89 * dayMs);
  const { start } = dayBounds({ from, to });
  const { ledger_id: ledgerId } = report;
  db.exec("SAVEPOINT peer_tool_snapshot");
  let payload;
  try {
    if (db.prepare("SELECT ledger_id FROM identity").get()?.ledger_id !== ledgerId) throw invalid();
    const sessions = toolSessions(db, ledgerId, start, at);
    const calls = toolCalls(db, ledgerId, from, to, maxRows - sessions.size);
    const skills = skillCalls(db, ledgerId, start, at, maxRows - sessions.size - calls.size);
    const sessionRows = [...sessions.values()].map((row) => [row.source, row.hash,
      ...sessionColumns.map((column) => row[column])]);
    payload = [1, to, sessionRows, [...calls.values()], skills];
  } finally {
    db.exec("RELEASE peer_tool_snapshot");
  }
  checkPeerTools(payload, report);
  return payload;
}

function context(db, peer, report) {
  const receiver = db.prepare("SELECT ledger_id FROM identity").get()?.ledger_id;
  const at = reportTime(report);
  if (!isLedgerId(receiver) || receiver === report.ledger_id) throw invalid();
  return Buffer.from(JSON.stringify(["abacat peer tools v1", receiver, peer, report.ledger_id, at, report.revision]));
}

function box(db) {
  const file = db.location ? db.location() : dbPath();
  if (!file) throw invalid();
  return createSecretBox(path.join(path.dirname(file), "peer-tools"));
}

// The receiver calls this in the ledger transaction that publishes the snapshot.
function storePeerTools(db, peer, report, payload) {
  if (payload == null) {
    if (hasTable(db, "peer_tools")) db.prepare("DELETE FROM peer_tools WHERE peer=?").run(peer);
    return;
  }
  checkPeerTools(payload, report);
  const encrypted = box(db).encrypt(context(db, peer, report), JSON.stringify(payload));
  db.exec("CREATE TABLE IF NOT EXISTS peer_tools (peer TEXT PRIMARY KEY, stats TEXT NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO peer_tools(peer,stats) VALUES (?,?)").run(peer, encrypted);
}

function decode(payload, deviceId, { from, to }) {
  const [, , sessionRows, callRows, skillRows] = payload;
  const output = { sessions: new Map(), calls: [], skillEvents: [] };
  const inRange = (date) => (!from || from <= date) && (!to || date <= to);
  for (const [source, hash, ...values] of sessionRows) {
    const key = sessionId(deviceId, source, hash);
    const stats = Object.fromEntries(Object.keys(sessionFields).map((field, i) => [field, values[i]]));
    output.sessions.set(key, { key, source, deviceId, ...stats });
  }
  for (const [source, hash, date, kind, name, ...values] of callRows) {
    if (!inRange(date)) continue;
    const stats = Object.fromEntries(Object.keys(callFields).map((field, i) => [field, values[i]]));
    const [hist, top5] = values.slice(-2);
    output.calls.push({ sessionKey: sessionId(deviceId, source, hash), source, deviceId, day: date,
      kind: kinds[kind], server: kind === 1 ? name.split("/")[0] : null, name, ...stats, sizes: { s: [], top5, hist } });
  }
  const events = new Map();
  for (const [source, hash, date, inferred, name, amount] of skillRows) {
    if (!inRange(date)) continue;
    const group = JSON.stringify([source, hash, inferred, name]);
    const existing = events.get(group);
    if (existing) existing.count += amount;
    else events.set(group, { deviceId, source, name, inferred: inferred === 1, count: amount,
      sessionKey: hash === null ? null : sessionId(deviceId, source, hash) });
  }
  output.skillEvents = [...events.values()];
  return output;
}

function readPeerTools(db, { peer, deviceId, lastSync, revision }, range = {}) {
  if (!peer || !hasTable(db, "peer_tools")) return null;
  const row = db.prepare("SELECT stats FROM peer_tools WHERE peer=? AND length(stats) <= ?")
    .get(peer, Math.ceil(maxBytes * 4 / 3) + 80);
  if (!row) return null;
  try {
    const report = { ledger_id: deviceId, lastSync, revision };
    const raw = box(db).decrypt(context(db, peer, report), row.stats);
    if (!raw || raw.length > maxBytes) return null;
    const payload = JSON.parse(raw.toString("utf8"));
    checkPeerTools(payload, report);
    return decode(payload, deviceId, range);
  } catch {
    // Unavailable keys or damaged data leave the ordinary usage report usable.
    return null;
  }
}

module.exports = { toolSnapshot, checkPeerTools, storePeerTools, readPeerTools };
