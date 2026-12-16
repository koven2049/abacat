"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { statSignature } = require("../providers/provider.js");

function moduleFingerprint(db, name, modules) {
  const key = "fingerprint:" + name;
  const files = modules.map((moduleName) => require.resolve(moduleName));
  const signature = files.map((file) => statSignature(fs.statSync(file, { bigint: true }))).join("|");
  const previous = db.prepare("SELECT value FROM settings WHERE key=?").get(key)?.value;
  if (previous?.startsWith(signature + "\n")) return previous.slice(signature.length + 1);
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
  }
  const version = hash.digest("hex");
  db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)").run(key, signature + "\n" + version);
  return version;
}

module.exports = { moduleFingerprint };
