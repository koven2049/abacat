"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { splitLegacyLines } = require("./ledger-json.js");
const { kimiState } = require("./skills-sessions.js");
const { inspectPath, pathError, sourceReadFlags } = require("./source-paths.js");
const { readEvents } = require("../providers/dsh.js");

const toolIdentifier = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,159}$/;
const sessionIdentifier = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,255}$/;

function incompleteFile() {
  return Object.assign(new Error("Incomplete tool transcript"), { code: "ERR_AIUSAGE_INCOMPLETE" });
}

// Bound the snapshot and use the same line limits as the usage providers.
async function* jsonRecords(file) {
  const handle = await fs.open(file, sourceReadFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw pathError();
    if (!stat.size) return;
    const stream = handle.createReadStream({ end: stat.size - 1, autoClose: false });
    try {
      for await (const { bytes, terminated } of splitLegacyLines(stream)) {
        if (!bytes) {
          if (!terminated) throw incompleteFile();
          continue;
        }
        const line = bytes.toString("utf8");
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch {
          if (!terminated) throw incompleteFile();
          continue;
        }
        if (event && typeof event === "object") yield event;
      }
      if (stream.bytesRead < stat.size) throw incompleteFile();
    } finally {
      stream.destroy();
    }
  } finally {
    await handle.close();
  }
}

function* dshRecords(file) {
  for (const { event } of readEvents(file, (code) => {
    if (code !== "invalid-json" && code !== "line-too-large") throw incompleteFile();
  })) yield event;
}

const use = (id, name, args, time) => ({ kind: "call", id, name, args, time });
const result = (id, output, failed, name) => ({ kind: "result", id, output, failed, name });

function* kimiEvents(row) {
  const event = row.type === "context.append_loop_event" && row.event;
  if (event?.type === "tool.call") {
    yield use(event.toolCallId || event.uuid, event.name, event.args, row.time);
  } else if (event?.type === "tool.result" && event.result && typeof event.result === "object") {
    const output = event.result;
    yield result(event.toolCallId, output.output, output.isError === true);
  } else if (!row.type) {
    const message = row.message;
    const payload = message?.payload;
    if (message?.type === "ToolCall") {
      const time = typeof row.timestamp === "number" ? Math.round(row.timestamp * 1000) : row.timestamp;
      yield use(payload?.id, payload?.function?.name, payload?.function?.arguments, time);
    } else if (message?.type === "ToolResult" && payload?.return_value && typeof payload.return_value === "object") {
      yield result(payload.tool_call_id, payload.return_value.output, payload.return_value.is_error === true);
    }
  }
}

function* dshEvents(row) {
  const data = row.data;
  if (row.type === "tool/call" && data) {
    yield use(data.callId, data.name, data.arguments, row.time);
  } else if (row.type === "tool/result" && data?.message) {
    const message = data.message;
    yield result(message.toolCallId, message.content, message.isError === true);
  }
}

function* workbuddyEvents(row) {
  if (row.type === "function_call") {
    yield use(row.callId || row.id, row.name, row.arguments, row.timestamp);
  } else if (row.type === "function_call_result") {
    const failed = row.status === "failed" || row.status === "error";
    if (row.status === "completed" || failed) yield result(row.callId, row.output, failed, row.name);
  }
}

function* qoderEvents(row) {
  const message = row.message;
  if (!Array.isArray(message?.content)) return;
  for (const part of message.content) {
    if (row.type === "assistant" && message.role === "assistant" && part?.type === "tool_use") {
      yield use(part.id, part.name, part.input, row.timestamp);
    } else if (row.type === "user" && message.role === "user" && part?.type === "tool_result") {
      yield result(part.tool_use_id, part.content, part.is_error === true);
    }
  }
}

function* piEvents(row) {
  const message = row.message;
  if (row.type !== "message" || !message) return;
  if (message.role === "assistant" && Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type === "toolCall") yield use(part.id, part.name, part.arguments, row.timestamp || message.timestamp);
    }
  } else if (message.role === "toolResult") {
    yield result(message.toolCallId, message.content, message.isError === true, message.toolName);
  }
}

const parsers = new Map([
  ["dsh", dshEvents], ["kimi", kimiEvents], ["pi", piEvents],
  ["qoder", qoderEvents], ["workbuddy", workbuddyEvents],
]);

function skillInput(name, args, format) {
  if (name !== "Skill" && name !== "skill") return null;
  let input = args;
  if (typeof args === "string") {
    try { input = JSON.parse(args); } catch { return null; }
  }
  const skill = input?.skill ?? (format === "workbuddy" ? input?.command : input?.name);
  return typeof skill === "string" && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u.test(skill) ? { skill } : null;
}

async function parseClientTools(format, file, helpers) {
  const parse = parsers.get(format);
  if (!parse) throw Object.assign(new Error("Unsupported tool transcript format"), { code: "ERR_AIUSAGE_SCHEMA" });
  if (!inspectPath(file, { external: true, legacyAlias: true }).isFile()) throw pathError();
  const { newSessionState, registerCall, completeCall, extractResultInfo, finalizeSession, timeOf } = helpers;
  const sessionFromPath = format === "kimi"
    ? path.basename(path.dirname(kimiState(file))) : path.basename(file, ".jsonl");
  const records = format === "dsh" ? dshRecords(file) : jsonRecords(file);
  const calls = new Map();
  const results = new Map();
  let session = sessionFromPath;
  let header = false;
  let seed = false;
  for await (const row of records) {
    if (format === "dsh" || format === "pi") {
      if (row.type === "session") {
        if (row.version !== (format === "dsh" ? 4 : 3)) break;
        session = row.id;
        header = true;
        seed = format === "dsh" && row.isSeeded === true;
        continue;
      }
      if (row.type === "session/end-seed") seed = false;
      if (!header || seed) continue;
    } else if ((format === "workbuddy" || format === "qoder") && typeof row.sessionId === "string" && row.sessionId) {
      session = row.sessionId;
    }
    if (typeof session !== "string" || !sessionIdentifier.test(session)) continue;
    for (const event of parse(row)) {
      if (typeof event.id !== "string" || !event.id) continue;
      const id = JSON.stringify([session, event.id]);
      if (event.kind === "call") {
        if (typeof event.name !== "string" || !toolIdentifier.test(event.name)) continue;
        const at = timeOf(event.time);
        if (Number.isFinite(at) && at > 0 && at <= 8.64e15 && !calls.has(id)) {
          calls.set(id, { session, name: event.name, at, input: skillInput(event.name, event.args, format) });
        }
      } else {
        const info = event.output == null ? null : extractResultInfo(event.output);
        const prior = results.get(id);
        if (prior) {
          prior.failed ||= event.failed;
          prior.info ??= info;
        } else {
          results.set(id, { info, failed: event.failed, name: event.name });
        }
      }
    }
  }

  const sessions = new Map();
  for (const [id, call] of [...calls].sort((a, b) => a[1].at - b[1].at)) {
    const returned = results.get(id);
    if (!returned || (returned.name && returned.name !== call.name)) continue;
    const state = sessions.get(call.session) ?? newSessionState(call.session);
    sessions.set(call.session, state);
    const registered = registerCall(state, id, call.name, call.input, call.at, undefined, { retryEvidence: false });
    if (registered) completeCall(state, id, undefined, returned.failed, undefined, { info: returned.info });
  }
  return [...sessions.values()].map(finalizeSession).filter((session) => session.buckets.length > 0);
}

module.exports = { parseClientTools };
