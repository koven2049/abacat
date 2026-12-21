"use strict";

const { openPrivateStore } = require("./private-store.js");

const validSessionKey = (value) => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const validProjectKey = (value) => typeof value === "string" && /^[0-9a-f]{16}$/.test(value);

function openTaskStore(dataDir) {
  const db = openPrivateStore(dataDir, "tasks.sqlite3");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_overrides (
        session_key TEXT PRIMARY KEY, category INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_projects (
        project_key TEXT PRIMARY KEY, name TEXT, merge_into TEXT, updated_at INTEGER NOT NULL);
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function readTaskOverrides(dataDir) {
  let db;
  try {
    db = openTaskStore(dataDir);
    const categories = new Map();
    for (const row of db.prepare("SELECT session_key, category FROM task_overrides").all()) {
      if (validSessionKey(row.session_key) && Number.isInteger(row.category) && row.category >= 0 && row.category <= 6) {
        categories.set(row.session_key, row.category);
      }
    }
    const projects = new Map();
    for (const row of db.prepare("SELECT project_key, name, merge_into FROM task_projects").all()) {
      if (!validProjectKey(row.project_key)) continue;
      projects.set(row.project_key, {
        name: typeof row.name === "string" && row.name ? row.name : null,
        mergeInto: validProjectKey(row.merge_into) ? row.merge_into : null,
      });
    }
    return { categories, projects };
  } catch {
    return { categories: new Map(), projects: new Map() };
  } finally {
    db?.close();
  }
}

function setCategoryOverride(dataDir, sessionKey, category) {
  if (!validSessionKey(sessionKey)) throw new Error("Invalid session key");
  if (category !== null && (!Number.isInteger(category) || category < 0 || category > 6))
    throw new Error("Invalid category");
  const db = openTaskStore(dataDir);
  try {
    if (category === null) db.prepare("DELETE FROM task_overrides WHERE session_key=?").run(sessionKey);
    else db.prepare(`INSERT INTO task_overrides (session_key, category, updated_at) VALUES (?,?,?)
      ON CONFLICT(session_key) DO UPDATE SET category=excluded.category, updated_at=excluded.updated_at`)
      .run(sessionKey, category, Date.now());
  } finally { db.close(); }
}

function setProjectOverride(dataDir, projectKey, change) {
  if (!validProjectKey(projectKey)) throw new Error("Invalid project key");
  const db = openTaskStore(dataDir);
  try {
    const current = db.prepare("SELECT name, merge_into FROM task_projects WHERE project_key=?").get(projectKey) ?? {};
    const name = change.name === undefined ? current.name ?? null : change.name;
    const mergeInto = change.mergeInto === undefined ? current.merge_into ?? null : change.mergeInto;
    if (name === null && mergeInto === null) {
      db.prepare("DELETE FROM task_projects WHERE project_key=?").run(projectKey);
      return;
    }
    if (mergeInto === projectKey) throw new Error("Cannot merge a project into itself");
    db.prepare(`INSERT INTO task_projects (project_key, name, merge_into, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(project_key) DO UPDATE SET name=excluded.name, merge_into=excluded.merge_into,
        updated_at=excluded.updated_at`).run(projectKey, name, mergeInto, Date.now());
  } finally { db.close(); }
}

module.exports = { openTaskStore, readTaskOverrides, setCategoryOverride, setProjectOverride, validSessionKey, validProjectKey };
