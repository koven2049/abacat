"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readPrivate, windowsPowerShell, writePrivate } = require("./linked-storage.js");

const intervalMinutes = 15;
const label = "com.abacat.device-sync";
const unit = "abacat-device-sync";
const marker = "Abacat device auto-sync (" + label + ")";
const xmlMarker = "<!-- " + marker + " -->";
const unitMarker = "# " + marker;
const nodeOptions = "--disable-warning=ExperimentalWarning";

function stableNode(home, execPath) {
  const node = path.join(home, ".local", "share", "mise", "installs", "node", process.versions.node.split(".")[0], "bin", "node");
  try {
    if (fs.realpathSync(node) === fs.realpathSync(execPath)) return node;
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
  }
  return execPath;
}

function safeDirectory(dir, create) {
  const parent = path.dirname(dir);
  if (parent !== dir && !safeDirectory(parent, create)) return false;
  let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat && create) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    stat = fs.lstatSync(dir);
  }
  if (!stat) return false;
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && ((stat.uid !== uid && stat.uid !== 0) ||
      ((stat.mode & 0o022) && !(stat.mode & 0o1000))))) {
    throw Error("The device sync schedule directory has an unsafe type, owner or permissions.");
  }
  return true;
}

function ownedFile(file, owner) {
  const existing = readPrivate(file);
  if (!existing) return null;
  const contents = existing.toString("utf8");
  if (!contents.split("\n").includes(owner)) throw Error("Another job occupies the device sync schedule.");
  return contents;
}

function exec(command, args) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8_000 });
}

const xml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const systemdArg = (s) => JSON.stringify(s.replaceAll("%", "%%"));

function launchd(home, node, runner, uid, execute) {
  const domain = "gui/" + uid;
  const service = domain + "/" + label;
  const dir = path.join(home, "Library", "LaunchAgents");
  const file = path.join(dir, label + ".plist");
  const contents = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
${xmlMarker}
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[node, nodeOptions, runner].map((s) => "<string>" + xml(s) + "</string>").join("")}</array>
<key>StartInterval</key><integer>${intervalMinutes * 60}</integer>
<key>Umask</key><integer>63</integer>
</dict></plist>
`;
  const ctl = (...args) => execute("/bin/launchctl", args);
  function loaded() {
    let details;
    try {
      details = ctl("print", service);
    } catch (error) {
      if (error.status === 113) return false;
      throw error;
    }
    if (/^\s*path = (.+)$/m.exec(details)?.[1] !== file) {
      throw Error("Another LaunchAgent occupies the device sync schedule.");
    }
    return true;
  }
  function current(create) {
    return safeDirectory(dir, create) ? ownedFile(file, xmlMarker) : null;
  }
  function status() {
    return current(false) === contents && loaded();
  }
  function enable() {
    const old = current(true);
    const registered = loaded();
    if (registered && !old) throw Error("Another LaunchAgent occupies the device sync schedule.");
    if (registered && old === contents) return;
    if (registered) ctl("bootout", service);
    try {
      if (old !== contents) writePrivate(file, contents);
      ctl("enable", service);
      ctl("bootstrap", domain, file);
      if (!status()) throw Error("The LaunchAgent did not activate.");
    } catch (error) {
      if (old) writePrivate(file, old);
      else fs.rmSync(file, { force: true });
      if (registered) {
        try { ctl("bootstrap", domain, file); } catch {}
      }
      throw error;
    }
  }
  function disable() {
    if (!current(false)) return;
    if (loaded()) ctl("bootout", service);
    fs.unlinkSync(file);
  }
  return { status, enable, disable };
}

function systemd(home, configHome, node, runner, execute) {
  const dir = path.join(path.isAbsolute(configHome) ? configHome : path.join(home, ".config"), "systemd", "user");
  const service = unit + ".service";
  const timer = unit + ".timer";
  const servicePath = path.join(dir, service);
  const timerPath = path.join(dir, timer);
  const serviceContents = `${unitMarker}
[Unit]
Description=Abacat device sync

[Service]
Type=oneshot
ExecStart=:${[node, nodeOptions, runner].map(systemdArg).join(" ")}
UMask=0077
`;
  const timerContents = `${unitMarker}
[Unit]
Description=Sync Abacat every ${intervalMinutes} minutes

[Timer]
OnCalendar=*:0/${intervalMinutes}
Persistent=true
AccuracySec=1s

[Install]
WantedBy=timers.target
`;
  const ctl = (...args) => execute("/usr/bin/systemctl", ["--user", ...args]).trim();
  const paths = [[servicePath, serviceContents], [timerPath, timerContents]];
  function files(create) {
    return safeDirectory(dir, create) ? paths.map(([file]) => ownedFile(file, unitMarker)) : [];
  }
  function fragment(name, expected) {
    const actual = ctl("show", "--property=FragmentPath", "--value", name);
    if (actual && actual !== expected) throw Error("Another unit occupies the device sync schedule.");
    return actual === expected;
  }
  function status() {
    const [oldService, oldTimer] = files(false);
    return oldService === serviceContents && oldTimer === timerContents &&
      fragment(service, servicePath) && fragment(timer, timerPath) &&
      ctl("is-enabled", timer) === "enabled" && ctl("is-active", timer) === "active";
  }
  function enable() {
    const old = files(true);
    fragment(service, servicePath);
    fragment(timer, timerPath);
    try {
      for (const [index, [file, contents]] of paths.entries()) {
        if (old[index] !== contents) writePrivate(file, contents);
      }
      ctl("daemon-reload");
      ctl("enable", "--now", timer);
      if (!status()) throw Error("The systemd timer did not activate.");
    } catch (error) {
      if (!old[1]) {
        try { ctl("disable", "--now", timer); } catch {}
      }
      for (const [index, [file, contents]] of paths.entries()) {
        if (old[index] === contents) continue;
        if (old[index]) writePrivate(file, old[index]);
        else fs.rmSync(file, { force: true });
      }
      try { ctl("daemon-reload"); } catch {}
      throw error;
    }
  }
  function disable() {
    const [oldService, oldTimer] = files(false);
    if (!oldService && !oldTimer) return;
    fragment(service, servicePath);
    fragment(timer, timerPath);
    ctl("disable", "--now", timer);
    for (const [file] of paths) fs.rmSync(file, { force: true });
    ctl("daemon-reload");
  }
  return { status, enable, disable };
}

const windowsJob = String.raw`
$config = [Console]::ReadToEnd() | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = 'Abacat Device Sync ' + $sid
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$folder = $service.GetFolder('\')
$registered = $null
try { $registered = $folder.GetTask($name) } catch {
  if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }
}
if ($null -ne $registered -and $registered.Definition.RegistrationInfo.Description -cne $config.owner) {
  throw 'Another task occupies the device sync schedule'
}

function IsEnabled($task) {
  if ($null -eq $task -or !$task.Enabled) { return $false }
  $definition = $task.Definition
  if ($definition.Actions.Count -ne 1 -or $definition.Triggers.Count -ne 1 -or
      $definition.Principal.LogonType -ne 3 -or $definition.Principal.RunLevel -ne 0) {
    return $false
  }
  $action = $definition.Actions.Item(1)
  $trigger = $definition.Triggers.Item(1)
  return $action.Type -eq 0 -and $action.Path -eq $config.node -and $action.Arguments -ceq $config.args -and
    $trigger.Type -eq 1 -and $trigger.Enabled -and $trigger.Repetition.Interval -eq $config.interval
}

if ($config.operation -eq 'disable') {
  if ($null -ne $registered) { $folder.DeleteTask($name, 0) }
  return
}
if ($config.operation -eq 'status') {
  if (IsEnabled $registered) { [Console]::Write('enabled') }
  return
}
if (IsEnabled $registered) { return }
$task = $service.NewTask(0)
$task.RegistrationInfo.Description = $config.owner
$task.Principal.UserId = $sid
$task.Principal.LogonType = 3
$task.Principal.RunLevel = 0
$task.Settings.Enabled = $true
$task.Settings.Hidden = $true
$task.Settings.StartWhenAvailable = $true
$task.Settings.DisallowStartIfOnBatteries = $false
$task.Settings.StopIfGoingOnBatteries = $false
$task.Settings.MultipleInstances = 2
$task.Settings.ExecutionTimeLimit = 'PT0S'
$trigger = $task.Triggers.Create(1)
$trigger.StartBoundary = (Get-Date).AddMinutes(${intervalMinutes}).ToString('yyyy-MM-ddTHH:mm:sszzz')
$trigger.Repetition.Interval = $config.interval
$action = $task.Actions.Create(0)
$action.Path = $config.node
$action.Arguments = $config.args
$registered = $folder.RegisterTaskDefinition($name, $task, 6, $sid, $null, 3, $null)
if (!(IsEnabled $registered)) { throw 'The scheduled task did not activate' }
`;

function windows(node, runner, powershell) {
  function call(operation) {
    return powershell(windowsJob, JSON.stringify({ operation, owner: marker,
      node, args: nodeOptions + ' "' + runner + '"', interval: "PT" + intervalMinutes + "M" }));
  }
  return { status: () => call("status") === "enabled", enable: () => call("enable"), disable: () => call("disable") };
}

function createJobs({
  platform = process.platform, home = fs.realpathSync(os.homedir()), configHome = process.env.XDG_CONFIG_HOME ?? "",
  node = stableNode(home, process.execPath), runner = __filename, uid = process.getuid?.(),
  execute = exec, powershell = windowsPowerShell,
} = {}) {
  const absolute = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const badPath = platform === "win32" ? /[\x00-\x1f"<>|?*%]/ : /[\x00-\x1f\x7f]/;
  if ([node, runner].some((arg) => !absolute(arg) || badPath.test(arg))) {
    throw Error("The Node.js or Abacat path cannot be used by the device sync schedule.");
  }
  switch (platform) {
    case "darwin": return launchd(home, node, runner, uid, execute);
    case "linux": return systemd(home, configHome, node, runner, execute);
    case "win32": return windows(node, runner, powershell);
    default:
      return {
        status: () => false, disable: () => {},
        enable: () => { throw Error("Automatic device sync is unavailable on this platform."); },
      };
  }
}

// The CLI loads linked-client, which needs createJobs during module initialization.
module.exports = { createJobs, intervalMinutes };

if (require.main === module) {
  const [option, ...rest] = process.argv.slice(2);
  if (rest.length === 0 && ["-h", "--help"].includes(option)) {
    console.log("Usage: node lib/linked-jobs.js\n\nRun the scheduled sync for a linked Abacat account.");
  } else if (option !== undefined) {
    console.error("Usage: node lib/linked-jobs.js");
    process.exitCode = 2;
  } else {
    require("./linked-client.js").runBackground().catch(() => {
      process.stderr.write("Automatic device sync did not complete. Run abacat connect status.\n");
      process.exitCode = 1;
    });
  }
}
