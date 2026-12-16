"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { O_CREAT, O_WRONLY, O_EXCL, O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;

function windowsPowerShell(script, input) {
  const root = process.env.SystemRoot;
  if (!root || !path.win32.isAbsolute(root)) throw Error("Windows system directory is unavailable.");
  const shell = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = `$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
` + script;
  const env = Object.fromEntries(["SystemRoot", "SystemDrive", "WINDIR", "USERPROFILE", "APPDATA",
    "LOCALAPPDATA", "TEMP", "TMP", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  try {
    return execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(command, "utf16le").toString("base64")], {
      input, env, encoding: "utf8", timeout: 45_000, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    throw Error("Could not access the current user's Windows device sync configuration.");
  }
}

const directoryAcl = `
$config = [Console]::ReadToEnd() | ConvertFrom-Json
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($config.create) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true, $false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $user, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
  $acl.AddAccessRule($rule)
  [IO.Directory]::CreateDirectory($config.directory, $acl) > $null
}
$actual = Get-Acl -LiteralPath $config.directory
if (!$actual.AreAccessRulesProtected -or
    $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $user -or
    ($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
        Where-Object { $_.IdentityReference -ne $user -and $_.AccessControlType -eq 'Allow' })) {
  throw 'Unsafe device sync directory'
}
`;

function privateDirectory(dir, create = false, verifyAcl = false) {
  let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  const creating = !stat && create;
  if (process.platform === "win32" && (creating || (stat?.isDirectory() && verifyAcl))) {
    windowsPowerShell(directoryAcl, JSON.stringify({ directory: dir, create: creating }));
    stat = fs.lstatSync(dir);
  } else if (creating) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    stat = fs.lstatSync(dir);
  }
  if (!stat) return false;
  if (!stat.isDirectory() || (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700))) {
    throw Error("Device sync directory has an unsafe type, owner or permissions.");
  }
  return true;
}

function checkPrivateFile(stat) {
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600))) {
    throw Error("Device sync file has an unsafe type, owner or permissions.");
  }
}

function readPrivate(file, maxBytes = 64 * 1024) {
  let fd;
  try {
    // Windows lacks O_NOFOLLOW. Check the named file before opening and after reading.
    if (process.platform === "win32") checkPrivateFile(fs.lstatSync(file));
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    checkPrivateFile(stat);
    if (stat.size > maxBytes) throw Error("Invalid device sync file.");
    const body = fs.readFileSync(fd);
    if (body.length > maxBytes) throw Error("Invalid device sync file.");
    if (process.platform === "win32") {
      const named = fs.lstatSync(file);
      checkPrivateFile(named);
      if (named.ino !== stat.ino || named.dev !== stat.dev) throw Error("Device sync file changed.");
    }
    return body;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writePrivate(file, body) {
  const staging = fs.mkdtempSync(path.join(path.dirname(file), ".abacat-"));
  const temporary = path.join(staging, path.basename(file));
  try {
    const fd = fs.openSync(temporary, O_CREAT | O_WRONLY | O_EXCL, 0o600);
    try {
      fs.writeFileSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function withLock(dir, operation, busy) {
  privateDirectory(dir, true, true);
  const file = path.join(dir, "sync-lock.sqlite3");
  try {
    fs.closeSync(fs.openSync(file, O_CREAT | O_WRONLY | O_EXCL, 0o600));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  checkPrivateFile(fs.lstatSync(file));
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    // SQLite releases the OS lock automatically if the collection process crashes.
    try {
      db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    } catch (error) {
      if (error.errcode === 5) return busy();
      throw error;
    }
    return await operation();
  } finally {
    db.close();
  }
}

module.exports = { privateDirectory, readPrivate, windowsPowerShell, withLock, writePrivate };
