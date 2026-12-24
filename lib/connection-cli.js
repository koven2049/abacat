"use strict";

const { terminalText } = require("./cli-io.js");

const actions = {
  status: "Show this computer's connection and sync status.",
  sync: "Collect and send a fresh usage summary now.",
  pause: "Pause automatic uploads. Manual sync remains available.",
  resume: "Schedule automatic sync every 15 minutes for this account.",
  disconnect: "Stop syncing and remove local connection credentials.",
};

function usage(command, action) {
  if (command === "enroll") return "Usage: abacat enroll HTTPS_ORIGIN [--today] [--manual] [--stdin] [--secondary]";
  return "Usage: abacat connect " + (action || "[status|sync|pause|resume|disconnect]") + " [--secondary]";
}

function help(command, action) {
  console.log(usage(command, action) + "\n");
  if (command === "enroll") {
    console.log("Link this computer using a one-time code from a trusted dashboard.\n" +
      "Share all available usage summaries and sync every 15 minutes by default.\n\n" +
      "  --secondary  Add a separate upload-only dashboard.\n" +
      "  --today   Share usage from the start of today, in local time.\n" +
      "  --manual  Sync once without scheduling future uploads.\n" +
      "  --stdin   Read the code from standard input instead of the hidden prompt.\n\n" +
      "Example: abacat enroll https://usage.example.com --today");
  } else if (action) {
    console.log(actions[action] + "\nUse --secondary to select the upload-only dashboard.\n\nExample: abacat connect " + action);
  } else {
    console.log("Open Connection Assistant in the default browser on this computer.\n" +
      "Use a one-time code from the dashboard to link this account.\n");
    for (const [key, text] of Object.entries(actions)) console.log("  " + key.padEnd(13) + text);
    console.log("\nStatus lists both links. Other actions default to the primary dashboard.");
    console.log("\nExample: abacat connect sync --secondary");
  }
}

function invalid(command) {
  console.error(usage(command) + "\nRun abacat " + command + " --help.");
  process.exitCode = 2;
}

function retryCommand(secondary) {
  return "abacat connect sync" + (secondary ? " --secondary" : "");
}

function summary(state, secondary = false) {
  if (state.warning) {
    const message = require("./linked-client.js").connectionMessage(state.warning);
    if (message) console.error(message);
  }
  if (!state.linked) return console.log((secondary ? "Secondary" : "Primary") + " dashboard not connected.");
  console.log("Connected" + (state.name ? " · " + terminalText(state.name) : ""));
  if (state.pending) console.log("Upload pending. Retry with " + retryCommand(secondary) + ".");
  else if (state.lastSync) console.log("Last sync: " + terminalText(String(state.lastSync)));
  const labels = { ok: "Usage found", empty: "No usage yet", blocked: "Unable to read" };
  for (const { id, status } of state.agents || []) {
    if (Object.hasOwn(labels, status)) console.log("  " + terminalText(id) + " · " + labels[status]);
  }
  console.log(state.autoSync ? "Automatic sync enabled · Every 15 minutes" : "Automatic sync off");
  if (state.schedulerIssue) console.error("Check the schedule in Connection Assistant.");
}

async function enroll(args) {
  const flags = args.filter((arg) => arg.startsWith("-"));
  const values = args.filter((arg) => !arg.startsWith("-"));
  const url = URL.parse(values[0]);
  if (flags.some((flag) => !["--stdin", "--today", "--manual", "--secondary"].includes(flag)) ||
      new Set(flags).size !== flags.length || values.length !== 1 ||
      url?.protocol !== "https:" || url.origin !== values[0].replace(/\/$/, "")) return invalid("enroll");
  const history = flags.includes("--today") ? "today" : "all";
  const autoSync = !flags.includes("--manual");
  const secondary = flags.includes("--secondary");
  console.error((secondary ? "Secondary dashboard: " : "Dashboard: ") + url.origin);
  console.error("Share device name, agent status and usage summaries " +
    (history === "all" ? "for all dates." : "from today."));
  console.error(autoSync ? "Sync now and every 15 minutes." : "Sync once. Automatic sync off.");
  const { readHiddenLine, readPipedLine } = require("../dashboard/terminal.js");
  let code;
  try {
    code = flags.includes("--stdin") ? await readPipedLine("--stdin", 43) :
      await readHiddenLine("To authorize, enter the one-time code: ", 43);
  } catch {
    console.error("Use the terminal prompt or pass the code through --stdin.");
    process.exitCode = 1;
    return;
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) {
    console.error("Enter a valid one-time code from the dashboard.");
    process.exitCode = 1;
    return;
  }
  const client = require("./linked-client.js");
  const result = await client.connect({ origin: url.origin, code, history, autoSync, secondary,
    onProgress: (stage) => {
      if (stage === "collecting") console.error("Collecting usage. Large histories can take several minutes.");
    } });
  summary(result, secondary);
}

async function main([command, ...args]) {
  const action = command === "connect" && Object.hasOwn(actions, args[0]) ? args[0] : "";
  if (args.some((arg) => ["help", "--help", "-h"].includes(arg))) return help(command, action);
  if (command === "enroll") return enroll(args);
  const secondary = Boolean(action && args[1] === "--secondary");
  if (command !== "connect" || args.length !== Number(Boolean(action)) + Number(secondary)) return invalid("connect");
  if (!action) {
    const assistant = await require("../dashboard/connection-assistant.js").startAssistant();
    console.log("Connection Assistant opened. Close it when you finish.");
    return assistant.closed;
  }
  const client = require("./linked-client.js");
  if (action === "disconnect") {
    const state = await client.disable(secondary);
    if (state.warning) console.error(client.connectionMessage(state.warning));
    return console.log((secondary ? "Secondary" : "Primary") +
      " dashboard disconnected. Previously uploaded summaries remain on the dashboard.");
  }
  const state = action === "status" ? await client.status(secondary) :
    action === "sync" ? await client.syncNow(secondary) : await client.setAutoSync(action === "resume", secondary);
  if (state.origin) console.log((secondary ? "Secondary: " : "Primary: ") + terminalText(state.origin));
  summary(state, secondary);
  if (action === "status" && !secondary) {
    const other = await client.status(true);
    if (other.linked || other.warning) {
      console.log("Secondary: " + terminalText(other.origin || ""));
      summary(other, true);
    }
  }
}

main(process.argv.slice(2)).catch((error) => {
  const errors = {
    ASSISTANT_BROWSER_UNAVAILABLE: "Unable to open a browser. Use abacat enroll --help.",
    DEVICE_LINKED_UPLOAD_PENDING: "Connected. Upload pending. Retry with " +
      retryCommand(process.argv.slice(2).includes("--secondary")) + ".",
    DEVICE_SYNC_BUSY: "A sync is in progress. Try again shortly.",
    DEVICE_NOT_LINKED: "Connect this computer first with abacat connect.",
  };
  const { connectionMessage } = require("./linked-client.js");
  const code = error.reason || error.code;
  console.error(Object.hasOwn(errors, code) ? errors[code] : connectionMessage(code) ||
    "Could not complete the request. Check the connection in Connection Assistant.");
  process.exitCode = 1;
});
