"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

function openPrivateStore(dataDir, name) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, name);
  const { O_CREAT, O_RDWR, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_CREAT | O_RDWR | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Error("Dashboard state must be a regular file.");
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { openPrivateStore };
