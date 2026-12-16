"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { splitLegacyLines } = require("../lib/ledger-json.js");
const { eventKey, fileProvider, originOf, reportIssue, walk } = require("./provider.js");

const paths = ["~/.pi/agent/sessions", "~/.multica/pi-sessions"];

function defaultDirs() {
  return process.env.AIUSAGE_PI_DIR ? [process.env.AIUSAGE_PI_DIR]
    : paths.map((dir) => path.join(os.homedir(), dir.slice(2)));
}

function pick(object, names) {
  const picked = {};
  for (const name of names) {
    const value = object?.[name];
    if (["number", "boolean", "string"].includes(typeof value)) picked[name] = value;
  }
  return picked;
}

function parseEvent(event) {
  const message = event?.message;
  if (event?.type !== "message" || message?.role !== "assistant" || !message.usage) return;
  const usage = pick(message.usage, ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"]);
  if (message.usage.cost)
    usage.cost = pick(message.usage.cost, ["input", "output", "cacheRead", "cacheWrite", "total", "totalFromProvider"]);
  Object.assign(usage, pick(message, ["provider", "responseId", "stopReason"]));
  const timestamp = Date.parse(event.timestamp);
  return {
    time: Number.isFinite(timestamp) ? timestamp : (message.timestamp ?? 0),
    model: message.model || "unknown",
    eventId: event.id || null,
    usage,
  };
}

async function* parse({ file, origin }, context) {
  const input = fs.createReadStream(file);
  let session = origin, position = 0, invalid = 0, oversized = 0;
  let oversizedTail = false;
  try {
    for await (const { bytes, terminated } of splitLegacyLines(input)) {
      position++;
      if (bytes === null) {
        if (terminated) oversized++;
        else oversizedTail = true;
        continue;
      }
      const line = bytes.toString("utf8");
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        invalid++;
        continue;
      }
      if (event?.type === "session" && event.id) session = String(event.id);
      const row = parseEvent(event);
      if (row) yield {
        source: "pi", origin, position, time: row.time, model: row.model,
        session, eventId: row.eventId, kind: "request", usage: row.usage,
      };
    }
  } finally {
    input.destroy();
  }
  if (invalid) reportIssue(context, "pi", "invalid-json", origin, invalid);
  if (oversized || oversizedTail) reportIssue(context, "pi", "line-too-large", origin, oversized + Number(oversizedTail));
  if (oversizedTail) reportIssue(context, "pi", "incomplete-file", origin);
  if (oversized) context.setCursor?.({ lineTooLarge: oversized });
}

module.exports = fileProvider({
  id: "pi",
  label: "pi",
  paths,
  versions: ["pi session JSONL (v3)"],
  billing: ["Reported USD", "Catalog USD estimate"],
  gaps: ["Zero-usage failed calls are omitted"],
  defaultDirs,
  parseEvent,
  async *discover(context) {
    for (const dir of defaultDirs()) {
      for await (const file of walk(path.resolve(dir), (name) => name.endsWith(".jsonl"), context.discoveryError))
        yield { file, origin: originOf(file) };
    }
  },
  parse,
  dedupe: (row) => eventKey(row, true),
});
