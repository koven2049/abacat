"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const usage = "Usage: abacat autostart enable|disable|status";
const help = `${usage}

Start Abacat at future desktop logins. The default is
disabled. Enable saves the running dashboard's port and HTTPS origin (if set).
Login startup requires the default data paths and installed Node.js.
Disable removes the login entry while the dashboard keeps running.

Examples:
  abacat start
  abacat autostart enable
  abacat autostart status
  abacat autostart disable`;
const label = "com.abacat.dashboard";
const owner = "Abacat dashboard login startup (com.abacat.dashboard)";
const plistMarker = `<!-- ${owner} -->`;
const desktopMarker = `X-Abacat-Owner=${label}`;

const windowsScripts = {
  directory: "[Console]::Write([Environment]::GetFolderPath('Startup', 'DoNotVerify'))",
  read: `
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($env:ABACAT_ITEM)
if ($shortcut.Description -ceq $env:ABACAT_OWNER) {
  [Console]::Write((@{node = $shortcut.TargetPath; args = $shortcut.Arguments} |
    ConvertTo-Json -Compress))
}
`,
  write: `
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($env:ABACAT_ITEM)
$shortcut.Description = $env:ABACAT_OWNER
$shortcut.TargetPath = $env:ABACAT_NODE
$shortcut.Arguments = $env:ABACAT_ARGS
$shortcut.WindowStyle = 7
$shortcut.Save()
`,
};

function windowsPowerShell(action, item, node, args) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw Error("Windows system directory is unavailable.");
  const shell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" +
    windowsScripts[action];
  const env = {
    ...Object.fromEntries(["SystemRoot", "SystemDrive", "WINDIR", "USERPROFILE", "APPDATA",
      "LOCALAPPDATA", "TEMP", "TMP"].filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
    ABACAT_OWNER: owner,
    ABACAT_ITEM: item ?? "",
    ABACAT_NODE: node ?? "",
    ABACAT_ARGS: args ?? "",
  };
  try {
    return execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")], {
      // Cold Windows PowerShell and COM startup can take over 10s on a busy desktop.
      env, encoding: "utf8", timeout: 45000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (error.code === "ETIMEDOUT")
      throw Error(`Windows PowerShell timed out during login startup (${action}). Try again.`);
    throw Error("Could not access the current user's Windows Startup folder or shortcut.");
  }
}

function location(platform, home, configHome, windows) {
  switch (platform) {
    case "darwin": return [path.join(home, "Library", "LaunchAgents"), `${label}.plist`];
    case "linux": return [path.join(path.isAbsolute(configHome) ? configHome : path.join(home, ".config"),
      "autostart"), `${label}.desktop`];
    case "win32": return [windows("directory"), "Abacat Dashboard.lnk"];
    default: throw Error("Login startup is available on macOS, Windows, and Ubuntu desktops.");
  }
}

function statOf(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function checkDirectory(directory, create) {
  const parent = path.dirname(directory);
  if (parent !== directory && !checkDirectory(parent, create)) return false;
  let stat = statOf(directory);
  if (!stat && create) {
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    stat = statOf(directory);
  }
  if (!stat) return false;
  if (!stat.isDirectory()) throw Error("The login startup path contains a link or a non-directory.");
  const uid = process.getuid?.();
  if (uid !== undefined && ((stat.uid !== uid && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)))
    throw Error("The login startup path has an unsafe owner or permissions.");
  return true;
}

function privateToUser(stat) {
  return stat && (!process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o022) === 0));
}

function sameFile(left, right) {
  return right?.isFile() && right.nlink === 1 && privateToUser(right) &&
    left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function readEntry(file, platform, windows) {
  const stat = statOf(file);
  if (!stat) return null;
  const unrelated = () => Error("The login startup entry is linked, unsafe, or belongs to another app.");
  if (!stat.isFile() || stat.nlink !== 1 || !privateToUser(stat) || stat.size > 65536) throw unrelated();
  if (platform === "win32") {
    const result = windows("read", file);
    if (!result || !sameFile(stat, statOf(file))) throw unrelated();
    const { node, args } = JSON.parse(result);
    const startArgs = /^"[^"\r\n]+[\\/]bin[\\/]abacat\.js" start --port [1-9]\d{0,4} --login(?: --origin (\S+))?$/;
    const match = typeof args === "string" ? startArgs.exec(args) : null;
    if (typeof node !== "string" || !path.win32.isAbsolute(node) ||
        !match || match[0] !== args) throw unrelated();
    if (match[1]) {
      try {
        if (require("../dashboard/auth.js").publicOrigin(match[1]).origin !== match[1]) throw unrelated();
      } catch {
        throw unrelated();
      }
    }
    return { stat, node, args };
  }

  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    // Only POSIX has O_NOFOLLOW. When inspecting a POSIX entry on Windows,
    // compare two path stats as for a .lnk, since handle stats may differ.
    const current = process.platform === "win32" ? statOf(file) : fs.fstatSync(fd);
    if (!sameFile(stat, current)) throw unrelated();
    const contents = fs.readFileSync(fd, "utf8");
    const marker = platform === "darwin" ? plistMarker : desktopMarker;
    if (!contents.split("\n").includes(marker)) throw unrelated();
    return { stat, contents };
  } finally {
    fs.closeSync(fd);
  }
}

function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function desktopArg(value) {
  // Desktop Entry string unescaping precedes Exec command-line unescaping.
  return `"${value.replace(/["`$\\]/g, "\\$&").replaceAll("\\", "\\\\")}"`;
}

function configuration(platform, node, cli, port, origin) {
  const absolute = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const invalid = platform === "win32" ? /[\x00-\x1f"<>|?*%]/ : /[\x00-\x1f\x7f]/;
  if ([node, cli].some((value) => !absolute(value) || invalid.test(value)) ||
      (platform === "linux" && (node.includes("=") || node.includes("%") || cli.includes("%"))))
    throw Error("The Node.js or Abacat path cannot be represented in the login startup entry.");

  const startArgs = ["start", "--port", String(port), "--login"];
  if (origin) startArgs.push("--origin", origin);
  if (platform === "win32") return { node, args: [`"${cli}"`, ...startArgs].join(" ") };
  const args = [node, cli, ...startArgs];
  const contents = platform === "darwin" ?
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
${plistMarker}
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
</dict>
</plist>
` : `[Desktop Entry]
Type=Application
Name=Abacat Dashboard
${desktopMarker}
Exec=${args.map(desktopArg).join(" ")}
Terminal=false
`;
  return { contents };
}

function installEntry(file, entry, existing, windows) {
  const staging = fs.mkdtempSync(path.join(path.dirname(file), ".abacat-"));
  const temporary = path.join(staging, path.basename(file));
  try {
    if (entry.contents === undefined) windows("write", temporary, entry.node, entry.args);
    else fs.writeFileSync(temporary, entry.contents, { flag: "wx", mode: 0o600 });
    if (!existing) fs.linkSync(temporary, file);
    else {
      if (!sameFile(existing.stat, statOf(file))) throw Error("The login startup entry changed. Try again.");
      fs.renameSync(temporary, file);
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function update(command, {
  platform = process.platform, home = os.homedir(), configHome = process.env.XDG_CONFIG_HOME ?? "",
  node = process.execPath, cli = path.resolve(__dirname, "../bin/abacat.js"),
  windows = windowsPowerShell, service,
} = {}) {
  let entry;
  if (command === "enable") {
    service ??= require("./local-service.js");
    if (service.hasCustomConfig())
      throw Error("Login startup requires the default Abacat data configuration.");
    const { port, origin } = await service.runningSettings({ defaultConfigOnly: true }) ?? {};
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw Error("Run abacat start before enabling login startup.");
    entry = configuration(platform, node, cli, port, require("../dashboard/auth.js").publicOrigin(origin)?.origin);
  }

  const [directory, name] = location(platform, home, configHome, windows);
  if (!path.isAbsolute(directory) || path.dirname(directory) === directory)
    throw Error("The current user's login startup directory is unavailable.");
  const file = path.join(directory, name);
  let existing;
  if (checkDirectory(directory, command === "enable")) {
    if (!privateToUser(statOf(directory))) throw Error("The login startup directory is writable by others.");
    existing = readEntry(file, platform, windows);
  }

  if (command === "status") return `Login startup is ${existing ? "enabled" : "disabled"}.`;
  if (command === "disable") {
    if (existing) {
      if (!sameFile(existing.stat, statOf(file))) throw Error("The login startup entry changed. Try again.");
      fs.unlinkSync(file);
    }
    return "Login startup is disabled.";
  }

  if (!existing || entry.contents !== existing?.contents ||
      entry.node?.toLowerCase() !== existing?.node?.toLowerCase() || entry.args !== existing?.args)
    installEntry(file, entry, existing, windows);
  return "Login startup is enabled for future desktop logins.";
}

async function main(args) {
  if (args.some((arg) => ["-h", "--help", "help"].includes(arg))) return console.log(help);
  const [command] = args;
  if (args.length !== 1 || !["enable", "disable", "status"].includes(command)) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  try {
    console.log(await update(command));
  } catch (error) {
    console.error(`Autostart: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main, update, windowsPowerShell };
