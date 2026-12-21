"use strict";

const fs = require("node:fs");
const os = require("node:os");
const { parseArgs } = require("node:util");
const { createInterface } = require("node:readline/promises");
const { helpPath } = require("./cli-help.js");

const usage = `Usage: abacat peers [--json] | abacat peers COMMAND [OPTIONS]

With no command, show this account's settings, last push and received snapshots.
The ledger schedule pushes after each 15-minute collection when configured.

Commands:
  setup           Configure sending and receiving for this account.
  push            Send the current local snapshot over SSH and verify receipt.

Options:
  --json          Print status as JSON (default: text).
  -h, --help      Show this help.

Run abacat peers COMMAND --help for command options.

Examples:
  abacat peers --json
  abacat peers setup
  abacat --peer user@other-host --since 7d`;

const commandHelp = {
  setup: `Usage: abacat peers setup [OPTIONS]

Configure this account's SSH destination and allowed sender IDs. With no
options, setup prompts in a terminal. Run setup in each participating account.
Omitted options keep saved settings. Changing the SSH destination resets the
remote path and port unless you specify them again.

Options:
  --id ID              Local ID (initial default: user@hostname).
  --push-to USER@HOST  SSH destination (initial default: disabled).
                       Pass an empty string to disable sending.
  --port PORT          SSH port, 1-65535 (default: SSH configuration).
                       Pass an empty string to use the default.
  --remote-cli PATH    Absolute remote CLI path (default: remote PATH or a
                       standard install). Legacy paths prefer abacat in the
                       same directory. Pass '' for automatic lookup.
  --receive-from IDS   Comma-separated sender IDs (initial default: none).
                       Pass an empty string to allow no senders.
  --task-names on|off  Share project names and trusted session titles with
                       this SSH account only (default: off). Push to apply.
  --tool-stats on|off  Share 90 days of tool, MCP and Skill names and stats
                       with this SSH account only (default: off). Push to apply.
  -h, --help          Show this help.

Examples:
  abacat peers setup
  abacat peers setup --push-to user@other-host
  abacat peers setup --task-names on
  abacat peers setup --receive-from user@other-host`,
  push: `Usage: abacat peers push

Send the current local snapshot over SSH and verify receipt. First collect
local usage with abacat ledger sync and configure sending with abacat peers
setup. The receiving account must allow this account's local ID.

Options:
  -h, --help  Show this help.

Example:
  abacat peers push`,
};

const displayTime = (value) => new Date(value).toLocaleString("en-GB", {
  hour12: false, timeZoneName: "shortOffset",
});

function status(config, json = false) {
  const { dbPath, openLedger, get } = require("./ledger-store.js");
  const { configPath, listPeerReports, preferredPeerCli } = require("./ledger-peer.js");
  const result = { configPath: configPath(), config, lastPush: null, received: [] };
  if (fs.existsSync(dbPath())) {
    const db = openLedger();
    try {
      result.lastPush = JSON.parse(get(db, "peer_last_push") ?? "null");
      result.received = listPeerReports(db);
    } finally {
      db.close();
    }
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Settings file  ${result.configPath}`);
  console.log(`Local host     ${os.hostname()}`);
  console.log(`Local ID       ${config?.id ?? "Unconfigured"}`);
  console.log(`Push to        ${config?.pushTo?.ssh ?? "Disabled"}`);
  if (config?.pushTo?.port) console.log(`SSH port       ${config.pushTo.port}`);
  if (config?.pushTo) {
    const { cli } = config.pushTo;
    const preferred = preferredPeerCli(cli);
    const label = preferred === cli ? cli : preferred + " (preferred)";
    console.log(`Remote CLI     ${label ?? "remote PATH (abacat preferred)"}`);
    console.log(`Task names     ${config.pushTo.taskNames ? "On" : "Off"}`);
    console.log(`Tool stats     ${config.pushTo.toolStats ? "On" : "Off"}`);
  }
  console.log(`Receive from   ${config?.receiveFrom?.join(", ") || "Disabled"}`);
  const { lastPush, received } = result;
  if (lastPush) {
    const state = lastPush.error ? lastPush.error : `Confirmed by ${lastPush.receiver}`;
    console.log(`Last push      ${displayTime(lastPush.at)} to ${lastPush.target} · ${state}`);
  }
  console.log("\nReceived snapshots");
  if (!received.length) console.log("  None yet");
  for (const row of received) {
    const label = row.hostName && row.hostName !== row.peer ? `${row.hostName} (${row.peer})` : row.peer;
    console.log(`  ${label} · ${row.rows} daily rows`);
    console.log(`  Collected ${displayTime(row.lastSync)} · Received ${displayTime(row.receivedAt)}`);
  }
  if (!config) console.log("\nRun abacat peers setup to configure this account.");
  if (received.length) console.log(`\nView a snapshot with abacat --peer ${received[0].peer}`);
}

function savedDestination(current, target) {
  return target === current?.pushTo?.ssh ? current?.pushTo : undefined;
}

async function promptSetup(current, id) {
  if (!process.stdin.isTTY) throw Error("Run abacat peers setup in a terminal or pass setup options.");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new AbortController();
  terminal.once("close", () => closed.abort());
  const ask = async (label, fallback = "") => {
    const value = (await terminal.question(`${label} [${fallback || "disabled"}] `, {
      signal: closed.signal,
    })).trim();
    return value === "-" ? "" : value || fallback;
  };
  try {
    const localId = await ask("Local ID (user@host)", id);
    const target = await ask("SSH destination (user@host, - to disable)", current?.pushTo?.ssh);
    const saved = savedDestination(current, target);
    const port = target ? await ask("SSH port (- for SSH default)", saved?.port) : "";
    const cli = target ? await ask("Remote CLI path (- to use PATH)", saved?.cli || "PATH") : "";
    const allowed = await ask("Allowed sender IDs (comma-separated, - for none)",
      current?.receiveFrom?.join(","));
    return { id: localId, port: String(port), "push-to": target,
      "remote-cli": cli === "PATH" || cli === "abacat" ? "" : cli, "receive-from": allowed };
  } finally {
    terminal.close();
  }
}

async function setup(args, current) {
  const { writePeerConfig } = require("./ledger-peer.js");
  const defaultId = current?.id ?? `${os.userInfo().username}@${os.hostname()}`;
  const { values: options } = args.length ? parseArgs({ args, options: {
    id: { type: "string" }, "push-to": { type: "string" }, port: { type: "string" },
    "remote-cli": { type: "string" }, "receive-from": { type: "string" }, "task-names": { type: "string" },
    "tool-stats": { type: "string" },
  } }) : { values: await promptSetup(current, defaultId) };
  const target = options["push-to"] ?? current?.pushTo?.ssh;
  const saved = savedDestination(current, target);
  const cli = options["remote-cli"] ?? saved?.cli;
  if (cli && !target) throw Error("Set --push-to before setting --remote-cli.");
  const port = options.port ?? saved?.port;
  if (port && !target) throw Error("Set --push-to before setting --port.");
  if (port && !/^\d{1,5}$/.test(port)) throw Error("Set --port to an integer between 1 and 65535.");
  const config = { id: options.id ?? defaultId };
  if (target) config.pushTo = { ssh: target, ...(cli ? { cli } : {}), ...(port ? { port: Number(port) } : {}) };
  for (const [flag, key] of [["task-names", "taskNames"], ["tool-stats", "toolStats"]]) {
    if (options[flag] !== undefined) {
      if (!target || !["on", "off"].includes(options[flag]))
        throw Error(`Use --${flag} on or off with an SSH destination.`);
      config.pushTo[key] = options[flag] === "on";
    } else if (saved?.[key] !== undefined && config.id === current.id &&
        config.pushTo.port === saved.port && config.pushTo.cli === saved.cli) {
      config.pushTo[key] = saved[key];
    }
  }
  config.receiveFrom = options["receive-from"] === undefined ? current?.receiveFrom ?? [] :
    options["receive-from"].split(",").map((id) => id.trim()).filter(Boolean);
  writePeerConfig(config);
  status(config);
  if (target) console.log("\nSet up the receiving account, then run abacat peers push to verify.");
}

async function main(args) {
  const help = helpPath(args, ["--id", "--push-to", "--port", "--remote-cli", "--receive-from", "--task-names", "--tool-stats"]);
  if (help) {
    const [command, ...extra] = help;
    if (command === undefined) console.log(usage);
    else if (!Object.hasOwn(commandHelp, command)) {
      throw Error(`Unknown peers command ${JSON.stringify(command)}.`);
    } else if (extra.length) {
      console.error(`Unexpected arguments for abacat peers ${command}.\n` +
        commandHelp[command].split("\n")[0]);
      process.exitCode = 1;
    } else console.log(commandHelp[command]);
    return;
  }
  const [command] = args;
  const { readPeerConfig, pushPeerReport } = require("./ledger-peer.js");
  if (command === "setup") return setup(args.slice(1), readPeerConfig());
  if (command === "push" && args.length === 1) {
    const { dbPath, openLedger } = require("./ledger-store.js");
    const config = readPeerConfig();
    if (!config?.pushTo) throw Error("Set an SSH destination with abacat peers setup.");
    if (!fs.existsSync(dbPath())) throw Error("Collect local usage with abacat ledger sync first.");
    const db = openLedger(true);
    try {
      const result = pushPeerReport(db, config);
      if (result.error) throw Error(result.error);
      if (result.namesConfirmed === false)
        throw Error("Usage received, but task names were not confirmed. Check the receiver version and snapshot size.");
      if (result.toolsConfirmed === false)
        throw Error("Usage received, but tool stats were not confirmed. Check the receiver version and snapshot size.");
      console.log(`${result.receiver} ${result.updated ? "saved" : "already has"} the snapshot` +
        ` through ${displayTime(result.lastSync)} via ${result.target}.`);
      if (result.namesConfirmed) console.log(config.pushTo.taskNames ? "Task names synced." : "Task names cleared.");
      if (result.toolsConfirmed) console.log(config.pushTo.toolStats ? "Tool stats synced." : "Tool stats cleared.");
    } finally {
      db.close();
    }
    return;
  }
  if (!args.length || (command === "--json" && args.length === 1)) return status(readPeerConfig(), !!command);
  throw Error("Unknown peers command or option.");
}

require("./cli-io.js").handleCliOutput();
main(process.argv.slice(2)).catch((error) => {
  console.error(`${error.message}\n${usage.split("\n")[0]}\nRun abacat peers --help for options.`);
  process.exitCode = 1;
});
