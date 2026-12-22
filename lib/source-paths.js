"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const sourceReadFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;

const homePrivate = [
  ".ai/aiusage", ".abacat-service", ".config/aiusage", ".cache/aiusage",
  ".config/gcloud", ".config/gh", ".config/op", ".codex/auth.json", ".claude/.credentials.json",
  ".local/share/opencode/auth.json",
  "Library/Keychains", "Library/Containers/com.apple.keychainaccess",
  "AppData/Local/Microsoft/Credentials", "AppData/Roaming/Microsoft/Credentials",
  "AppData/Roaming/Microsoft/Protect", "AppData/Roaming/Microsoft/Vault",
];
const privateNames = new Set([
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".cloudflared", ".docker", ".git",
  ".password-store", "keychains", ".credentials.json", ".abacat-service",
  ".abacat-device-link", ".abacat-device-secrets",
]);

function key(value) {
  return value.split(path.sep).join("/").normalize("NFC").toLowerCase().replace(/\/$/, "");
}

function containsPath(parent, child) {
  const outer = key(parent), inner = key(child);
  return inner === outer || inner.startsWith(outer + "/");
}

function overlaps(a, b) {
  return containsPath(a, b) || containsPath(b, a);
}

function pathError() {
  return Object.assign(new Error("Invalid source path"), { code: "ENOTDIR" });
}

function absolute(value) {
  return value.startsWith("~/") ? path.resolve(os.homedir(), value.slice(2)) : path.resolve(value);
}

function inHome(target) {
  const relative = path.relative(os.homedir(), target);
  return Boolean(relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function displayPath(target) {
  return inHome(target) ? "~/" + path.relative(os.homedir(), target).split(path.sep).join("/") : target;
}

function isGitPath(target) {
  return /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(target);
}

function blockedPath(target) {
  const home = os.homedir();
  if (!inHome(target) && overlaps(target, home)) return true;
  if (key(target).split("/").some((part) => privateNames.has(part))) return true;
  if (homePrivate.some((dir) => overlaps(target, path.join(home, dir)))) return true;
  if (process.platform === "win32") {
    const drive = path.parse(target).root;
    return ["Windows", "Program Files", "Program Files (x86)", "ProgramData/Microsoft"]
      .some((dir) => overlaps(target, path.join(drive, dir)));
  }
  if (!inHome(target) && (/^\/(?:volumes|users|home|mnt|media)(?:\/[^/]+)?$/.test(key(target)) ||
      overlaps(target, "/root"))) return true;
  return ["/etc", "/private/etc", "/dev", "/proc", "/sys", "/System", "/Library/Keychains"]
    .some((dir) => overlaps(target, dir));
}

function sourcePath(value, { external = false, stored = false } = {}) {
  if (typeof value !== "string" || value.length > 1024 || /\p{Cc}/u.test(value)) throw pathError();
  const windows = process.platform === "win32";
  // Reject network/device paths and NTFS alternate streams before normalization.
  if (windows ? (value.startsWith("~/") ? /[:\\]/.test(value) : !/^[a-z]:[\\/][^:]*$/i.test(value)) :
    value.includes("\\")) throw pathError();
  if (value.split(windows ? /[\\/]/ : "/").some((part) => part === ".." ||
      (windows && part !== "." && /[. ]$/.test(part)))) throw pathError();
  if (!(value.startsWith("~/") || path.isAbsolute(value)) || value.startsWith("~//")) throw pathError();
  const target = absolute(value);
  if ((!external && !inHome(target)) || target === path.parse(target).root ||
      (!stored && blockedPath(target))) throw pathError();
  return target;
}

function legacySystemAlias(target) {
  if (process.platform !== "darwin") return target;
  const alias = /^\/(tmp|var)\//.exec(target)?.[1];
  if (!alias || !fs.lstatSync("/" + alias, { throwIfNoEntry: false })?.isSymbolicLink()) return target;
  const destination = "/private/" + alias;
  if (path.resolve("/", fs.readlinkSync("/" + alias)) !== destination) throw pathError();
  return destination + target.slice(alias.length + 1);
}

function inspectPath(target, { external = false, missing = false, legacyAlias = false } = {}) {
  if (sourcePath(target, { external }) !== target) throw pathError();
  // Existing standalone CLI overrides may use a system alias returned by
  // os.tmpdir() on macOS. Never resolve links inside a selected data path.
  if (external && legacyAlias) target = sourcePath(legacySystemAlias(target), { external });
  // The home directory is supplied by the OS and can itself be mounted via an
  // alias. All components below it, or from the volume root for grants, are checked.
  let dirname = inHome(target) ? os.homedir() : path.parse(target).root;
  let stat;
  for (const part of path.relative(dirname, target).split(path.sep)) {
    dirname = path.join(dirname, part);
    stat = fs.lstatSync(dirname, { throwIfNoEntry: !missing });
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw pathError();
  }
  // Windows may resolve 8.3 aliases to protected directories.
  if (process.platform === "win32" && blockedPath(fs.realpathSync.native(target))) throw pathError();
  return stat;
}

function sqliteSidecars(file) {
  const stats = ["-wal", "-shm", "-journal"].map((suffix) =>
    fs.lstatSync(file + suffix, { throwIfNoEntry: false }));
  if (stats.some((stat) => stat && !stat.isFile())) throw pathError();
  return stats;
}

module.exports = { absolute, blockedPath, containsPath, displayPath, inHome, inspectPath, isGitPath, overlaps, pathError, sourcePath, sourceReadFlags, sqliteSidecars };
