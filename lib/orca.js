"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { sessionId } = require("./session-report.js");
const { inspectPath, sqliteSidecars } = require("./source-paths.js");
const { iterateRows, openSourceDatabase, sourceTableColumns } = require("./sqlite-rows.js");

const table = "agent_session_records";
const nativeUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maxFileBytes = 64 * 1024 * 1024;
const maxRecordBytes = 64 * 1024;
const maxRecords = 50_000;

const indexError = () => new Error("Orca session index is unavailable");
const owned = (stat) => !process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o022) === 0);
const trustedFile = (stat) =>
  stat.isFile() && owned(stat) && stat.nlink === 1 && stat.size <= maxFileBytes;

function openIndex() {
  const home = path.resolve(os.homedir());
  const directory = path.join(home, "Library", "Application Support", "orca");
  const file = path.join(directory, "agent-session-domain.db");
  const main = inspectPath(file, { missing: true });
  if (!main) return null;
  for (let parent = directory; parent !== home; parent = path.dirname(parent)) {
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || !owned(stat)) throw indexError();
  }
  const [wal, shm, journal] = sqliteSidecars(file);
  if (![main, wal, shm, journal].filter(Boolean).every(trustedFile) || journal?.size)
    throw indexError();
  // A dormant WAL database can acquire new sidecars even on a read-only open.
  if (wal?.size && !shm) return null;
  const source = wal?.size ? file : pathToFileURL(file).href + "?immutable=1";
  return openSourceDatabase(source, 100);
}

function readIndex(device) {
  const result = new Map();
  const db = openIndex();
  if (!db) return result;
  try {
    const columns = sourceTableColumns(db, table);
    if (!columns.has("session_id") || !columns.has("record_json")) return result;
    // Project only membership metadata. Other record fields stay inside SQLite.
    const rows = db.prepare(`
      WITH records AS (
        SELECT CASE
          WHEN typeof(record_json) = 'text' AND length(CAST(record_json AS BLOB)) <= ?
          THEN CASE WHEN json_valid(record_json) THEN record_json END
        END AS record
        FROM main.agent_session_records LIMIT ?
      ), links AS (
        SELECT json_extract(record, '$.provider') AS source,
          CASE WHEN link.type = 'object' THEN link.value END AS handle_link
        FROM records CROSS JOIN json_each(CASE
          WHEN json_type(record, '$.providerHandleChain') = 'array'
          AND json_array_length(record, '$.providerHandleChain') <= 64 THEN record
        END, '$.providerHandleChain') AS link
        WHERE json_extract(record, '$.location.executionHostId') = 'local'
          AND json_extract(record, '$.location.wslDistro') IS NULL
          AND json_extract(record, '$.provider') IN ('antigravity', 'claude', 'codex')
      ), handles AS (
        SELECT source,
          json_extract(handle_link, '$.handle.agent') AS agent,
          json_extract(handle_link, '$.handle.transport') AS transport,
          json_extract(handle_link, '$.handle.nativeId') AS native_id
        FROM links
        WHERE json_extract(handle_link, '$.origin') = 'created'
      )
      SELECT source, native_id FROM handles
      WHERE source = agent AND typeof(native_id) = 'text' AND length(native_id) = 36
        AND ((source = 'antigravity' AND transport = 'acp')
          OR (source = 'claude' AND transport = 'claude-sdk')
          OR (source = 'codex' AND transport = 'codex-app-server'))
    `);
    for (const { source, native_id } of iterateRows(rows, maxRecordBytes, maxRecords)) {
      if (native_id.length !== 36 || !nativeUuid.test(native_id)) continue;
      if (!result.has(source)) result.set(source, new Set());
      result.get(source).add(sessionId(device, source, native_id));
    }
    return result;
  } finally {
    db.close();
  }
}

function syncOrcaSessions(db) {
  const device = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  const sessions = readIndex(device);
  if (!sessions.size) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS orca_sessions (
      source TEXT NOT NULL, session_key TEXT NOT NULL, PRIMARY KEY(source, session_key)
    ) WITHOUT ROWID`);
    const insert = db.prepare("INSERT OR IGNORE INTO orca_sessions (source, session_key) VALUES (?, ?)");
    for (const [source, keys] of sessions)
      for (const key of keys) insert.run(source, key);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function readOrcaSessions(db) {
  const result = new Map();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='orca_sessions'").get()) return result;
  for (const { source, session_key } of iterateRows(db.prepare("SELECT source, session_key FROM orca_sessions"))) {
    if (!result.has(source)) result.set(source, new Set());
    result.get(source).add(session_key);
  }
  return result;
}

module.exports = { readOrcaSessions, syncOrcaSessions };
