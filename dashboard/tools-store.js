"use strict";

const { openPrivateStore } = require("./private-store.js");
const { MISSING } = require("../lib/task-category.js");

const dayMs = 86_400_000;
const validActionKey = (value) => typeof value === "string" && /^[\w.:/-]{1,160}$/.test(value);
const validRuleId = (value) => typeof value === "string" && /^[a-z0-9-]{1,64}$/.test(value);
const validStatus = (value) => value === "optimized" || value === "dismissed" || value === "snoozed" || value === "active";
const validOptionalId = (value, maxLen = 128) => value == null || value === "" ||
  (typeof value === "string" && value.length <= maxLen && !/[\u0000-\u001f\u007f]/.test(value));

const validDevice = (value) => typeof value === "string" && /^[\w.@:-]{1,160}$/.test(value);
const validAgent = (value) => typeof value === "string" && /^[\w-]{1,64}$/.test(value);
const validCategory = (value) => Number.isInteger(value) && value >= 0 && value < MISSING;
const targetKinds = new Set(["mcp", "builtin", "server", "workflow"]);

function readScope(scopeJson) {
  const value = scopeJson ? JSON.parse(scopeJson) : {};
  return {
    deviceId: value.deviceId ?? null,
    category: value.category ?? null,
    targetKind: value.targetKind ?? null,
    cohort: value.cohort ?? null,
    scopeTracked: scopeJson != null,
  };
}

function openToolStore(dataDir) {
  const db = openPrivateStore(dataDir, "tools.sqlite3");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tool_actions (
        action_key TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        status TEXT NOT NULL,
        project_key TEXT,
        agent TEXT,
        target_name TEXT,
        marked_at INTEGER NOT NULL,
        snooze_until INTEGER,
        updated_at INTEGER NOT NULL,
        scope_json TEXT
      );
    `);
    const hasScope = () => db.prepare("PRAGMA table_info(tool_actions)").all().some((column) => column.name === "scope_json");
    if (!hasScope()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!hasScope()) db.exec("ALTER TABLE tool_actions ADD COLUMN scope_json TEXT");
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function readToolActions(dataDir) {
  let db;
  try {
    db = openToolStore(dataDir);
    const map = new Map();
    for (const row of db.prepare("SELECT * FROM tool_actions").all()) {
      if (!validActionKey(row.action_key) || !validRuleId(row.rule_id)) continue;
      map.set(row.action_key, {
        key: row.action_key,
        ruleId: row.rule_id,
        status: row.status,
        projectKey: row.project_key || null,
        agent: row.agent || null,
        targetName: row.target_name || null,
        markedAt: row.marked_at || 0,
        snoozeUntil: row.snooze_until ?? null,
        updatedAt: row.updated_at || 0,
        ...readScope(row.scope_json),
      });
    }
    return map;
  } catch {
    return new Map();
  } finally {
    db?.close();
  }
}

function setToolAction(dataDir, payload, now = Date.now()) {
  const key = payload?.key;
  const ruleId = payload?.ruleId;
  const status = payload?.status;
  const projectKey = payload?.projectKey ?? null;
  const agent = payload?.agent ?? null;
  const targetName = payload?.targetName ?? null;
  const deviceId = payload?.deviceId ?? null;
  const category = payload?.category ?? null;
  const targetKind = payload?.targetKind ?? null;
  const cohort = payload?.cohort ?? null;
  const scope = { deviceId, category, targetKind, cohort: null };
  if (!validActionKey(key) || !validRuleId(ruleId) || !validStatus(status) ||
      !validOptionalId(projectKey, 32) || !validOptionalId(agent, 64) || !validOptionalId(targetName, 201) ||
      deviceId !== null && !validDevice(deviceId) ||
      category !== null && !validCategory(category) ||
      targetKind !== null && !targetKinds.has(targetKind)) {
    throw new Error("Invalid tool action");
  }
  if (cohort !== null) {
    if (!validDevice(deviceId) || !validAgent(agent) || !projectKey || !validCategory(category) ||
        cohort.deviceId !== deviceId || cohort.projectKey !== projectKey ||
        cohort.agent !== agent || cohort.category !== category) throw new Error("Invalid tool action");
    scope.cohort = { deviceId, projectKey, agent, category };
  }
  const scopeJson = ["deviceId", "category", "targetKind", "cohort"].some((field) => Object.hasOwn(payload, field))
    ? JSON.stringify(scope) : null;
  const db = openToolStore(dataDir);
  try {
    if (status === "active") {
      db.prepare("DELETE FROM tool_actions WHERE action_key=?").run(key);
      return { key, ruleId, status: "active" };
    }
    const snoozeUntil = status === "snoozed" ? now + 7 * dayMs : null;
    db.prepare(`INSERT INTO tool_actions
      (action_key, rule_id, status, project_key, agent, target_name, marked_at, snooze_until, updated_at, scope_json)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(action_key) DO UPDATE SET
        rule_id=excluded.rule_id,
        status=excluded.status,
        project_key=excluded.project_key,
        agent=excluded.agent,
        target_name=excluded.target_name,
        marked_at=excluded.marked_at,
        snooze_until=excluded.snooze_until,
        updated_at=excluded.updated_at,
        scope_json=excluded.scope_json`)
      .run(key, ruleId, status, projectKey || null, agent || null, targetName || null, now, snoozeUntil, now, scopeJson);
    return { key, ruleId, status, projectKey: projectKey || null, agent: agent || null,
      targetName: targetName || null, markedAt: now, snoozeUntil, ...readScope(scopeJson) };
  } finally {
    db.close();
  }
}

module.exports = {
  openToolStore,
  readToolActions,
  setToolAction,
  validActionKey,
  validRuleId,
  validStatus,
};
