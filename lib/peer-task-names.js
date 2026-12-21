"use strict";

const path = require("node:path");
const { createSecretBox } = require("./linked-vault.js");
const { dbPath } = require("./ledger-store.js");
const { validTaskName } = require("./task-history.js");

// Keep names outside peer_reports, which also backs CLI exports and public summaries.
function box() {
  return createSecretBox(path.join(path.dirname(dbPath()), "peer-task-names"));
}

function context(peer, ledgerId, lastSync, revision) {
  return Buffer.from(JSON.stringify(["abacat peer task names v1", peer, ledgerId, lastSync, revision]));
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function checkTaskNames(names, entries) {
  if (!object(names) || Object.keys(names).length !== 2 || !object(names.projects) ||
      !object(names.titles) || !Array.isArray(entries)) throw Error("Invalid private task names.");
  const projects = new Set(entries.map(item => item.project).filter(Boolean));
  const keys = new Set(entries.map(item => item.key));
  for (const [id, name] of Object.entries(names.projects)) {
    if (!projects.has(id) || !validTaskName(name, "project")) throw Error("Invalid private project name.");
  }
  for (const [id, title] of Object.entries(names.titles)) {
    if (!keys.has(id) || !validTaskName(title, "title")) throw Error("Invalid private session title.");
  }
}

function hasNames(db) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='peer_task_names'").get();
}

// Called inside the receiver's write transaction, including an explicit re-push
// at the same checkpoint. Database backups contain only authenticated ciphertext.
function storePeerTaskNames(db, peer, report, names) {
  if (!names) {
    if (hasNames(db)) db.prepare("DELETE FROM peer_task_names WHERE peer=?").run(peer);
    return;
  }
  const aad = context(peer, report.ledger_id, report.lastSync, report.revision);
  const encrypted = box().encrypt(aad, JSON.stringify(names));
  db.exec("CREATE TABLE IF NOT EXISTS peer_task_names (peer TEXT PRIMARY KEY, names TEXT NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO peer_task_names(peer,names) VALUES (?,?)").run(peer, encrypted);
}

function readPeerTaskNames(db, report) {
  if (!report.peer || !hasNames(db)) return null;
  const row = db.prepare("SELECT names FROM peer_task_names WHERE peer=?").get(report.peer);
  if (!row) return null;
  try {
    const aad = context(report.peer, report.deviceId, report.lastSync, report.revision);
    const raw = box().decrypt(aad, row.names);
    if (!raw) return null;
    const names = JSON.parse(raw.toString("utf8"));
    checkTaskNames(names, report.entries);
    return names;
  } catch {
    // An unavailable key or damaged private data must leave aggregate usage usable.
    return null;
  }
}

module.exports = { checkTaskNames, storePeerTaskNames, readPeerTaskNames };
