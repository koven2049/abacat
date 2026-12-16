"use strict";

const fs = require("node:fs");
const path = require("node:path");
const pi = require("./pi-usage");
const dsh = require("./dsh-usage");
const { roots, walk } = require("./ledger-json");
const { records } = require("./skills-jsonl");
const { inferredSkillTool } = require("./skills-read");

function decode(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function tool(ctx, event, name, args, skillKey) {
  if (!event.id) return;
  if (skillKey && name === skillKey.tool) {
    ctx.event({
      ...event,
      kind: "explicit",
      name: args?.[skillKey.arg] || null,
    });
    return;
  }
  if (!ctx.includeInferred || !args) return;
  const { edit, read } = inferredSkillTool(ctx, name, args);
  if (edit) ctx.edit?.({ ...event, name: edit });
  if (read) ctx.event({ ...event, ...read });
}

async function scanPi(ctx) {
  const files = pi.defaultDirs().flatMap(pi.sessionFiles);
  let supported = false;
  for (const file of files) {
    let session, turn;
    for await (const ev of records(file, ctx)) {
      if (ev.type === "session") {
        if (ev.version === 3 && ev.id) {
          session = ev.id;
          supported = true;
          if (ctx.includeInferred) ctx.parsed("inferred");
        } else ctx.gap("仅支持 pi v3 会话格式。");
      }
      if (!session || ev.type !== "message") continue;
      if (ev.message?.role === "user") turn = ev.id;
      if (
        ev.message?.role !== "assistant" ||
        !Array.isArray(ev.message.content)
      )
        continue;
      for (const part of ev.message.content) {
        if (part.type !== "toolCall") continue;
        tool(
          ctx,
          {
            session,
            turn,
            id: part.id,
            time: ev.timestamp || ev.message.timestamp,
          },
          part.name,
          part.arguments,
        );
      }
    }
  }
  if (supported)
    ctx.gap("仅支持从 pi v3 的 read/bash 调用推断，未验证明确激活事件。");
  else if (!files.length) ctx.gap("缺少 pi 会话日志。");
}

function scanDsh(ctx) {
  const detailed = new Set();
  const badFrame = () => ctx.gap("部分 DSH 帧不完整或无法解析。");
  for (const file of dsh.defaultDirs().flatMap(dsh.sessionFiles)) {
    let events;
    try {
      events = dsh.readEvents(file, badFrame);
    } catch {
      ctx.gap("部分 DSH 明细不可读或无法解压。");
      continue;
    }
    const header = events[0];
    if (header?.type === "session" && header.id) detailed.add(header.id);
    if (header?.type !== "session" || header.version !== 4 || !header.id) {
      ctx.gap(
        header?.version === 3
          ? "DSH v3 会话未覆盖。"
          : "存在无法解析的 DSH 会话。",
      );
      continue;
    }
    ctx.parsed();
    let turn;
    let seed = header.isSeeded;
    for (const ev of events) {
      if (ev.type === "session/end-seed") seed = false;
      const d = ev.data;
      if (seed || !d) continue;
      if (ev.type === "turn/start") turn = String(d.turn);
      if (
        ev.type === "user/message" &&
        d.source?.kind === "skill-invocation" &&
        d.source.form === "instructions"
      ) {
        ctx.event({
          kind: "explicit",
          name: d.source.name || null,
          id: d.id,
          session: header.id,
          turn,
          time: ev.time,
        });
      }
      if (ev.type !== "tool/call") continue;
      tool(
        ctx,
        {
          id: d.callId,
          time: ev.time,
          session: header.id,
          turn: String(d.turn),
        },
        d.name,
        decode(d.arguments),
        { tool: "skill", arg: "name" },
      );
    }
  }
  const cache = dsh.projcacheDir();
  if (
    cache &&
    [...dsh.readProjcache(cache).keys()].some((id) => !detailed.has(id))
  )
    ctx.gap("仅统计保留 v4 事件明细的会话，只有汇总缓存的会话缺少调用参数。");
}

const kimiSkill = { tool: "Skill", arg: "skill" };

function kimiState(file) {
  const dir = path.dirname(file);
  const agents = path.dirname(dir);
  return path.join(
    path.basename(agents) === "agents" ? path.dirname(agents) : dir,
    "state.json",
  );
}

async function scanKimiFile(file, ctx) {
  const session = file;
  // The desktop client reads manuals to maintain its skill summaries. Those
  // background reads do not represent a user or agent invoking the skill.
  if (ctx.includeInferred) {
    const state = kimiState(file);
    let summary = path.basename(path.dirname(state)).startsWith("sklsum-");
    try {
      const kind = JSON.parse(fs.readFileSync(state, "utf8")).custom
        ?.sessionKind;
      if (kind) summary = kind === "skill-summary";
    } catch (err) {
      if (err.code !== "ENOENT") ctx.gap("部分 Kimi 会话类型无法读取");
    }
    if (summary) ctx = { ...ctx, includeInferred: false };
  }
  let turn,
    modern = false,
    legacy = false;
  // A model-tool activation mirrors a Skill call. Independent activations
  // carry their own activationId, shared by the prompt and context records.
  const activationIds = new Set();
  const awaitingActivation = new Map();
  const pendingLegacy = new Map();
  const pendingReads = new Map();
  for await (const ev of records(file, ctx)) {
    const loop = ev.type === "context.append_loop_event" && ev.event;
    if (loop) {
      modern = true;
      if (loop.turnId != null) turn = String(loop.turnId);
      if (loop.type === "tool.call") {
        const args = decode(loop.args);
        const event = {
          session,
          turn,
          id: loop.toolCallId || loop.uuid,
          time: ev.time,
        };
        if (loop.name === kimiSkill.tool)
          tool(ctx, event, loop.name, args, kimiSkill);
        else if (ctx.includeInferred && event.id) {
          const { read, edit } = inferredSkillTool(ctx, loop.name, args);
          if (read || edit) pendingReads.set(event.id, { event, read, edit });
        }
        if (loop.name === "Skill" && args?.skill)
          awaitingActivation.set(
            args.skill,
            (awaitingActivation.get(args.skill) || 0) + 1,
          );
      } else if (loop.type === "tool.result") {
        const pending = pendingReads.get(loop.toolCallId);
        if (pending && loop.result && !loop.result.isError) {
          if (pending.edit)
            ctx.edit?.({ ...pending.event, name: pending.edit });
          if (pending.read)
            ctx.event({ ...pending.event, ...pending.read });
        }
        pendingReads.delete(loop.toolCallId);
      }
      continue;
    }
    const origin =
      ev.type === "context.append_message"
        ? ev.message?.origin
        : ["turn.steer", "turn.prompt"].includes(ev.type)
          ? ev.origin
          : null;
    if (origin?.kind === "skill_activation" && origin.activationId) {
      modern = true;
      if (activationIds.has(origin.activationId)) continue;
      activationIds.add(origin.activationId);
      const pending = awaitingActivation.get(origin.skillName) || 0;
      if (origin.trigger === "model-tool" && pending) {
        awaitingActivation.set(origin.skillName, pending - 1);
      } else {
        ctx.event({
          session,
          turn: ev.turnId != null ? String(ev.turnId) : turn,
          time: ev.time,
          id: origin.activationId,
          kind: "explicit",
          name: origin.skillName || null,
        });
      }
      continue;
    }
    // Old wire can interleave parallel calls, anonymous argument fragments
    // and results. Only the result identifies which call actually completed.
    const message = ev.message;
    if (ev.type || !message?.type) continue;
    const payload = message.payload;
    if (message.type === "TurnBegin") {
      turn = String(ev.timestamp);
      pendingLegacy.clear();
    } else if (message.type === "ToolCall" && payload?.id && payload.function) {
      legacy = true;
      const { id, function: fn } = payload;
      const raw = fn.arguments || "";
      pendingLegacy.set(id, {
        event: { session, turn, id, time: ev.timestamp * 1000 },
        name: fn.name,
        raw,
        args: decode(raw),
      });
    } else if (
      message.type === "ToolCallPart" &&
      typeof payload?.arguments_part === "string"
    ) {
      const unfinished = [...pendingLegacy.values()].filter(
        (call) => !call.args,
      );
      if (unfinished.length === 1 && !unfinished[0].ambiguous) {
        const call = unfinished[0];
        call.raw += payload.arguments_part;
        call.args = decode(call.raw);
      } else {
        // Once an anonymous fragment has multiple possible owners, later
        // fragments cannot safely reconstruct any of those arguments.
        for (const call of unfinished) call.ambiguous = true;
      }
    } else if (message.type === "ToolResult") {
      const call = pendingLegacy.get(payload?.tool_call_id);
      if (call && payload.return_value?.is_error === false && call.args)
        tool(ctx, call.event, call.name, call.args);
      pendingLegacy.delete(payload?.tool_call_id);
    }
  }
  if (modern) ctx.parsed();
  else if (legacy && ctx.includeInferred) ctx.parsed("inferred");
  if (legacy) ctx.gap("旧版 Kimi wire 仅支持从 ReadFile/Shell 推断。");
}

async function scan(source, ctx) {
  if (source === "pi") return scanPi(ctx);
  if (source === "dsh") return scanDsh(ctx);
  for (const root of roots().filter((r) => r.source === "kimi")) {
    for await (const file of walk(root.dir, root.filename))
      await scanKimiFile(file, ctx);
  }
}

module.exports = { scan, kimiState };
