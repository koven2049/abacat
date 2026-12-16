"use strict";

const path = require("node:path");
const { existsSync } = require("node:fs");
const { roots, walk } = require("./ledger-json");
const { records } = require("./skills-jsonl");
const { inferredSkillTool } = require("./skills-read");
const { iterateRows, openSourceDatabase, requireSourceTable } = require("./sqlite-rows.js");

function skillName(value) {
  return typeof value === "string" &&
    /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(value)
    ? value
    : null;
}

function toolCall(ctx, tool, args, event, workbuddy) {
  if (tool === "Skill") {
    ctx.event({
      ...event,
      kind: "explicit",
      name: skillName(args?.skill ?? (workbuddy ? args?.command : null)),
    });
  } else {
    const { edit, read } = inferredSkillTool(ctx, tool, args);
    if (edit) ctx.edit?.({ name: edit, session: event.session, turn: event.turn });
    if (read) ctx.event({ ...event, ...read });
  }
}

function workbuddy(d, ctx, session) {
  const p = d.providerData || {};
  const event = { time: d.timestamp, session, turn: p.conversationRequestId };
  if (d.type === "function_call" && typeof d.name === "string") {
    let args = d.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = null;
      }
    }
    toolCall(ctx, d.name, args, { ...event, id: d.callId || d.id }, true);
    return true;
  }
  if (d.type !== "message" || !["user", "assistant"].includes(d.role))
    return false;
  if (
    d.role === "user" &&
    p.isMeta === true &&
    p.skipRun === true &&
    d.id &&
    Array.isArray(d.content)
  ) {
    for (const [i, part] of d.content.entries()) {
      if (part?.type !== "input_text" || typeof part.text !== "string")
        continue;
      const match =
        /^<skill-preloaded name="([^"\n]+)">\r?\nBase directory for this skill: [^\r\n]+\r?\n/.exec(
          part.text,
        );
      if (match && part.text.trimEnd().endsWith("</skill-preloaded>")) {
        ctx.event({
          ...event,
          id: `${d.id}:${i}`,
          kind: "explicit",
          name: skillName(match[1]),
        });
      }
    }
  }
  return true;
}

function qoder(d, ctx, session, state) {
  const m = d.message;
  if (
    d.type === "assistant" &&
    m?.role === "assistant" &&
    Array.isArray(m.content)
  ) {
    for (const [i, part] of m.content.entries()) {
      if (part?.type !== "tool_use") continue;
      const rowId = m.id || d.uuid;
      toolCall(
        ctx,
        part.name,
        part.input,
        {
          id: part.id || (rowId && `${rowId}:${i}`),
          time: Date.parse(d.timestamp),
          session,
          turn: state.turn || d.responseGroupId || rowId,
        },
        false,
      );
    }
    return true;
  }
  if (d.type !== "user" || m?.role !== "user") return false;
  if (d.origin?.kind === "human") state.turn = d.promptId || d.uuid;
  // A manual invocation has a command wrapper and an injected skill body with
  // the same prompt ID. Tool results and context-restoration snapshots do not.
  if (!d.promptId || typeof m.content !== "string") return true;
  if (!d.isMeta) {
    const match =
      /^<command-message>([^<\n]+)<\/command-message>\r?\n<command-name>\/\1<\/command-name>$/.exec(
        m.content,
      );
    if (match) state.commands.set(d.promptId, match[1]);
  } else if (d.isMeta === true) {
    const match = /^Base directory for this skill: ([^\r\n]+)\r?\n/.exec(
      m.content,
    );
    if (match)
      state.loads.set(d.promptId, {
        dir: match[1],
        time: Date.parse(d.timestamp),
      });
  }
  const name = state.commands.get(d.promptId);
  const load = state.loads.get(d.promptId);
  if (name && load && path.basename(load.dir) === name.split(":").at(-1)) {
    ctx.event({
      kind: "explicit",
      name: skillName(name),
      id: d.promptId,
      session,
      turn: d.promptId,
      time: load.time,
    });
    state.commands.delete(d.promptId);
    state.loads.delete(d.promptId);
  }
  return true;
}

function workbuddyIndex(root) {
  return path.join(path.dirname(root), "workbuddy.db");
}

function deletedWorkbuddySessions(root, observed, ctx) {
  const file = workbuddyIndex(root);
  if (!existsSync(file)) return;
  const db = openSourceDatabase(file, 0);
  try {
    requireSourceTable(db, "sessions");
    const rows = db.prepare(
      "SELECT id,created_at,updated_at,deleted_at FROM sessions WHERE deleted_at IS NOT NULL",
    );
    for (const row of iterateRows(rows)) {
      if (!observed.has(row.id))
        ctx.gapDuring(
          "部分已删除会话缺少调用明细",
          row.created_at,
          Math.max(row.updated_at, row.deleted_at),
        );
    }
  } finally {
    db.close();
  }
}

async function scan(source, ctx) {
  let found = false;
  for (const root of roots().filter((r) => r.source === source)) {
    const observed = new Set();
    for await (const file of walk(root.dir, root.filename)) {
      found = true;
      let recognized = false;
      const states = new Map();
      for await (const d of records(file, ctx)) {
        const session = d.sessionId || path.basename(file, ".jsonl");
        if (source === "workbuddy") {
          observed.add(session);
          recognized = workbuddy(d, ctx, session) || recognized;
        } else {
          if (!states.has(session))
            states.set(session, { commands: new Map(), loads: new Map() });
          recognized =
            qoder(d, ctx, session, states.get(session)) || recognized;
        }
      }
      if (recognized) ctx.parsed();
      else ctx.gap("部分会话缺少可识别的原始消息。");
    }
    if (source === "workbuddy") {
      try {
        deletedWorkbuddySessions(root.dir, observed, ctx);
      } catch {
        ctx.gap("无法核对 WorkBuddy 已删除会话索引");
      }
    }
  }
  if (!found) ctx.gap("未发现本机原始会话日志。");
}

module.exports = { scan, workbuddyIndex };
