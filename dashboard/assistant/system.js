"use strict";

const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");

const execute = promisify(execFile);
const ps = "powershell.exe";

function withInput(file, args, input, options) {
  const execution = execute(file, args, options);
  execution.child.stdin.on("error", () => {});
  execution.child.stdin.end(input);
  return execution;
}

function openOnLinux(url) {
  return new Promise((resolve, reject) => {
    // Some xdg-open handlers stay attached to the browser until it closes.
    const browser = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    const grace = setTimeout(resolve, 400);
    browser.unref();
    browser.once("error", (error) => {
      clearTimeout(grace);
      reject(error);
    });
    browser.once("exit", (code) => {
      clearTimeout(grace);
      if (code === 0) resolve();
      else reject(Error("BROWSER_LAUNCH_FAILED"));
    });
  });
}

async function openAssistant(url) {
  const options = { timeout: 8_000, windowsHide: true };
  if (process.platform === "darwin") {
    try {
      await withInput("/usr/bin/osascript", ["-"], `open location "${url}"\n`, options);
    } catch {
      await execute("/usr/bin/open", [url], options);
    }
  } else if (process.platform === "win32") {
    await withInput(ps, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Start-Process -FilePath ([Console]::ReadLine())"], url + "\n", options);
  } else {
    await openOnLinux(url);
  }
}

function pickerCommand(kind, language) {
  const database = kind === "database";
  const title = database
    ? (language === "zh" ? "选择用量数据库" : "Choose a usage database")
    : (language === "zh" ? "选择用量数据文件夹" : "Choose a usage data folder");
  if (process.platform === "darwin") {
    const choose = database ? "file" : "folder";
    return ["/usr/bin/osascript", [
      "-e", "activate",
      "-e", `POSIX path of (choose ${choose} with prompt "${title}")`,
    ]];
  }
  if (process.platform === "win32") {
    const dialog = database ? "OpenFileDialog" : "FolderBrowserDialog";
    const titleProperty = database ? "Title" : "Description";
    const resultProperty = database ? "FileName" : "SelectedPath";
    return [ps, ["-NoProfile", "-NonInteractive", "-STA", "-Command",
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
      "Add-Type -AssemblyName System.Windows.Forms; " +
      `$dialog = New-Object System.Windows.Forms.${dialog}; $dialog.${titleProperty} = '${title}'; ` +
      `try { if ($dialog.ShowDialog() -eq 'OK') { [Console]::WriteLine($dialog.${resultProperty}) } }` +
      " finally { $dialog.Dispose() }"]];
  }
  return ["zenity", ["--file-selection", "--title", title, ...(database ? [] : ["--directory"])]];
}

async function pickAssistantPath(kind, language) {
  const [command, args] = pickerCommand(kind, language);
  try {
    const { stdout } = await execute(command, args, { timeout: 90_000, windowsHide: true, maxBuffer: 16_384 });
    return stdout.replace(/\r?\n$/, "") || null;
  } catch (error) {
    if (process.platform === "darwin" && /\(-128\)\s*$/.test(error.stderr ?? "") ||
        process.platform !== "darwin" && process.platform !== "win32" && error.code === 1 &&
        !error.stderr?.trim()) return null;
    if (error.killed) throw Error("TIMEOUT");
    throw Error("PICKER_UNAVAILABLE");
  }
}

module.exports = { openAssistant, pickAssistantPath };
