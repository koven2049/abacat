#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { constants } = require("node:os");
const path = require("node:path");
const { handleCliOutput, terminalText } = require("../lib/cli-io.js");
const { resolveSince } = require("../lib/date-options.js");

const root = path.resolve(__dirname, "..");
const usage = "Usage: abacat [SOURCE] [OPTIONS]";
const skillsUsage = "Usage: abacat [SOURCE] skills [OPTIONS]";
const reportOptions = `  --since DATE|Nd|all  Start at a local date or N days ago (default: 30d).
                       Dates are YYYYMMDD or YYYY-MM-DD.
  --peer ID            Query a received snapshot. Find IDs with abacat peers.
  --json               Print machine-readable totals.
  -h, --help           Show help for the selected command.`;
const help = new Set(["-h", "--help", "help"]);

function checkRuntime() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  try {
    if (major < 22 || (major === 22 && minor < 15) ||
        typeof URL.parse !== "function" ||
        typeof require("node:zlib").zstdDecompressSync !== "function" ||
        !require("node:module").isBuiltin("node:sqlite")) throw Error();
    return true;
  } catch {
    console.error(`Abacat requires Node.js 22.15 or newer with SQLite and Zstandard.
Found Node.js ${process.versions.node} at ${terminalText(process.execPath)}.
Install a supported Node.js release and put it on PATH.`);
    process.exitCode = 1;
    return false;
  }
}

function run(script, ...args) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning",
    path.join(root, script), ...args], { stdio: "inherit" });
  const forward = (signal) => { child.kill(signal); };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  child.on("error", (error) => {
    console.error(`Could not start ${script}: ${terminalText(error.message)}`);
    process.exitCode = 1;
  });
  child.on("close", (code, signal) => {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
    if (code !== null) process.exitCode = code;
    else if (signal) process.exitCode = 128 + constants.signals[signal];
  });
}

function showHelp(sources, source, daily, requiresLedger) {
  if (source || daily) {
    const command = ["abacat", source, daily && "daily"].filter(Boolean).join(" ");
    const ledgerHint = requiresLedger ?
      "For local usage, first import the ledger with abacat ledger sync.\n\n" : "";
    console.log(`Usage: ${command} [OPTIONS]\n\nShow daily token usage and costs.\n\n` +
      `${ledgerHint}${reportOptions}\n\nExample: ${command} --since 7d`);
    return;
  }
  console.log(`${usage}
       abacat [SOURCE] skills [OPTIONS]
       abacat ledger sync|status|install-schedule
       abacat peers [setup|push]
       abacat connect [status|sync|pause|resume|disconnect] [--secondary]
       abacat enroll HTTPS_ORIGIN [--today] [--manual] [--stdin] [--secondary]
       abacat ui [COMMAND] [OPTIONS]
       abacat start [--port PORT] [--origin HTTPS_ORIGIN] [--stdin]
       abacat status [--json] | stop
       abacat autostart enable|status|disable

Show daily token usage and estimated costs. Use the web dashboard for date
ranges, device comparisons and model prices.

Sources:
  ${sources.join(", ")}.

Daily report options:
${reportOptions}
  --version            Show the Abacat version.
  --runtime-check      Confirm Node.js and its required built-in features.

Examples:
  abacat start
  abacat --since 7d
  abacat ledger -h
  abacat peers -h
  abacat ui -h`);
}

function usageError(message, synopsis = usage, helpCommand = "abacat") {
  console.error(`${terminalText(message)}\n${synopsis}\nRun ${helpCommand} -h.`);
  process.exitCode = 2;
}

function runSkills(source, args) {
  const flags = [];
  let since = "30d";
  if (args.some((arg) => help.has(arg))) return run("lib/skills.js", "--help", "--only", source);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (["--strict", "--full", "--include-inferred", "--json"].includes(arg)) flags.push(arg);
    else if (arg === "--since") since = args[++i] ?? "";
    else if (arg.startsWith("--since=")) since = arg.slice(8);
    else return usageError(`Unknown option: ${arg}`, skillsUsage, "abacat skills");
  }
  const date = since ? resolveSince(since) : null;
  if (date === null)
    return usageError("Use YYYYMMDD, YYYY-MM-DD, Nd, or all with --since.", skillsUsage, "abacat skills");
  return run("lib/skills.js", "--only", source, "--since", date, ...flags);
}

function main(args) {
  if (args.length === 1 && args[0] === "--runtime-check") {
    if (checkRuntime()) console.log(`Node.js ${process.versions.node} (${terminalText(process.execPath)})`);
    return;
  }
  if (!checkRuntime()) return;
  const [command, ...rest] = args;
  if (["start", "status", "stop"].includes(command))
    return run("lib/local-service.js", command, ...rest);
  if (command === "autostart") return require("../lib/autostart.js").main(rest);
  if (command === "ledger") return run("lib/ledger.js", "--public", ...rest);
  if (command === "peers") return run("lib/peers.js", ...rest);
  if (command === "connect" || command === "enroll")
    return run("lib/connection-cli.js", command, ...rest);
  if (command === "ui") {
    // Service managers check that this PID owns the dashboard's listening socket.
    if (fs.existsSync(path.join(root, "dashboard", "cli.js")))
      return require("../dashboard/cli.js").main(rest);
    console.error("Install the optional Abacat web dashboard first.");
    process.exitCode = 1;
    return;
  }
  if (command === "skills") return runSkills("", rest);
  const { formatOf } = require("../lib/source-config.js");
  const { getProvider, sources } = require("../providers");
  if (sources.includes(command) && rest[0] === "skills") {
    if (!require("../lib/skills.js").skillSources.includes(command))
      return usageError(`Skill counts are unavailable for ${command}.`, skillsUsage, "abacat skills");
    return runSkills(command, rest.slice(1));
  }

  let source = "", daily = false, since = "30d", json = false, peer = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (help.has(arg)) return showHelp(sources, source, daily,
      source && !getProvider(formatOf(source)).capabilities.live);
    if (["-v", "--version", "version"].includes(arg)) {
      console.log(`abacat ${require("../package.json").version}`);
      return;
    }
    if (formatOf(arg)) source = arg;
    else if (arg === "daily") daily = true;
    else if (arg === "--json") json = true;
    else if (arg.startsWith("--since=")) since = arg.slice(8);
    else if (arg === "--since" || arg === "--peer") {
      const value = args[++i];
      if (!value || value.startsWith("-")) return usageError(arg === "--since" ?
        "Set a date with --since." : "Select a peer ID from abacat peers.");
      if (arg === "--since") since = value;
      else peer = value;
    } else if (["price", "update-price", "--no-offline"].includes(arg))
      return usageError("Manage model prices in the web dashboard (abacat ui).");
    else if (["monthly", "hourly", "session", "days", "--expand"].includes(arg))
      return usageError("Use abacat for daily totals or abacat ui for date-range reports.");
    else return usageError(`Unknown command or option: ${arg}`);
  }
  const date = resolveSince(since || "30d");
  if (date === null) return usageError("Use YYYYMMDD, YYYY-MM-DD, Nd, or all with --since.");
  const reportArgs = ["daily"];
  if (source) reportArgs.push("--only", source);
  if (peer) reportArgs.push("--peer", peer);
  if (date) reportArgs.push("--since", date);
  if (json) reportArgs.push("--json");
  return run("lib/report.js", ...reportArgs);
}

handleCliOutput();
main(process.argv.slice(2));
