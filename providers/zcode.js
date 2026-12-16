"use strict";

const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { fileProvider, originOf, reportIssue, sqliteSignature } = require("./provider.js");
const { iterateRows, openSourceDatabase, sourceTableColumns } = require("../lib/sqlite-rows.js");

const paths = ["~/.zcode/cli/db/db.sqlite"];

function defaultDb() {
  return process.env.AIUSAGE_ZCODE_DB || path.join(os.homedir(), paths[0].slice(2));
}

const required = ["id", "started_at", "model_id", "session_id", "input_tokens", "output_tokens",
  "reasoning_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
const optional = ["provider_total_tokens", "computed_total_tokens", "logical_request_id", "attempt_index",
  "provider_id", "status", "raw_usage_json"];

function usageQuery(db, { legacy = false } = {}) {
  const columns = sourceTableColumns(db, "model_usage");
  if (!required.every((name) => columns.has(name) || (legacy && name === "id")))
    throw Object.assign(new Error("Unsupported ZCode usage database schema"), { code: "ERR_AIUSAGE_SCHEMA" });
  const session = sourceTableColumns(db, "session");
  const hasParent = session.has("id") && session.has("parent_id");
  const extra = optional.map((name) => columns.has(name) ? `m.${name}` : `NULL AS ${name}`);
  const id = columns.has("id") ? "m.id" : "m.rowid AS id";
  return `SELECT ${id}, m.started_at, m.model_id, m.session_id,
    ${hasParent ? "s.parent_id" : "NULL AS parent_id"},
    m.input_tokens, m.output_tokens, m.reasoning_tokens, m.cache_read_input_tokens,
    m.cache_creation_input_tokens, ${extra.join(",")}
    FROM model_usage m ${hasParent ? "LEFT JOIN session s ON s.id = m.session_id" : ""}`;
}

function pickRaw(data) {
  const fields = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens",
    "cacheWriteTokens", "reasoningTokens"];
  return Object.fromEntries(fields.flatMap((name) => {
    const value = data?.[name];
    return ["number", "boolean", "string"].includes(typeof value) ? [[name, value]] : [];
  }));
}

function* parse({ file, origin }, context) {
  const db = openSourceDatabase(file);
  try {
    const select = usageQuery(db);
    const previous = context.cursor;
    const max = db.prepare("SELECT MAX(id) AS id FROM model_usage").get().id;
    let hash = createHash("sha256"), appendOnly = false, invalid = 0, missingId = 0;
    const add = (row) => hash.update(JSON.stringify(Object.values(row)) + "\n");
    if (previous?.id != null && max != null) {
      const prefix = db.prepare(select + " WHERE m.id <= ? ORDER BY m.id");
      for (const row of iterateRows(prefix, previous.id)) add(row);
      appendOnly = hash.copy().digest("hex") === previous.digest;
      if (!appendOnly) hash = createHash("sha256");
    }
    // MAX(id) never proves an append by itself. Existing rows and parent links
    // can change even when the latest ID increases in the same transaction.
    const query = db.prepare(select + (appendOnly ? " WHERE m.id > ?" : "") + " ORDER BY m.id");
    const bindings = appendOnly ? [previous.id] : [];
    for (const row of iterateRows(query, ...bindings)) {
      add(row);
      const { id, started_at, model_id, session_id, parent_id, raw_usage_json, ...usage } = row;
      if (id == null) {
        missingId++;
        continue;
      }
      if (raw_usage_json) {
        try {
          usage.raw = pickRaw(JSON.parse(raw_usage_json));
        } catch {
          invalid++;
        }
      }
      if (parent_id) usage.parentSession = parent_id;
      yield {
        source: "zcode", origin, position: id, time: started_at, model: model_id,
        session: session_id, eventId: id, kind: "request", usage,
      };
    }
    if (invalid) reportIssue(context, "zcode", "invalid-raw-usage", origin, invalid);
    if (missingId) reportIssue(context, "zcode", "missing-event-ids", origin, missingId);
    context.setCursor?.({ id: max, digest: hash.digest("hex") });
  } finally {
    db.close();
  }
}

module.exports = fileProvider({
  id: "zcode",
  label: "ZCode",
  paths,
  versions: ["ZCode CLI SQLite with model_usage"],
  billing: ["Catalog USD estimate"],
  gaps: ["Client database schema varies by version"],
  capabilities: { incremental: true },
  defaultDb,
  openReadOnly: openSourceDatabase,
  usageQuery,
  *discover() {
    const file = path.resolve(defaultDb());
    if (sqliteSignature(file)) yield { file, origin: originOf(file) };
  },
  signature: ({ file }) => sqliteSignature(file),
  parse,
});
