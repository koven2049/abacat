"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const linkFile = () => path.join(os.homedir(), ".ai", "aiusage", "linked-sources.sqlite3");
const linkError = (code = "SOURCE_STATE") => Object.assign(new Error("Local source links are unavailable"), { code });

function open(write) {
  let dirname = os.homedir();
  for (const part of [".ai", "aiusage"]) {
    dirname = path.join(dirname, part);
    if (write) {
      try { fs.mkdirSync(dirname, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    const stat = fs.lstatSync(dirname, { throwIfNoEntry: false });
    if (!stat && !write) return;
    if (!stat?.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw linkError();
  }
  const file = linkFile();
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw linkError();
  const { O_CREAT, O_RDWR, O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(file, (write ? O_CREAT | O_RDWR : O_RDONLY) | O_NOFOLLOW | O_NONBLOCK, 0o600);
  } catch (error) {
    if (!write && error.code === "ENOENT") return;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw linkError();
    if (process.getuid && (stat.mode & 0o777) !== 0o600) {
      if (!write) throw linkError();
      fs.fchmodSync(fd, 0o600);
    }
  } finally {
    fs.closeSync(fd);
  }
  // The private state uses SQLite's default rollback journal.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())))
      throw linkError();
  }
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: !write, allowExtension: false });
  try {
    db.exec("PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function load(db) {
  const rows = db.prepare("SELECT id, kind, roots FROM linked_sources").all();
  return new Map(rows.map(({ id, kind, roots }) => [id + ":" + kind, JSON.parse(roots)]));
}

function readLinks() {
  let db;
  try {
    db = open(false);
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='linked_sources'").get()) return new Map();
    return load(db);
  } catch {
    return new Map();
  } finally {
    db?.close();
  }
}

function writeLinks(update) {
  let db;
  try {
    db = open(true);
    db.exec("BEGIN IMMEDIATE");
    db.exec("CREATE TABLE IF NOT EXISTS linked_sources (id TEXT, kind TEXT, roots TEXT NOT NULL, PRIMARY KEY(id, kind))");
    const next = update(load(db));
    const save = db.prepare("INSERT OR REPLACE INTO linked_sources (id, kind, roots) VALUES (?, ?, ?)");
    for (const { id, kind, roots } of next) save.run(id, kind, JSON.stringify(roots));
    db.exec("COMMIT");
  } catch (error) {
    if (error.code === "ERR_SQLITE_ERROR" && [5, 6].includes(error.errcode)) throw linkError("SOURCE_BUSY");
    if (error.code === "ERR_SQLITE_ERROR" || !error.code || ["EACCES", "ENOSPC", "EEXIST", "ELOOP", "EPERM"].includes(error.code))
      throw linkError();
    throw error;
  } finally {
    db?.close();
  }
}

module.exports = { linkFile, readLinks, writeLinks };
