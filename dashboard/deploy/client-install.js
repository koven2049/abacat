"use strict";

// client.sh selects a read-only inspection or appends a release archive.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");

const home = os.homedir();
const share = path.join(home, ".local/share");
const client = path.join(share, "abacat-client");
const old = path.join(share, ".abacat-client.previous");
const bin = path.join(home, ".local/bin");
const wrapper = path.join(bin, "abacat");
const marker = ".abacat-client.json";
const label = "com.personal.aiusage.ledger";
const program = path.join(client, "ledger.js");
const data = path.join(home, ".ai/aiusage");
const launch = path.join(client, "scripts/usage.sh");
const entry = '#!/usr/bin/env bash\nexport PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"\n' +
  'exec "' + launch.replace(/["\\$`]/g, "\\$&") + '" "$@"\n';
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function requireSafe(condition, message) {
  if (!condition) throw Error(message);
}

function owned(file, directory = false) {
  const info = stat(file);
  if (!info) return false;
  requireSafe(info.uid === process.getuid() && !(info.mode & 0o022) &&
    (directory ? info.isDirectory() : info.isFile() && info.nlink === 1),
  "Unsafe deployment path: " + file);
  return true;
}

// Record code contents rather than tar timestamps. Refuse to remove added files,
// modified modules, links and empty directories belonging to something else.
function fingerprint(dir) {
  const hash = createHash("sha256");
  for (const file of fs.readdirSync(dir, { recursive: true }).sort()) {
    if (file === marker) continue;
    const full = path.join(dir, file);
    const info = stat(full);
    requireSafe(owned(full, info.isDirectory()), "Client changed during verification.");
    const digest = info.isDirectory() ? null : createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    hash.update(JSON.stringify([file, info.mode & 0o100, digest]));
  }
  return hash.digest("hex");
}

function checkRelease(dir, manualDigest) {
  const file = path.join(dir, marker);
  let recorded = { digest: manualDigest };
  if (owned(file)) {
    try {
      recorded = JSON.parse(fs.readFileSync(file));
    } catch {
      throw Error("Invalid client installation record.");
    }
    requireSafe(/^[0-9a-f]{40}$/.test(recorded?.revision), "Invalid client revision.");
  }
  requireSafe(recorded.digest && recorded.digest === fingerprint(dir),
    "Client directory has unrecognized changes. No files replaced.");
  return recorded;
}

function hasClientWrapper() {
  if (!owned(wrapper)) return false;
  const text = fs.readFileSync(wrapper, "utf8");
  const plain = '#!/usr/bin/env bash\nexec ' + launch + ' "$@"\n';
  requireSafe(text === entry || (/^[/a-zA-Z0-9_.-]+$/.test(launch) && text === plain),
    "An unrelated abacat command exists in ~/.local/bin.");
  return true;
}

function checkSchedule(inspect = false) {
  const domain = "gui/" + process.getuid();
  for (const folder of ["Library", "Library/LaunchAgents"]) owned(path.join(home, folder), true);
  const plist = path.join(home, "Library/LaunchAgents", label + ".plist");
  const result = spawnSync("launchctl", ["print", domain + "/" + label], { encoding: "utf8" });
  const running = result.status === 0 && /^\s*(?:pid = |state = running)/m.test(result.stdout);
  if (result.status === 0) {
    requireSafe(inspect || !running, "Collector is busy. Retry when idle.");
    requireSafe(result.stdout.includes("path = " + plist + "\n") && result.stdout.includes(program + "\n") &&
      owned(plist), "Another collector is loaded. Keep its installation intact.");
  }
  if (owned(plist)) {
    const task = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist]));
    requireSafe(task.Label === label && task.ProgramArguments?.at(-2) === program &&
      task.ProgramArguments.at(-1) === "maintain", "Another installation owns the collection schedule.");
    if (result.status !== 0) return "inactive";
    if (inspect) return running ? "running" : "loaded (idle)";
    return "keep";
  }
  if (inspect) return "not registered";
  if (spawnSync("launchctl", ["print", domain], { stdio: "ignore" }).status !== 0) return "inactive";
  for (const folder of [".ai", ".ai/aiusage"]) owned(path.join(home, folder), true);
  return "register";
}

function showClientStatus() {
  try {
    for (const dir of [path.join(home, ".local"), share, bin]) owned(dir, true);
    requireSafe(owned(client, true), "Client not installed by deploy-client at " + client);
    console.log("Client: " + client);
    requireSafe(owned(path.join(client, marker)), "No installation record. Cannot verify this client.");
    const { revision } = checkRelease(client);
    console.log("Revision: " + revision);
    requireSafe(hasClientWrapper() && (stat(wrapper).mode & 0o100), "Missing executable: " + wrapper);
    console.log("Command: " + wrapper);
    console.log("Data: " + data);
    console.log("Collector: " + checkSchedule(true));
  } catch (error) {
    console.error("Client status failed: " + error.message);
    process.exitCode = 1;
  }
}

function verify(launch) {
  const result = spawnSync(launch, ["--runtime-check"], { encoding: "utf8" });
  requireSafe(result.status === 0 && result.stdout.startsWith("Node.js "), "Client runtime check failed.");
  execFileSync(launch, ["ledger", "--help"], { stdio: "ignore" });
}

function deploy(temp, bytes, revision, preview) {
  // A killed process can leave either side of the directory switch on disk.
  // Only a verified managed release is eligible for recovery or cleanup.
  let current = client;
  if (owned(old, true)) {
    checkRelease(old);
    if (!owned(client, true)) {
      console.log("Recover the previous client after an interrupted update.");
      if (preview) current = old;
      else fs.renameSync(old, client);
    } else {
      checkRelease(client);
      if (!preview) fs.renameSync(old, path.join(temp, "retired"));
    }
  }
  const next = path.join(temp, "next");
  fs.mkdirSync(next, { mode: 0o700 });
  execFileSync("tar", ["-xzf", "-", "-C", next], { input: bytes });
  const digest = fingerprint(next);
  verify(path.join(next, "scripts/usage.sh"));
  // Help exits before loading the collector, provider registry and peer code.
  for (const file of ["ledger-peer.js", "ledger-schedule.js", "pricing-cache.json"]) {
    require(path.join(next, "lib", file));
  }
  require(path.join(next, "lib/linked-client.js"));
  require(path.join(next, "dashboard/connection-assistant.js"));
  const existing = owned(current, true);
  const hasWrapper = hasClientWrapper();
  // The original manual archive has no receipt. Adopt only identical bytes.
  const previous = existing && checkRelease(current, digest).digest;
  const schedule = checkSchedule();
  const action = !existing ? "Install" : previous === digest ? "Verify" : "Update";
  console.log(action + " ~/.local/share/abacat-client and ~/.local/bin/abacat");
  console.log("Collector schedule: " + schedule);
  if (preview) return;

  const receipt = path.join(next, marker);
  fs.writeFileSync(receipt, JSON.stringify({ revision, digest }) + "\n", { flag: "wx", mode: 0o600 });
  let moved = false, installed = false, linked = false;
  try {
    if (previous !== digest) {
      if (existing) {
        fs.renameSync(client, old);
        moved = true;
      }
      fs.renameSync(next, client);
      installed = true;
    }
    if (!hasWrapper) {
      fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
      const candidate = path.join(temp, "wrapper");
      fs.writeFileSync(candidate, entry, { flag: "wx", mode: 0o700 });
      fs.linkSync(candidate, wrapper);
      linked = true;
      fs.unlinkSync(candidate);
    }
    verify(wrapper);
    requireSafe(fingerprint(client) === digest, "Installed files do not match the package.");
    if (schedule === "register") {
      fs.mkdirSync(data, { recursive: true, mode: 0o700 });
      require(path.join(client, "lib/ledger-schedule.js")).schedule(path.join(data, "ledger.sqlite3"));
    }
  } catch (error) {
    if (linked) fs.unlinkSync(wrapper);
    if (installed) fs.renameSync(client, next);
    if (moved) fs.renameSync(old, client);
    throw error;
  }
  if (!installed) fs.renameSync(receipt, path.join(client, marker));
  if (moved) fs.renameSync(old, path.join(temp, "replaced"));
  console.log("Verified client " + revision);
  if (schedule === "inactive") {
    console.log("Sign in on the Mac to enable scheduled collection:");
    console.log("~/.local/bin/abacat ledger sync\n~/.local/bin/abacat ledger install-schedule");
  }
  if (!existing) console.log("For first-time pairing, run ~/.local/bin/abacat peers setup.");
}

function installClient([mode, revision, checksum], bytes) {
  const preview = mode === "preview";
  const lock = path.join(share, ".abacat-client.lock");
  let db, temp;
  try {
    requireSafe((preview || mode === "apply") && /^[0-9a-f]{40}$/.test(revision) &&
      createHash("sha256").update(bytes).digest("hex") === checksum, "Invalid client archive.");
    for (const dir of [path.join(home, ".local"), share, bin]) owned(dir, true);
    if (!preview) fs.mkdirSync(share, { recursive: true, mode: 0o700 });
    // An empty, dedicated SQLite file provides an OS lock released on exit,
    // even on SSH disconnect or SIGKILL. It never opens the user's ledger.
    const present = owned(lock);
    if (present || !preview) {
      requireSafe(!present || stat(lock).size === 0, "Unexpected client lock file.");
      db = new (require("node:sqlite").DatabaseSync)(lock);
      db.exec("BEGIN EXCLUSIVE");
    }
    temp = fs.mkdtempSync(path.join(preview ? os.tmpdir() : share, ".abacat-stage-"));
    deploy(temp, bytes, revision, preview);
  } catch (error) {
    console.error("Client deployment failed: " + error.message);
    process.exitCode = 1;
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
    db?.close();
  }
}
