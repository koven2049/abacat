"use strict";

const fs = require("node:fs");
const path = require("node:path");

const logNames = ["dashboard", "tunnel", "rotation"].flatMap(role =>
  ["stdout", "stderr"].map(stream => `${role}.${stream}.log`));
const logLimit = 1024 * 1024;
const owned = stat => stat.uid === process.getuid();

function rotate(file) {
  const { O_RDWR, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(file, O_RDWR | O_NONBLOCK | O_NOFOLLOW);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !owned(stat) || stat.nlink !== 1) throw Error("invalid-log-file");
    if (stat.size <= logLimit) return;
    for (let index = 1; index <= 3; index++) {
      const backup = fs.lstatSync(`${file}.${index}`, { throwIfNoEntry: false });
      if (backup && (!backup.isFile() || !owned(backup) || backup.nlink !== 1))
        throw Error("invalid-log-backup");
    }
    const buffer = Buffer.alloc(logLimit);
    const read = fs.readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
    if (read !== buffer.length) return;
    const temp = fs.mkdtempSync(path.join(path.dirname(file), ".rotation."));
    try {
      const candidate = path.join(temp, "backup");
      fs.writeFileSync(candidate, buffer, { mode: 0o600 });
      for (let index = 2; index > 0; index--) {
        try {
          fs.renameSync(`${file}.${index}`, `${file}.${index + 1}`);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      fs.renameSync(candidate, `${file}.1`);
      // launchd keeps the original descriptor open. Truncating keeps that inode usable.
      fs.ftruncateSync(fd, 0);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  } finally {
    fs.closeSync(fd);
  }
}

if (process.argv.length !== 3 || !path.isAbsolute(process.argv[2]) || !process.getuid) {
  console.error("Usage: node rotate-logs.js ABSOLUTE_LOG_DIRECTORY");
  process.exitCode = 2;
} else {
  const dir = process.argv[2];
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || !owned(stat)) {
    console.error("Log directory must be owned by the current user.");
    process.exitCode = 1;
  } else for (const name of logNames) {
    try {
      rotate(path.join(dir, name));
    } catch (error) {
      console.error(JSON.stringify({ component: "log-rotation", log: name, code: error.code ?? error.message }));
      process.exitCode = 1;
    }
  }
}
