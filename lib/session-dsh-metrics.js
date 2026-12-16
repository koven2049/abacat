"use strict";

const { readEvents } = require("../providers/dsh.js");

const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const atTime = (n) => Number.isFinite(n) && n > 0 ? n : undefined;
const inRange = (at, { from, to }) => Number.isFinite(at) && at >= from && at < to;
const add = (parts, key, n) => { if (n > 0) parts[key] = (parts[key] ?? 0) + n; };
const sum = (parts) => Object.values(parts).reduce((total, n) => total + n, 0);
const stepKey = ({ turn, step }) => turn + "/" + step;

const streamKinds = new Map([["reasoning", "reasoning"], ["tool-call", "arguments"], ["text", "reply"]]);
const packedKinds = new Map([["reasoning-chunks", "reasoning"], ["tool-call-chunks", "arguments"], ["text-chunks", "reply"]]);

function byteWeight(value) {
  if (typeof value === "string") return Buffer.byteLength(value);
  if (value != null) return Buffer.byteLength(JSON.stringify(value));
  return 0;
}

function messageWeight(message) {
  if (!Array.isArray(message?.content)) return byteWeight(message?.content);
  let size = 0;
  for (const block of message.content) {
    if (typeof block === "string") size += byteWeight(block);
    else size += byteWeight(block?.text ?? block?.arguments ?? block?.content);
  }
  return size;
}

// Scale relative text sizes to a request's measured token count. This keeps
// repeated and cached prompt history in the same units as the usage ledger.
function allocate(total, weights, target) {
  let left = sum(weights);
  if (!left) return add(target, "other", total);
  for (const [key, weight] of Object.entries(weights)) {
    if (!weight) continue;
    const portion = Math.round(total * (weight / left));
    add(target, key === "toolResult" ? "tool" : key, portion);
    left -= weight;
    total -= portion;
  }
}

function assistantWeights(message) {
  const weights = {};
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === "reasoning") add(weights, "reasoning", byteWeight(block.text));
    else if (block?.type === "text") add(weights, "reply", byteWeight(block.text));
    else if (block?.type === "tool-call")
      add(weights, "tool", byteWeight(block.name) + byteWeight(block.arguments));
  }
  return weights;
}

function inputCategory(type, source) {
  if (type === "system/message") return "system";
  if (type === "tool/result") return "tool";
  if (source === "tool-registry") return;
  if (source === "skill-invocation" || source === "skill-catalog") return "skills";
  if (type === "user/message" && (source === "user" || !source)) return "user";
  return "injection";
}

function contextParts(used, weights) {
  const parts = {};
  for (const [key, n] of Object.entries(weights))
    add(parts, ["reasoning", "reply", "user", "tool"].includes(key) ? "history" : key, n);
  const scaled = {};
  allocate(used, parts, scaled);
  return scaled;
}

function streamTiming(clock, stream, start, at, output) {
  if (!Array.isArray(stream)) return;
  const blocks = new Map();
  const spans = [];
  let first = Infinity, last = 0;
  function observe(kind, index, begin, end) {
    if (!kind || !atTime(begin) || begin < (start ?? 0) || begin > at || end < begin || end > at) return;
    first = Math.min(first, begin);
    last = Math.max(last, end);
    const previous = blocks.get(index);
    if (previous?.kind === kind) {
      previous.start = Math.min(previous.start, begin);
      previous.end = Math.max(previous.end, end);
    } else {
      const block = { kind, start: begin, end };
      blocks.set(index, block);
      spans.push(block);
    }
  }
  for (const entry of stream) {
    const kind = packedKinds.get(entry?.type);
    if (kind) {
      const elapsed = Array.isArray(entry.dt) ? entry.dt.reduce((n, x) => n + count(x), 0) : 0;
      observe(kind, entry.index, entry.time0, entry.time0 + elapsed);
      continue;
    }
    const chunk = entry?.chunk;
    if (!chunk) continue;
    const block = blocks.get(chunk.index);
    const category = streamKinds.get(chunk.blockType ?? chunk.block?.type ?? chunk.type) ?? block?.kind;
    if (chunk.type === "block-end") {
      if (block && entry.time >= block.start && entry.time <= at) {
        observe(block.kind, chunk.index, block.start, entry.time);
        blocks.delete(chunk.index);
      }
    } else if (chunk.type !== "usage" && chunk.type !== "finish") {
      observe(category, chunk.index, entry.time, entry.time);
    }
  }
  for (const block of spans) clock.add(block.kind, block.start, block.end);
  if (last > 0) {
    clock.add("wait", start, first);
    clock.generation(first, last, output);
  }
}

function assistantEvent(data, at, input, state) {
  const { parts, history, tools, complete } = state;
  const weights = input.collectContext ? {} : assistantWeights(data.message);
  const usage = data.usage;
  if (usage && !state.seed) {
    const start = state.steps.get(stepKey(data));
    const used = count(usage.inputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens);
    const output = count(usage.outputTokens);
    state.clock.add("other", start, at);
    streamTiming(state.clock, data.stream, start, at, usage.outputTokens);
    if (input.collectContext) {
      if (used) input.collectContext(at, used, state.limit);
      return;
    }
    if (inRange(at, input)) {
      const request = { ...history, ...(tools ? { tools } : {}) };
      const hasWeights = complete && sum(request) > 0;
      if (used || output) {
        state.eligible++;
        allocate(used, hasWeights ? request : {}, parts);
        if (Number.isSafeInteger(usage.reasoningTokens) && usage.reasoningTokens >= 0 && usage.reasoningTokens <= output) {
          const { reasoning, ...visible } = weights;
          add(parts, "reasoning", usage.reasoningTokens);
          allocate(output - usage.reasoningTokens, visible, parts);
        } else allocate(output, weights, parts);
      }
      if (used && state.limit && (!state.context || at >= state.context.at)) {
        state.context = { used, limit: state.limit, at, ...(hasWeights ? { parts: contextParts(used, request) } : {}) };
      }
    }
  }
  for (const [key, n] of Object.entries(weights)) add(history, key, n);
}

function dshReader(input, clock) {
  const state = { clock, parts: {}, history: {}, steps: new Map(), complete: true, eligible: 0 };
  const turns = new Map(), calls = new Map(), sequences = new Set();
  let matched = false;
  function observe(event) {
    const { type, data, time, seq } = event;
    if (!matched) {
      if (type !== "session" || event.version !== 4 ||
          (input.matchSession ? !input.matchSession(event.id) : event.id !== input.session)) return false;
      matched = true;
      state.seed = event.isSeeded === true;
      return true;
    }
    if (Number.isSafeInteger(seq)) {
      if (sequences.has(seq)) return true;
      sequences.add(seq);
    }
    // The byte estimates track append-only history. A surface rewrite can
    // invalidate its weights even when recorded token counts remain usable.
    if (event.surfaceOp && event.surfaceOp !== "append") state.complete = false;
    const at = atTime(time);
    switch (type) {
      case "session/end-seed":
        state.seed = false;
        break;
      case "request/header":
        if (!input.collectContext) state.tools = byteWeight(data?.header?.tools);
        break;
      case "request/context":
        state.limit = atTime(data?.contextWindow);
        break;
      case "turn/start":
        if (!state.seed && data) turns.set(data.turn, at);
        break;
      case "turn/end":
        if (!state.seed && data) {
          clock.add("other", turns.get(data.turn), at);
          turns.delete(data.turn);
        }
        break;
      case "step/start":
        if (!state.seed && data) state.steps.set(stepKey(data), at);
        break;
      case "step/end":
        if (!state.seed && data) {
          clock.add("other", state.steps.get(stepKey(data)), at);
          state.steps.delete(stepKey(data));
        }
        break;
      case "tool/call":
        if (!state.seed && data?.callId) calls.set(data.callId, at);
        break;
      case "tool/result": {
        const call = data?.message?.toolCallId ?? data?.message?.source?.callId;
        if (!state.seed && call) {
          clock.add("tool", calls.get(call), at);
          calls.delete(call);
        }
        if (!input.collectContext) add(state.history, "toolResult", messageWeight(data?.message));
        break;
      }
      case "user/message":
      case "system/message":
      case "developer/message": {
        const message = data?.message ?? data;
        const category = inputCategory(type, message?.source?.kind);
        if (!input.collectContext && category) add(state.history, category, messageWeight(message));
        break;
      }
      case "assistant/message":
        if (data && at) assistantEvent(data, at, input, state);
        break;
      default:
        break;
    }
    return true;
  }
  function result() {
    if (!matched) return {};
    const { context, parts, eligible } = state;
    const metrics = clock.result();
    const measured = sum(parts);
    const total = count(input.totalTokens) || measured;
    if (state.complete && measured && measured <= total && measured >= total * 0.8 && measured > count(parts.other)) {
      add(parts, "other", total - measured);
      metrics.parts = parts;
    }
    if (context) {
      if (!state.complete) delete context.parts;
      metrics.context = context;
    }
    return { eligible, metrics };
  }
  return { observe, result, onInvalid: () => { state.complete = false; } };
}

function dshTranscript(file, input, clock, budget) {
  const reader = dshReader(input, clock);
  const events = readEvents(file, () => {
    if (!budget()) throw new Error("DSH diagnostic read limit exceeded");
    reader.onInvalid();
  });
  for (const { event } of events) {
    if (!budget() || !reader.observe(event)) return {};
  }
  return reader.result();
}

function dshProjection(record, input) {
  const rows = record?.rows;
  const pressure = rows?.contextPressure?.val;
  const at = atTime(rows?.timeContext?.val?.lastMessageTime);
  if (!inRange(at, input)) return {};
  const metrics = {};
  const used = count(pressure?.pressureTokens) || count(pressure?.surfaceTokens);
  const limit = count(pressure?.contextWindow);
  if (used && (limit || input.window)) {
    const context = { used, at, ...(limit ? { limit } : {}) };
    const breakdown = rows.contextBreakdown?.val?.breakdown;
    if (rows.contextBreakdown?.seq === rows.contextPressure?.seq && breakdown) {
      const parts = {};
      add(parts, "system", count(breakdown.systemTokens));
      add(parts, "tools", count(breakdown.toolsTokens));
      add(parts, "history", count(breakdown.messageTokens));
      if (sum(parts) > 0 && sum(parts) <= used) {
        add(parts, "other", used - sum(parts));
        context.parts = parts;
      }
    }
    metrics.context = context;
  }
  const created = atTime(record.identity?.createdAt);
  const stats = rows.sessionStats?.val;
  // Projection timers are lifetime aggregates and cannot be clipped by date.
  if (inRange(created, input) && !record.identity?.isSeeded && stats) {
    const durationMs = count(stats.llmMs) + count(stats.toolMs);
    const waitMs = count(stats.ttftMs);
    const decodeMs = count(stats.decodeMs), decodeTokens = count(stats.decodeTokens);
    if (durationMs) metrics.durationMs = durationMs;
    if (waitMs) metrics.waitMs = waitMs;
    if (decodeMs && decodeTokens) {
      metrics.speed = Math.round(decodeTokens * 10_000 / decodeMs) / 10;
      if (input.window) Object.assign(metrics, { decodeMs, decodeTokens });
    }
  }
  return metrics;
}

module.exports = { dshReader, dshTranscript, dshProjection };
