"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { handleCliOutput } = require("../lib/cli-io.js");

// Operator commands are only available when this script is executed directly.
const publicMode = require.main !== module || process.argv[2] === "--public";
const operatorCommand = "node dashboard/cli.js";
const command = publicMode ? "abacat ui" : operatorCommand;
const synopsis = `Usage: ${command} [COMMAND] [OPTIONS]`;
const transportCommands = `
  receive        Start the signed snapshot upload receiver.
  keygen         Generate a signing keypair for uploads.
  allow-upload   Authorize a ledger to upload using its public key.
  revoke-upload  Revoke a ledger's upload authorization.`;
const usage = `${synopsis}

With no command, start the optional web dashboard on 127.0.0.1:8400.
Run ${command} COMMAND --help for command options and examples.

Commands:
  serve          Start the web dashboard (default).
  init           Set the administrator password only if missing.
  changepw       Set the administrator password and sign out existing sessions.
  token          Issue, list or revoke read-only API tokens.
  enroll         Link this device to a dashboard over HTTPS.
  push           Sign and upload the current local snapshot.${publicMode ? "" : transportCommands}

Options:
  -h, --help     Show this help.

Examples:
  ${command}
  ${command} serve --help`;

const dataDirOption = `  --data-dir DIR  State directory (default: AIUSAGE_UI_DATA_DIR or
                  ~/.ai/aiusage/ui).`;
const originOption = `  --origin HTTPS_ORIGIN  Public HTTPS origin for a reverse proxy, with no path.
                         Default: local HTTP.`;
const proxyOption = `  --trusted-proxy        Trust CF-Connecting-IP only behind Cloudflare.
                         Require the proxy to replace the header and block
                         direct origin access. Leave off for other proxies.`;
const passphraseStdinOption = `  --passphrase-stdin  Read one passphrase line from standard input.
                      Default: prompt in a terminal.`;

const commandHelp = {
  serve: `Usage: ${command} serve [--port PORT] [--origin HTTPS_ORIGIN]
       [--data-dir DIR] [--trusted-proxy] [--enable-external-api]
       [--allow-anonymous] [--auto-refresh-seconds N]
       [--stale-after-seconds N]

Start the web dashboard on 127.0.0.1. It reads the local usage ledger and
received snapshots. Press Ctrl+C to stop.
To set the initial password, run ${command} init.

Options:
  --port PORT            Loopback port (default: 8400).
${originOption}
${dataDirOption}
${proxyOption}
  --enable-external-api  Enable scoped bearer-token reads (default: off).
  --allow-anonymous      Allow read-only guests to view usage, sessions,
                         task summaries, prices, and rankings with original
                         tool, MCP server, and skill names (default: off).
  --auto-refresh-seconds N  Browser refresh interval (0/off or 5–86400).
  --stale-after-seconds N   Mark devices stale after N seconds (default: 7200).
  -h, --help             Show this help.

Example:
  ${command} serve --port 8500`,
  receive: `Usage: ${operatorCommand} receive [--port PORT] [--origin HTTPS_ORIGIN]
       [--data-dir DIR] [--trusted-proxy]

Start the signed snapshot upload receiver on 127.0.0.1. Authorize senders
with ${operatorCommand} allow-upload. Use the dashboard's state
directory to make uploads visible there. Press Ctrl+C to stop.

Options:
  --port PORT            Loopback port (default: 8401).
${originOption}
${dataDirOption}
${proxyOption}
  -h, --help             Show this help.

Example:
  ${operatorCommand} receive --origin https://upload.example.com`,
  init: `Usage: ${command} init [--stdin] [--data-dir DIR]

Set the administrator password in the dashboard's state directory.
If already set, skip input and keep existing sessions and subscriptions.
To change the password, run ${command} changepw.

Options:
  --stdin         Read one password line from standard input.
                  Default: prompt twice in a terminal with input hidden.
${dataDirOption}
  -h, --help      Show this help.

Example:
  ${command} init`,
  changepw: `Usage: ${command} changepw [--stdin] [--data-dir DIR]

Set the dashboard administrator password and sign out existing sessions.
Use the same state directory as the dashboard.

Options:
  --stdin         Read one password line from standard input.
                  Default: prompt in a terminal.
${dataDirOption}
  -h, --help      Show this help.

Example:
  ${command} changepw`,
  token: `Usage: ${command} token COMMAND [OPTIONS]

Issue, list or revoke scoped read-only tokens for the dashboard.
Tokens are returned in full only at issuance.

Commands:
  issue --name NAME --scope SCOPE... [--expires-days DAYS]
  list
  revoke ID

Scopes: usage:read, prices:read, sources:read
Default expiry: 90 days. Repeat --scope to grant several read permissions.
${dataDirOption}
  -h, --help      Show this help.

Example:
  ${command} token issue --name local-agent --scope usage:read`,
  enroll: `Usage: ${command} enroll HTTPS_ORIGIN [--data-dir DIR]

Link this ledger to the dashboard. Copy the origin and one-time code from
the dashboard, then paste the code at the hidden prompt. The sender keeps
the encrypted signing key in its local state directory.

Options:
${dataDirOption}
  -h, --help      Show this help.

Example:
  ${command} enroll https://usage.example.com`,
  keygen: `Usage: ${operatorCommand} keygen KEY_FILE [--passphrase-stdin]

Generate an encrypted Ed25519 private key at KEY_FILE and a public key at
KEY_FILE.pub. Use the .aiusage-signing.pem suffix for KEY_FILE.

Options:
${passphraseStdinOption}
  -h, --help          Show this help.

Example:
  ${operatorCommand} keygen device.aiusage-signing.pem`,
  "allow-upload": `Usage: ${operatorCommand} allow-upload LEDGER_ID PUBLIC_KEY_FILE
       [--data-dir DIR]

Authorize or update a sender using its ledger UUID and Ed25519 public key file.
Find the UUID with abacat ledger status on the sender. Use the receiver's
state directory.

Options:
${dataDirOption}
  -h, --help      Show this help.

Example:
  ${operatorCommand} allow-upload 01234567-89ab-cdef-0123-456789abcdef \\
    device.aiusage-signing.pem.pub`,
  "revoke-upload": `Usage: ${operatorCommand} revoke-upload LEDGER_ID [--data-dir DIR]

Remove upload authorization for a ledger UUID. Use the receiver's state
directory. Previously received snapshots remain available.

Options:
${dataDirOption}
  -h, --help      Show this help.

Example:
  ${operatorCommand} revoke-upload 01234567-89ab-cdef-0123-456789abcdef`,
  push: `Usage: ${command} push HTTPS_ORIGIN [KEY_FILE] [--passphrase-stdin]
       [--data-dir DIR]

Sign and upload the current local usage snapshot. Collect usage with abacat
ledger sync. By default use the signing key created by enroll for that
origin. Use a receiver origin without a path. Loopback HTTP is accepted.

Options:
${passphraseStdinOption}
${dataDirOption}
  -h, --help          Show this help.

Example:
  ${command} push https://usage.example.com`,
};

const publicOptions = {
  serve: ["port", "origin", "data-dir", "trusted-proxy", "enable-external-api",
    "allow-anonymous", "auto-refresh-seconds", "stale-after-seconds"],
  init: ["stdin", "data-dir"],
  changepw: ["stdin", "data-dir"],
  token: ["name", "scope", "expires-days", "data-dir"],
  enroll: ["data-dir"],
  push: ["passphrase-stdin", "data-dir"],
};
const operatorOptions = {
  receive: ["port", "origin", "data-dir", "trusted-proxy"],
  keygen: ["passphrase-stdin"],
  "allow-upload": ["data-dir"],
  "revoke-upload": ["data-dir"],
};
const maxParameters = { keygen: 1, "allow-upload": 2, "revoke-upload": 1, push: 2, enroll: 1, token: 2 };

async function signingPassphrase({ stdin, confirm }) {
  const maxBytes = 1024;
  const { readHiddenLine, readPipedLine } = require("./terminal.js");
  if (!stdin && !process.stdin.isTTY) throw Error("A terminal or --passphrase-stdin is required.");
  const secret = stdin ? await readPipedLine("--passphrase-stdin", maxBytes)
    : await readHiddenLine("Signing key passphrase: ", maxBytes);
  if (!stdin && confirm && secret !== await readHiddenLine("Confirm passphrase: ", maxBytes)) {
    throw Error("Signing passphrases do not match.");
  }
  if (!secret || Buffer.byteLength(secret) > maxBytes || /[\r\n\0]/.test(secret)) {
    throw Error(`Signing passphrase must contain 1 to ${maxBytes} bytes on one line.`);
  }
  return secret;
}

function checkOrigin(value) {
  return require("./auth.js").publicOrigin(value)?.origin;
}

function readRevision() {
  try {
    const rev = fs.readFileSync(path.join(__dirname, "..", "REVISION"), "utf8").trim();
    return /^[a-f0-9]{40}$/.test(rev) ? rev : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function boundedInteger(raw, option, min, max, allowZero = false) {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || (!(allowZero && value === 0) && (value < min || value > max))) {
    throw Error(`Invalid --${option}. Expected ${allowZero ? "0 or " : ""}${min} to ${max}.`);
  }
  return value;
}

function tokenAction(dataDir, [action, id], values) {
  const supplied = Object.hasOwn(values, "name") || Object.hasOwn(values, "scope") || Object.hasOwn(values, "expires-days");
  if (!["issue", "list", "revoke"].includes(action) || (action === "revoke") !== Boolean(id) ||
      (action === "issue" ? !values.name || !values.scope : supplied)) {
    throw Error(commandHelp.token.split("\n")[0]);
  }
  const { openTokens } = require("./tokens.js");
  const store = openTokens(dataDir);
  try {
    if (action === "issue") {
      const expiresDays = boundedInteger(values["expires-days"] ?? "90", "expires-days", 1, 365);
      console.log(JSON.stringify(store.issue({ name: values.name, scopes: values.scope, expiresDays })));
    } else if (action === "list") {
      console.log(JSON.stringify({ tokens: store.list() }));
    } else {
      store.revoke(id);
      console.log(JSON.stringify({ ok: true }));
    }
  } finally {
    store.close();
  }
}

async function run(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    port: { type: "string" }, origin: { type: "string" }, "data-dir": { type: "string" },
    "trusted-proxy": { type: "boolean" }, "enable-external-api": { type: "boolean" },
    "allow-anonymous": { type: "boolean" },
    "auto-refresh-seconds": { type: "string" }, "stale-after-seconds": { type: "string" },
    name: { type: "string" }, scope: { type: "string", multiple: true }, "expires-days": { type: "string" },
    stdin: { type: "boolean" }, "passphrase-stdin": { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  const [action = "serve", ...parameters] = positionals;
  if (!Object.hasOwn(commandHelp, action)) {
    throw Error(`Unknown command.\n${synopsis}`);
  }
  if (publicMode && !Object.hasOwn(publicOptions, action)) {
    throw Error(`Run ${operatorCommand} ${action} --help for signed upload operations.\n${synopsis}`);
  }
  if (parameters.length > (maxParameters[action] ?? 0)) {
    throw Error(`Unexpected arguments for ${action}.\n${commandHelp[action].split("\n")[0]}`);
  }
  if (values.help) {
    console.log(positionals.length ? commandHelp[action] : usage);
    return;
  }
  const allowed = publicOptions[action] ?? operatorOptions[action];
  const invalidOption = Object.keys(values).find((option) => !allowed.includes(option));
  if (invalidOption) {
    throw Error(`Unexpected option --${invalidOption} for ${action}.\n${commandHelp[action].split("\n")[0]}`);
  }
  const passphraseStdin = values["passphrase-stdin"];
  if (passphraseStdin && !["keygen", "push"].includes(action)) {
    throw Error("--passphrase-stdin is available for keygen and push only.");
  }
  const dataDir = path.resolve(values["data-dir"] || process.env.AIUSAGE_UI_DATA_DIR ||
    path.join(os.homedir(), ".ai", "aiusage", "ui"));
  if (action === "token") {
    tokenAction(dataDir, parameters, values);
    return;
  }
  if (action === "init") {
    const created = await require("./auth.js").initializePassword(dataDir, { stdin: values.stdin });
    console.log(created ? "Dashboard password initialized." : "Dashboard password already set.");
    return;
  }
  if (action === "changepw") {
    await require("./auth.js").changePassword(dataDir, { stdin: values.stdin });
    process.stdout.write("Dashboard password updated. Sessions have been signed out.\n");
    return;
  }
  if (action === "serve" || action === "receive") {
    const port = boundedInteger(values.port ?? (action === "serve" ? "8400" : "8401"), "port", 0, 65535);
    const origin = checkOrigin(values.origin);
    const trustedProxy = values["trusted-proxy"];
    const autoRefreshSeconds = boundedInteger(values["auto-refresh-seconds"] ?? "0", "auto-refresh-seconds", 5, 86_400, true);
    const staleAfterSeconds = values["stale-after-seconds"] === undefined ? undefined
      : boundedInteger(values["stale-after-seconds"], "stale-after-seconds", 60, 604_800);
    const server = action === "serve"
      ? require("./server.js").createServer({
        dataDir, origin, revision: readRevision(), trustedProxy,
        enableExternalApi: values["enable-external-api"],
        allowAnonymous: values["allow-anonymous"],
        autoRefreshSeconds, staleAfterSeconds,
      })
      : require("./transfer.js").createReceiver({ dataDir, origin, trustedProxy });
    server.once("error", (error) => {
      console.error(`${command}: ${error.message}`);
      process.exitCode = 1;
    });
    server.listen(port, "127.0.0.1", () => {
      const bound = "http://127.0.0.1:" + server.address().port;
      const address = origin || bound;
      process.stdout.write((action === "serve" ? "Dashboard: " : "Receiver: ") + address + "\n");
      process.stdout.write("Listening: " + bound + "\n");
    });
    return;
  }
  if (action === "enroll" && parameters.length === 1) {
    const origin = checkOrigin(parameters[0]);
    const { enrollDevice, enrollmentKey } = require("./enrollment.js");
    const { readHiddenLine } = require("./terminal.js");
    const file = enrollmentKey(dataDir, origin);
    const code = await readHiddenLine("One-time enrollment code: ", 43);
    const passphrase = await signingPassphrase({ confirm: !fs.lstatSync(file, { throwIfNoEntry: false }) });
    const result = await enrollDevice({ origin, file, code, passphrase });
    console.log(result.warning ? "Device linked and snapshot sent. Set its name in the dashboard."
      : "Device linked and snapshot sent.");
    return;
  }
  const { changeUploader, keypair, pushSnapshot } = require("./transfer.js");
  if (action === "keygen" && parameters.length === 1) {
    const passphrase = await signingPassphrase({ stdin: passphraseStdin, confirm: true });
    console.log("Public key: " + keypair(parameters[0], passphrase));
  } else if (action === "allow-upload" && parameters.length === 2) {
    changeUploader(dataDir, ...parameters);
    console.log("Upload source authorized.");
  } else if (action === "revoke-upload" && parameters.length === 1) {
    changeUploader(dataDir, parameters[0]);
    console.log("Upload source revoked.");
  } else if (action === "push" && parameters.length >= 1) {
    const [origin, providedFile] = parameters;
    const file = providedFile ?? require("./enrollment.js").enrollmentKey(dataDir, origin);
    const passphrase = await signingPassphrase({ stdin: passphraseStdin, confirm: false });
    console.log(JSON.stringify(await pushSnapshot(origin, file, passphrase)));
  } else {
    throw Error(`Unknown command or arguments. See ${command} --help.`);
  }
}

function main(args) {
  return run(args).catch((error) => {
    const usageHint = String(error.code).startsWith("ERR_PARSE_ARGS_") ? `\n${synopsis}` : "";
    console.error(`${command}: ${error.message}${usageHint}`);
    process.exitCode = 1;
  });
}

if (require.main === module) {
  handleCliOutput();
  main(process.argv.slice(publicMode ? 3 : 2));
}

module.exports = { main };
