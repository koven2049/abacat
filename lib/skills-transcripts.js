"use strict";

const path = require("node:path");
const { roots, walk } = require("./ledger-json");
const { records } = require("./skills-jsonl");
const { inferredSkillTool } = require("./skills-read");

function toolEvent(tool, args, ctx, { session, turn }) {
  if (tool === "Skill") {
    const name = typeof args?.skill === "string" ? args.skill.trim() : "";
    return { kind: "explicit", name: name || null };
  }
  const { edit, read } = inferredSkillTool(ctx, tool, args);
  if (edit) ctx.edit?.({ name: edit, session, turn });
  return read;
}

function claude(d, state, ctx) {
  if (d.type !== "user" && d.type !== "assistant") return;
  const m = d.message;
  if (!m || m.role !== d.type || !d.timestamp) return;
  ctx.parsed();
  const session = [d.sessionId || state.file, d.agentId]
    .filter(Boolean)
    .join("/");
  const blocks =
    typeof m.content === "string"
      ? [{ type: "text", text: m.content }]
      : m.content;
  if (!Array.isArray(blocks)) return;
  if (m.role === "user") {
    // Tool results also use the user role. Only an actual prompt starts a turn.
    if (
      !d.isMeta &&
      !d.sourceToolUseID &&
      blocks.some((b) => b?.type === "text") &&
      !blocks.some((b) => b?.type === "tool_result")
    ) {
      state.turn = d.promptId || d.uuid;
      const command =
        /^(?:<command-message>[^<]+<\/command-message>\s*)?<command-name>\/([^<>\s]+)<\/command-name>/.exec(
          blocks[0]?.text,
        );
      state.command = command && { uuid: d.uuid, name: command[1] };
    }
    if (!d.isMeta || !d.uuid || d.sourceToolUseID) return;
    // Claude emits this companion for slash commands that load a skill.
    // Companions linked to a Skill tool call are represented by that call.
    const first = blocks[0];
    const match =
      first?.type === "text" &&
      /^Base directory for this skill: [^\n]+\/([^/\r\n]+)\r?(?:\n|$)/.exec(
        first.text,
      );
    if (match) {
      const command = state.command;
      const name =
        command &&
        command.uuid === d.parentUuid &&
        command.name.split(":").at(-1) === match[1]
          ? command.name
          : match[1];
      ctx.event({
        id: d.uuid,
        kind: "explicit",
        name,
        time: Date.parse(d.timestamp),
        session,
        turn: d.promptId || state.turn,
      });
    }
    return;
  }
  for (const [i, b] of blocks.entries()) {
    if (b?.type !== "tool_use") continue;
    const event = toolEvent(b.name, b.input, ctx, {
      session,
      turn: state.turn,
    });
    if (!event) continue;
    const id = b.id || ((m.id || d.uuid) && (m.id || d.uuid) + ":" + i);
    if (!id) {
      ctx.gap("部分工具调用缺少可去重的标识");
      continue;
    }
    ctx.event({
      ...event,
      id,
      session,
      turn: state.turn,
      time: Date.parse(d.timestamp),
    });
  }
}

function codexContext(d, state) {
  const p = d.payload;
  if (!p) return false;
  if (d.type === "session_meta" && !state.session) {
    state.session = p.id || p.session_id || null;
    state.historyEnd = p.subagent_history_start_ordinal;
  }
  if (
    d.metadata?.inherited_user_message === true ||
    (Number.isInteger(state.historyEnd) && d.ordinal < state.historyEnd)
  )
    return false;
  if (d.type === "turn_context") state.turn = p.turn_id;
  return true;
}

function codexMessageSkillEvents(p, common, ctx) {
  const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if (p.role !== "user" || !Array.isArray(kinds)) return;
  for (const [i, kind] of kinds.entries()) {
    if (kind !== "skills.selected_skill_instructions") continue;
    if (!p.id) {
      ctx.gap("部分选中技能的消息缺少可去重的标识");
      continue;
    }
    const block = p.content?.[i];
    const name =
      block?.type === "input_text" &&
      /^\s*<skill>\s*<name>([^<>\r\n]+)<\/name>/.exec(block.text)?.[1].trim();
    ctx.event({
      ...common,
      kind: "explicit",
      name: name || null,
      id: p.id + ":" + i,
    });
  }
}

function codex(d, state, ctx) {
  if (!codexContext(d, state)) return;
  const p = d.payload;
  if (d.type !== "response_item") return;
  if (!["message", "function_call", "custom_tool_call"].includes(p.type))
    return;
  ctx.parsed();
  const metadata = p.internal_chat_message_metadata_passthrough || {};
  const common = {
    session: state.session || state.file,
    turn: metadata.turn_id || state.turn,
    time: Number.isFinite(metadata.create_time)
      ? metadata.create_time * 1000
      : Date.parse(d.timestamp),
  };
  if (p.type === "message") {
    codexMessageSkillEvents(p, common, ctx);
    return;
  }
  let args = p.input;
  if (p.type === "function_call") {
    try {
      args = JSON.parse(p.arguments);
    } catch {
      args = null;
    }
  }
  const event = toolEvent(p.name, args, ctx, common);
  if (event) {
    if (!(p.call_id || p.id)) {
      ctx.gap("部分工具调用缺少可去重的标识");
      return;
    }
    ctx.event({ ...common, ...event, id: p.call_id || p.id });
  }
}

async function scan(source, ctx) {
  const parse = source === "claude" ? claude : codex;
  const seen = new Set();
  for (const root of roots().filter((r) => r.source === source)) {
    try {
      for await (const file of walk(root.dir, root.filename)) {
        if (seen.has(file)) continue;
        seen.add(file);
        const state = { file: path.basename(file, ".jsonl") };
        let hasUnknown = false;
        for await (const d of records(file, ctx)) {
          if (
            !d.type ||
            ((d.type === "user" || d.type === "assistant") && !d.message) ||
            (d.type === "response_item" && !d.payload)
          )
            hasUnknown = true;
          parse(d, state, ctx);
        }
        if (hasUnknown) ctx.gap("部分消息格式无法识别");
      }
    } catch (error) {
      if (!error.code) throw error;
      ctx.gap("部分会话日志无法读取");
    }
  }
}

module.exports = { claudeSkillEvent: claude, codexContext, codexMessageSkillEvents, scan };
