"use strict";

const fs = require("node:fs");

const contents = new Map();
function fileJSON(file, fallback) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    const signature = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    const current = contents.get(file);
    if (current?.signature === signature) return current.value;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (contents.size >= 64) contents.delete(contents.keys().next().value);
    contents.set(file, { signature, value });
    return value;
  } catch (error) {
    contents.delete(file);
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

module.exports = { fileJSON };
