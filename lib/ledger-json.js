"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { reportIssue, statSignature, walk: walkFiles } = require("../providers/provider.js");

const { sourceReadFlags } = require("./source-paths.js");

const maxLineBytes = 32 * 1024 * 1024;

// Optional metadata from some clients changes shape across releases. Retain
// numeric values only, including signed costs if the client records a credit.
function sanitizeMetadata(usage) {
  let bad = 0;
  for (const key of ["providerCost", "credits", "originalCredits", "blockIndex", "ordinal"]) {
    if (usage[key] == null || Number.isFinite(usage[key])) continue;
    delete usage[key];
    bad++;
  }
  for (const key of ["sidechain", "billable"]) {
    if (usage[key] != null && typeof usage[key] !== "boolean") {
      delete usage[key];
      bad++;
    }
  }
  return bad;
}

function roots() {
  return require("./source-config.js").configuredProviders()
    .filter((provider) => !provider.disabled)
    .flatMap((provider) => provider.roots?.() ?? []);
}

function walk(dir, filename, isRoot = true) {
  return walkFiles(dir, (name) => filename ? name === filename : name.endsWith(".jsonl"), null, isRoot);
}

function fileError(code) {
  return Object.assign(new Error(code), { code });
}

async function verifyPrefix(handle, stat, cursor) {
  const hash = createHash("sha256");
  if (!cursor || cursor.dev !== String(stat.dev) || cursor.ino !== String(stat.ino) ||
      !Number.isSafeInteger(cursor.offset) || cursor.offset <= 0 || cursor.offset > stat.size)
    return { hash };
  // A client can compact or repair earlier rows before appending to the same inode.
  const prefix = handle.createReadStream({ start: 0, end: cursor.offset - 1, autoClose: false });
  for await (const chunk of prefix) hash.update(chunk);
  if (prefix.bytesRead === cursor.offset && hash.copy().digest("hex") === cursor.digest)
    return { cursor, hash };
  return { hash: createHash("sha256") };
}

function boundedLines(onOverflow) {
  let pieces = [];
  let length = 0, overflow;
  function append(bytes) {
    if (!bytes.length) return;
    length += bytes.length;
    if (length <= maxLineBytes) {
      pieces.push(bytes);
    } else {
      if (pieces) {
        overflow = onOverflow?.();
        if (overflow) for (const piece of pieces) overflow.write(piece);
        pieces = null;
      }
      overflow?.write(bytes);
    }
  }
  function take(terminated) {
    const line = {
      bytes: pieces && (pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, length)),
      length: length + Number(terminated),
      terminated,
      commitOverflow: overflow?.finish(terminated),
    };
    pieces = [];
    length = 0;
    overflow = undefined;
    return line;
  }
  return {
    *push(chunk) {
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        append(chunk.subarray(start, end));
        yield take(true);
        start = end + 1;
      }
      // A short tail can otherwise retain a whole decompressed frame.
      if (start < chunk.length && start) append(Buffer.from(chunk.subarray(start)));
      else if (!start) append(chunk);
    },
    *finish() {
      if (length) yield take(false);
    },
  };
}

async function* splitLines(stream, lines = boundedLines(), onChunk) {
  for await (const chunk of stream) {
    onChunk?.(chunk);
    yield* lines.push(chunk);
  }
  yield* lines.finish();
}

async function* splitLegacyLines(stream) {
  // readline accepts CR-only as well as CRLF. Preserve positions in those files.
  async function* normalized() {
    let trailingCR = false;
    for await (const chunk of stream) {
      let start = trailingCR && chunk[0] === 10 ? 1 : 0;
      trailingCR = chunk.at(-1) === 13;
      for (let pos = chunk.indexOf(13, start); pos >= 0; pos = chunk.indexOf(13, pos + 1)) {
        chunk[pos] = 10;
        if (chunk[pos + 1] !== 10) continue;
        yield chunk.subarray(start, pos + 1);
        start = ++pos + 1;
      }
      if (start < chunk.length) yield chunk.subarray(start);
    }
  }
  yield* splitLines(normalized());
}

function* splitFileLinesSync(file) {
  const fd = fs.openSync(file, sourceReadFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw fileError("ENOTDIR");
    const { size } = stat;
    const lines = boundedLines();
    for (let offset = 0; offset < size;) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (!bytesRead) throw fileError("ERR_AIUSAGE_TRUNCATED");
      offset += bytesRead;
      yield* lines.push(chunk.subarray(0, bytesRead));
    }
    yield* lines.finish();
  } finally {
    fs.closeSync(fd);
  }
}

async function* readFile({ file, origin }, context) {
  const { provider, checkpoint, completed, unchanged } = context;
  const source = provider.id;
  const handle = await fs.promises.open(file, sourceReadFlags);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw fileError("ENOTDIR");
    const signature = statSignature(stat);
    const progress = checkpoint?.(origin, signature);
    if (progress?.unchanged || unchanged?.(origin, signature)) return;
    const size = Number(stat.size);
    const { cursor, hash } = await verifyPrefix(handle, stat,
      provider.capabilities.incremental ? progress?.cursor : null);
    let offset = cursor?.offset ?? 0;
    let position = cursor?.position ?? 0;
    const parts = origin.split(path.sep);
    const agents = parts.lastIndexOf("agents");
    const state = cursor?.state ?? {
      fileSession: path.basename(file, ".jsonl"),
      kimiSession: agents > 0 ? parts[agents - 1] : parts.at(-2),
      kimiAgent: agents > 0 ? parts[agents + 1] : undefined,
      qoderProvider: parts.includes(".qoder-cn") ? "qoder-cn" : "qoder",
      prefix: "",
    };
    const start = offset;
    let tailState, badJson = 0, oversized = cursor?.lineTooLarge ?? 0, missingTime = 0, badQuantities = 0;
    let torn = false, oversizedTail = false;
    let prefixHash = hash.copy();
    function hashChunk(chunk) {
      // The checkpoint excludes any last line without LF, even when it was parsed.
      const end = chunk.lastIndexOf(10) + 1;
      if (end) {
        hash.update(chunk.subarray(0, end));
        prefixHash = hash.copy();
      }
      hash.update(chunk.subarray(end));
    }
    function observation(row, at) {
      badQuantities += sanitizeMetadata(row.usage);
      if (!Number.isFinite(row.time)) missingTime++;
      return {
        ...row,
        model: row.model || "unknown",
        eventId: row.eventId || null,
        source,
        origin,
        position: at,
      };
    }
    if (start < size) {
      const stream = handle.createReadStream({ start, end: size - 1, autoClose: false });
      const lines = boundedLines(provider.onLongLine ? () => provider.onLongLine(state) : undefined);
      const checkpointChunk = provider.capabilities.incremental ? hashChunk : undefined;
      for await (const { bytes, length, terminated, commitOverflow } of splitLines(stream, lines, checkpointChunk)) {
        if (terminated) {
          offset += length;
        } else if (provider.capabilities.incremental) {
          // Older transcripts can end with valid JSON before their writer adds LF.
          tailState = { position, state: { ...state } };
        }
        position++;
        state.linePosition = position;
        if (bytes === null) {
          if (terminated) oversized++;
          else oversizedTail = true;
          commitOverflow?.();
          continue;
        }
        const end = terminated && bytes.at(-1) === 13 ? bytes.length - 1 : bytes.length;
        const line = bytes.toString("utf8", 0, end);
        provider.onLine?.(line, state);
        if (!line.trim()) continue;
        let data;
        try {
          data = JSON.parse(line);
        } catch {
          if (terminated) badJson++;
          else torn = true;
          continue;
        }
        if (!data || typeof data !== "object") continue;
        const row = provider.parse(data, state);
        if (row) yield observation(row, position);
      }
      if (stream.bytesRead !== size - start) throw fileError("ERR_AIUSAGE_TRUNCATED");
    }
    for (const row of provider.finalize?.(state) ?? []) yield observation(row, row.position);
    if (badJson) reportIssue(context, source, "invalid-json", origin, badJson);
    if (oversized || oversizedTail) reportIssue(context, source, "line-too-large", origin, oversized + Number(oversizedTail));
    if (torn || oversizedTail) reportIssue(context, source, "incomplete-file", origin);
    if (missingTime) reportIssue(context, source, "missing-timestamps", origin, missingTime);
    if (badQuantities) reportIssue(context, source, "invalid-quantities", origin, badQuantities);
    if (badJson || torn || oversizedTail) return;
    // A writer may append while this bounded read is running. The checkpoint only
    // refers to the opened snapshot, so the new signature will force another read.
    const next = provider.capabilities.incremental && offset > 0 ? {
      dev: String(stat.dev), ino: String(stat.ino), offset, digest: prefixHash.digest("hex"),
      position: tailState?.position ?? position,
      state: tailState?.state ?? state,
    } : oversized ? {} : null;
    if (oversized) next.lineTooLarge = oversized;
    completed?.(origin, signature, next);
  } finally {
    await handle.close();
  }
}

async function* readJsonSources({ unchanged, only, issue } = {}) {
  const { readProvider } = require("../providers");
  const { configuredProviders } = require("./source-config.js");
  const seen = new Set();
  for (const provider of configuredProviders()) {
    if (provider.disabled || !provider.roots || (only && !only.includes(provider.id))) continue;
    yield* readProvider(provider, { unchanged, issue, seen });
  }
}

module.exports = { boundedLines, readFile, readJsonSources, roots, splitFileLinesSync, splitLegacyLines, walk };
