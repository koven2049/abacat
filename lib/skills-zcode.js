"use strict";

const path = require("node:path");
const { existsSync } = require("node:fs");
const { inferredSkillTool } = require("./skills-read.js");
const { defaultDb, openReadOnly } = require("../providers/zcode.js");
const { iterateRows, hasSourceTable, sourceTableColumns, requireSourceTable } = require("./sqlite-rows.js");

const key = (...parts) => JSON.stringify(parts);

// ZCode regenerates message IDs and call IDs at each fork. The original
// message reference and the part's sequence survive, including multiple tool
// calls on a single assistant message.
function messageOrigin(find, session, message) {
  const seen = new Set();
  while (session && message && !seen.has(message)) {
    seen.add(message);
    const row = find.get(message);
    if (!row) return { session, message };
    if (row.session !== session) return null;
    if (!row.inherited) return { session, message };
    session = row.sourceSession;
    message = row.sourceMessage;
  }
  return null;
}

function scanParts(db, ctx, usage, matched) {
  const hasSequence = sourceTableColumns(db, "part").has("sequence");
  const find =
    sourceTableColumns(db, "message").has("session_id") &&
    db.prepare(`
    SELECT session_id AS session, nullif(json_type(data,'$.metadata.forkOrigin'),'null') AS inherited,
           json_extract(data,'$.metadata.forkOrigin.sessionId') AS sourceSession,
           json_extract(data,'$.metadata.forkOrigin.messageId') AS sourceMessage
    FROM message WHERE id=?`);
  const originalPart =
    hasSequence &&
    db.prepare(`
    SELECT 1 FROM part WHERE message_id=? AND session_id=? AND sequence=?`);
  const candidates = ctx.includeInferred
    ? "'Skill','Read','Bash','Edit','Write'"
    : "'Skill'";
  const rows = db.prepare(`
    SELECT p.session_id AS session, p.id AS partId, p.message_id AS message,
           ${hasSequence ? "p.sequence" : "NULL"} AS sequence,
           json_extract(p.data,'$.callID') AS id,
           json_extract(p.data,'$.tool') AS tool,
           json_extract(p.data,'$.state.status') AS status,
           CASE WHEN json_type(p.data,'$.state.input')='object'
                THEN json_extract(p.data,'$.state.input') END AS input,
           json_extract(p.data,'$.state.time.start') AS start, p.time_created AS created,
           json_extract(m.data,'$.parentID') AS turn,
           nullif(json_type(m.data,'$.metadata.forkOrigin'),'null') AS inherited
    FROM part p JOIN message m ON m.id=p.message_id
    WHERE json_extract(p.data,'$.type')='tool'
      AND json_extract(p.data,'$.tool') IN (${candidates})
    ORDER BY inherited IS NOT NULL, coalesce(start, created), partId`);
  const unresolved = () => ctx.gap("部分继承记录无法确认原始调用或时间");
  // Original parts are processed first so a surviving usage row without
  // arguments cannot also count as a separate invocation via a fork.
  const originalCalls = new Set();
  let unmatchedSessions;
  for (const row of iterateRows(rows)) {
    const call = key(row.session, row.id || row.partId);
    let entry = usage.get(call);
    if (entry) matched.add(call);
    if (!(entry ? entry.completed : row.status === "completed")) continue;
    const args = row.input ? JSON.parse(row.input) : {};
    let name, kind, chunk;
    if (row.tool === "Skill") {
      kind = "explicit";
      name = args.skill || null;
    } else if (row.tool === "Edit" || row.tool === "Write") {
      name = inferredSkillTool(ctx, row.tool, args).edit;
      if (!name) continue;
      kind = "edit";
    } else {
      const { read } = inferredSkillTool(ctx, row.tool, args);
      if (!read) continue;
      ({ name, chunk } = read);
      kind = "inferred";
    }

    let { session, message, turn } = row;
    const positioned = Number.isSafeInteger(row.sequence) && row.sequence >= 0;
    let alias = call;
    if (row.inherited) {
      const origin = find && messageOrigin(find, session, message);
      if (!origin || !positioned || !Number.isSafeInteger(row.start)) {
        unresolved();
        continue;
      }
      if (originalPart.get(origin.message, origin.session, row.sequence))
        continue;
      const prompt = turn && messageOrigin(find, session, turn);
      turn = prompt?.session === origin.session ? prompt.message : null;
      ({ session, message } = origin);
      // A clone can retain the call ID on some versions. Otherwise only the
      // original usage table can prove how many of its nameless calls occurred.
      alias = row.id && key(session, row.id);
      entry = alias && usage.get(alias);
      if (entry) {
        matched.add(alias);
        if (!entry.completed) continue;
      } else {
        alias = null;
        if (kind === "explicit") {
          unmatchedSessions ??= new Set(
            [...usage]
              .filter(([id]) => !matched.has(id))
              .map(([, row]) => row.session),
          );
          if (unmatchedSessions.has(session)) {
            unresolved();
            continue;
          }
        }
      }
    }
    if (kind === "edit") {
      if (turn) ctx.edit?.({ name, session, turn });
      continue;
    }
    if (!row.inherited) {
      if (originalCalls.has(call)) continue;
      originalCalls.add(call);
    }
    const id = positioned ? key(session, message, row.sequence) : call;
    ctx.event({
      id,
      alias: alias !== id ? alias : null,
      session,
      time: entry?.time ?? row.start ?? row.created,
      turn: turn || entry?.turn,
      kind,
      name,
      chunk,
    });
  }
}

// The desktop catalog retains task lifetimes and search text after some CLI
// sessions disappear. Only the lifetimes are evidence of a coverage gap.
function desktopIndex(file) {
  if (!file.endsWith(path.join("cli", "db", "db.sqlite"))) return null;
  return path.resolve(path.dirname(file), "../../v2/tasks-index.sqlite");
}

function catalogGaps(db, file, ctx) {
  const index = desktopIndex(file);
  if (!index || !existsSync(index)) return;
  const sessions = new Set(
    db
      .prepare("SELECT id FROM session")
      .all()
      .map((row) => row.id),
  );
  const catalog = openReadOnly(index);
  try {
    requireSourceTable(catalog, "tasks");
    const rows = catalog.prepare(
      `SELECT task_id,created_at,updated_at FROM tasks
      WHERE host_id='local' AND created_at>0 AND searchable_text<>''`,
    );
    for (const row of iterateRows(rows)) {
      if (!sessions.has(row.task_id))
        ctx.gapDuring(
          "部分旧任务仅存桌面索引，缺少工具事件",
          row.created_at,
          row.updated_at,
        );
    }
  } finally {
    catalog.close();
  }
}

async function scan(source, ctx) {
  const file = defaultDb();
  if (!existsSync(file)) {
    ctx.gap("未找到本地 ZCode 数据库");
    return;
  }
  const db = openReadOnly(file);
  try {
    const usage = new Map();
    const matched = new Set();
    const hasUsage = hasSourceTable(db, "tool_usage");
    if (hasUsage) {
      const rows = db.prepare(
        `SELECT session_id AS session, tool_call_id AS id, min(started_at) AS time,
               min(turn_id) AS turn, max(status='completed') AS completed
        FROM tool_usage WHERE tool_name='Skill'
        GROUP BY session_id, tool_call_id`,
      );
      for (const row of iterateRows(rows)) {
        usage.set(key(row.session, row.id), row);
      }
      ctx.parsed();
    }
    if (hasSourceTable(db, "part") && hasSourceTable(db, "message")) {
      scanParts(db, ctx, usage, matched);
      ctx.parsed();
    } else {
      ctx.gap("缺少工具参数或消息表，只能识别用量表中的 Skill 调用");
    }
    if (hasSourceTable(db, "session")) {
      try {
        catalogGaps(db, file, ctx);
      } catch {
        ctx.gap("无法核对 ZCode 桌面任务索引");
      }
    }
    if (!hasUsage) ctx.gap("只能识别会话中保留的工具调用");
    for (const [id, row] of usage) {
      if (row.completed && !matched.has(id))
        ctx.event({
          id,
          time: row.time,
          turn: row.turn,
          session: row.session,
          kind: "explicit",
          name: null,
        });
    }
  } finally {
    db.close();
  }
}

module.exports = { scan, desktopIndex };
