"use strict";

const fs = require("node:fs");
const { fork } = require("node:child_process");
const { dbPath, openLedger } = require("../lib/ledger-store.js");
const { matchesPushTarget, pushPeerReport, testPeerConnection } = require("../lib/ledger-peer.js");
const { readDeviceDirectory } = require("./data.js");
const { HttpError } = require("./http.js");
const { connectionInfo, readIncoming, uploaderIds } = require("./transfer.js");

function directory({ dataDir, origin, prefs, staleAfterSeconds }) {
  const view = readDeviceDirectory({ prefs, staleAfterSeconds, incoming: () => readIncoming(dataDir) });
  const { sources, config, peerPush } = view;
  const target = config?.pushTo;
  const previous = matchesPushTarget(peerPush, config) ? peerPush : null;
  const endpoint = origin ? new URL(origin).origin : null;
  const devices = [];
  let pushDevice;
  for (const { id, name, kind, peerName, lastSync, receivedAt, stale } of sources) {
    const device = {
      id, name, kind, lastSync, receivedAt, lastPush: null, canPush: false,
      address: kind === "https" ? endpoint : null, status: "missing",
    };
    if (lastSync) device.status = stale ? "stale" : "ok";
    if (kind === "peer") {
      if (peerName.includes("@")) device.address = peerName;
      // Only the configured SSH destination can authorize an action, never a remote display name.
      if (peerName === target?.ssh) pushDevice ??= device;
    }
    devices.push(device);
  }
  function pending(id, name, kind, address) {
    const device = {
      id, name: prefs[id]?.name || name, kind, address, lastSync: null, receivedAt: null,
      lastPush: null, canPush: false, status: "missing",
    };
    devices.push(device);
    return device;
  }

  for (const id of uploaderIds(dataDir)) {
    const info = connectionInfo(dataDir, id);
    if (!info) continue;
    const device = devices.find((entry) => entry.id === id && entry.kind === "https") ??
      pending(id, info.name || id, "https", endpoint);
    device.registered = true;
    device.name = prefs[id]?.name || info.name || device.name;
    if (info.agents !== undefined) device.agents = info.agents;
    if (info.autoSync !== undefined) device.autoSync = info.autoSync;
  }
  if (target) {
    const { ssh, port } = target;
    const address = port ? ssh + ":" + port : ssh;
    const device = pushDevice ?? pending("peer:" + ssh, ssh.split("@").at(-1), "peer", address);
    device.canPush = true;
    device.address = address;
    device.lastPush = previous?.at ?? null;
    if (previous?.error) device.status = "failed";
    else if (!device.lastSync && device.lastPush) {
      device.status = Date.now() - Date.parse(device.lastPush) > view.staleAfterSeconds * 1000 ? "stale" : "ok";
    }
  }
  return { devices, config };
}

function createDeviceSync(options) {
  let running;
  function close() {
    if (!running?.pid) return;
    // Stop the SSH descendant as well as its worker on a whole-job timeout.
    if (process.platform === "win32") running.kill("SIGKILL");
    else {
      try { process.kill(-running.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
  const read = () => directory({ ...options, prefs: options.readPrefs() });
  return {
    list: () => ({ devices: read().devices }),
    close,
    async run(action, body) {
      if (Object.keys(body).length !== 1 || typeof body.id !== "string" || !body.id) {
        throw new HttpError(400, "Supply only the configured device ID.", "DEVICE_SYNC_INVALID");
      }
      if (running) throw new HttpError(409, "A device operation is running.", "DEVICE_SYNC_BUSY");
      const { config, devices } = read();
      if (!devices.some((device) => device.canPush && device.id === body.id)) {
        throw new HttpError(403, "This device has no SSH push destination.", "DEVICE_SYNC_UNAVAILABLE");
      }
      const failed = action === "test"
        ? new HttpError(502, "Check SSH access, the host key and the remote CLI.", "DEVICE_TEST_FAILED")
        : new HttpError(502, "Check the local ledger and the receiving account.", "DEVICE_PUSH_FAILED");
      let timer;
      let timedOut = false;
      try {
        const child = running = fork(__filename, [action], {
          detached: process.platform !== "win32", execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        const code = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
          timer = setTimeout(() => {
            timedOut = true;
            close();
          }, action === "test" ? 15_000 : 60_000);
          child.send({ id: config.id, pushTo: config.pushTo });
        });
        if (code === 0) return { ok: true };
      } catch {
        close();
      } finally {
        clearTimeout(timer);
        running = undefined;
      }
      if (timedOut) throw new HttpError(504, "Device operation timed out.", "DEVICE_SYNC_TIMEOUT");
      throw failed;
    },
  };
}

function execute(action, config) {
  if (action === "test") return testPeerConnection(config);
  if (action !== "push" || !fs.statSync(dbPath(), { throwIfNoEntry: false })?.size) return false;
  const db = openLedger(true);
  try {
    return !pushPeerReport(db, config).error;
  } finally {
    db.close();
  }
}

if (require.main === module && process.send) {
  process.once("message", (config) => {
    process.exitCode = execute(process.argv[2], config) ? 0 : 1;
  });
}

module.exports = { createDeviceSync };
