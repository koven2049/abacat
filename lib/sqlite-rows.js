"use strict";

// Node 22.15 can finalize the statement while its iterator is still in use.
const statements = new WeakMap();

function iterateRows(statement, ...bindings) {
  const rows = statement.iterate(...bindings);
  statements.set(rows, statement);
  return rows;
}

function openSourceDatabase(file, busyTimeout = 5000) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    // Keep the schema checks and data reads in the same SQLite snapshot.
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=" + Number(busyTimeout) + "; BEGIN");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function hasSourceTable(db, table) {
  // table_list and table_info can resolve a view or connect a virtual table.
  // Inspect sqlite_schema before preparing statements against a source table.
  return Boolean(db.prepare(`SELECT 1 FROM main.sqlite_schema
    WHERE name=? COLLATE NOCASE AND type='table' AND rootpage>0
    AND substr(sql, 1, 13)='CREATE TABLE '`).get(table));
}

function sourceTableColumns(db, table) {
  if (!hasSourceTable(db, table)) return new Set();
  const name = table.replaceAll('"', '""');
  return new Set(db.prepare(`PRAGMA main.table_info("${name}")`).all().map((row) => row.name));
}

function requireSourceTable(db, table) {
  if (!hasSourceTable(db, table))
    throw Object.assign(new Error("Unsupported source database schema"), { code: "ERR_AIUSAGE_SCHEMA" });
}

module.exports = { iterateRows, openSourceDatabase, hasSourceTable, sourceTableColumns, requireSourceTable };
