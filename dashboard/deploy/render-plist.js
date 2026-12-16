"use strict";

const fs = require("node:fs");
const path = require("node:path");

function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const [root, home, label, username, launchPath, keepalive, kind, ...args] = process.argv.slice(2);
if (!args.length || !["true", "false"].includes(keepalive) || !["dashboard", "tunnel", "rotation"].includes(kind)) {
  console.error("Usage: node render-plist.js ROOT HOME LABEL USER PATH KEEPALIVE KIND ARG...");
  process.exitCode = 2;
} else {
  const fields = {
    ROOT: xml(root), HOME: xml(home), LABEL: xml(label), PATH: xml(launchPath),
    USER: username ? `  <key>UserName</key>\n  <string>${xml(username)}</string>\n` : "",
    ARGS: args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n"),
    KEEPALIVE: keepalive, KIND: kind,
    START_INTERVAL: kind === "rotation" ? "  <key>StartInterval</key>\n  <integer>900</integer>\n" : "",
  };
  const template = fs.readFileSync(path.join(__dirname, "job.plist.template"), "utf8");
  process.stdout.write(template.replace(/{{([A-Z_]+)}}/g, (_, field) => fields[field]));
}
