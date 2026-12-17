"use strict";

const { fork, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { parseArgs } = require("node:util");
const { intervalSeconds, label } = require("./ledger-schedule.js");

const host = "127.0.0.1";
const defaultPort = 8400;
const refreshSeconds = 60;
const startupMs = 15_000;
const stopMs = 12_000;
const firstCollectionMs = 8_000;
const watchMs = 250;
const collectorMs = intervalSeconds * 1_000;
const launchdGraceMs = 2 * 60_000;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const commands = {
  start: [
    "Usage: abacat start [--port PORT] [--origin HTTPS_ORIGIN] [--stdin]",
    "",
    "Start the local dashboard, API and usage collector in the background.",
    "The first run prompts for a dashboard password with input hidden.",
    "Use abacat status to check the service and abacat stop to stop it.",
    "Run abacat autostart enable to opt in to startup at sign-in.",
    "",
    "Options:",
    "  --port PORT            Loopback port (default: " + defaultPort + ", 0 for a free port).",
    "  --origin HTTPS_ORIGIN  Use an existing HTTPS reverse proxy (no path).",
    "                         Default: local HTTP.",
    "  --stdin                Read one new password line from standard input.",
    "  -h, --help             Show this help.",
    "",
    "Example:",
    "  abacat start --port 8500",
    "  abacat start --origin https://usage.example.com",
  ],
  status: [
    "Usage: abacat status [--json]",
    "",
    "Check the current user's background dashboard, API and usage collector.",
    "",
    "Options:",
    "  --json         Report daemon state, URLs, local health and collection.",
    "  -h, --help     Show this help.",
    "",
    "Example:",
    "  abacat status --json",
  ],
  stop: [
    "Usage: abacat stop",
    "",
    "Stop the current user's background dashboard, API and usage collector.",
    "",
    "Options:",
    "  -h, --help     Show this help.",
    "",
    "Example:",
    "  abacat stop",
  ],
};
const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG ||
  Intl.DateTimeFormat().resolvedOptions().locale;
const t = (en, zh) => /^zh(?:[-_.]|$)/i.test(locale) ? zh : en;
// A fresh source checkout has no global command on PATH.
const cli = process.cwd() === path.dirname(__dirname) ? "node bin/abacat.js" : "abacat";

const dataOverrides = [
  "AIUSAGE_ANTIGRAVITY_DIR", "AIUSAGE_DSH_DIR", "AIUSAGE_DSH_PROJCACHE", "AIUSAGE_KIMI_DIR",
  "AIUSAGE_LEDGER_DB", "AIUSAGE_OPENCODE_DB", "AIUSAGE_PI_DIR", "AIUSAGE_PRICING_CACHE", "AIUSAGE_QODER_DIR",
  "AIUSAGE_UI_DATA_DIR", "AIUSAGE_WORKBUDDY_DIR", "AIUSAGE_ZCODE_DB", "CLAUDE_CONFIG_DIR",
  "CODEX_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
];
const hasCustomConfig = () => dataOverrides.some((name) => Boolean(process.env[name]));
const defaultDataDir = () => path.join(os.homedir(), ".ai", "aiusage", "ui");
const dataDir = () => path.resolve(process.env.AIUSAGE_UI_DATA_DIR || defaultDataDir());
const controlDir = () => path.join(os.homedir(), ".abacat-service");
const address = (port) => "http://" + host + ":" + port;
const statePath = (dir) => path.join(dir, "state.json");
const stopPath = (dir, id) => path.join(dir, "stop-" + id);
const ownerPath = (dir) => path.join(dir, "owner.sqlite3");
const runPath = (dir, id) => path.join(dir, "run-" + id + ".sqlite3");
const validPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535;

function privateStat(file, mode, isType) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!isType(stat) || (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o777) !== mode))) {
    throw Error(t("Invalid owner, type or permissions in the Abacat control directory.",
      "Abacat 控制目录中的文件类型、所有者或权限不正确。"));
  }
  return stat;
}

function prepareControlDir(create = false) {
  const dir = controlDir();
  if (create) fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  return privateStat(dir, 0o700, (stat) => stat.isDirectory()) ? dir : null;
}

function privateFile(file) {
  return privateStat(file, 0o600, (stat) => stat.isFile() && stat.nlink === 1);
}

function acquire(file) {
  const { O_CREAT, O_EXCL, O_WRONLY } = fs.constants;
  try {
    fs.closeSync(fs.openSync(file, O_CREAT | O_EXCL | O_WRONLY, 0o600));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  privateFile(file);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    // An OS lock is released on a crash and cannot follow a reused PID.
    db.exec("PRAGMA busy_timeout=100; BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if (error.errcode === 5) return null;
    throw error;
  }
}

function locked(file) {
  if (!privateFile(file)) return false;
  const { DatabaseSync } = require("node:sqlite");
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    // A shared read never competes with another observer.
    db.prepare("PRAGMA user_version").get();
    return false;
  } catch (error) {
    if (error.errcode === 5) return true;
    if (error.errcode === 14 && !fs.existsSync(file)) return false;
    throw error;
  } finally {
    db?.close();
  }
}

function readActive() {
  const dir = prepareControlDir();
  if (!dir || !locked(ownerPath(dir))) return;
  const file = statePath(dir);
  if (!privateFile(file)) return null;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!idPattern.test(state?.id ?? "") || !validPort(state.port)) throw Error();
    state.origin = require("../dashboard/auth.js").publicOrigin(state.origin)?.origin ?? null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw Error(t(`Invalid background service state. Run ${cli} status again shortly.`,
      `后台运行状态无效。请稍后再运行 ${cli} status。`));
  }
  // A newly acquiring daemon cannot make its predecessor's state live again.
  return locked(runPath(dir, state.id)) ? state : null;
}

function removeControlFile(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    // Windows can keep a closed SQLite file busy while a status check reads it.
    if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
  }
}

function publishState(dir, id, contents) {
  const tmp = path.join(dir, "state-" + id + ".tmp");
  try {
    fs.writeFileSync(tmp, contents, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, statePath(dir));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function until(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
}

function checkHealth(port) {
  return new Promise((resolve) => {
    const request = http.get({
      host, port, path: "/health", agent: false, signal: AbortSignal.timeout(2_000),
    }, async (response) => {
      try {
        let body = "";
        for await (const chunk of response.setEncoding("utf8")) {
          body += chunk;
          if (body.length > 1024) {
            resolve(false);
            return;
          }
        }
        resolve(response.statusCode === 200 && JSON.parse(body).ok === true);
      } catch {
        resolve(false);
      }
    });
    request.once("error", () => resolve(false));
  });
}

async function runningSettings({ defaultConfigOnly = false } = {}) {
  const state = readActive();
  if (!state || !(await checkHealth(state.port)) || readActive()?.id !== state.id) return null;
  if (defaultConfigOnly && state.defaultConfig !== true) throw Error(
    t("The running service uses custom data paths. Use the default data paths to enable sign-in startup.",
      "当前服务使用自定义数据路径。请使用默认数据路径启动后，再启用登录时启动。"));
  return { port: state.port, origin: state.origin };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

const scheduledLedger = () => path.join(os.userInfo().homedir, ".ai", "aiusage", "ledger.sqlite3");

function launchdCollectsLedger() {
  if (process.platform !== "darwin") return false;
  const { dbPath } = require("./ledger-store.js");
  if (path.resolve(dbPath()) !== scheduledLedger()) return false;
  const result = spawnSync("/bin/launchctl", ["print", "gui/" + process.getuid() + "/" + label],
    { stdio: "ignore", timeout: 2_000 });
  return result.status === 0;
}

function lastLedgerSync() {
  const { DatabaseSync } = require("node:sqlite");
  const { get } = require("./ledger-store.js");
  let db;
  try {
    db = new DatabaseSync(scheduledLedger(), { readOnly: true });
    const time = Number(get(db, "last_sync"));
    return time > 0 ? new Date(time).toISOString() : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function notifyParent(result) {
  if (process.connected) process.send(result, () => {});
}

async function daemon(requestedPort, origin) {
  process.umask(0o077);
  const dir = prepareControlDir(true);
  const lock = acquire(ownerPath(dir));
  if (!lock) return notifyParent("already-running");

  const id = randomUUID();
  const defaultConfig = !hasCustomConfig();
  let server;
  let watch;
  let schedule;
  let runLock;
  let stopping = false;
  function finish() {
    try {
      runLock?.close();
      fs.rmSync(stopPath(dir, id), { force: true });
      fs.rmSync(statePath(dir), { force: true });
      removeControlFile(runPath(dir, id));
    } finally {
      lock.close();
    }
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    clearInterval(watch);
    clearInterval(schedule);
    server.close(finish);
    server.closeAllConnections();
  }

  try {
    // Stale requests are scoped to their former instances. Remove them only
    // while holding the owner lock so no newly running instance loses a request.
    for (const entry of fs.readdirSync(dir)) {
      if ((entry.startsWith("stop-") && idPattern.test(entry.slice(5))) ||
          (entry.startsWith("state-") && entry.endsWith(".tmp") && idPattern.test(entry.slice(6, -4))) ||
          (entry.startsWith("run-") && entry.endsWith(".sqlite3") && idPattern.test(entry.slice(4, -8)))) {
        removeControlFile(path.join(dir, entry));
      }
    }
    fs.rmSync(statePath(dir), { force: true });
    runLock = acquire(runPath(dir, id));
    if (!runLock) throw Error("Could not lock the background service instance.");
    const { createServer } = require("../dashboard/server.js");
    const { createCollection } = require("../dashboard/collection.js");
    const collection = createCollection();
    server = createServer({ dataDir: dataDir(), origin, autoRefreshSeconds: refreshSeconds, collection });
    const port = await listen(server, requestedPort);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    server.on("error", () => {
      process.exitCode = 1;
      stop();
    });
    let scheduleMode = launchdCollectsLedger() ? "launchd" : "local";
    let lastDaemonSuccess = 0;
    let collecting = false;
    let latest = { status: "idle" };
    let saved = "";
    const update = () => {
      const current = collection.status();
      if (current.kind === "collect") {
        latest = { status: current.status, at: current.finishedAt || current.startedAt };
        if (current.status === "succeeded") lastDaemonSuccess = Date.parse(current.finishedAt);
        if (["succeeded", "failed"].includes(current.status)) collecting = false;
      }
      const serialized = JSON.stringify({ id, port, origin, defaultConfig, scheduleMode, latest });
      if (serialized !== saved) {
        publishState(dir, id, serialized);
        saved = serialized;
      }
    };
    const collect = () => {
      collecting = true;
      try {
        collection.start("collect");
      } catch (error) {
        if (error.statusCode !== 409 && error.statusCode !== 429) throw error;
      }
      update();
    };
    collect();
    watch = setInterval(() => {
      try {
        if (fs.existsSync(stopPath(dir, id))) stop();
        else update();
      } catch {
        process.exitCode = 1;
        stop();
      }
    }, watchMs);
    schedule = setInterval(() => {
      try {
        if (!launchdCollectsLedger()) {
          scheduleMode = "local";
        } else {
          const lastSync = Date.parse(lastLedgerSync());
          const overdue = !lastSync || Date.now() - lastSync > collectorMs + launchdGraceMs;
          // A ledger sync written by this daemon's own fallback collection must be observed
          // before fallback yields; otherwise the fresh sync reads as launchd progress.
          const waitingForLaunchd = scheduleMode === "fallback" && (collecting || lastSync <= lastDaemonSuccess);
          scheduleMode = overdue || waitingForLaunchd ? "fallback" : "launchd";
        }
        if (scheduleMode === "launchd") update();
        else collect();
      } catch {
        process.exitCode = 1;
        stop();
      }
    }, collectorMs);
    notifyParent("started");
  } catch (error) {
    if (server?.listening) stop();
    else {
      server?.close();
      finish();
    }
    notifyParent(error.code === "EADDRINUSE" ? "port-in-use" : "failed");
    process.exitCode = 1;
  }
}

function spawnDaemon(port, origin) {
  const args = ["--daemon", String(port)];
  if (origin) args.push(origin);
  const child = fork(__filename, args, {
    detached: true,
    windowsHide: true,
    execArgv: ["--disable-warning=ExperimentalWarning"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  return new Promise((resolve) => {
    function done(result) {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      resolve(result);
    }
    const timer = setTimeout(() => done("timeout"), startupMs);
    child.once("message", done);
    child.once("error", () => done("failed"));
    child.once("exit", () => done("failed"));
  });
}

function portInUse(port) {
  return Error(t(
    `Port ${port} is already in use at ${host}. Try ${cli} start --port 0.`,
    `${host} 的 ${port} 端口已被占用。请试用 ${cli} start --port 0。`));
}

async function preflightPort(port) {
  if (port === 0) return;
  const probe = net.createServer();
  try {
    await listen(probe, port);
  } catch (error) {
    if (error.code === "EADDRINUSE") throw portInUse(port);
    throw error;
  }
  await new Promise((resolve) => probe.close(resolve));
}

function collectionStatus(state) {
  const mode = ["local", "launchd", "fallback"].includes(state.scheduleMode) ? state.scheduleMode : "local";
  const { status, at } = state.latest ?? {};
  const lastSync = mode === "launchd" ? lastLedgerSync() : null;
  const time = typeof at === "string" && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : null;
  if (lastSync && (!time || lastSync > time)) return { mode, status: "succeeded", at: lastSync };
  return { mode, status: ["running", "succeeded", "failed"].includes(status) ? status : "idle", at: time };
}

function collectionSummary(state) {
  const modes = {
    local: t("every 15 min while the daemon runs", "后台运行期间每 15 分钟执行"),
    launchd: t("every 15 min via the existing launchd schedule", "由现有 launchd 任务每 15 分钟执行"),
    fallback: t("local fallback every 15 min because launchd collection is overdue",
      "launchd 采集已超期，后台进程每 15 分钟执行本地兜底"),
  };
  const { mode, status, at: time } = collectionStatus(state);
  const descriptions = {
    idle: t("Waiting", "等待执行"),
    running: t("Running", "正在采集"),
    succeeded: t("Succeeded", "已完成"),
    failed: t(`Failed. Run ${cli} ledger sync for details.`, `采集失败。请运行 ${cli} ledger sync 查看详情。`),
  };
  return t("Collection: " + modes[mode] + ". Latest: " + descriptions[status],
    "账本采集：" + modes[mode] + "。最近状态：" + descriptions[status]) +
    (time ? " (" + new Date(time).toLocaleString(t("en-US", "zh-CN"),
      { dateStyle: "short", timeStyle: "medium", hourCycle: "h23" }) + ")" : "");
}

function printJsonStatus(state, current, healthy = false) {
  const localUrl = current ? address(current.port) : null;
  console.log(JSON.stringify({ state, healthy, url: current?.origin ?? localUrl, localUrl,
    collection: current ? collectionStatus(current) : null }));
  return healthy || state === "stopped" ? 0 : 1;
}

async function printStatus(state, alreadyRunning = false, json = false) {
  const healthy = await checkHealth(state.port);
  const current = readActive();
  if (current?.id !== state.id) {
    if (json) return printJsonStatus("changed");
    console.log(t(`Daemon changed. Run ${cli} status to check it.`,
      `后台状态已变化。请运行 ${cli} status 查看。`));
    return 1;
  }
  if (json) return printJsonStatus("running", current, healthy);
  const backend = address(state.port);
  const dashboard = state.origin ?? backend;
  console.log(alreadyRunning
    ? t("Daemon: already running in the background.", "后台进程：已在运行。")
    : t("Daemon: running in the background.", "后台进程：运行中。"));
  if (healthy) {
    console.log(t(`Dashboard: ${dashboard} (browser refresh every 60s)`,
      `网页看板：${dashboard}（每 60 秒刷新）`));
    console.log(state.origin ? t(`API: healthy on loopback (${backend}/health).`,
      `后端 API：本机探活正常（${backend}/health）。`) : t("API: healthy (/health).", "后端 API：健康（/health）。"));
  } else {
    const restart = `${cli} start --port ${state.port}${state.origin ? ` --origin "${state.origin}"` : ""}`;
    console.log(t(`Dashboard: expected at ${dashboard}.`, `网页看板：预期地址 ${dashboard}。`));
    console.log(t(`API: not responding on loopback. Run ${cli} stop and then ${restart}.`,
      `后端 API：本机探活无响应。请运行 ${cli} stop，再运行 ${restart}。`));
  }
  console.log(collectionSummary(current));
  console.log(t(
    "The daemon stays running after you close the terminal.",
    "关闭终端后会继续运行。"));
  console.log(t(`Check: ${cli} status`, `查看状态：${cli} status`));
  console.log(t(`Stop: ${cli} stop`, `停止服务：${cli} stop`));
  if (current.defaultConfig && !hasCustomConfig()) console.log(t(
    `Optional startup at sign-in: ${cli} autostart enable`,
    `开启登录自启（可选）：${cli} autostart enable`));
  return healthy ? 0 : 1;
}

function existingStatus(state, port, origin) {
  if (origin !== undefined && state.origin !== origin) throw Error(t(
    `The dashboard is already running. Run ${cli} stop before changing the HTTPS origin.`,
    `看板已在运行。请先运行 ${cli} stop，再更改 HTTPS 来源。`));
  if (port && state.port !== port) console.log(t(
    `Using the daemon's existing port. Run ${cli} stop before changing the port.`,
    `沿用现有后台端口。需要更换端口时，请先运行 ${cli} stop。`));
  return printStatus(state, true);
}

async function start(port, { stdin, login, origin }) {
  if (login && hasCustomConfig()) throw Error(t(
    "Sign-in startup requires the default data paths.",
    "登录时启动必须使用默认数据路径。"));
  let state = readActive();
  if (state === null) state = await until(readActive, startupMs);
  if (state) return existingStatus(state, port, origin);
  const targetPort = port ?? defaultPort;
  try {
    await preflightPort(targetPort);
  } catch (error) {
    state = readActive() ?? await until(readActive, watchMs);
    if (state) return existingStatus(state, port, origin);
    throw error;
  }
  const { initializePassword } = require("../dashboard/auth.js");
  process.umask(0o077);
  await initializePassword(dataDir(), { stdin, nonInteractive: login });
  const result = await spawnDaemon(targetPort, origin);
  if (result === "port-in-use") throw portInUse(targetPort);
  if (result === "started" || result === "already-running") {
    state = await until(readActive, startupMs);
    if (state) {
      if (result === "started") {
        const ready = await until(() => {
          const current = readActive();
          return current?.latest?.status !== "running" && current?.id === state.id ? current : null;
        }, firstCollectionMs);
        return printStatus(ready ?? state);
      }
      return existingStatus(state, port, origin);
    }
  }
  throw Error(t(`Could not confirm dashboard startup. Run ${cli} status, then check the dashboard data directory.`,
    `无法确认看板启动。请运行 ${cli} status，再检查看板数据目录。`));
}

async function status(json) {
  const state = readActive();
  if (state) return printStatus(state, false, json);
  if (json) return printJsonStatus(state === null ? "starting" : "stopped");
  console.log(state === null ?
    t(`Daemon: starting. Run ${cli} status again shortly.`, `后台进程：正在启动。请稍后再运行 ${cli} status。`) :
    t(`Daemon: stopped. Run ${cli} start to start it.`, `后台进程：已停止。请运行 ${cli} start 启动。`));
  return state === null ? 1 : 0;
}

async function stop() {
  let state = readActive();
  if (state === null) {
    await until(() => (state = readActive()) !== null, startupMs);
    if (state === null) throw Error(t(`The daemon is still starting. Run ${cli} stop again shortly.`,
      `后台进程仍在启动。请稍后再运行 ${cli} stop。`));
  }
  if (!state) {
    console.log(t("Daemon: already stopped.", "后台进程：已停止。"));
    return 0;
  }
  try {
    fs.writeFileSync(stopPath(controlDir(), state.id), "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stopped = await until(() => {
    const active = readActive();
    return active !== null && active?.id !== state.id;
  }, stopMs);
  if (!stopped) throw Error(t(`The daemon has not stopped yet. Run ${cli} status to check again.`,
    `后台进程尚未停止。请运行 ${cli} status 查看。`));
  console.log(t("Daemon, dashboard and API: stopped.", "后台进程、网页看板和后端 API：已停止。"));
  return 0;
}

async function main(command, args) {
  const isHelp = args.some((arg) => ["help", "-h", "--help"].includes(arg));
  if (isHelp) {
    console.log(commands[command].join("\n"));
    return;
  }
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: command === "start" ? {
        port: { type: "string" }, origin: { type: "string" }, stdin: { type: "boolean" }, login: { type: "boolean" },
      } : command === "status" ? { json: { type: "boolean" } } : {},
    }));
    if (values.stdin && values.login) throw Error();
  } catch {
    console.error("Invalid arguments.\n" + commands[command][0]);
    return 2;
  }
  let port = null;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || (port !== 0 && !validPort(port))) {
      console.error("Invalid --port. Expected 0 to 65535.\n" + commands.start[0]);
      return 2;
    }
  }
  if (command === "start") {
    try {
      values.origin = require("../dashboard/auth.js").publicOrigin(values.origin)?.origin;
    } catch {
      console.error("Invalid --origin. Expected an HTTPS origin without a path or credentials.\n" + commands.start[0]);
      return 2;
    }
    const code = await start(port, values);
    if (code === 0 && values.login && process.platform === "linux") {
      // A desktop autostart unit can tear down its cgroup when its launcher exits.
      const state = readActive();
      while (state && readActive()?.id === state.id) await delay(500);
    }
    return code;
  }
  if (command === "status") return status(values.json);
  return stop();
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "--daemon" && process.send) {
    daemon(Number(args[0]), args[1]).catch(() => {
      notifyParent("failed");
      process.exitCode = 1;
    });
  } else if (Object.hasOwn(commands, command)) {
    require("./cli-io.js").handleCliOutput();
    main(command, args).then((code) => {
      process.exitCode = code;
    }, (error) => {
      console.error("abacat " + command + ": " + error.message);
      process.exitCode = 1;
    });
  } else {
    console.error("Usage: abacat start|status|stop");
    process.exitCode = 2;
  }
}

module.exports = { hasCustomConfig, runningSettings };
