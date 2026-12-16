"use strict";

const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const { dateMs, digest, string } = require("./json-format.js");
const { jsonlProvider } = require("./provider.js");

function roots() {
  return process.env.AIUSAGE_KIMI_DIR
    ? [process.env.AIUSAGE_KIMI_DIR]
    : module.exports.paths.map((dir) => path.join(os.homedir(), dir.slice(2)));
}

function kimi(d, state) {
  if (d.type === "usage.record" && d.usage) {
    const u = d.usage;
    return {
      time: dateMs(d.time),
      model: string(d.model),
      session: state.kimiSession,
      kind: "request",
      eventId: state.prefix,
      usage: {
        input: u.inputOther,
        output: u.output,
        cacheRead: u.inputCacheRead,
        cacheWrite: u.inputCacheCreation,
        inputIncludesCache: false,
        agent: state.kimiAgent,
        prefix: state.prefix,
        scope: string(d.usageScope),
      },
    };
  }
  const p = d.message?.payload;
  if (d.message?.type !== "StatusUpdate" || !p?.token_usage) return;
  const u = p.token_usage;
  return {
    time: typeof d.timestamp === "number" ? Math.round(d.timestamp * 1000) : dateMs(d.timestamp),
    model: string(p.model),
    session: state.kimiSession,
    kind: "request",
    eventId: state.prefix,
    usage: {
      input: u.input_other,
      output: u.output,
      cacheRead: u.input_cache_read,
      cacheWrite: u.input_cache_creation,
      inputIncludesCache: false,
      messageId: string(p.message_id),
      prefix: state.prefix,
      format: "legacy",
    },
  };
}

function hashLongLine(state) {
  // Kimi deduplication hashes decoded lines and omits the CR in CRLF.
  const hash = createHash("sha256").update(state.prefix + "\n");
  const decoder = new StringDecoder("utf8");
  const carriageReturn = Buffer.from("\r");
  let trailingCR = false;
  return {
    write(bytes) {
      if (trailingCR) hash.update(decoder.write(carriageReturn));
      trailingCR = bytes.at(-1) === 13;
      hash.update(decoder.write(trailingCR ? bytes.subarray(0, -1) : bytes));
    },
    finish(terminated) {
      if (trailingCR && !terminated) hash.update(decoder.write(carriageReturn));
      hash.update(decoder.end());
      const prefix = hash.digest("hex");
      return () => { state.prefix = prefix; };
    },
  };
}

module.exports = jsonlProvider({
  id: "kimi",
  label: "Kimi Work",
  paths: ["~/.kimi-code/sessions", "~/Library/Application Support/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home/sessions", "~/.kimi/sessions"],
  versions: ["Kimi Code usage.record", "Legacy StatusUpdate"],
  billing: ["Catalog USD estimate"],
  gaps: ["Copied prefixes count once; older logs may omit model names"],
  capabilities: { incremental: true },
  roots,
  parse: kimi,
  onLine: (line, state) => { state.prefix = digest(state.prefix + "\n" + line); },
  onLongLine: hashLongLine,
  filename: "wire.jsonl",
});
