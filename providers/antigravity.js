"use strict";

const { fileProvider } = require("./provider.js");

module.exports = fileProvider({
  id: "antigravity",
  label: "Antigravity",
  paths: ["~/.gemini/antigravity/conversations", "~/.gemini/antigravity-cli/conversations"],
  versions: ["Antigravity desktop and CLI conversation SQLite"],
  billing: ["Exact model USD estimate when available"],
  gaps: ["Generation metadata must contain usage counters", "Model aliases require underlying model evidence"],
  discover: (context) => require("../lib/antigravity-usage.js").discover(context),
  signature: ({ file }) => require("./provider.js").sqliteSignature(file),
  parse: ({ file, origin }, context) => require("../lib/antigravity-usage.js").readDatabase(file, origin, context.issue),
});
