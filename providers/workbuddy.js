"use strict";

const os = require("node:os");
const path = require("node:path");
const { anthropicFields, dateMs, numericFields, string } = require("./json-format.js");
const { jsonlProvider } = require("./provider.js");

function roots() {
  return [process.env.AIUSAGE_WORKBUDDY_DIR || path.join(os.homedir(), ".workbuddy/projects")];
}

function workbuddy(d, state) {
  const u = d.message?.usage;
  if (!u || typeof u !== "object") return;
  const p = d.providerData || {};
  const raw = p.rawUsage || {};
  const rawTokens = numericFields(raw, [
    "prompt_tokens",
    "completion_tokens",
    "total_tokens",
    "prompt_cache_hit_tokens",
    "prompt_cache_miss_tokens",
    "cache_read_input_tokens",
    "cached_tokens",
    "cache_creation_input_tokens",
    "prompt_cache_write_tokens",
    "completion_thinking_tokens",
    "original_credit",
  ]);
  return {
    time: dateMs(d.timestamp),
    model: string(p.model) || string(p.requestModelId),
    session: string(d.sessionId) || state.fileSession,
    eventId: string(p.messageId) || string(d.id),
    kind: "request",
    usage: {
      ...anthropicFields(u),
      inputIncludesCache: true,
      cacheRead:
        u.cache_read_input_tokens ??
        raw.prompt_cache_hit_tokens ??
        raw.prompt_tokens_details?.cached_tokens,
      cacheWrite:
        u.cache_creation_input_tokens ??
        raw.prompt_cache_write_tokens ??
        raw.cache_creation_input_tokens,
      reasoning: raw.completion_thinking_tokens ?? raw.completion_tokens_details?.reasoning_tokens,
      messageId: string(p.messageId),
      rowUuid: string(d.id),
      requestId: string(p.conversationRequestId),
      credits: Number.isFinite(raw.credit) ? raw.credit : undefined,
      rawTokens,
    },
  };
}

module.exports = jsonlProvider({
  id: "workbuddy",
  label: "WorkBuddy",
  paths: ["~/.workbuddy/projects"],
  versions: ["WorkBuddy JSONL"],
  billing: ["Credits", "Tokens"],
  gaps: ["Credits are recorded only when the client exposes them"],
  capabilities: { incremental: true, catalogPrices: false },
  roots,
  parse: workbuddy,
  price: () => null,
});
