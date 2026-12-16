"use strict";

const os = require("node:os");
const path = require("node:path");
const { anthropicFields, dateMs, string } = require("./json-format.js");
const { jsonlProvider, recordKey } = require("./provider.js");

function roots() {
  const configured = process.env.CLAUDE_CONFIG_DIR?.split(",").map((dir) => dir.trim()).filter(Boolean);
  return (configured?.length ? configured : [
    path.join(os.homedir(), ".claude"),
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "claude"),
  ]).map((dir) => path.join(dir, "projects"));
}

function claude(d, state) {
  const m = d.message;
  if (!m?.usage || (m.role && m.role !== "assistant")) return;
  const { usage } = m;
  return {
    time: dateMs(d.timestamp),
    model: string(m.model),
    session: string(d.sessionId) || state.fileSession,
    eventId: string(m.id) || string(d.uuid),
    kind: "request",
    usage: {
      ...anthropicFields(usage),
      inputIncludesCache: false,
      providerCost: d.costUSD,
      requestId: string(d.requestId),
      messageId: string(m.id),
      rowUuid: string(d.uuid),
      requestRef: string(d.requestRef),
      agent: string(d.agentId),
      sidechain: d.isSidechain,
      parentSession: string(d.parentSessionId),
      blockIndex: d.apiBlockIndex,
    },
  };
}

// Proxy reply IDs need model and session scope. Short placeholders identify no request.
const proxyMessageId =
  /^(?:msg_(?:[A-Za-z0-9]{24}|[A-Za-z0-9]{30})|(?:msg_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|resp_[0-9a-f]{50}|gen-[A-Za-z0-9-]{31})$/i;

function dedupe(row) {
  const { source, session, model, usage } = row;
  if (usage.messageId && usage.requestId)
    return JSON.stringify([source, "request", usage.messageId, usage.requestId]);
  if (/^msg_01[A-Za-z0-9]{22}$/.test(usage.messageId))
    return JSON.stringify([source, "message", usage.messageId]);
  if (proxyMessageId.test(usage.messageId))
    return JSON.stringify([source, "proxy", session, model, usage.messageId]);
  if (usage.rowUuid) return JSON.stringify([source, "uuid", usage.rowUuid]);
  return recordKey(row);
}

module.exports = jsonlProvider({
  id: "claude",
  label: "Claude Code",
  paths: ["~/.claude/projects", "~/.config/claude/projects"],
  versions: ["Claude Code JSONL"],
  billing: ["Reported USD", "Catalog USD estimate"],
  gaps: ["Pruned transcripts are unavailable until archived"],
  capabilities: { live: true, incremental: true },
  roots,
  parse: claude,
  dedupe,
});
