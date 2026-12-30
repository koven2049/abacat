"use strict";

// Task metadata comes from local agent transcripts. Only the derived fields
// (project identity, trusted title, user-turn timestamps, category) are stored;
// prompt and reply text never enter the database.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const readline = require("node:readline");
const { createHash } = require("node:crypto");
const { fileSignature, logIssue, originOf, sqliteSignature, walk } = require("../providers/provider.js");
const { configuredProviders, formatOf } = require("./source-config.js");
const { absolute, inspectPath, isGitPath, sourceReadFlags, sqliteSidecars } = require("./source-paths.js");
const { hasSourceTable, openSourceDatabase } = require("./sqlite-rows.js");
const { classifyTask, mergeCategory, OTHER, RULE_VERSION } = require("./task-category.js");

const hash16 = (value) => createHash("sha256").update(value).digest("hex").slice(0, 16);
const hashId = (value) => createHash("sha256").update(value).digest("hex").slice(0, 24);
// Historical counts are not subject to the opt-in SSH name sharing window.
const nameSharingWindow = 90 * 86_400_000;
const shareProject = 1;
const shareTitle = 2;
const parserVersion = `task-history-1:${RULE_VERSION}:`;

function publicSessionKey(deviceId, source, session) {
  const { sessionId } = require("./session-report.js");
  return sessionId(deviceId, source, sessionId(deviceId, source, session));
}

function localDate(time) {
  const d = new Date(time);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

function schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_files (
      file_id TEXT PRIMARY KEY, source TEXT NOT NULL, signature TEXT NOT NULL, checked_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_sessions (
      file_id TEXT NOT NULL, source TEXT NOT NULL, session TEXT NOT NULL,
      cwd TEXT, git_url TEXT, title TEXT, parent TEXT,
      first_at INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL DEFAULT 0,
      turns_known INTEGER NOT NULL DEFAULT 0, category INTEGER NOT NULL DEFAULT ${OTHER},
      name_flags INTEGER NOT NULL DEFAULT 3,
      PRIMARY KEY(file_id, source, session));
    CREATE TABLE IF NOT EXISTS task_turns (
      file_id TEXT NOT NULL, source TEXT NOT NULL, session TEXT NOT NULL,
      turn_id TEXT NOT NULL, time INTEGER NOT NULL,
      PRIMARY KEY(file_id, source, session, turn_id));
    CREATE INDEX IF NOT EXISTS task_turns_time ON task_turns(time);
  `);
  if (!hasNameFlags(db)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!hasNameFlags(db)) db.exec("ALTER TABLE task_sessions ADD COLUMN name_flags INTEGER NOT NULL DEFAULT 3");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

function hasNameFlags(db) {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('task_sessions') WHERE name='name_flags'").get());
}

function normalizeRemote(url) {
  if (typeof url !== "string") return null;
  let text = url.trim();
  if (!text) return null;
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^@/]+@/, "");
  text = text.replace(/^([^/:]+):(\d+)\//, "$1/").replace(/^([^/:]+):(?!\d+\/)/, "$1/");
  text = text.replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
  return text || null;
}

function projectInfo(cwd, gitUrl) {
  const remote = normalizeRemote(gitUrl);
  if (remote) {
    const parts = remote.split("/").filter(Boolean);
    const repo = parts.at(-1) || remote;
    const dirName = cwd ? path.basename(cwd) : "";
    return { key: hash16("git:" + remote), name: dirName || repo, kind: "git", detail: repo };
  }
  if (typeof cwd === "string" && cwd) {
    return { key: hash16("dir:" + cwd), name: path.basename(cwd) || cwd, kind: "dir", detail: null };
  }
  return null;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((block) => block && typeof block.text === "string" &&
      (block.type === "text" || block.type === "input_text")).map((block) => block.text).join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

function stripReminders(text) {
  return String(text || "").replace(/<system-reminder[\s\S]*?<\/system-reminder>/gi, "").trim();
}

function trustedTitle(title, firstPrompt) {
  if (typeof title !== "string") return null;
  const clean = title.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 200) return null;
  if (firstPrompt) {
    const prompt = String(firstPrompt).replace(/\s+/g, " ").trim();
    if (prompt) {
      const trimmed = clean.replace(/[.…]+$/u, "").trim();
      if (trimmed.length >= 4 && (prompt.startsWith(trimmed) || prompt.includes(clean) ||
          clean.startsWith(prompt.slice(0, Math.min(prompt.length, 60))))) return null;
      if (clean === prompt) return null;
    }
  }
  return clean;
}

function timeOf(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

async function eachJsonLine(file, fn) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let index = 0;
  try {
    for await (const line of lines) {
      index++;
      if (!line.trim()) continue;
      let data;
      try { data = JSON.parse(line); } catch { continue; }
      if (data && typeof data === "object") fn(data, index);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

function eachBufferLine(text, fn) {
  let index = 0;
  for (const line of text.split("\n")) {
    index++;
    if (!line.trim()) continue;
    let data;
    try { data = JSON.parse(line); } catch { continue; }
    if (data && typeof data === "object") fn(data, index);
  }
}

function codexRoot() {
  const root = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  // Check the index path, not the whole Codex home (which also contains credentials).
  try {
    inspectPath(path.join(root, "session_index.jsonl"), { external: true, missing: true, legacyAlias: true });
    return root;
  } catch { return null; }
}

function codexTitleMap() {
  const map = new Map();
  const root = codexRoot();
  if (!root) return map;
  try {
    const index = path.join(root, "session_index.jsonl");
    if (fs.existsSync(index)) {
      for (const line of fs.readFileSync(index, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (row?.id && typeof row.thread_name === "string") map.set(row.id, row.thread_name);
        } catch { /* skip partial lines */ }
      }
    }
  } catch { /* optional title source */ }
  try {
    for (const name of fs.readdirSync(root)) {
      if (!/^state_\d+\.sqlite$/.test(name)) continue;
      const db = openTitleSource(path.join(root, name));
      if (!db) continue;
      try {
        const columns = db.prepare("PRAGMA table_info(threads)").all().map((column) => column.name);
        if (!columns.includes("id") || !columns.includes("title")) continue;
        for (const row of db.prepare("SELECT id, title FROM threads WHERE title IS NOT NULL AND title <> ''").all()) {
          if (!map.has(row.id)) map.set(row.id, row.title);
        }
      } finally { db.close(); }
    }
  } catch { /* state database may be locked or absent */ }
  return map;
}

async function parseCodex(file, titles) {
  let state = null;
  const ensure = () => state ??= { session: null, cwd: null, gitUrl: null, parent: null,
    firstAt: 0, lastAt: 0, turns: new Map(), legacy: new Map(), firstPrompt: "", sawNew: false };
  function handle(d) {
    const s = ensure();
    const time = timeOf(d.timestamp);
    if (Number.isFinite(time) && time > 0) {
      if (!s.firstAt || time < s.firstAt) s.firstAt = time;
      if (time > s.lastAt) s.lastAt = time;
    }
    const payload = d.payload && typeof d.payload === "object" ? d.payload : {};
    if (d.type === "session_meta") {
      const id = typeof payload.id === "string" ? payload.id : typeof payload.session_id === "string" ? payload.session_id : null;
      if (id) s.session = id;
      if (typeof payload.cwd === "string" && payload.cwd) s.cwd = payload.cwd;
      const git = payload.git?.repository_url;
      if (typeof git === "string" && git) s.gitUrl = git;
      const parent = payload.parent_thread_id || payload.source?.subagent?.thread_spawn?.parent_thread_id;
      if (typeof parent === "string" && parent) s.parent = parent;
      return;
    }
    if (d.type === "event_msg" && payload.type === "item_completed" && payload.item?.type === "UserMessage") {
      const item = payload.item;
      const text = textOf(item.content);
      const id = typeof item.id === "string" && item.id ? item.id : typeof item.client_id === "string" ? item.client_id : hashId(String(time) + text);
      if (!s.firstPrompt && text) s.firstPrompt = text;
      s.sawNew = true;
      if (Number.isFinite(time) && time > 0) s.turns.set(id, time);
      return;
    }
    if (d.type === "event_msg" && payload.type === "user_message") {
      const text = textOf(payload.message ?? payload.text ?? payload.content);
      const id = typeof payload.id === "string" && payload.id ? payload.id : hashId(String(time) + text);
      if (!s.firstPrompt && text) s.firstPrompt = text;
      if (Number.isFinite(time) && time > 0) s.legacy.set(id, time);
    }
  }
  if (file.endsWith(".zst")) {
    const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString("utf8");
    eachBufferLine(text, handle);
  } else {
    await eachJsonLine(file, handle);
  }
  const s = ensure();
  if (!s.session) {
    const match = /rollout-[^/]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(path.basename(file));
    s.session = match?.[1] ?? path.basename(file, ".jsonl");
  }
  const turns = s.sawNew ? s.turns : s.legacy;
  return [{
    session: s.session, cwd: s.cwd, gitUrl: s.gitUrl, title: titles.get(s.session) ?? null,
    firstPrompt: s.firstPrompt, parent: s.parent, firstAt: s.firstAt, lastAt: s.lastAt,
    turnsKnown: true, turns: [...turns].map(([id, time]) => ({ id, time })),
  }];
}

async function parseClaude(file) {
  let session = path.basename(file, ".jsonl");
  let cwd = null, title = null, parent = null, firstAt = 0, lastAt = 0, firstPrompt = "";
  let autoTitle = null;
  const turns = new Map();
  await eachJsonLine(file, (d) => {
    const time = timeOf(d.timestamp);
    if (Number.isFinite(time) && time > 0) {
      if (!firstAt || time < firstAt) firstAt = time;
      if (time > lastAt) lastAt = time;
    }
    if (typeof d.sessionId === "string" && d.sessionId) session = d.sessionId;
    if (typeof d.cwd === "string" && d.cwd) cwd = d.cwd;
    if (typeof d.parentSessionId === "string" && d.parentSessionId) parent = d.parentSessionId;
    if (d.type === "custom-title" && typeof d.customTitle === "string") title = d.customTitle;
    if (d.type === "ai-title" && typeof d.aiTitle === "string") autoTitle = d.aiTitle;
    if (d.type !== "user" || d.isSidechain || d.isMeta || d.isCompactSummary) return;
    const content = d.message?.content;
    if (Array.isArray(content) && content.length && content.every((block) => block?.type === "tool_result")) return;
    let text = textOf(content).trim();
    if (!text) return;
    if (/^<(?:system-reminder|command-|local-command)/i.test(text) ||
        /^(?:Caveat:|\[Request interrupted|Your response above was stopped|This session is being continued)/i.test(text)) return;
    text = stripReminders(text);
    if (!text) return;
    if (!firstPrompt) firstPrompt = text;
    const id = d.uuid || d.promptId || hashId(String(time) + text);
    if (Number.isFinite(time) && time > 0) turns.set(String(id), time);
  });
  if (!title && firstPrompt && validTaskName(autoTitle, "title") &&
      matchesIndependentTitle(autoTitle, autoTitle, firstPrompt)) title = autoTitle;
  return [{ session, cwd, gitUrl: null, title, firstPrompt, parent, firstAt, lastAt,
    turnsKnown: true, turns: [...turns].map(([id, time]) => ({ id, time })) }];
}

function parseZcode(file) {
  const db = openSourceDatabase(file, 200);
  try {
    const sessions = db.prepare("SELECT id, parent_id, directory, title, time_created FROM session").all();
    const turnsBySession = new Map();
    const prompts = db.prepare(`SELECT id, session_id, data FROM message
      WHERE json_extract(data,'$.semantics.origin')='real_user'
        AND json_extract(data,'$.semantics.kind')='user_prompt'`);
    for (const row of prompts.all()) {
      let data;
      try { data = JSON.parse(row.data); } catch { continue; }
      const time = timeOf(data.time?.created);
      if (!Number.isFinite(time) || time <= 0) continue;
      const text = String(data.metadata?.inputIntent?.text ?? data.metadata?.conversationInputIntent?.text ?? "");
      let list = turnsBySession.get(row.session_id);
      if (!list) turnsBySession.set(row.session_id, list = []);
      list.push({ id: String(row.id), time, text });
    }
    return sessions.map((row) => {
      const turns = turnsBySession.get(row.id) ?? [];
      const firstPrompt = turns.find((turn) => turn.text)?.text ?? "";
      const times = turns.map((turn) => turn.time);
      const created = timeOf(row.time_created);
      return {
        session: row.id, cwd: row.directory || null, gitUrl: null, title: row.title || null,
        firstPrompt, parent: row.parent_id || null,
        firstAt: times.length ? Math.min(...times) : (Number.isFinite(created) ? created : 0),
        lastAt: times.length ? Math.max(...times) : (Number.isFinite(created) ? created : 0),
        turnsKnown: true, turns: turns.map(({ id, time }) => ({ id, time })),
      };
    });
  } finally { db.close(); }
}

async function parseDsh(file) {
  const { readEvents } = require("../providers/dsh.js");
  let session = path.basename(path.dirname(file));
  let cwd = null, parent = null, title = null, firstAt = 0, lastAt = 0, firstPrompt = "";
  const turns = new Map();
  for (const { event, position } of readEvents(file)) {
    const time = timeOf(event.time);
    if (Number.isFinite(time) && time > 0) {
      if (!firstAt || time < firstAt) firstAt = time;
      if (time > lastAt) lastAt = time;
    }
    if (event.type === "session") {
      if (event.id) session = String(event.id);
      if (typeof event.cwd === "string" && event.cwd) cwd = event.cwd;
      if (typeof event.parentSession === "string" && event.parentSession) parent = event.parentSession;
      const created = timeOf(event.createdAt);
      if (Number.isFinite(created) && created > 0 && (!firstAt || created < firstAt)) firstAt = created;
      continue;
    }
    if (event.type === "session/title") {
      const data = event.data ?? {};
      if (data.source?.kind === "provider" && typeof data.title === "string") title = data.title;
      continue;
    }
    if (event.type === "user/message" && event.data?.source?.kind === "user") {
      const text = textOf(event.data.content);
      if (!firstPrompt && text) firstPrompt = text;
      const id = String(event.seq ?? position);
      if (Number.isFinite(time) && time > 0) turns.set(id, time);
    }
  }
  return [{ session, cwd, gitUrl: null, title, firstPrompt, parent, firstAt, lastAt,
    turnsKnown: true, turns: [...turns].map(([id, time]) => ({ id, time })) }];
}

async function parseKimi(file) {
  const parts = file.split(path.sep);
  const agentsAt = parts.lastIndexOf("agents");
  // Provider session IDs keep the directory name as-is (including "session_" or "conv-").
  const session = agentsAt > 0 ? parts[agentsAt - 1] : parts.at(-2);
  const stateDir = agentsAt > 0 ? path.dirname(path.dirname(path.dirname(file))) : path.dirname(file);
  let cwd = null, title = null, firstAt = 0, lastAt = 0, firstPrompt = "";
  try {
    const stateFile = path.join(stateDir, "state.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (typeof state.cwd === "string" && state.cwd) cwd = state.cwd;
    if (state.isCustomTitle && typeof state.custom?.title === "string") title = state.custom.title;
    const updated = timeOf(state.updatedAt);
    if (Number.isFinite(updated) && updated > 0) lastAt = updated;
    const created = timeOf(state.createdAt);
    if (Number.isFinite(created) && created > 0) firstAt = created;
  } catch { /* optional state file */ }
  const turns = new Map();
  await eachJsonLine(file, (d) => {
    if (d.type !== "turn.prompt" && d.type !== "turn.steer") return;
    const time = timeOf(d.time);
    if (!Number.isFinite(time) || time <= 0) return;
    if (!firstAt || time < firstAt) firstAt = time;
    if (time > lastAt) lastAt = time;
    const text = textOf(d.input);
    if (!firstPrompt && d.type === "turn.prompt" && text) firstPrompt = text;
    const id = typeof d.promptId === "string" && d.promptId ? d.promptId : hashId(`${d.turnId ?? ""}:${d.type}:${time}`);
    turns.set(id, time);
  });
  return [{ session, cwd, gitUrl: null, title, firstPrompt, parent: null, firstAt, lastAt,
    turnsKnown: true, turns: [...turns].map(([id, time]) => ({ id, time })) }];
}

async function parseWorkbuddy(file) {
  let session = null, usageSession = null;
  let cwd = null, title = null, firstAt = 0, lastAt = 0, firstPrompt = "";
  const turns = new Map();
  await eachJsonLine(file, (d) => {
    const time = timeOf(d.timestamp);
    if (Number.isFinite(time) && time > 0) {
      if (!firstAt || time < firstAt) firstAt = time;
      if (time > lastAt) lastAt = time;
    }
    if (d.type === "session-meta" && typeof d.sessionId === "string" && d.sessionId) session = d.sessionId;
    if (!usageSession && d.message?.usage && typeof d.sessionId === "string" && d.sessionId) usageSession = d.sessionId;
    if (d.type === "ai-title") {
      if (typeof d.aiTitle === "string") title = d.aiTitle;
      if (typeof d.cwd === "string" && d.cwd) cwd = d.cwd;
      if (typeof d.sessionId === "string" && d.sessionId) session = d.sessionId;
      return;
    }
    if (d.type !== "message" || d.role !== "user") return;
    const raw = textOf(d.content);
    const text = stripReminders(raw);
    if (!text) return;
    if (!firstPrompt) firstPrompt = text;
    if (!cwd) {
      const match = /Workspace Folder:\s*(.+)/.exec(raw);
      if (match) cwd = match[1].trim();
    }
    const id = d.id || hashId(String(time) + text);
    if (Number.isFinite(time) && time > 0) turns.set(String(id), time);
  });
  return [{ session: session ?? usageSession ?? path.basename(file, ".jsonl"),
    cwd, gitUrl: null, title, firstPrompt, parent: null, firstAt, lastAt,
    turnsKnown: true, turns: [...turns].map(([id, time]) => ({ id, time })) }];
}

async function parsePi(file) {
  let session = path.basename(file, ".jsonl");
  let cwd = null, firstAt = 0, lastAt = 0, firstPrompt = "";
  const turns = new Map();
  await eachJsonLine(file, (d) => {
    const time = timeOf(d.timestamp);
    if (Number.isFinite(time) && time > 0) {
      if (!firstAt || time < firstAt) firstAt = time;
      if (time > lastAt) lastAt = time;
    }
    if (d.type === "session") {
      if (d.id) session = String(d.id);
      if (typeof d.cwd === "string" && d.cwd) cwd = d.cwd;
      return;
    }
    if (d.type !== "message" || d.message?.role !== "user") return;
    const text = textOf(d.message.content);
    if (!text.trim()) return;
    if (!firstPrompt) firstPrompt = text;
    const id = d.id || hashId(String(time) + text);
    if (Number.isFinite(time) && time > 0) turns.set(String(id), time);
  });
  return [{ session, cwd, gitUrl: null, title: null, firstPrompt, parent: null, firstAt, lastAt,
    turnsKnown: true, turns: [...turns].map(([id, time]) => ({ id, time })) }];
}

async function parseQoder(file) {
  let session = path.basename(file, ".jsonl");
  let cwd = null, firstAt = 0, lastAt = 0, firstPrompt = "";
  const turns = new Map();
  await eachJsonLine(file, (d) => {
    const time = timeOf(d.timestamp);
    if (Number.isFinite(time) && time > 0) {
      if (!firstAt || time < firstAt) firstAt = time;
      if (time > lastAt) lastAt = time;
    }
    if (typeof d.sessionId === "string" && d.sessionId) session = d.sessionId;
    if (d.type === "workspace-directories" && Array.isArray(d.directories) && d.directories[0]) cwd = d.directories[0];
    if (d.type !== "user") return;
    const text = textOf(d.message?.content);
    if (!text.trim()) return;
    if (!firstPrompt) firstPrompt = text;
    const id = d.uuid || d.promptId || hashId(String(time) + text);
    if (Number.isFinite(time) && time > 0) turns.set(String(id), time);
  });
  return [{ session, cwd, gitUrl: null, title: null, firstPrompt, parent: null, firstAt, lastAt,
    turnsKnown: true, turns: [...turns].map(([id, time]) => ({ id, time })) }];
}

function parseAntigravitySummaries(file) {
  const db = openSourceDatabase(file, 200);
  try {
    const columns = new Set(db.prepare("PRAGMA table_info(conversation_summaries)").all().map((row) => row.name));
    if (!columns.has("conversation_id")) return [];
    const pick = (name) => columns.has(name) ? name : "NULL";
    const rows = db.prepare(`SELECT conversation_id, ${pick("title")} AS title, ${pick("workspace_uris")} AS workspace_uris,
      ${pick("parent_conversation_id")} AS parent_conversation_id, ${pick("last_modified_time")} AS last_modified_time
      FROM conversation_summaries`).all();
    return rows.map((row) => {
      let cwd = null;
      try {
        const uris = JSON.parse(row.workspace_uris || "[]");
        const first = Array.isArray(uris) ? uris[0] : null;
        if (typeof first === "string" && first.startsWith("file://")) cwd = decodeURIComponent(new URL(first).pathname);
      } catch { /* workspace metadata is optional */ }
      const time = timeOf(row.last_modified_time);
      return {
        session: row.conversation_id, cwd, gitUrl: null, title: row.title || null, firstPrompt: "",
        parent: row.parent_conversation_id || null,
        firstAt: Number.isFinite(time) ? time : 0, lastAt: Number.isFinite(time) ? time : 0,
        turnsKnown: false, turns: [],
      };
    });
  } finally { db.close(); }
}

async function parseAntigravityTranscript(file) {
  const parts = file.split(path.sep);
  const brainAt = parts.lastIndexOf("brain");
  const session = parts[brainAt + 1] ?? path.basename(path.dirname(path.dirname(path.dirname(file))));
  const turns = new Map();
  let firstAt = 0, lastAt = 0, firstPrompt = "";
  await eachJsonLine(file, (d) => {
    if (d.type !== "USER_INPUT" || d.source !== "USER_EXPLICIT") return;
    const time = timeOf(d.created_at);
    if (!Number.isFinite(time) || time <= 0) return;
    if (!firstAt || time < firstAt) firstAt = time;
    if (time > lastAt) lastAt = time;
    const text = textOf(d.content);
    if (!firstPrompt && text) firstPrompt = text;
    const id = String(d.step_index ?? hashId(String(time) + text));
    turns.set(id, time);
  });
  return [{ session, cwd: null, gitUrl: null, title: null, firstPrompt, parent: null, firstAt, lastAt,
    turnsKnown: true, turns: [...turns].map(([id, time]) => ({ id, time })) }];
}

function saveFile(db, fileId, source, signature, records, allowNames) {
  db.exec("BEGIN IMMEDIATE");
  try {
    // Missing sessions can belong to an earlier generation of the same file.
    db.prepare("UPDATE task_sessions SET name_flags=0 WHERE file_id=? AND name_flags<>0").run(fileId);
    const previous = db.prepare(`SELECT cwd, git_url, title, parent, first_at, last_at, turns_known, category,
      (SELECT MIN(time) FROM task_turns t WHERE t.file_id=s.file_id AND t.source=s.source AND t.session=s.session) AS first_turn
      FROM task_sessions s WHERE file_id=? AND source=? AND session=?`);
    const saveSession = db.prepare(`INSERT OR REPLACE INTO task_sessions
      (file_id, source, session, cwd, git_url, title, parent, first_at, last_at, turns_known, category, name_flags)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    const saveTurn = db.prepare(`INSERT INTO task_turns (file_id, source, session, turn_id, time) VALUES (?,?,?,?,?)
      ON CONFLICT(file_id, source, session, turn_id) DO UPDATE SET time=excluded.time WHERE time<>excluded.time`);
    for (const record of records) {
      if (!record.session) continue;
      const firstAt = Number.isFinite(record.firstAt) && record.firstAt > 0 ? record.firstAt : 0;
      const lastAt = Number.isFinite(record.lastAt) && record.lastAt >= firstAt ? record.lastAt : firstAt;
      const turns = record.turns ?? [];
      const prior = previous.get(fileId, source, record.session);
      // Do not reclassify from a later prompt when only a suffix remains.
      const missingStart = prior && ((prior.first_at > 0 && (!firstAt || prior.first_at < firstAt)) ||
        (prior.first_turn > 0 && !turns.some((turn) => turn.time <= prior.first_turn)));
      const partial = prior && (missingStart || lastAt < prior.last_at);
      const observedTitle = missingStart ? null : trustedTitle(record.title, record.firstPrompt);
      const title = observedTitle ?? (partial ? prior.title : null);
      const category = missingStart ? prior.category : classifyTask(title, record.firstPrompt);
      const hasProject = Boolean(record.cwd || record.gitUrl);
      if (!firstAt && !hasProject && !observedTitle && !record.parent && !turns.length) continue;
      const cwd = hasProject ? record.cwd || null : prior?.cwd ?? null;
      const gitUrl = hasProject ? record.gitUrl || null : prior?.git_url ?? null;
      const parent = record.parent || (partial ? prior.parent : null);
      const retainedStart = prior?.first_at && firstAt ? Math.min(prior.first_at, firstAt) : prior?.first_at || firstAt;
      const nameFlags = (hasProject ? shareProject : 0) | (observedTitle ? shareTitle : 0);
      saveSession.run(fileId, source, record.session, cwd, gitUrl, title, parent,
        retainedStart, Math.max(prior?.last_at ?? 0, lastAt),
        record.turnsKnown || prior?.turns_known ? 1 : 0, category, allowNames ? nameFlags : 0);
      for (const turn of turns) {
        if (!Number.isFinite(turn.time) || turn.time <= 0) continue;
        saveTurn.run(fileId, source, record.session, String(turn.id), Math.round(turn.time));
      }
    }
    db.prepare("INSERT OR REPLACE INTO task_files (file_id, source, signature, checked_at) VALUES (?,?,?,?)")
      .run(fileId, source, signature, Date.now());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

async function discoverFiles(provider, format) {
  const files = [];
  const errors = () => {};
  if (format === "antigravity") {
    for (const value of provider.paths) {
      if (isGitPath(value) || require("./antigravity-usage.js").isOrcaRoot(value)) continue;
      const base = path.dirname(absolute(value));
      const summaries = path.join(base, "conversation_summaries.db");
      if (fs.existsSync(summaries)) files.push({ file: summaries, kind: "summaries" });
      const brain = path.join(base, "brain");
      if (!fs.existsSync(brain)) continue;
      let entries = [];
      try { entries = fs.readdirSync(brain, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory() || isGitPath(entry.name)) continue;
        const transcript = path.join(brain, entry.name, ".system_generated", "logs", "transcript.jsonl");
        if (fs.existsSync(transcript)) files.push({ file: transcript, kind: "transcript" });
      }
    }
    return files;
  }
  try {
    for await (const input of provider.discover({ discoveryError: errors })) {
      if (input.projection) continue;
      files.push({ file: input.file, kind: "default" });
    }
  } catch { /* Other providers and previously collected task history remain available. */ }
  if (format === "codex") {
    for (const root of provider.paths) {
      const dir = absolute(root);
      if (isGitPath(dir)) continue;
      try {
        for await (const file of walk(dir, (name) => name.endsWith(".jsonl.zst"), errors)) {
          files.push({ file, kind: "default" });
        }
      } catch { /* optional archived directory */ }
    }
  }
  return files;
}

async function syncTaskHistory(db, { now = Date.now(), sources = null } = {}) {
  schema(db);
  const nameCutoff = now - nameSharingWindow;
  const lookup = db.prepare("SELECT signature FROM task_files WHERE file_id=?");
  const hasSharedNames = db.prepare("SELECT 1 FROM task_sessions WHERE file_id=? AND name_flags<>0 LIMIT 1");
  const titles = codexTitleMap();
  const providers = configuredProviders().filter((provider) => !provider.disabled &&
    (!sources || sources.includes(provider.format || provider.id)));
  const adapters = {
    codex: (file) => parseCodex(file, titles),
    claude: parseClaude,
    zcode: parseZcode,
    dsh: parseDsh,
    kimi: parseKimi,
    workbuddy: parseWorkbuddy,
    pi: parsePi,
    qoder: parseQoder,
  };
  for (const provider of providers) {
    const format = provider.format || provider.id;
    if (format !== "antigravity" && !adapters[format]) continue;
    const source = provider.id;
    const found = await discoverFiles(provider, format);
    const seen = new Set();
    const localNamesOnly = [];
    for (const entry of found) {
      const file = entry.file;
      const fileId = hashId(JSON.stringify([source, originOf(file), entry.kind]));
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) continue;
        const sqlite = format === "zcode" || (format === "antigravity" && entry.kind === "summaries");
        const [wal] = sqlite ? sqliteSidecars(file) : [];
        const allowNames = Math.max(stat.mtimeMs, wal?.size ? wal.mtimeMs : 0) >= nameCutoff;
        const rawSignature = sqlite ? sqliteSignature(file) : fileSignature(file);
        if (!rawSignature) continue;
        // Invalidate per file so an unreadable or older source keeps its last derivation.
        const signature = parserVersion + (format === "dsh" ? "dsh-2:" : "") + rawSignature;
        const prior = lookup.get(fileId);
        if (prior?.signature !== signature) {
          let records;
          if (format === "antigravity") {
            records = entry.kind === "summaries" ? parseAntigravitySummaries(file) : await parseAntigravityTranscript(file);
          } else {
            records = await adapters[format](file);
          }
          saveFile(db, fileId, source, signature, records, allowNames);
        } else if (!allowNames && hasSharedNames.get(fileId)) {
          localNamesOnly.push(fileId);
        }
        seen.add(fileId);
      } catch {
        logIssue({ source, code: "task-history-read-failed", origin: originOf(file) });
      }
    }
    const missing = db.prepare("SELECT file_id FROM task_files WHERE source=?").all(source)
      .filter((row) => !seen.has(row.file_id));
    if (!missing.length && !localNamesOnly.length) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      const hideNames = db.prepare("UPDATE task_sessions SET name_flags=0 WHERE file_id=? AND name_flags<>0");
      for (const fileId of localNamesOnly) hideNames.run(fileId);
      const invalidate = db.prepare("DELETE FROM task_files WHERE file_id=?");
      for (const { file_id: fileId } of missing) {
        hideNames.run(fileId);
        invalidate.run(fileId);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return { sources: providers.map((provider) => provider.id) };
}

function mergeTaskRows(rows) {
  const merged = new Map();
  for (const row of rows) {
    const id = row.source + "\0" + row.session;
    let item = merged.get(id);
    if (!item) {
      item = { source: row.source, session: row.session, cwd: null, git_url: null,
        title: null, parent: null, turnsKnown: false, category: null, firstAt: 0, lastAt: 0 };
      merged.set(id, item);
    }
    if (!item.cwd && row.cwd) item.cwd = row.cwd;
    if (!item.git_url && row.git_url) item.git_url = row.git_url;
    if (!item.title && row.title) item.title = row.title;
    if (!item.parent && row.parent) item.parent = row.parent;
    if (row.turns_known) item.turnsKnown = true;
    if (Number.isInteger(row.category)) {
      item.category = item.category === null ? row.category : mergeCategory(item.category, row.category);
    }
    const firstAt = Number.isInteger(row.first_at) ? row.first_at : 0;
    const lastAt = Number.isInteger(row.last_at) ? row.last_at : 0;
    if (firstAt > 0 && (!item.firstAt || firstAt < item.firstAt)) item.firstAt = firstAt;
    if (lastAt > item.lastAt) item.lastAt = lastAt;
  }
  // Only use metadata already present in the session records. A directory can
  // be reused for a different checkout, so never guess between conflicting URLs.
  const remotes = new Map();
  for (const row of rows) {
    if (!row.cwd || !row.git_url || !((row.name_flags ?? shareProject) & shareProject)) continue;
    const remote = normalizeRemote(row.git_url);
    if (!remote) continue;
    if (!remotes.has(row.cwd)) remotes.set(row.cwd, remote);
    else if (remotes.get(row.cwd) !== remote) remotes.set(row.cwd, null);
  }
  for (const row of merged.values()) {
    if (!row.git_url && row.cwd) row.git_url = remotes.get(row.cwd) ?? null;
  }
  return [...merged.values()];
}

function readLocalTasks(db, deviceId, { start = 0, end = Infinity, includeNativeIds = false } = {}) {
  const rows = mergeTaskRows(db.prepare(`SELECT source, session, cwd, git_url, title, parent,
      ${hasNameFlags(db) ? "name_flags" : "3"} AS name_flags, turns_known, category, first_at, last_at FROM task_sessions`).all());
  const counts = new Map();
  const turnRows = db.prepare(`SELECT source, session, COUNT(*) AS turns FROM (
      SELECT DISTINCT source, session, turn_id, time FROM task_turns WHERE time>=? AND time<?
    ) GROUP BY source, session`)
    .all(start, end);
  for (const row of turnRows) counts.set(row.source + "\0" + row.session, row.turns);
  const map = new Map();
  for (const row of rows) {
    const key = publicSessionKey(deviceId, row.source, row.session);
    const project = projectInfo(row.cwd, row.git_url);
    const turnsKnown = Boolean(row.turnsKnown);
    const nativeIds = includeNativeIds && formatOf(row.source) === "dsh";
    map.set(key, {
      key, source: row.source, deviceId,
      project: project?.key ?? null, projectName: project?.name ?? null,
      projectKind: project?.kind ?? null, projectDetail: project?.detail ?? null,
      category: Number.isInteger(row.category) ? row.category : OTHER,
      title: row.title || null,
      parent: row.parent ? publicSessionKey(deviceId, row.source, row.parent) : null,
      // DSH's own IDs are for the local admin view only; snapshots keep the hashed keys.
      nativeId: nativeIds ? row.session : null,
      parentNativeId: nativeIds && row.parent ? row.parent : null,
      firstAt: row.firstAt || 0, lastAt: row.lastAt || 0,
      turnsKnown,
      turns: turnsKnown ? (counts.get(row.source + "\0" + row.session) ?? 0) : null,
    });
  }
  return map;
}

function taskSnapshot(db) {
  const deviceId = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  const rows = mergeTaskRows(db.prepare(`SELECT source, session, cwd, git_url, parent,
      ${hasNameFlags(db) ? "name_flags" : "3"} AS name_flags, turns_known, category, first_at, last_at FROM task_sessions`).all());
  const days = new Map();
  const turnRows = db.prepare("SELECT DISTINCT source, session, turn_id, time FROM task_turns").iterate();
  for (const row of turnRows) {
    const id = row.source + "\0" + row.session;
    let map = days.get(id);
    if (!map) days.set(id, map = {});
    const date = localDate(row.time);
    map[date] = (map[date] ?? 0) + 1;
  }
  const list = [];
  for (const row of rows) {
    const key = publicSessionKey(deviceId, row.source, row.session);
    const project = projectInfo(row.cwd, row.git_url);
    const turnsKnown = Boolean(row.turnsKnown);
    list.push({
      key, source: row.source,
      project: project?.key ?? null,
      projectKind: project?.kind ?? null,
      category: Number.isInteger(row.category) ? row.category : OTHER,
      parent: row.parent ? publicSessionKey(deviceId, row.source, row.parent) : null,
      firstAt: row.firstAt || 0, lastAt: row.lastAt || 0,
      turnsKnown,
      turns: turnsKnown ? (days.get(row.source + "\0" + row.session) ?? {}) : {},
    });
  }
  return list;
}

const unsafeNamePatterns = [
  /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u,
  /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:https?|ftps?|file|mailto|data|ssh|tel|urn|vscode):\S)/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b|[\p{L}\p{N}_.+%-]+@[\p{L}\p{N}_.-]+|\[[a-f0-9:]*:[a-f0-9:]+\]/iu,
  /(?:\b[a-z]:\S|%(?:25)*(?:2[ef]|5c)|[⁄∕⧵])/i,
  /\b(?:bearer|basic)\s+[a-z0-9_+.-]{8,}|\b(?:authorization|pass(?:word|phrase)?|api[ _-]?key|access[ _-]?key|(?:client[ _-]?)?secret|(?:[a-z]+[ _-])?token)["']?\s*[:=]\s*\S/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA|hf_|rk_live_|pk_live_)[a-z0-9_-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i,
  /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[a-z0-9]{24,}\b/i,
];
const dottedName = /(?:[\p{L}\p{N}-]+[.。｡])+\p{L}{2,}/gu;
const codeFilename = /^[\p{L}\p{N}-]+\.(?:[cm]?js|jsx|tsx?|json|toml|ya?ml|css|html)$/iu;

function validTaskName(value, kind) {
  if ((kind !== "title" && kind !== "project") || typeof value !== "string" ||
      !value.length || value.length > 200 || value !== value.trim()) return false;
  const normalized = value.normalize("NFKC");
  if (normalized !== normalized.trim() || /^[.~]{1,2}$/.test(normalized) ||
      unsafeNamePatterns.some((pattern) => pattern.test(value) || pattern.test(normalized))) return false;
  if ((normalized.match(dottedName) ?? []).some((name) => !codeFilename.test(name))) return false;
  // A spaced slash can be punctuation in a title. Adjacent slashes can carry paths.
  return kind === "project" ? !/[\\/]/.test(normalized) : !/\\|^\/|\/$|\S\/|\/\S/.test(normalized);
}

const independentTitleFormats = new Set(["claude", "dsh", "kimi", "workbuddy"]);
const titleProofFormats = new Set(["codex", "zcode", "antigravity"]);
const projectNameKey = /^[a-f0-9]{16}$/;
const taskNameKey = /^[a-f0-9]{32}$/;

function firstExplicitInput(file) {
  if (!inspectPath(file, { external: true, legacyAlias: true })?.isFile()) return "";
  const fd = fs.openSync(file, sourceReadFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return "";
    const buffer = Buffer.alloc(Math.min(stat.size, 256 * 1024));
    const size = fs.readSync(fd, buffer);
    const lines = buffer.toString("utf8", 0, size).split("\n");
    if (size < stat.size) lines.pop();
    for (const line of lines) {
      let step;
      try { step = JSON.parse(line); } catch { continue; }
      if (step?.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT") continue;
      const input = textOf(step.content).trim();
      if (input) return input;
    }
    return "";
  } finally { fs.closeSync(fd); }
}

function matchesIndependentTitle(title, stored, prompt) {
  if (trustedTitle(title, prompt) !== stored) return false;
  if (!prompt) return true;
  const comparable = (value) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const input = comparable(prompt);
  const lead = input.slice(0, 16);
  const candidate = comparable(stored);
  if (candidate === lead || (lead.length >= 4 && candidate.includes(lead))) return false;
  return !candidate.split(/[:|…]|\s[-–—]\s/u).some((part) => {
    const excerpt = part.trim();
    return excerpt.length >= 4 && input.startsWith(excerpt);
  });
}

function openTitleSource(file) {
  if (!inspectPath(file, { external: true, legacyAlias: true })?.isFile()) return null;
  sqliteSidecars(file);
  return openSourceDatabase(file, 200);
}

function confirmCodexTitles(rows, titles) {
  const root = codexRoot();
  if (!root) return;
  const confirmed = new Set(), rejected = new Set();
  let files;
  try { files = fs.readdirSync(root).filter((name) => /^state_\d+\.sqlite$/.test(name)); }
  catch { return; }
  for (const name of files) {
    try {
      const source = openTitleSource(path.join(root, name));
      if (!source) continue;
      try {
        if (!hasSourceTable(source, "threads")) continue;
        const lookup = source.prepare(`SELECT CASE WHEN length(first_user_message)<=32768 THEN first_user_message END AS prompt
          FROM threads WHERE id=? LIMIT 2`);
        for (const row of rows) {
          const matches = lookup.all(row.session);
          const prompt = matches[0]?.prompt;
          if (!matches.length) continue;
          if (matches.length !== 1 || typeof prompt !== "string" || !prompt.trim() ||
              !matchesIndependentTitle(row.title, row.title, prompt)) rejected.add(row.key);
          else confirmed.add(row.key);
        }
      } finally { source.close(); }
    } catch { /* A legacy or unavailable state database cannot confirm a title. */ }
  }
  for (const row of rows) {
    if (confirmed.has(row.key) && !rejected.has(row.key)) titles[row.key] = row.title;
  }
}

function confirmSourceTitles(pending, titles) {
  const codexSources = [...pending].filter(([source]) => formatOf(source) === "codex");
  if (codexSources.length) confirmCodexTitles(codexSources.flatMap(([, rows]) => rows), titles);
  if (pending.size === codexSources.length) return;
  let providers;
  try {
    providers = configuredProviders().filter((provider) => !provider.disabled &&
      provider.format !== "codex" && pending.has(provider.id));
  }
  catch { return; }
  for (const provider of providers) {
    const zcode = provider.format === "zcode";
    const table = zcode ? "session" : "conversation_summaries";
    const fields = zcode ? "id, title_source, title" : "conversation_id, title";
    const id = zcode ? "id" : "conversation_id";
    for (const root of provider.paths) {
      const base = path.dirname(absolute(root));
      const file = zcode ? absolute(root) : path.join(base, "conversation_summaries.db");
      try {
        const source = openTitleSource(file);
        if (!source) continue;
        try {
          if (!hasSourceTable(source, table)) continue;
          const lookup = source.prepare(`SELECT ${fields} FROM ${table} WHERE ${id}=? AND length(title)<=200 LIMIT 2`);
          for (const row of pending.get(provider.id)) {
            if (Object.hasOwn(titles, row.key) || !/^[\w-]{1,200}$/.test(row.session)) continue;
            const result = lookup.all(row.session);
            if (result.length !== 1) continue;
            const current = result[0];
            if (!validTaskName(current.title, "title")) continue;
            if (zcode) {
              if (!["generated", "custom"].includes(current.title_source) ||
                  !matchesIndependentTitle(current.title, row.title, "")) continue;
            } else {
              const transcript = path.join(base, "brain", row.session, ".system_generated", "logs", "transcript.jsonl");
              let prompt;
              try { prompt = firstExplicitInput(transcript); } catch { continue; }
              if (!prompt || !matchesIndependentTitle(current.title, row.title, prompt)) continue;
            }
            titles[row.key] = row.title;
          }
        } finally { source.close(); }
      } catch { /* Missing or unavailable source evidence leaves the title out. */ }
    }
  }
}

function taskNames(db, entries) {
  const projects = {}, titles = {};
  if (!Array.isArray(entries) || !entries.length) return { projects, titles };
  const deviceId = db.prepare("SELECT ledger_id FROM identity").get()?.ledger_id;
  if (!deviceId) return { projects, titles };
  const nameFlags = hasNameFlags(db) ? "name_flags" : "3";
  const rows = mergeTaskRows(db.prepare(`SELECT source, session, parent, last_at,
      CASE WHEN (${nameFlags} & ${shareProject}) <> 0 THEN cwd END AS cwd,
      CASE WHEN (${nameFlags} & ${shareProject}) <> 0 THEN git_url END AS git_url,
      CASE WHEN (${nameFlags} & ${shareTitle}) <> 0 THEN title END AS title
      FROM task_sessions`).all());
  const enabled = new Set(configuredProviders().filter((provider) => !provider.disabled).map((provider) => provider.id));
  const local = new Map(rows.map((row) => [publicSessionKey(deviceId, row.source, row.session), row]));
  const rawIds = new Set([deviceId, ...rows.flatMap((row) => [row.session, row.parent])]);
  const safeName = (value, kind) => validTaskName(value, kind) && !rawIds.has(value) &&
    !(value.match(/[\p{L}\p{N}_.-]+/gu) ?? []).some((token) => rawIds.has(token));
  const pending = new Map();
  const nameCutoff = Date.now() - nameSharingWindow;
  for (const entry of entries) {
    if (typeof entry?.key !== "string" || !taskNameKey.test(entry.key)) continue;
    const row = local.get(entry.key);
    if (!row || row.source !== entry.source || !enabled.has(row.source)) continue;
    if (row.lastAt && row.lastAt < nameCutoff) continue;
    const parent = row.parent && publicSessionKey(deviceId, row.source, row.parent);
    if (parent && parent !== entry.key && local.has(parent)) continue;
    const project = projectInfo(row.cwd, row.git_url);
    if ((project?.key ?? null) !== entry.project) continue;
    if (project && projectNameKey.test(entry.project)) {
      const basename = row.cwd && path.isAbsolute(row.cwd) && path.relative(os.homedir(), row.cwd) && path.basename(row.cwd);
      const remote = project.kind === "git" && normalizeRemote(row.git_url);
      const repo = remote && remote.includes("/") && !/[?#]/.test(remote) ? project.detail : null;
      const name = [repo, basename].find((value) => safeName(value, "project"));
      if (name && (!projects[entry.project] || name < projects[entry.project])) projects[entry.project] = name;
    }
    if (!safeName(row.title, "title")) continue;
    const format = formatOf(row.source);
    if (independentTitleFormats.has(format)) {
      titles[entry.key] = row.title;
    } else if (titleProofFormats.has(format)) {
      if (!pending.has(row.source)) pending.set(row.source, []);
      pending.get(row.source).push({ key: entry.key, session: row.session, title: row.title });
    }
  }
  if (pending.size) confirmSourceTitles(pending, titles);
  return { projects, titles };
}

module.exports = {
  normalizeRemote, projectInfo, readLocalTasks, schema, syncTaskHistory, taskSnapshot,
  taskNames, validTaskName, trustedTitle, localDate,
};
