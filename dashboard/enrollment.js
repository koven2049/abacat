"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, createPublicKey, randomBytes, sign, verify } = require("node:crypto");
const { HttpError } = require("./http.js");
const { deviceName, freshTodayRange, friendlyName, isHistory, isRequestId, todayRange,
  stricterRange, validRange } = require("./link-policy.js");
const { connectionInfo, keypair, pushSnapshot, readSigningKey, registerUploader, registeredUploader,
  rememberConnection } = require("./transfer.js");
const { accessLimiter } = require("./tokens.js");
const { dbPath, openLedger, sync } = require("../lib/ledger-store.js");
const { isLedgerId } = require("../lib/snapshot.js");

const lifetime = 10 * 60_000;
const enrollmentPath = "/api/v1/devices/enrollment";
const claimPath = enrollmentPath + "/claim";
const scheme = "Aiusage-Enrollment ";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const validCode = (code) => typeof code === "string" && /^[A-Za-z0-9_-]{43}$/.test(code);
const validProof = (proof) => typeof proof === "string" && /^[A-Za-z0-9_-]{86}$/.test(proof);
const proofBytes = (key, ledgerId, publicKey) => Buffer.from(
  "aiusage-device-enrollment-v1\n" + key + "\n" + ledgerId + "\n" + publicKey,
);
const settingsBytes = (key, ledgerId, publicKey, { name, history, autoSync, today }) => Buffer.from(
  "aiusage-device-enrollment-v2\n" + JSON.stringify([key, ledgerId, publicKey, name, history, autoSync,
    today.since, today.start]),
);
const denied = () => new HttpError(401, "The enrollment code or signature is invalid or expired.");

function readClaim({ settings, settingsProof, ledgerId, publicKey, proof }, key) {
  if (!isLedgerId(ledgerId) || !validProof(proof) || typeof publicKey !== "string" || publicKey.length > 200 ||
      !publicKey.startsWith("-----BEGIN PUBLIC KEY-----\n")) throw denied();
  try {
    const publicObject = createPublicKey(publicKey);
    const pem = publicObject.export({ type: "spki", format: "pem" });
    const matches = (content, value) => verify(null, content, publicObject, Buffer.from(value, "base64url"));
    if (publicObject.asymmetricKeyType !== "ed25519" || pem !== publicKey ||
        !matches(proofBytes(key, ledgerId, pem), proof)) throw denied();
    if (settings === undefined && settingsProof === undefined) return undefined;
    if (Object.keys(settings).length !== 4 || !deviceName(settings.name) || !isHistory(settings.history) ||
        typeof settings.autoSync !== "boolean" || !freshTodayRange(settings.today) ||
        Object.keys(settings.today).length !== 2 || !validProof(settingsProof) ||
        !matches(settingsBytes(key, ledgerId, pem, settings), settingsProof)) throw denied();
    return { name: deviceName(settings.name), history: settings.history, autoSync: settings.autoSync,
      today: { since: settings.today.since, start: settings.today.start } };
  } catch {
    throw denied();
  }
}

function createEnrollment(dataDir, { chooseName, saveName }) {
  const pending = new Map();
  const completed = new Map();
  const requests = new Map();
  const limitInvalid = accessLimiter();
  const limitCode = accessLimiter();
  const limitClient = accessLimiter();
  return {
    issue(body, origin) {
      const { name, history, autoSync, replaceId } = body;
      let proposed;
      try {
        proposed = deviceName(name ?? "");
      } catch {
        throw new HttpError(400, "Enter a device name of up to 80 characters.");
      }
      if (Object.keys(body).some((field) => !["name", "history", "autoSync", "replaceId"].includes(field)) ||
          (history !== undefined && !isHistory(history)) || (autoSync !== undefined && typeof autoSync !== "boolean") ||
          (replaceId !== undefined && !isLedgerId(replaceId))) {
        throw new HttpError(400, "Invalid device enrollment settings.");
      }
      const replace = replaceId ? registeredUploader(dataDir, replaceId) : undefined;
      if (replaceId && !replace) throw new HttpError(404, "This device is not registered.");
      const now = Date.now();
      for (const [key, item] of pending) {
        if (item.expires > now) break;
        pending.delete(key);
      }
      for (const [key, item] of completed) {
        if (item.request.expires <= now) completed.delete(key);
      }
      for (const [id, item] of requests) {
        if (item.expires > now) break;
        requests.delete(id);
      }
      if (pending.size >= 50 || requests.size >= 200) throw new HttpError(429, "Wait for enrollment codes to expire.");
      const code = randomBytes(32).toString("base64url");
      const requestId = randomBytes(16).toString("base64url");
      const expires = now + lifetime;
      const request = { requestId, name: proposed, requestedHistory: history,
        history: history ?? (replace?.range ? "today" : "all"),
        autoSync: autoSync ?? (replaceId ? connectionInfo(dataDir, replaceId).autoSyncPreference : undefined) ?? true,
        replaceId, replace, expires };
      pending.set(digest(code), request);
      requests.set(requestId, request);
      return { command: `abacat ui enroll "${origin}"`, origin, code, requestId,
        history: request.history, autoSync: request.autoSync, expiresAt: new Date(expires).toISOString() };
    },
    authorize(authorization, client) {
      const code = typeof authorization === "string" && authorization.startsWith(scheme) &&
        authorization.slice(scheme.length);
      const key = validCode(code) ? digest(code) : null;
      const replay = completed.get(key);
      const request = pending.get(key) ?? replay?.request;
      if (!request || request.expires <= Date.now()) {
        limitInvalid(client, 20);
        throw denied();
      }
      limitCode(key, 8);
      limitClient(client, 60);
      return { key, request };
    },
    claim({ key, request }, body) {
      if (request.expires <= Date.now()) throw denied();
      const replay = completed.get(key);
      if (replay) {
        const active = registeredUploader(dataDir, request.ledgerId);
        if (replay.request !== request || active?.requestId !== request.requestId || active.key !== body.publicKey ||
            replay.fingerprint !== digest(JSON.stringify(body))) throw denied();
        return replay.receipt;
      }
      if (pending.get(key) !== request) throw denied();
      const client = readClaim(body, key);
      const { ledgerId, publicKey } = body;
      const { requestId, expires, replaceId, replace } = request;
      if (replaceId && ledgerId !== replaceId) throw denied();
      if (!client && (request.history === "today" || !request.autoSync || replaceId)) {
        throw new HttpError(409, "Update the device CLI before using these enrollment settings.");
      }
      if (fs.statSync(dbPath(), { throwIfNoEntry: false })?.size) {
        const db = openLedger();
        try {
          if (db.prepare("SELECT ledger_id FROM identity").get().ledger_id === ledgerId) {
            throw new HttpError(409, "The dashboard ledger is already local.");
          }
        } finally {
          db.close();
        }
      }
      let warning;
      let name = request.name || client?.name;
      if (name) {
        try {
          name = chooseName(ledgerId, request.name, client?.name);
        } catch {
          warning = "DEVICE_NAME_NOT_SAVED";
        }
      }
      const autoSync = request.autoSync && (client?.autoSync ?? true);
      const range = request.requestedHistory === "today" || client?.history === "today" ? client.today
        : replace?.range ?? null;
      const entry = registerUploader(dataDir, ledgerId, publicKey, client ?
        { name, autoSync, range, replace, requestId, expires } : undefined);
      pending.delete(key);
      const manualName = request.name;
      request.ledgerId = ledgerId;
      request.name = name;
      request.enhanced = !!client;
      if (manualName && name && !warning) {
        try {
          saveName(ledgerId, name);
        } catch {
          warning = "DEVICE_NAME_NOT_SAVED";
        }
      }
      const receipt = { registered: true, ledgerId, ...(warning ? { warning } : {}), ...(client ? {
        connection: { requestId, range: entry.range, autoSync, name },
      } : {}) };
      if (client) completed.set(key, { request, fingerprint: digest(JSON.stringify(body)), receipt });
      return receipt;
    },
    status(requestId) {
      const request = requests.get(requestId);
      if (!request || request.expires <= Date.now()) return { status: "expired" };
      const { ledgerId, name } = request;
      if (request.enhanced && registeredUploader(dataDir, ledgerId)?.requestId !== requestId) return { status: "expired" };
      const info = request.enhanced ? connectionInfo(dataDir, ledgerId) : null;
      const receipt = info?.receipt;
      if (receipt?.requestId === requestId) {
        return { status: receipt.status, name: receipt.name, agents: receipt.agents, autoSync: receipt.autoSync };
      }
      return { status: ledgerId ? "linked" : "pending", name: name || undefined, autoSync: info?.autoSync ?? false };
    },
    clear() {
      pending.clear();
      completed.clear();
      requests.clear();
    },
  };
}

function enrollmentKey(dataDir, origin) {
  return path.join(dataDir, "signing", digest(new URL(origin).origin) + ".aiusage-signing.pem");
}

const clientError = (message, code, reason) => Object.assign(Error(message), { code, ...(reason ? { reason } : {}) });

async function claimOverHttps(url, code, payload, ledgerId) {
  const target = new URL(claimPath, url);
  const body = JSON.stringify(payload);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(target, { method: "POST",
        headers: { Authorization: scheme + code, "Content-Type": "application/json" },
        body, redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        const status = response.status;
        const kind = status === 401 ? "DEVICE_INVALID_CODE" : status === 409 ? "DEVICE_ENROLLMENT_CONFLICT"
          : status >= 500 ? "DEVICE_ENROLLMENT_UNCERTAIN" : "DEVICE_ENROLLMENT_FAILED";
        throw clientError("Enrollment rejected (HTTP " + status + ").", kind);
      }
      const receipt = await response.json();
      if (receipt.registered !== true || receipt.ledgerId !== ledgerId) throw Error("Invalid enrollment receipt.");
      const connection = receipt.connection;
      if (connection && (!isRequestId(connection.requestId) || !validRange(connection.range) ||
          typeof connection.autoSync !== "boolean" || (connection.name != null && !deviceName(connection.name)))) {
        throw Error("Invalid enrollment receipt.");
      }
      return receipt;
    } catch (error) {
      if (["DEVICE_INVALID_CODE", "DEVICE_ENROLLMENT_CONFLICT", "DEVICE_ENROLLMENT_FAILED"].includes(error.code)) {
        // A rejection of the retry does not establish whether the first claim reached the server.
        if (attempt === 0) throw error;
        break;
      }
    }
  }
  throw clientError("The dashboard could not confirm enrollment. Retry with a fresh code.", "DEVICE_ENROLLMENT_UNCERTAIN");
}

async function enrollDevice({ origin, file, code, passphrase, name, onAttempt, onLinked, getAgents,
  autoSync = true, history = "all", onProgress, syncPrices = true }) {
  if (!validCode(code)) throw clientError("Paste the one-time code from the dashboard.", "DEVICE_INVALID_CODE");
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin.replace(/\/$/, "")) {
    throw Error("Use the dashboard's HTTPS origin.");
  }
  if (!isHistory(history) || typeof autoSync !== "boolean") throw Error("Invalid device enrollment settings.");
  const settings = { name: (name === undefined ? "" : deviceName(name)) || friendlyName(),
    history, autoSync, today: todayRange() };
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    keypair(file, passphrase);
  }
  const privateKey = readSigningKey(file, passphrase);
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" });
  const db = openLedger(true);
  try {
    const { ledger_id: ledgerId } = db.prepare("SELECT ledger_id FROM identity").get();
    const key = digest(code);
    const proof = sign(null, proofBytes(key, ledgerId, publicKey), privateKey).toString("base64url");
    const settingsProof = sign(null, settingsBytes(key, ledgerId, publicKey, settings), privateKey).toString("base64url");
    await onAttempt?.({ ledgerId });
    const receipt = await claimOverHttps(url, code, { ledgerId, publicKey, proof, settings, settingsProof }, ledgerId);
    try {
      const connection = receipt.connection;
      const range = stricterRange(connection?.range, history === "today" ? settings.today : null);
      const chosenName = deviceName(connection?.name ?? "") || settings.name;
      const limitedLegacy = !connection && history === "today";
      const authorizedAutoSync = !limitedLegacy && autoSync && (connection?.autoSync ?? true);
      let stored;
      try {
        stored = rememberConnection(url, ledgerId, {
          requestId: connection?.requestId, range,
          autoSync: false, name: chosenName, upgradeRequired: false,
        }, { legacyDashboard: !connection });
      } catch {
        await onLinked?.({ history: range ? "today" : "all", since: range?.since ?? null,
          autoSync: authorizedAutoSync, ledgerId, name: chosenName, requestId: connection?.requestId,
          cutoff: range?.start ?? null });
        if (limitedLegacy) throw clientError("Update the dashboard before uploading restricted history.",
          "DEVICE_ENROLLMENT_UPGRADE_REQUIRED");
        throw clientError("Device settings could not be saved.", "DEVICE_CONNECTION_STATE_FAILED");
      }
      const since = stored.range?.since ?? null;
      const linked = { history: since ? "today" : "all", autoSync: !stored.upgradeRequired && authorizedAutoSync,
        since, ledgerId, name: chosenName, requestId: connection?.requestId, cutoff: stored.range?.start ?? null };
      const local = await onLinked?.(linked);
      if (stored.upgradeRequired) throw clientError("Update the dashboard before uploading restricted history.",
        "DEVICE_ENROLLMENT_UPGRADE_REQUIRED");
      const effectiveAutoSync = linked.autoSync && local?.autoSync === true;
      if (effectiveAutoSync !== stored.autoSync) rememberConnection(url, ledgerId, { autoSync: effectiveAutoSync });
      await onProgress?.("linked");
      await onProgress?.("collecting");
      const agents = await getAgents?.();
      const collected = await sync(db);
      if (collected.rulesPending) {
        throw clientError("Rebuild the local ledger before uploading usage.", "DEVICE_RULES_PENDING");
      }
      await onProgress?.("uploading");
      const snapshot = await pushSnapshot(url, file, passphrase, { agents, autoSync: effectiveAutoSync, syncPrices });
      return { ...snapshot, ...linked, autoSync: effectiveAutoSync,
        warning: receipt.warning === "DEVICE_NAME_NOT_SAVED" ? receipt.warning : null };
    } catch (error) {
      const reason = ["DEVICE_RULES_PENDING", "DEVICE_CONNECTION_STATE_FAILED", "DEVICE_ENROLLMENT_UPGRADE_REQUIRED"]
        .includes(error.code) ? error.code : undefined;
      const message = reason ? "Device linked. " + error.message :
        "Device linked. Retry the initial upload with abacat ui push.";
      throw clientError(message, "DEVICE_LINKED_UPLOAD_PENDING", reason);
    }
  } finally {
    db.close();
  }
}

module.exports = { claimPath, createEnrollment, enrollmentPath, enrollDevice, enrollmentKey };
