"use strict";

const os = require("node:os");
const path = require("node:path");
const { fileProvider, originOf, reportIssue, sqliteSignature, validCounters } = require("./provider.js");
const { iterateRows, openSourceDatabase, hasSourceTable, sourceTableColumns } = require("../lib/sqlite-rows.js");
const { isModelIdentifier } = require("../lib/pricing.js");

function defaultDb() {
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return process.env.AIUSAGE_OPENCODE_DB || path.join(data, "opencode", "opencode.db");
}

function* queries(db, sample) {
  const columns = (table) => sourceTableColumns(db, table);
  const has = (cols, ...names) => names.every((key) => cols.has(key));
  const messages = columns("message"), replies = columns("session_message");
  const v1 = has(messages, "id", "session_id", "data");
  const v2 = has(replies, "id", "session_id", "type", "data", "time_created");
  if (!v1 && !v2)
    throw Object.assign(new Error("Unsupported OpenCode database schema"), { code: "ERR_AIUSAGE_SCHEMA" });

  const from = (name) => sample ? `(SELECT * FROM ${name} ORDER BY rowid DESC LIMIT 64)` : name;
  for (const modern of [true, false]) {
    if (modern ? !v2 : !v1) continue;
    const table = modern ? "session_message" : "message";
    const session = modern && hasSourceTable(db, "session_v2") ? "session_v2" : "session";
    const fields = columns(session);
    const parent = has(fields, "id", "parent_id");
    const forks = modern && has(fields, "id", "fork_session_id", "time_created");
    const join = parent || forks ? `LEFT JOIN ${session} s ON s.id=m.session_id` : "";
    const conditions = [];
    if (modern) conditions.push("m.type='assistant'");
    if (forks) conditions.push("(s.fork_session_id IS NULL OR m.time_created >= s.time_created)");
    // Migration retains the original message ID. Prefer the current projection.
    if (!modern && v2) conditions.push("NOT EXISTS (SELECT 1 FROM session_message n WHERE n.id=m.id)");
    const model = modern ? "'$.model.id', '$.model.providerID'" : "'$.modelID', '$.providerID'";
    yield {
      kind: "request", legacy: !modern,
      sql: `SELECT m.id, m.session_id AS session, ${parent ? "s.parent_id" : "NULL"} AS parent,
        ${modern || messages.has("time_created") ? "m.time_created" : "NULL"} AS created,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role', '$.time.created',
          ${model}, '$.tokens', '$.cost') END AS metrics
        FROM ${from(table)} m ${join} ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""}`,
    };
  }
  // V2 keeps compaction charges outside assistant messages. Other event types
  // include copies of message updates and must never be summed with them.
  if (v2 && has(columns("event"), "id", "aggregate_id", "type", "created", "data")) {
    const sessions = columns("session_v2");
    const join = sessions.has("id") ? "JOIN session_v2 s ON s.id=e.aggregate_id" : "";
    yield {
      kind: "compaction",
      sql: `SELECT e.id, e.aggregate_id AS session, e.created,
        ${join && sessions.has("parent_id") ? "s.parent_id" : "NULL"} AS parent,
        CASE WHEN json_valid(e.data) THEN json_extract(e.data, '$.source', '$.time.created',
          '$.model.id', '$.model.providerID', '$.tokens', '$.cost') END AS metrics
        FROM ${from("event")} e ${join} WHERE e.type='session.usage.recorded.1'`,
    };
  }
}

function* observations(db, origin, issue, sample = false) {
  for (const { sql, legacy, kind } of queries(db, sample)) {
    for (const { id, session, parent, created, metrics } of iterateRows(db.prepare(sql))) {
      if (!metrics) { issue("invalid-json"); continue; }
      const [type, timestamp, model, provider, tokens, cost] = JSON.parse(metrics);
      if ((legacy && type !== "assistant") || (kind === "compaction" && type !== "compaction")) continue;
      const { cache, total } = tokens ?? {};
      const input = tokens?.input ?? 0, output = tokens?.output ?? 0, reasoning = tokens?.reasoning ?? 0;
      const usage = { input, output, reasoning, cacheRead: cache?.read ?? 0, cacheWrite: cache?.write ?? 0 };
      if (!validCounters(usage)) { issue("invalid-counters"); continue; }
      // Early V1 builds included reasoning in output. Later builds and V2
      // store visible output and reasoning separately.
      const base = input + output + usage.cacheRead + usage.cacheWrite;
      if (!legacy || total !== base || reasoning > output) usage.output += reasoning;
      if (!Number.isSafeInteger(input + usage.output + usage.cacheRead + usage.cacheWrite)) {
        issue("invalid-counters");
        continue;
      }
      if (Number.isFinite(cost) && cost >= 0) usage.providerCost = cost;
      // Keep explicit zeros to supersede earlier usage at the same message ID.
      // A placeholder without counters cannot invalidate a completed message.
      if (!base && !usage.output && !usage.providerCost) {
        const reported = [tokens?.input, tokens?.output, tokens?.reasoning, cache?.read, cache?.write];
        if (sample || reported.every((n) => n == null)) continue;
      }
      if (!id || !session) { issue("missing-event-ids"); continue; }
      const time = legacy ? timestamp ?? created : created;
      if (!Number.isSafeInteger(time) || time <= 0 || !Number.isFinite(new Date(time).getTime())) {
        issue("missing-timestamps");
        continue;
      }
      if (parent) usage.parentSession = parent;
      if (isModelIdentifier(provider)) usage.provider = provider;
      const eventId = kind === "request" ? id : "event:" + id;
      yield {
        source: "opencode", origin, position: eventId, eventId, session, time, kind,
        model: isModelIdentifier(model) ? model : "unknown", usage,
      };
    }
  }
}

function sampleDatabase(db) {
  let result = "empty";
  for (const row of observations(db, "", () => { result = "invalid-format"; }, true)) {
    if (row) return "ok";
  }
  return result;
}

function* parse({ file, origin }, context) {
  const db = openSourceDatabase(file);
  const issues = new Map();
  try {
    yield* observations(db, origin, (code) => issues.set(code, (issues.get(code) ?? 0) + 1));
  } finally {
    db.close();
    for (const [code, count] of issues) reportIssue(context, "opencode", code, origin, count);
  }
}

module.exports = fileProvider({
  id: "opencode",
  label: "OpenCode",
  paths: ["~/.local/share/opencode/opencode.db"],
  versions: ["OpenCode SQLite v1 / v2"],
  billing: ["Reported USD when present", "Catalog USD estimate"],
  gaps: ["Client database schema varies by version"],
  defaultDb,
  sampleDatabase,
  *discover() {
    const file = path.resolve(defaultDb());
    if (sqliteSignature(file)) yield { file, origin: originOf(file) };
  },
  signature: ({ file }) => sqliteSignature(file),
  parse,
});
