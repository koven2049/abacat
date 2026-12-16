"use strict";

const fs = require("node:fs");
const path = require("node:path");

function releaseFiles(root, prefix = "") {
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const relative = path.join(prefix, entry.name);
    return entry.isDirectory() ? releaseFiles(root, relative) : [relative];
  });
}

function stat(file) {
  try { return fs.lstatSync(file); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

function installedFile(root, relative) {
  const parts = relative.split(path.sep);
  if (parts.some(part => !part || part === "." || part === "..")) {
    throw new Error("Invalid release path.");
  }
  for (const part of parts.slice(0, -1)) {
    root = path.join(root, part);
    const parent = stat(root);
    if (!parent) return;
    if (!parent.isDirectory()) throw new Error(`Expected a directory at ${root}.`);
  }
  const file = path.join(root, parts.at(-1));
  const entry = stat(file);
  if (!entry) return;
  if ((!entry.isFile() && !entry.isSymbolicLink()) || entry.nlink !== 1) {
    throw new Error(`Expected an independent release file at ${file}.`);
  }
  return file;
}

function plan(root, before, after, transaction) {
  const previous = new Set(releaseFiles(before));
  const incoming = new Set(releaseFiles(after));
  const existing = [...previous].filter(file => installedFile(root, file));
  const added = [...incoming].filter(file => {
    if (!installedFile(root, file)) return true;
    if (!previous.has(file)) throw new Error(`Refusing to replace an untracked file at ${path.join(root, file)}.`);
    return false;
  });
  const removed = existing.filter(file => !incoming.has(file));
  fs.writeFileSync(path.join(transaction, "incoming"), [...incoming].map(file => file + "\0").join(""));
  fs.writeFileSync(path.join(transaction, "files"), existing.map(file => file + "\0").join(""));
  fs.writeFileSync(path.join(transaction, "added.json"), JSON.stringify(added));
  fs.writeFileSync(path.join(transaction, "removed.json"), JSON.stringify(removed));
}

function remove(root, list, preview) {
  for (const relative of JSON.parse(fs.readFileSync(list, "utf8"))) {
    const file = installedFile(root, relative);
    if (!file) continue;
    if (preview) console.log(`*deleting   ${relative}`);
    else fs.unlinkSync(file);
  }
}

const [action, ...args] = process.argv.slice(2);
try {
  if (action === "plan") plan(...args);
  else if (action === "remove") remove(...args);
  else throw new Error("Expected plan or remove.");
} catch (error) {
  console.error(`[ERROR] ${error.message}`);
  process.exitCode = 1;
}
