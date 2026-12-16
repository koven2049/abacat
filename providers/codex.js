"use strict";

const os = require("node:os");
const path = require("node:path");
const { dateMs, digest, string } = require("./json-format.js");
const { jsonlProvider, eventKey } = require("./provider.js");

function roots() {
  const root = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return ["sessions", "archived_sessions"].map((dir) => path.join(root, dir));
}

function codexFields(u) {
  if (!u || typeof u !== "object") return undefined;
  return {
    input: u.input_tokens,
    output: u.output_tokens,
    cacheRead: u.cached_input_tokens ?? u.cache_read_input_tokens,
    cacheWrite: u.cache_write_input_tokens ?? u.cache_creation_input_tokens,
    reasoning: u.reasoning_output_tokens,
    total: u.total_tokens,
  };
}

function codex(d, state) {
  const p = d.payload;
  if (!p) return;
  if (d.type === "session_meta") {
    state.session = string(p.id) || string(p.session_id) || state.session;
    state.provider = string(p.model_provider) || state.provider;
    state.parent =
      string(p.forked_from_id) || string(p.source?.subagent?.thread_spawn?.parent_thread_id);
    return;
  }
  if (d.type === "turn_context") {
    state.model = string(p.model) || string(p.metadata?.model) || state.model;
    state.tier = string(p.service_tier);
    return;
  }
  if (d.type !== "event_msg" || p.type !== "token_count") return;
  const info = p.info;
  const last = codexFields(info?.last_token_usage),
    cumulative = codexFields(info?.total_token_usage);
  if (!last && !cumulative) return;
  const session = state.session || state.fileSession;
  state.model =
    string(info?.model) ||
    string(info?.model_name) ||
    string(info?.metadata?.model) ||
    string(p.model) ||
    string(p.metadata?.model) ||
    state.model;
  return {
    time: dateMs(d.timestamp),
    session,
    model: state.model,
    kind: "token_count",
    eventId: session + ":" + digest(JSON.stringify(cumulative || [d.timestamp, last])),
    usage: {
      ...last,
      cumulative,
      inputIncludesCache: true,
      hasLast: !!last,
      parentSession: state.parent,
      provider: state.provider,
      serviceTier: state.tier,
      ordinal: d.ordinal,
    },
  };
}

function dedupe(row) {
  const c = row.usage.cumulative;
  if (!c) return eventKey(row, true);
  // A quota update can emit token_count again with the same cumulative counters.
  return JSON.stringify([
    row.source, "cumulative", row.session, c.input ?? 0, c.output ?? 0,
    c.cacheRead ?? 0, c.cacheWrite ?? 0, c.reasoning ?? 0, c.total ?? 0,
  ]);
}

module.exports = jsonlProvider({
  id: "codex",
  label: "Codex",
  paths: ["~/.codex/sessions", "~/.codex/archived_sessions"],
  versions: ["Codex CLI token_count JSONL"],
  billing: ["Reported USD when present", "Catalog USD estimate"],
  gaps: ["Billing depends on local token_count events"],
  capabilities: { live: true, incremental: true, ordered: true },
  roots,
  parse: codex,
  dedupe,
});
