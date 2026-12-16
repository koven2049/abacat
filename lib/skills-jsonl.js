"use strict";

const fs = require("node:fs/promises");
const { splitLegacyLines } = require("./ledger-json.js");

// Snapshot the file length so a report can scan its own live agent session.
async function* records(file, ctx) {
  let handle;
  try {
    handle = await fs.open(file, "r");
    const { size } = await handle.stat();
    if (!size) return;
    const stream = handle.createReadStream({ end: size - 1, autoClose: false });
    try {
      for await (const { bytes } of splitLegacyLines(stream)) {
        if (bytes === null) {
          ctx.gap("部分日志行超过读取上限");
          continue;
        }
        const line = bytes.toString("utf8");
        if (!line.trim()) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          ctx.gap("部分日志行无法解析");
          continue;
        }
        if (record && typeof record === "object") yield record;
      }
      if (stream.bytesRead < size) ctx.gap("读取期间部分日志已截断");
    } finally {
      stream.destroy();
    }
  } catch {
    ctx.gap("部分会话日志无法读取");
  } finally {
    await handle?.close();
  }
}

module.exports = { records };
