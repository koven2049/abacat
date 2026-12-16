"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const label = "com.personal.aiusage.ledger";
const intervalSeconds = 900;
const logLimit = 256 * 1024;
const serviceNotFound = 113;

const schedulePlist = (home = os.homedir()) => path.join(home, "Library", "LaunchAgents", label + ".plist");
const scheduleDomain = () => "gui/" + process.getuid();

function launchctl(args, options) {
  const { execFileSync } = require("node:child_process");
  return execFileSync("/bin/launchctl", args, { stdio: "pipe", ...options });
}

function registeredPath(domain, options) {
  return /^\s*path = (.+)$/m.exec(launchctl(["print", domain + "/" + label], options).toString())?.[1];
}

function scheduleStatus(file) {
  try {
    const loadedPath = registeredPath(scheduleDomain(), { timeout: 2_000 });
    if (!loadedPath) return "unknown";
    return loadedPath === file ? "loaded" : "mismatch";
  } catch (error) {
    return error.status === serviceNotFound ? "unloaded" : "unknown";
  }
}

function collectorLog(ledgerPath) {
  if (!process.getuid) return;
  const file = path.join(path.dirname(ledgerPath), "collector.err");
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  let tmp;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1) throw Error("Invalid collection log owner or type");
    if ((stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    if (stat.size < logLimit) return;
    tmp = file + "." + randomUUID() + ".tmp";
    const saved = Buffer.alloc(logLimit);
    const read = fs.readSync(fd, saved, 0, logLimit, stat.size - logLimit);
    const first = saved.indexOf(10);
    fs.writeFileSync(tmp, saved.subarray(first < 0 ? 0 : first + 1, read), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file + ".1");
    // launchd keeps the original descriptor open while maintain is running.
    fs.ftruncateSync(fd, 0);
  } finally {
    fs.closeSync(fd);
    if (tmp) fs.rmSync(tmp, { force: true });
  }
}

function safeReplace(file, contents, previous, mode = 0o600) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, contents, { mode: 0o600, flag: "wx" });
    if (previous) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.uid !== process.getuid() || !fs.readFileSync(file).equals(previous))
        throw Error("LaunchAgent changed while installing");
      fs.chmodSync(tmp, mode);
      fs.renameSync(tmp, file);
    } else {
      fs.linkSync(tmp, file);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function scheduleRuntime() {
  // process.execPath resolves mise's major-version link to a removable patch release.
  const home = os.homedir();
  const bin = path.join(home, ".local/share/mise/installs/node/24/bin");
  const node = path.join(bin, "node");
  try {
    fs.accessSync(node, fs.constants.X_OK);
    if (fs.statSync(node).isFile()) {
      const searchPath = [bin, path.join(home, ".local/bin"), "/opt/homebrew/bin",
        "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
      return { node, searchPath: searchPath.join(path.delimiter) };
    }
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
  }
  return { node: process.execPath, searchPath: process.env.PATH ?? "" };
}

function sameCollector(installed, program) {
  if (installed === program) return true;
  const checkout = path.dirname(program);
  const previous = path.join(path.dirname(checkout), "aiusage");
  return path.basename(checkout) === "abacat" &&
    installed === path.join(previous, "ledger.js") &&
    !fs.lstatSync(previous, { throwIfNoEntry: false });
}

function scheduleConfig(program, log) {
  const { node, searchPath } = scheduleRuntime();
  const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${escape(node)}</string><string>--disable-warning=ExperimentalWarning</string><string>${escape(program)}</string><string>maintain</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${escape(searchPath)}</string></dict>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>${intervalSeconds}</integer>
<key>Umask</key><integer>63</integer>
<key>StandardErrorPath</key><string>${escape(log)}</string>
</dict></plist>\n`);
}

function repairMovedSchedule({ dryRun = false } = {}) {
  if (process.platform !== "darwin" || path.basename(path.dirname(__dirname)) !== "abacat") return false;
  const ledgerPath = process.env.AIUSAGE_LEDGER_DB || path.join(os.homedir(), ".ai", "aiusage", "ledger.sqlite3");
  return schedule(ledgerPath, { repair: true, dryRun });
}

function schedule(ledgerPath, { repair = false, dryRun = false } = {}) {
  if (process.platform !== "darwin") throw Error("Ledger scheduling requires macOS launchd");
  const { execFileSync } = require("node:child_process");
  const file = schedulePlist();
  const folder = path.dirname(file);
  const program = path.join(__dirname, "..", "ledger.js");
  const log = path.join(path.dirname(ledgerPath), "collector.err");
  if (!repair) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const directory = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!directory?.isDirectory() || directory.uid !== process.getuid()) {
    if (repair) return false;
    throw Error("Invalid LaunchAgents directory owner or type");
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (repair && (!stat || stat.nlink !== 1 || (stat.mode & 0o022))) return false;
  let previous, config, runAtLoad;
  if (stat) {
    if (!stat.isFile() || stat.uid !== process.getuid()) {
      if (repair) return false;
      throw Error("Refusing to replace a LaunchAgent owned by another account or linked elsewhere");
    }
    previous = fs.readFileSync(file);
    let plist;
    try {
      plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"],
        { input: previous, stdio: "pipe" }));
    } catch (error) {
      if (repair && error.status === 1) return false;
      throw error;
    }
    const args = plist.ProgramArguments;
    if (plist.Label !== label || !Array.isArray(args) || args.at(-1) !== "maintain" ||
        !sameCollector(args.at(-2), program) || plist.StandardErrorPath !== log) {
      if (repair) return false;
      throw Error("Refusing to replace an unrelated LaunchAgent");
    }
    if (repair) {
      if (args.at(-2) === program || plist.Program != null || args.length !== 4 ||
          typeof args[0] !== "string" || !path.isAbsolute(args[0]) || path.basename(args[0]) !== "node" ||
          args[1] !== "--disable-warning=ExperimentalWarning") return false;
      if (dryRun) return true;
      runAtLoad = plist.RunAtLoad;
      // Some plutil versions insert instead of replacing an individual array element.
      args[2] = program;
      config = execFileSync("/usr/bin/plutil", ["-replace", "ProgramArguments", "-json", JSON.stringify(args),
        "-o", "-", "--", "-"], { input: previous });
    }
  }
  config ??= scheduleConfig(program, log);
  const mode = repair ? stat.mode & 0o777 : 0o600;
  const changed = !previous?.equals(config);
  const domain = scheduleDomain();
  const service = domain + "/" + label;
  let loaded = false;
  try {
    const loadedPath = registeredPath(domain);
    if (repair && loadedPath !== file) return false;
    loaded = true;
  } catch {}
  if (loaded && !previous) throw Error("An existing LaunchAgent is loaded outside the expected path");
  if (loaded && !changed) return { label, intervalSeconds };
  // Suppress login-time maintenance during both reload and rollback. Prepare
  // both plists before stopping anything, then restore the on-disk login policy.
  const quiet = (contents) => execFileSync("/usr/bin/plutil",
    ["-replace", "RunAtLoad", "-bool", "NO", "-o", "-", "--", "-"], { input: contents });
  const staged = loaded && runAtLoad ? quiet(config) : config;
  const rollback = loaded && runAtLoad ? quiet(previous) : previous;
  if (changed) {
    if (previous)
      fs.writeFileSync(file + "." + randomUUID() + ".bak", previous, { mode: 0o600, flag: "wx" });
    safeReplace(file, staged, previous, mode);
  }
  if (repair && !loaded) return true;
  let stopped = false;
  try {
    if (loaded) {
      launchctl(["bootout", service]);
      stopped = true;
    }
    launchctl(["bootstrap", domain, file]);
  } catch (error) {
    if (changed) {
      if (previous) safeReplace(file, stopped ? rollback : previous, staged, mode);
      else if (fs.readFileSync(file).equals(config)) fs.unlinkSync(file);
    }
    if (stopped) {
      try {
        launchctl(["bootstrap", domain, file]);
      } finally {
        if (rollback !== previous) safeReplace(file, previous, rollback, mode);
      }
    }
    throw error;
  }
  if (staged !== config) safeReplace(file, config, staged, mode);
  return repair ? true : { label, intervalSeconds };
}

module.exports = { collectorLog, schedule, repairMovedSchedule, schedulePlist, scheduleStatus, label, intervalSeconds };
