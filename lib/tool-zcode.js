"use strict";

const { iterateRows, openSourceDatabase, sourceTableColumns } = require("./sqlite-rows.js");

const identifier = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,159}$/;
const key = (...parts) => JSON.stringify(parts);
const validJson = (column) => `CASE WHEN json_valid(${column}) THEN ${column} END`;
const includes = (columns, names) => names.every((name) => columns.has(name));

function terminalStatus(status) {
  if (status === "completed") return 1;
  return status === "error" || status === "failed" ? 2 : 0;
}

function earliest(a, b) {
  return a && b ? Math.min(a, b) : a || b;
}

function readUsage(db, columns, timeAt) {
  const calls = new Map();
  const field = (name) => columns.has(name) ? name : `NULL AS ${name}`;
  const rows = db.prepare(`
    SELECT session_id AS session, tool_call_id AS id, tool_name AS name,
           status, started_at, ${field("exit_code")}, ${field("output_bytes")}
    FROM main.tool_usage`);
  for (const row of iterateRows(rows)) {
    if (typeof row.session !== "string" || !row.session ||
        typeof row.id !== "string" || !row.id) continue;
    const id = key(row.session, row.id);
    const existing = calls.get(id);
    const status = terminalStatus(row.status);
    const bytes = status && Number.isSafeInteger(row.output_bytes) &&
      (row.output_bytes > 0 || status === 1 && row.output_bytes === 0)
      ? row.output_bytes : null;
    const failed = status === 2 || Boolean(status && Number.isInteger(row.exit_code) && row.exit_code !== 0);
    if (!existing) {
      calls.set(id, {
        session: row.session, name: row.name, status, failed, bytes,
        at: timeAt(row.started_at), matched: false,
      });
    } else if (existing.name === row.name) {
      existing.status = Math.max(existing.status, status);
      existing.failed ||= failed;
      existing.at = earliest(existing.at, timeAt(row.started_at));
      if (bytes !== null) existing.bytes = Math.max(existing.bytes ?? 0, bytes);
    } else {
      // A conflicting tool name provides no reliable usage evidence for this ID.
      existing.status = 0;
      existing.name = null;
    }
  }
  return calls;
}

function partRows(db, part, message) {
  const hasMessages = part.has("message_id") && includes(message, ["id", "data"]);
  const partField = (name) => part.has(name) ? `p.${name}` : `NULL AS ${name}`;
  const sameSession = message.has("session_id") ? " AND m.session_id=p.session_id" : "";
  const fork = hasMessages ? "nullif(json_type(m.data,'$.metadata.forkOrigin'),'null')" : "NULL";
  const messageRows = hasMessages
    ? `LEFT JOIN (SELECT id, ${message.has("session_id") ? "session_id," : ""}
        ${validJson("data")} AS data FROM main.message) m ON m.id=p.message_id${sameSession}`
    : "";
  return db.prepare(`
    SELECT p.id AS partId, p.session_id AS session, ${partField("message_id")}, ${partField("sequence")},
           ${partField("time_created")}, ${fork} AS fork,
           json_extract(p.data,'$.callID') AS id, json_extract(p.data,'$.tool') AS name,
           json_extract(p.data,'$.state.status') AS status,
           json_extract(p.data,'$.state.time.start') AS start,
           CASE WHEN json_extract(p.data,'$.tool') IN ('Skill','skill') THEN
             coalesce(json_extract(p.data,'$.state.input.skill'),json_extract(p.data,'$.state.input.name'))
           END AS skill,
           CASE WHEN json_type(p.data,'$.state.output')='text'
                THEN json_extract(p.data,'$.state.output') END AS output,
           (SELECT count(*) FROM json_each(p.data,'$.state.attachments') a
            WHERE CASE WHEN a.type='object' THEN json_extract(a.value,'$.type')='image'
                OR json_extract(a.value,'$.mime') GLOB 'image/*' END) AS images
    FROM (SELECT id, session_id, ${["message_id", "sequence", "time_created"]
      .filter((name) => part.has(name)).map((name) => `${name}, `).join("")}
      ${validJson("data")} AS data FROM main.part) p
    ${messageRows}
    WHERE json_extract(p.data,'$.type')='tool'`);
}

function forkLookup(db, columns) {
  if (!includes(columns, ["id", "session_id", "data"])) return null;
  return db.prepare(`
    SELECT session_id AS session, nullif(json_type(data,'$.metadata.forkOrigin'),'null') AS fork,
           json_extract(data,'$.metadata.forkOrigin.sessionId') AS sourceSession,
           json_extract(data,'$.metadata.forkOrigin.messageId') AS sourceMessage
    FROM (SELECT id, session_id, ${validJson("data")} AS data FROM main.message WHERE id=?)`);
}

function originalMessage(lookup, session, message) {
  const seen = new Set();
  while (typeof session === "string" && session && typeof message === "string" && message) {
    const position = key(session, message);
    if (seen.has(position)) return null;
    seen.add(position);
    const row = lookup.get(message);
    if (row && row.session !== session) return null;
    if (!row?.fork) return { session, message };
    session = row.sourceSession;
    message = row.sourceMessage;
  }
  return null;
}

function measuredResult(info, usage) {
  if (info) return info;
  return usage?.bytes == null ? null : { bytes: usage.bytes, images: 0, digest: null };
}

function coverageRows(db, part, message) {
  const model = sourceTableColumns(db, "model_usage");
  if (!includes(model, ["session_id", "assistant_message_id", "started_at", "tool_call_count"]) ||
      !includes(message, ["id", "session_id", "data"]) ||
      !includes(part, ["session_id", "message_id", "data"])) return null;
  return db.prepare(`
    WITH parts AS (
      SELECT session_id, message_id, count(*) AS parts, count(kind) AS readable,
             count(*) FILTER (WHERE kind='tool') AS tools,
             count(DISTINCT call_id) FILTER (
               WHERE kind='tool' AND status IN ('pending','running') AND call_id<>''
             ) AS unfinished
      FROM (
        SELECT session_id, message_id,
               CASE WHEN json_type(data,'$.type')='text' THEN nullif(json_extract(data,'$.type'),'') END AS kind,
               CASE WHEN json_type(data,'$.callID')='text' THEN json_extract(data,'$.callID') END AS call_id,
               json_extract(data,'$.state.status') AS status
        FROM (SELECT session_id, message_id, ${validJson("data")} AS data FROM main.part)
      )
      GROUP BY session_id, message_id
    )
    SELECT u.session_id AS session, u.started_at AS time, u.tool_call_count AS expected,
           json_extract(m.data,'$.role') AS role, nullif(json_type(m.data,'$.metadata.forkOrigin'),'null') AS fork,
           p.parts, p.readable, p.tools, p.unfinished
    FROM main.model_usage u
    LEFT JOIN (SELECT id, session_id, ${validJson("data")} AS data FROM main.message) m
      ON m.id=u.assistant_message_id AND m.session_id=u.session_id
    LEFT JOIN parts p ON p.message_id=m.id AND p.session_id=m.session_id`);
}

function addCoveredSessions(db, part, message, sessions, timeAt, newSessionState, touchTime) {
  const rows = coverageRows(db, part, message);
  if (!rows) return;
  const covered = new Map();
  const missing = new Set();
  for (const row of iterateRows(rows)) {
    if (typeof row.session !== "string" || !identifier.test(row.session) ||
        sessions.has(row.session) || row.fork) continue;
    const at = timeAt(row.time);
    // An explicit zero needs surviving transcript parts. A positive count
    // needs its corresponding in-progress parts before we can report coverage.
    if (!at || row.role !== "assistant" || !row.parts || row.parts !== row.readable ||
        !Number.isSafeInteger(row.expected) || row.expected < 0 ||
        row.tools !== row.expected || row.unfinished !== row.expected) {
      missing.add(row.session);
      continue;
    }
    const session = covered.get(row.session) ?? newSessionState(row.session);
    touchTime(session, at);
    covered.set(row.session, session);
  }
  for (const [id, session] of covered) {
    if (!missing.has(id)) sessions.set(id, session);
  }
}

function parseZcodeTools(file, helpers) {
  const {
    newSessionState, registerCall, completeCall, finalizeSession, extractResultInfo, timeOf, touchTime,
  } = helpers;
  const timeAt = (value) => {
    const at = timeOf(value);
    return Number.isFinite(at) && at > 0 && at <= 8.64e15 ? at : 0;
  };
  const db = openSourceDatabase(file);
  try {
    const usageColumns = sourceTableColumns(db, "tool_usage");
    const part = sourceTableColumns(db, "part");
    const message = sourceTableColumns(db, "message");
    const hasUsage = includes(usageColumns, ["session_id", "tool_call_id", "tool_name", "status", "started_at"]);
    const hasParts = includes(part, ["id", "session_id", "data"]);
    if (!hasUsage && !hasParts) {
      throw Object.assign(new Error("Unsupported ZCode tool database schema"), { code: "ERR_AIUSAGE_SCHEMA" });
    }

    const usage = hasUsage ? readUsage(db, usageColumns, timeAt) : new Map();
    const events = new Map();
    const originalParts = new Set();
    const inherited = [];
    const lookup = hasParts && part.has("sequence") && forkLookup(db, message);

    function record(eventId, candidate, matchingUsage) {
      if (matchingUsage?.name !== candidate.name) matchingUsage = null;
      const at = matchingUsage?.at || candidate.at;
      if (!at || !(candidate.status || matchingUsage?.status)) return;
      const info = measuredResult(candidate.info, matchingUsage);
      const prior = events.get(eventId);
      if (prior) {
        prior.failed ||= candidate.failed || Boolean(matchingUsage?.failed);
        prior.info ??= info;
        return;
      }
      events.set(eventId, {
        session: candidate.session, name: candidate.name, skill: candidate.skill, at, info,
        failed: candidate.failed || Boolean(matchingUsage?.failed),
      });
    }

    if (hasParts) {
      for (const row of iterateRows(partRows(db, part, message))) {
        if (typeof row.session !== "string" || !row.session) continue;
        const callId = typeof row.id === "string" && row.id ? row.id : null;
        const call = key(row.session, callId || row.partId);
        const matchingUsage = callId && usage.get(call);
        if (matchingUsage) matchingUsage.matched = true;
        const positioned = typeof row.message_id === "string" && row.message_id &&
          Number.isSafeInteger(row.sequence) && row.sequence >= 0;
        if (!row.fork && positioned) originalParts.add(key(row.session, row.message_id, row.sequence));
        if (typeof row.name !== "string" || !identifier.test(row.name)) continue;
        const originalAt = timeAt(row.start);
        const info = typeof row.output === "string" || row.images > 0
          ? extractResultInfo(row.output) : null;
        if (info) info.images += row.images;
        const status = terminalStatus(row.status);
        const candidate = {
          session: row.session, name: row.name,
          skill: typeof row.skill === "string" && identifier.test(row.skill) ? row.skill : null,
          at: row.fork ? originalAt : originalAt || timeAt(row.time_created),
          status, failed: status === 2, info,
        };
        if (!row.fork) {
          record(call, candidate, matchingUsage);
        } else if (lookup && positioned && originalAt) {
          inherited.push({ candidate, callId, message: row.message_id, sequence: row.sequence });
        }
      }
    }

    const unmatched = new Set([...usage.values()]
      .filter((entry) => !entry.matched && entry.status)
      .map((entry) => key(entry.session, entry.name)));
    for (const { candidate, callId, message: from, sequence } of inherited) {
      const origin = originalMessage(lookup, candidate.session, from);
      if (!origin) continue;
      const position = key(origin.session, origin.message, sequence);
      if (originalParts.has(position)) continue;
      const matchingUsage = callId && usage.get(key(origin.session, callId));
      const proved = matchingUsage && matchingUsage.name === candidate.name;
      // When a fork changes IDs, a surviving usage-only row of the same tool
      // may already represent this call. Prefer the original usage evidence.
      if (!proved && unmatched.has(key(origin.session, candidate.name))) continue;
      if (proved) matchingUsage.matched = true;
      record(position, { ...candidate, session: origin.session }, proved ? matchingUsage : null);
    }
    for (const [id, row] of usage) {
      if (!row.matched) record(id, row, row);
    }

    const sessions = new Map();
    for (const [id, event] of [...events].sort((a, b) => a[1].at - b[1].at || a[0].localeCompare(b[0]))) {
      if (typeof event.name !== "string" || !identifier.test(event.name) ||
          !identifier.test(event.session)) continue;
      const state = sessions.get(event.session) ?? newSessionState(event.session);
      const input = event.skill ? { skill: event.skill } : null;
      const call = registerCall(state, id, event.name, input, event.at, undefined, { retryEvidence: false });
      if (!call) continue;
      sessions.set(event.session, state);
      completeCall(state, id, undefined, event.failed, undefined, { info: event.info });
    }
    addCoveredSessions(db, part, message, sessions, timeAt, newSessionState, touchTime);
    return [...sessions.values()].map(finalizeSession);
  } finally {
    db.close();
  }
}

module.exports = { parseZcodeTools };
