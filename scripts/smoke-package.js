"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { project, withFixture } = require("../test/perf/fixture.js");

async function main() {
  const npm = process.env.npm_execpath;
  if (!npm) throw Error("Run this package check with npm run test:package.");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-pack-"));
  try {
    const home = path.join(dir, "home");
    const installed = path.join(dir, "app");
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      PATHEXT: process.env.PATHEXT,
      HOME: home,
      USERPROFILE: home,
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_CONFIG_HOME: path.join(dir, "config"),
      XDG_STATE_HOME: path.join(dir, "state"),
      AIUSAGE_LEDGER_DB: path.join(dir, "ledger.sqlite3"),
      AIUSAGE_UI_DATA_DIR: path.join(dir, "dashboard"),
      npm_config_userconfig: path.join(dir, "npmrc"),
      npm_config_cache: path.join(dir, "npm-cache"),
      TZ: "UTC",
    };
    const run = (command, args, cwd, runtimeEnv = env) => execFileSync(command, args, {
      cwd, env: runtimeEnv, encoding: "utf8", timeout: 30_000,
    }).trim();
    const [pack] = JSON.parse(run(process.execPath, [
      npm, "pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", dir,
    ], project));
    assert.equal(pack.name, "abacat");
    const packagedFiles = new Set(pack.files.map(({ path: file }) => file));
    for (const file of ["LICENSE", "README.md", "bin/abacat.js",
      "lib/local-service.js", "lib/autostart.js", "lib/sqlite-rows.js",
      "lib/connection-cli.js", "lib/linked-client.js", "lib/linked-jobs.js",
      "dashboard/connection-assistant.js", "dashboard/enrollment.js",
      "bin/abacat.cmd", "dashboard/public/index.html",
      "dashboard/widgets/api.js", "dashboard/widgets/trends.js",
      "dashboard/widgets/iphone/iphone-widget.txt", "dashboard/widgets/iphone/widget-setup.mjs"]) {
      assert.ok(packagedFiles.has(file), `Package is missing ${file}`);
    }
    for (const file of packagedFiles) {
      assert.doesNotMatch(file, /(?:^|\/)aiusage\.(?:js|cmd)$/);
      assert.doesNotMatch(file, /(?:^|\/)(?:push-secret\.key|auth\.sqlite3.*|web-push\.js|push-store\.js|notifications\.m?js)$/);
      assert.doesNotMatch(file, /^(?:AGENTS\.md$|\.workflow\/|plans\/|config\/|docs\/)/);
    }

    fs.mkdirSync(installed);
    run(process.execPath, [
      npm, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
      "--no-package-lock", "--omit=dev", path.join(dir, pack.filename),
    ], installed);

    const commands = path.join(installed, "node_modules", ".bin");
    const windows = process.platform === "win32";
    const wrapper = path.join(commands, windows ? "abacat.cmd" : "abacat");
    assert.ok(fs.existsSync(wrapper), "npm did not install abacat");
    assert.ok(!fs.existsSync(path.join(commands, windows ? "aiusage.cmd" : "aiusage")));
    const cli = (...args) => windows
      ? run(env.ComSpec || "cmd.exe", ["/d", "/c", "abacat.cmd", ...args], installed,
        { ...env, PATH: [commands, env.PATH].join(path.delimiter) })
      : run(wrapper, args, installed);
    assert.equal(cli("--version"), `abacat ${pack.version}`);
    assert.match(cli("--help"), /^Usage: abacat\b/);
    assert.match(cli("enroll", "-h"), /^Usage: abacat enroll\b/);
    assert.match(cli("connect", "-h"), /^Usage: abacat connect\b/);
    assert.match(cli("ui", "--help"), /^Usage: abacat ui\b/);
    assert.match(cli("ui", "init", "--help"), /^Usage: abacat ui init\b/);
    if (windows) {
      const standalone = run(env.ComSpec || "cmd.exe", ["/d", "/c", "abacat.cmd", "--version"],
        path.join(installed, "node_modules", pack.name, "bin"));
      assert.equal(standalone, `abacat ${pack.version}`);
    }

    const session = path.join(home, ".claude", "projects", "fixture", "sample.jsonl");
    fs.mkdirSync(path.dirname(session), { recursive: true });
    fs.writeFileSync(session, JSON.stringify({
      type: "assistant", uuid: "sample", timestamp: "2024-02-29T10:00:00Z",
      sessionId: "synthetic", message: { id: "msg_fixture", model: "fixture-model",
        role: "assistant", usage: { input_tokens: 4, output_tokens: 2 } },
    }) + "\n");
    const report = JSON.parse(cli("claude", "--since", "all", "--json"));
    assert.equal(report.granularity, "daily");
    assert.deepEqual(report.failed, []);
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].totalTokens, 6);

    const pkg = path.join(installed, "node_modules", pack.name);
    await withFixture(pkg, {}, async ({ base, cookie }) => {
      const page = await fetch(base + "/", { headers: { Cookie: cookie } });
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
      const html = await page.text();
      assert.match(html, /data-initial-session="active"/);
      const prefix = html.match(/data-asset-prefix="(\/assets\/[a-f0-9]{16})"/)?.[1];
      assert.ok(prefix, "Packed dashboard HTML does not reference its versioned assets");
      const manifest = await fetch(base + "/manifest.webmanifest");
      assert.equal(manifest.status, 200);
      const { start_url, icons } = await manifest.json();
      assert.equal(start_url, "/");
      for (const icon of icons) {
        const resource = await fetch(new URL(icon.src, manifest.url));
        assert.equal(resource.status, 200, icon.src);
        assert.match(resource.headers.get("content-type"), /image\/png/);
      }
      const worker = await fetch(base + "/sw.js");
      assert.equal(worker.status, 200);
      assert.ok((await worker.text()).includes(prefix + "/offline.html"));
      const widget = await fetch(base + prefix + "/iphone-widget.txt");
      assert.match(widget.headers.get("content-type"), /^text\/plain/);
      assert.ok((await widget.text()).includes("__AIUSAGE_ORIGIN__"));
      for (const root of ["", prefix]) {
        assert.equal((await fetch(base + root + "/notifications.mjs", { headers: { Cookie: cookie } })).status, 404);
      }
      for (const asset of [
        "app.js", "prices-entry.js", "price-dialogs.mjs", "management.js", "api-guide.js", "usage.css", "prices.css",
        "mobile.js", "mobile.css", "mobile-chart.mjs", "mobile-view.mjs", "mobile-usage.mjs",
        "mobile-link.mjs", "mobile-link.css", "widget-setup.mjs",
        "usage-days.mjs", "usage-math.mjs", "offline.js", "offline.css",
      ]) {
        const resource = await fetch(new URL(prefix + "/" + asset, base));
        assert.equal(resource.status, 200, asset);
        const type = asset.endsWith(".css") ? /text\/css/ : /javascript/;
        assert.match(resource.headers.get("content-type"), type);
        assert.ok((await resource.text()).length > 0, asset);
      }
    });
    console.log("Packed Abacat installed offline and passed CLI and dashboard smoke checks.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
