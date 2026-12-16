"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const workflows = path.join(root, ".github", "workflows");
if (fs.existsSync(path.join(root, ".workflow", "public-files.txt")) && fs.existsSync(workflows) &&
    fs.readdirSync(workflows).some(name => /\.ya?ml$/i.test(name))) {
  console.error("GitHub Actions workflows are disabled. Run checks and releases locally.");
  process.exit(1);
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(file);
    else if (entry.isFile()) yield file;
  }
}

function check(bin, args, input) {
  const result = spawnSync(bin, args, { cwd: root, input, encoding: "utf8" });
  if (result.status === 0) return true;
  console.error(result.error?.message ?? result.stderr ?? "Check failed.");
  return false;
}

const sourceDirs = ["bin", "dashboard", "lib", "providers", "scripts", "test"];
const browser = path.join(root, "dashboard", "public") + path.sep;
const sources = [
  ...fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(root, e.name)),
  ...sourceDirs.flatMap((dir) => [...walk(path.join(root, dir))]),
];
let ok = true;
let checked = 0;
for (const file of sources) {
  if (file.endsWith(".sh") && process.platform !== "win32") {
    ok = check("bash", ["-n", file]) && ok;
  } else if (/\.(?:js|mjs|cjs)$/.test(file)) {
    const result = file.startsWith(browser)
      ? check(process.execPath, ["--input-type=module", "--check"], fs.readFileSync(file))
      : check(process.execPath, ["--check", file]);
    if (!result) console.error("Syntax check failed: " + path.relative(root, file));
    ok = result && ok;
  } else continue;
  checked++;
}
const docPairs = [
  ["README.md", "README.zh.md"],
  ["CHANGELOG.md", "docs/CHANGELOG.zh.md"],
  [".github/CONTRIBUTING.md", "docs/CONTRIBUTING.zh.md"],
  [".github/SECURITY.md", "docs/SECURITY.zh.md"],
  ...fs.readdirSync(path.join(root, "docs")).filter((name) => /(?<!\.zh)\.md$/.test(name))
    .map((name) => ["docs/" + name, "docs/" + name.replace(/\.md$/, ".zh.md")]),
];
for (const [en, zh] of docPairs) {
  if (!fs.existsSync(path.join(root, en))) {
    console.error("Missing document: " + en);
    ok = false;
  }
  if (!fs.existsSync(path.join(root, zh))) {
    console.error("Missing companion document: " + zh);
    ok = false;
  }
}
if (ok) console.log("Checked syntax for " + checked + " files and " + docPairs.length + " bilingual document pairs.");
else process.exitCode = 1;
