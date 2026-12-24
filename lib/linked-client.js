"use strict";

const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createJobs } = require("./linked-jobs.js");
const { privateDirectory, readPrivate, withLock, writePrivate } = require("./linked-storage.js");
const { createVault } = require("./linked-vault.js");

const messages = {
  DEVICE_INVALID_ORIGIN: "Use the dashboard's HTTPS origin.",
  DEVICE_INVALID_CODE: "Paste a valid one-time code from the dashboard.",
  DEVICE_INVALID_HISTORY: "Choose all history or today onward.",
  DEVICE_INVALID_NAME: "Enter a device name of up to 80 characters.",
  DEVICE_ENROLLMENT_CONFLICT: "The dashboard rejected the link for this ledger.",
  DEVICE_ENROLLMENT_UPGRADE_REQUIRED: "Update the dashboard and generate a new code before syncing this history range.",
  DEVICE_ENROLLMENT_UNCERTAIN: "Link confirmation is pending. Get a fresh code from the same dashboard and retry.",
  DEVICE_ENROLLMENT_FAILED: "Could not link this device. Check the dashboard address and try again.",
  DEVICE_LINK_STATE_FAILED: "The dashboard authorized the device, but local connection state could not be saved.",
  DEVICE_ALREADY_LINKED: "Choose a different dashboard for each link. Disconnect an occupied link before replacing it.",
  DEVICE_NOT_LINKED: "Link this device before syncing.",
  DEVICE_SYNC_BUSY: "A device sync or connection change is already running. Try again after it completes.",
  DEVICE_SIGNING_KEY_UNAVAILABLE: "Could not unlock the device signing key.",
  DEVICE_CONNECTION_STATE_FAILED: "Local upload settings could not be saved. Retry the device sync.",
  DEVICE_LEDGER_CHANGED: "The linked ledger changed. Reconnect with a fresh dashboard code.",
  DEVICE_RULES_PENDING: "Ledger rules need a rebuild before device sync. Run node ledger.js rebuild --help from the checkout.",
  DEVICE_LINKED_UPLOAD_PENDING: "Device linked. Sync is pending. Run abacat connect sync to retry.",
  DEVICE_STATUS_UPLOAD_PENDING: "The dashboard has yet to receive this device's latest auto-sync setting.",
  DEVICE_SCHEDULE_CLEANUP_PENDING: "Automatic sync stopped locally. The scheduled task still needs removal.",
  AUTO_SYNC_UNAVAILABLE: "Automatic sync could not be enabled. You can still sync manually.",
};

function clientError(code, reason) {
  return Object.assign(Error(messages[reason] ?? messages[code]), { code, ...(reason ? { reason } : {}) });
}

function checkedOrigin(origin) {
  let url;
  try { url = new URL(origin); } catch {}
  if (url?.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash || typeof origin !== "string" || !/^https:\/\/[^\s\\/?#]+\/?$/i.test(origin.trim())) {
    throw clientError("DEVICE_INVALID_ORIGIN");
  }
  return url.origin;
}

function checkedAgents(agents) {
  const { sources } = require("../providers");
  if (!Array.isArray(agents)) return [];
  const unique = new Map();
  for (const { id, status } of agents) {
    if (sources.includes(id) && ["ok", "empty", "blocked"].includes(status)) unique.set(id, { id, status });
  }
  return [...unique.values()];
}

function checkedEnrollment({ origin, code, history, name, passphrase }) {
  origin = checkedOrigin(origin);
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw clientError("DEVICE_INVALID_CODE");
  if (!["all", "today"].includes(history)) throw clientError("DEVICE_INVALID_HISTORY");
  if (name !== undefined && (typeof name !== "string" || name.length > 80 || /[\p{Cc}]/u.test(name))) {
    throw clientError("DEVICE_INVALID_NAME");
  }
  if (passphrase !== undefined && (typeof passphrase !== "string" || !passphrase || Buffer.byteLength(passphrase) > 1024)) {
    throw clientError("DEVICE_SIGNING_KEY_UNAVAILABLE");
  }
  return { origin, name: name?.trim() || undefined };
}

function createLinkedClient({
  home = os.homedir(), env = process.env, jobs, now = Date.now,
  enrollDevice = (options) => require("../dashboard/enrollment.js").enrollDevice(options),
  pushSnapshot = (...args) => require("../dashboard/transfer.js").pushSnapshot(...args),
  updateConnection = (...args) => require("../dashboard/transfer.js").updateConnection(...args),
  inspectSources = (options) => require("./linked-sources.js").inspectSources(options),
  withLinkedSources = (operation) => require("./linked-sources.js").withLinkedSources(operation),
  openLedger = (writable) => require("./ledger-store.js").openLedger(writable),
  collect = (db) => require("./ledger-store.js").sync(db),
} = {}) {
  const dir = path.join(home, ".abacat-device-link");
  const kekDir = path.join(home, ".abacat-device-secrets");
  const stateFile = secondary => path.join(dir, secondary ? "secondary-connection.json" : "connection.json");
  const attemptFile = secondary => path.join(dir, secondary ? "secondary-pending-enrollment.json" : "pending-enrollment.json");
  const vault = createVault(dir, kekDir);
  const ledgerPath = () => path.resolve(env.AIUSAGE_LEDGER_DB || path.join(home, ".ai", "aiusage", "ledger.sqlite3"));
  const scheduler = () => jobs ??= createJobs({ home: fs.realpathSync(home), configHome: env.XDG_CONFIG_HOME });
  const busy = () => { throw clientError("DEVICE_SYNC_BUSY"); };
  const save = (state) => writePrivate(stateFile(state.secondary), JSON.stringify(state) + "\n");
  const time = () => new Date(now()).toISOString();

  function read(secondary = false, verifyAcl = false) {
    if (!privateDirectory(dir, false, verifyAcl)) return null;
    const data = readPrivate(stateFile(secondary));
    if (!data) return null;
    const state = JSON.parse(data);
    if (state.version !== 1 || state.origin !== checkedOrigin(state.origin) || !path.isAbsolute(state.ledgerPath)) {
      throw Error("Invalid device connection state.");
    }
    return { ...state, secondary };
  }

  function readAttempt(secondary) {
    if (!privateDirectory(dir)) return null;
    const data = readPrivate(attemptFile(secondary));
    if (!data) return null;
    const attempt = JSON.parse(data);
    if (attempt.version !== 1 || attempt.origin !== checkedOrigin(attempt.origin) ||
        !path.isAbsolute(attempt.ledgerPath) || typeof attempt.ledgerId !== "string") {
      throw Error("Invalid pending device enrollment.");
    }
    return attempt;
  }

  function autoSyncActive(state) {
    try {
      return state.autoSync === true && scheduler().status();
    } catch {
      return false;
    }
  }

  function summary(state, warning) {
    if (!state) return { linked: false, autoSync: false, ...(warning ? { warning } : {}) };
    const { origin, ledgerId, name, history, since, agents, pending, lastSync, lastAttempt, lastError } = state;
    const autoSync = autoSyncActive(state);
    const schedulerIssue = state.schedulerIssue || (state.autoSync && !autoSync ? "AUTO_SYNC_UNAVAILABLE" : undefined);
    return { linked: true, origin, ledgerId, name, history, since, agents, pending,
      lastSync, lastAttempt, lastError, autoSync, schedulerIssue, ...(warning ? { warning } : {}) };
  }

  function schedule(state, enabled) {
    state.autoSync = false;
    delete state.schedulerIssue;
    save(state);
    try {
      const job = scheduler();
      if (enabled) {
        job.enable();
        if (job.status() !== true) throw Error("Device sync schedule was not activated.");
        state.autoSync = true;
      } else if (!read(!state.secondary)?.autoSync) {
        job.disable();
      }
    } catch {
      state.schedulerIssue = enabled ? "AUTO_SYNC_UNAVAILABLE" : "DEVICE_SCHEDULE_CLEANUP_PENDING";
    }
    save(state);
    return state.schedulerIssue;
  }

  function verifyIdentity(db, state) {
    const id = db.prepare("SELECT ledger_id FROM identity").get()?.ledger_id;
    if (id !== state.ledgerId) throw clientError("DEVICE_LEDGER_CHANGED");
  }

  function credential(state) {
    try {
      const value = vault.unlock(state.credential);
      if (value) return value;
    } catch {}
    throw clientError("DEVICE_SIGNING_KEY_UNAVAILABLE");
  }

  function applyOldKey(entry, origin, providedPassphrase, newPassphrase) {
    if (providedPassphrase === undefined) return;
    const { enrollmentKey } = require("../dashboard/enrollment.js");
    const dataDir = path.resolve(env.AIUSAGE_UI_DATA_DIR || path.join(home, ".ai", "aiusage", "ui"));
    const oldFile = enrollmentKey(dataDir, origin);
    try {
      const { readSigningKey } = require("../dashboard/transfer.js");
      const oldKey = readSigningKey(oldFile, providedPassphrase);
      writePrivate(entry.file, oldKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc",
        passphrase: newPassphrase }));
    } catch {
      throw clientError("DEVICE_SIGNING_KEY_UNAVAILABLE");
    }
  }

  const retryReasons = new Set(["DEVICE_RULES_PENDING", "DEVICE_LEDGER_CHANGED", "DEVICE_SIGNING_KEY_UNAVAILABLE",
    "DEVICE_CONNECTION_STATE_FAILED", "DEVICE_ENROLLMENT_UPGRADE_REQUIRED"]);
  function markFailure(state, reason) {
    state.pending = true;
    state.lastError = retryReasons.has(reason) ? reason : "DEVICE_LINKED_UPLOAD_PENDING";
    save(state);
    throw clientError("DEVICE_LINKED_UPLOAD_PENDING", state.lastError);
  }

  function markUploaded(state) {
    state.lastSync = time();
    state.pending = false;
    delete state.lastError;
    save(state);
  }

  async function inspect(state) {
    state.agents = checkedAgents(await inspectSources({ remember: true }));
    save(state);
    return state.agents;
  }

  function push(state, signing) {
    return pushSnapshot(state.origin, signing.file, signing.passphrase, {
      since: state.since, requestId: state.requestId, cutoff: state.cutoff,
      agents: state.agents, autoSync: autoSyncActive(state), name: state.name,
      ...(state.secondary ? { syncPrices: false } : {}),
    });
  }

  async function sync(state, batch = {}) {
    if (state.lastError === "DEVICE_ENROLLMENT_UPGRADE_REQUIRED") {
      throw clientError("DEVICE_LINKED_UPLOAD_PENDING", state.lastError);
    }
    state.lastAttempt = time();
    state.pending = true;
    save(state);
    let signing;
    try {
      if (state.ledgerPath !== ledgerPath() || !fs.existsSync(state.ledgerPath)) {
        throw clientError("DEVICE_LEDGER_CHANGED");
      }
      signing = credential(state);
      await withLinkedSources(async () => {
        const db = openLedger(true);
        try {
          verifyIdentity(db, state);
          // Only reuse the collection for this locked run and verified ledger.
          batch.collection ??= (async () => {
            const agents = await inspect(state);
            const result = await collect(db);
            if (result.rulesPending) throw clientError("DEVICE_RULES_PENDING");
            return agents;
          })();
          state.agents = await batch.collection;
        } finally {
          db.close();
        }
        await push(state, signing);
      });
    } catch (error) {
      return markFailure(state, error.code);
    } finally {
      signing?.passphrase.fill(0);
    }
    markUploaded(state);
    return summary(state);
  }

  async function publishAutoSync(state) {
    let signing;
    try {
      if (state.ledgerPath !== ledgerPath()) return "DEVICE_STATUS_UPLOAD_PENDING";
      signing = credential(state);
      await updateConnection(state.origin, signing.file, signing.passphrase, { autoSync: autoSyncActive(state) });
    } catch {
      return "DEVICE_STATUS_UPLOAD_PENDING";
    } finally {
      signing?.passphrase.fill(0);
    }
  }

  async function connect({ origin, code, autoSync = true, history = "all", name, passphrase, onProgress, secondary = false }) {
    ({ origin, name } = checkedEnrollment({ origin, code, history, name, passphrase }));
    return withLock(dir, async () => {
      const previous = read(secondary);
      const other = read(!secondary);
      if ((previous && previous.origin !== origin) || other?.origin === origin ||
          readAttempt(!secondary)?.origin === origin) throw clientError("DEVICE_ALREADY_LINKED");
      const savedAttempt = readAttempt(secondary);
      const attempt = savedAttempt?.credential === previous?.credential ? null : savedAttempt;
      const currentLedger = ledgerPath();
      if (other && other.ledgerPath !== currentLedger) throw clientError("DEVICE_LEDGER_CHANGED");
      if (attempt && (attempt.origin !== origin || attempt.ledgerPath !== currentLedger)) {
        throw clientError("DEVICE_ENROLLMENT_UNCERTAIN");
      }

      const entry = attempt ? credential(attempt) : vault.stage();
      const signingSecret = entry.passphrase ?? randomBytes(32);
      let state, attempted, claimed, persisted, result;
      let keepAttempt = Boolean(attempt);
      try {
        if (!attempt) {
          applyOldKey(entry, origin, passphrase, signingSecret);
          if (!fs.existsSync(entry.file)) require("../dashboard/transfer.js").keypair(entry.file, signingSecret);
          vault.storeSecret(entry, signingSecret);
        }
        result = await withLinkedSources(() => enrollDevice({
          origin, code, file: entry.file, passphrase: signingSecret, name,
          history, autoSync: autoSync === true, onProgress, syncPrices: !secondary,
          onAttempt: async ({ ledgerId }) => {
            if (other && other.ledgerId !== ledgerId) throw clientError("DEVICE_LEDGER_CHANGED");
            if (attempt && attempt.ledgerId !== ledgerId) throw clientError("DEVICE_LEDGER_CHANGED");
            // The claim may commit before its reply reaches this computer.
            writePrivate(attemptFile(secondary), JSON.stringify({
              version: 1, origin, ledgerId, ledgerPath: currentLedger, credential: entry.id,
            }) + "\n");
            attempted = true;
          },
          onLinked: async ({
            history: effectiveHistory, since, cutoff, requestId, ledgerId, autoSync: authorizedAutoSync, name: finalName,
          }) => {
            claimed = true;
            state = {
              version: 1, origin, ledgerId, name: finalName ?? name, history: effectiveHistory, since, cutoff, requestId,
              ledgerPath: currentLedger, credential: entry.id, autoSync: false, agents: [], secondary,
              lastAttempt: time(), pending: true,
            };
            save(state);
            persisted = true;
            schedule(state, autoSync === true && authorizedAutoSync === true);
            return { autoSync: autoSyncActive(state) };
          },
          getAgents: () => inspect(state),
        }));
      } catch (error) {
        if (persisted) return markFailure(state, error.reason ?? error.code);
        const rejected = ["DEVICE_INVALID_CODE", "DEVICE_ENROLLMENT_CONFLICT", "DEVICE_ENROLLMENT_FAILED"];
        const uncertain = error.code === "DEVICE_ENROLLMENT_UNCERTAIN" || (attempted && !rejected.includes(error.code));
        if (claimed || uncertain) keepAttempt = true;
        if (claimed) throw clientError("DEVICE_LINK_STATE_FAILED");
        if (uncertain) throw clientError("DEVICE_ENROLLMENT_UNCERTAIN");
        const known = [...rejected, "DEVICE_SIGNING_KEY_UNAVAILABLE", "DEVICE_LEDGER_CHANGED"];
        throw clientError(known.includes(error.code) ? error.code : "DEVICE_ENROLLMENT_FAILED");
      } finally {
        signingSecret.fill(0);
        if (persisted || !keepAttempt) fs.rmSync(attemptFile(secondary), { force: true });
        if (!persisted && !keepAttempt) vault.drop(entry.id);
        if (persisted && previous) vault.drop(previous.credential);
      }
      if (!persisted) throw clientError("DEVICE_ENROLLMENT_FAILED");
      markUploaded(state);
      const warning = state.schedulerIssue || (result.warning === "DEVICE_NAME_NOT_SAVED" ? result.warning : undefined);
      return summary(state, warning);
    }, busy);
  }

  async function status(secondary = false) {
    const state = read(secondary, true);
    const attempt = readAttempt(secondary);
    const pending = attempt && attempt.credential !== state?.credential;
    return summary(state, pending ? "DEVICE_ENROLLMENT_UNCERTAIN" : undefined);
  }

  async function syncNow(secondary = false) {
    return withLock(dir, () => {
      const state = read(secondary);
      if (!state) throw clientError("DEVICE_NOT_LINKED");
      return sync(state);
    }, busy);
  }

  async function setAutoSync(enabled, secondary = false) {
    return withLock(dir, async () => {
      const state = read(secondary);
      if (!state) throw clientError("DEVICE_NOT_LINKED");
      if (enabled === true && state.lastError === "DEVICE_ENROLLMENT_UPGRADE_REQUIRED") {
        throw clientError("DEVICE_ENROLLMENT_UPGRADE_REQUIRED");
      }
      const issue = schedule(state, enabled === true);
      const warning = await publishAutoSync(state);
      return summary(state, issue || warning);
    }, busy);
  }

  async function disable(secondary = false) {
    return withLock(dir, async () => {
      const state = read(secondary);
      let issue, warning, attempt, other, retained;
      if (state) {
        issue = schedule(state, false);
        warning = await publishAutoSync(state);
        fs.unlinkSync(stateFile(secondary));
      }
      // A broken sibling must not prevent this link from being stopped. Avoid
      // clearing the shared vault or schedule until we know what still uses it.
      try {
        attempt = readAttempt(secondary);
        other = read(!secondary);
        retained = [other?.credential, readAttempt(!secondary)?.credential].filter(Boolean);
        if (!state && !other?.autoSync) scheduler().disable();
      } catch {
        issue = "DEVICE_SCHEDULE_CLEANUP_PENDING";
      }
      fs.rmSync(attemptFile(secondary), { force: true });
      if (retained && !retained.length) vault.clear();
      else for (const key of new Set([state?.credential, attempt?.credential])) {
        if (!retained?.includes(key)) vault.drop(key);
      }
      return summary(null, issue || warning);
    }, busy);
  }

  async function runBackground() {
    if (!privateDirectory(dir, false, true)) return null;
    return withLock(dir, async () => {
      const batch = {};
      const previous = env.AIUSAGE_LEDGER_DB;
      let result, failure, primary;
      try {
        for (const secondary of [false, true]) {
          try {
            const state = read(secondary);
            if (!state?.autoSync) continue;
            if (primary) {
              if (state.origin === primary.origin || (state.requestId && state.requestId === primary.requestId)) {
                throw clientError("DEVICE_ALREADY_LINKED");
              }
              if (state.ledgerPath !== primary.ledgerPath || state.ledgerId !== primary.ledgerId) {
                throw clientError("DEVICE_LEDGER_CHANGED");
              }
            } else {
              primary = state;
              env.AIUSAGE_LEDGER_DB = state.ledgerPath;
            }
            const uploaded = await sync(state, batch);
            result ??= uploaded;
          } catch (error) {
            failure ??= error;
          }
        }
        if (failure) throw failure;
        return result ?? null;
      } finally {
        if (previous === undefined) delete env.AIUSAGE_LEDGER_DB;
        else env.AIUSAGE_LEDGER_DB = previous;
      }
    }, () => null);
  }

  return { connect, status, syncNow, setAutoSync, disable, runBackground };
}

const api = Object.fromEntries(["connect", "status", "syncNow", "setAutoSync", "disable", "runBackground"]
  .map((method) => [method, (...args) => createLinkedClient()[method](...args)]));
const connectionMessage = (code) => Object.hasOwn(messages, code) ? messages[code] : "";

module.exports = { ...api, createLinkedClient, connectionMessage };
