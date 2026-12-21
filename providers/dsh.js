"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { boundedLines } = require("../lib/ledger-json.js");
const { pathError, sourceReadFlags } = require("../lib/source-paths.js");
const { eventKey, fileProvider, originOf, reportIssue, walk } = require("./provider.js");

const paths = ["~/.dsh/sessions", "~/.multica/dsh-sessions", "~/.dsh/storages/session_projcache/sessions"];
const maxFrameWindowLog = 25;
const maxFrameBytes = 2 ** maxFrameWindowLog;

function defaultDirs() {
  return process.env.AIUSAGE_DSH_DIR ? [process.env.AIUSAGE_DSH_DIR]
    : paths.slice(0, 2).map((dir) => path.join(os.homedir(), dir.slice(2)));
}

function projcacheDir() {
  if (process.env.AIUSAGE_DSH_PROJCACHE) return process.env.AIUSAGE_DSH_PROJCACHE;
  return process.env.AIUSAGE_DSH_DIR ? null : path.join(os.homedir(), paths[2].slice(2));
}

function frameBoundary(headerAt, size, base) {
  let offset = base;
  const header = headerAt(offset, 5);
  if (!header) return null;
  const magic = header.readUInt32LE();
  if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
    const skippable = headerAt(offset, 8);
    if (!skippable) return null;
    const end = offset + 8 + skippable.readUInt32LE(4);
    return end <= size ? { end, skip: true } : null;
  }
  if (magic !== 0xfd2fb528) throw Error("Unknown zstd frame descriptor");
  const flags = header[4];
  const single = (flags & 0x20) !== 0;
  const checksum = (flags & 4) !== 0;
  const dictionarySize = [0, 1, 2, 4][flags & 3];
  const contentSize = [Number(single), 2, 4, 8][flags >> 6];
  offset += 5 + Number(!single) + dictionarySize + contentSize;
  let last;
  do {
    const descriptor = headerAt(offset, 3);
    if (!descriptor) return null;
    const block = descriptor.readUIntLE(0, 3);
    const type = (block >> 1) & 3;
    if (type === 3) throw Error("Invalid zstd block descriptor");
    offset += 3 + (type === 1 ? 1 : block >> 3);
    if (offset - base > maxFrameBytes) return { tooLarge: true };
    last = (block & 1) !== 0;
  } while (!last);
  const end = offset + (checksum ? 4 : 0);
  if (end - base > maxFrameBytes) return { tooLarge: true };
  return end <= size ? { end, skip: false } : null;
}

function* compressedFrames(file, onInvalid) {
  const fd = fs.openSync(file, sourceReadFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw pathError();
    const { size } = stat;
    const window = Buffer.allocUnsafe(64 * 1024);
    let windowStart = -1, windowEnd = -1;
    function inWindow(start, end) {
      return start >= windowStart && end <= windowEnd;
    }
    function headerAt(start, length) {
      if (start + length > size) return null;
      if (!inWindow(start, start + length)) {
        windowStart = start;
        windowEnd = start + fs.readSync(fd, window, 0, Math.min(window.length, size - start), start);
      }
      return inWindow(start, start + length) ? window.subarray(start - windowStart, start - windowStart + length) : null;
    }
    for (let start = 0; start < size;) {
      // Node can return part of an unfinished frame without raising an error.
      const boundary = frameBoundary(headerAt, size, start);
      if (!boundary || boundary.tooLarge) {
        onInvalid(boundary ? "frame-too-large" : "incomplete-file");
        return;
      }
      const { end, skip } = boundary;
      if (!skip) {
        if (inWindow(start, end)) {
          yield window.subarray(start - windowStart, end - windowStart);
        } else {
          const frame = Buffer.allocUnsafe(end - start);
          for (let read = 0; read < frame.length;) {
            const count = fs.readSync(fd, frame, read, frame.length - read, start + read);
            if (!count) {
              onInvalid("incomplete-file");
              return;
            }
            read += count;
          }
          yield frame;
        }
      }
      start = end;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function* decodedLines(file, onInvalid) {
  if (typeof zlib.zstdDecompressSync !== "function")
    throw Object.assign(new Error("DSH requires Node zstd support"), { code: "ERR_AIUSAGE_RUNTIME" });
  const lines = boundedLines();
  let complete = true;
  const frames = compressedFrames(file, (code) => {
    complete = false;
    onInvalid(code);
  });
  for (const frame of frames) {
    let decoded;
    try {
      decoded = zlib.zstdDecompressSync(frame, {
        maxOutputLength: maxFrameBytes,
        params: { [zlib.constants.ZSTD_d_windowLogMax]: maxFrameWindowLog },
      });
    } catch (error) {
      if (error.code !== "ERR_BUFFER_TOO_LARGE" && error.code !== "ZSTD_error_frameParameter_windowTooLarge") throw error;
      // Line boundaries and positions after an unreadable frame are unknown.
      onInvalid("frame-too-large");
      return;
    }
    yield* lines.push(decoded);
  }
  if (complete) yield* lines.finish();
}

function* readEvents(file, onInvalid = () => {}) {
  let position = 0;
  for (const { bytes, terminated } of decodedLines(file, onInvalid)) {
    position++;
    if (bytes === null) {
      onInvalid("line-too-large");
      if (!terminated) onInvalid("incomplete-file");
      continue;
    }
    const line = bytes.toString("utf8").trim();
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === "object") yield { event, position };
    } catch {
      onInvalid(terminated ? "invalid-json" : "incomplete-file");
    }
  }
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
  const data = event.data;
  if (event.type !== "assistant/message" || !data?.usage) return;
  const usage = pick(data.usage, ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"]);
  if (data.message?.id) usage.messageId = data.message.id;
  if (data.message?.source?.provider) usage.provider = data.message.source.provider;
  return {
    time: event.time ?? 0,
    model: data.message?.source?.model || "unknown",
    eventId: event.seq == null ? null : String(event.seq),
    usage,
  };
}

function readProjectionData(file) {
  const record = JSON.parse(fs.readFileSync(file, "utf8")).record;
  const rows = record?.rows;
  const totals = rows?.tokenUsage?.val?.totals;
  if (!totals) return;
  return {
    totals,
    steps: rows.sessionStats?.val?.steps,
    turns: rows.sessionStats?.val?.turns,
    model: rows.modelSelection?.val?.lastUsed?.model || "unknown",
    lastPromptAt: rows.sessionListMetadata?.val?.lastPromptAt,
    lastMessageTime: rows.timeContext?.val?.lastMessageTime,
    createdAt: record.identity?.createdAt,
    title: rows.title?.val,
    cwd: rows.workingDirectory?.val ?? record.identity?.cwd,
  };
}

function* parse({ file, origin, projection }, context) {
  if (projection) {
    const row = readProjectionData(file);
    if (!row) return;
    const usage = pick(row.totals, ["uncachedInputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]);
    Object.assign(usage, pick(row, ["steps", "turns", "lastPromptAt", "lastMessageTime", "createdAt"]));
    const session = path.basename(file, ".json");
    yield {
      source: "dsh", origin, position: 1, time: row.lastPromptAt || row.lastMessageTime || row.createdAt || 0,
      model: row.model, session, eventId: session, kind: "projection", usage,
    };
    return;
  }
  let session = path.basename(path.dirname(file)), parentSession;
  const issues = new Map();
  for (const { event, position } of readEvents(file, (code) => issues.set(code, (issues.get(code) ?? 0) + 1))) {
    if (event.type === "session") {
      if (event.id) session = String(event.id);
      parentSession = event.parentSession;
    }
    const row = parseEvent(event);
    if (!row) continue;
    const { usage } = row;
    // Preserve the archived evidence field order when prefixing session ancestry.
    if (parentSession) {
      const { messageId, provider, ...tokens } = usage;
      row.usage = { ...tokens, parentSession, ...(messageId ? { messageId } : {}), ...(provider ? { provider } : {}) };
    }
    yield {
      source: "dsh", origin, position, time: row.time, model: row.model,
      session, eventId: row.eventId, kind: "request", usage: row.usage,
    };
  }
  for (const [code, count] of issues) reportIssue(context, "dsh", code, origin, count);
  if (issues.has("line-too-large")) context.setCursor?.({ lineTooLarge: issues.get("line-too-large") });
}

module.exports = fileProvider({
  id: "dsh",
  label: "DSH",
  paths,
  versions: ["DeepSeek Harness sessions (v4 zstd)", "Session projection cache"],
  billing: ["Catalog USD estimate", "Session-level token estimates"],
  gaps: ["Projection totals fill missing detail only when counters agree"],
  capabilities: { ordered: true },
  defaultDirs,
  projcacheDir,
  readEvents,
  parseEvent,
  readProjectionData,
  async *discover(context) {
    for (const dir of defaultDirs()) {
      for await (const file of walk(path.resolve(dir), (name) => name.endsWith(".jsonl.zstd"), context.discoveryError))
        yield { file, origin: originOf(file) };
    }
    const cache = projcacheDir();
    if (cache) {
      for await (const file of walk(path.resolve(cache), (name) => name.endsWith(".json"), context.discoveryError))
        yield { file, origin: originOf(file), projection: true };
    }
  },
  parse,
  dedupe: (row) => row.kind === "projection"
    ? JSON.stringify([row.source, "projection", row.session]) : eventKey(row, true),
});
