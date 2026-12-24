"use strict";

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { gzipSync, gunzipSync } = require("node:zlib");
const { requestTransport } = require("./auth.js");
const { agentStatuses, deviceName, filterHistory, friendlyName, historyRange, isRequestId, stricterRange,
  validRange } = require("./link-policy.js");
const { openPrivateStore } = require("./private-store.js");
const { accessLimiter, rateError } = require("./tokens.js");
const { HttpError, checkBodyHeaders, fail, json, parseObject, readBody, readJSON, startRequest, writeJSON } = require("./http.js");

const {
  acceptSnapshot, compareVersion, isLedgerId, maxSnapshotBytes, redactSnapshotModels, snapshotPayload,
  SnapshotConflict, validateReceivedSnapshot,
} = require("../lib/snapshot.js");
const { fileJSON } = require("../lib/file-json.js");
const { applyPriceBundle, priceBundle, safePriceVersion, validVersion } = require("../lib/price-sync.js");

const root = "/api/v1/ledgers/";

function validLedger(id) {
  if (!isLedgerId(id)) throw Error("Expected a ledger UUID (see abacat ledger status).");
  return id;
}

function keypair(file, passphrase) {
  if (!file.endsWith(".aiusage-signing.pem")) {
    throw Error("Use the .aiusage-signing.pem suffix for the private key.");
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase },
  });
  fs.writeFileSync(file, privateKey, { flag: "wx", mode: 0o600 });
  try {
    fs.writeFileSync(file + ".pub", publicKey, { flag: "wx", mode: 0o644 });
  } catch (error) {
    fs.unlinkSync(file);
    throw error;
  }
  return file + ".pub";
}

function withUploadLock(dataDir, action) {
  const db = openPrivateStore(dataDir, "uploads-lock.sqlite3");
  try {
    // SQLite holds the interprocess lock until close. State files still use atomic renames.
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    return action();
  } finally {
    db.close();
  }
}

const uploaderFile = (dataDir) => path.join(dataDir, "uploaders.json");

const snapshots = (dataDir) => path.join(dataDir, "snapshots");
const reportFile = (dataDir, id) => path.join(snapshots(dataDir), id + ".json");
const uploader = (record) => typeof record === "string" ? { key: record } : record;
const uploaderIds = (dataDir) => Object.keys(fileJSON(uploaderFile(dataDir), {})).filter(isLedgerId);
const registeredUploader = (dataDir, id) => uploader(fileJSON(uploaderFile(dataDir), {})[validLedger(id)]);

function connectionInfo(dataDir, id) {
  const entry = registeredUploader(dataDir, id);
  if (!entry) return null;
  const report = fileJSON(reportFile(dataDir, id), null);
  const connection = report?._connection;
  const current = connection?.requestId === entry.requestId ? connection : null;
  const autoSync = current ? latestAutoSync(entry, current) : undefined;
  return {
    name: entry.name || report?.name,
    autoSyncPreference: autoSync ?? entry.autoSyncStatus?.value ?? entry.autoSync,
    autoSync: autoSync ?? entry.autoSyncStatus?.value ?? (entry.requestId ? false : undefined),
    agents: current?.agents,
    receipt: report?._enrollment?.requestId === entry.requestId ? report?._enrollment : undefined,
  };
}

function changeUploader(dataDir, id, publicFile) {
  validLedger(id);
  let publicKey;
  if (publicFile) {
    const key = crypto.createPublicKey(fs.readFileSync(publicFile));
    if (key.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 public key.");
    publicKey = key.export({ type: "spki", format: "pem" });
  }
  withUploadLock(dataDir, () => {
    const file = uploaderFile(dataDir);
    const uploaders = readJSON(file, {});
    const current = uploader(uploaders[id]);
    if (current?.key !== publicKey) {
      fs.rmSync(path.join(snapshots(dataDir), id + ".pending"), { force: true });
    }
    if (!publicKey) delete uploaders[id];
    else if (!current || typeof uploaders[id] === "string") uploaders[id] = publicKey;
    else if (current.key !== publicKey) {
      uploaders[id] = { key: publicKey, range: current.range, name: current.name, autoSync: current.autoSync };
    }
    writeJSON(file, uploaders);
  });
}

function registerUploader(dataDir, id, publicKey, options = {}) {
  validLedger(id);
  const key = crypto.createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 public key.");
  const normalized = key.export({ type: "spki", format: "pem" });
  return withUploadLock(dataDir, () => {
    const file = uploaderFile(dataDir);
    const uploaders = readJSON(file, {});
    const stored = uploaders[id];
    const current = uploader(stored);
    const { replace, requestId, expires, name, autoSync } = options;
    if (replace ? (!current || current.key !== replace.key || current.requestId !== replace.requestId)
      : (current && current.key !== normalized)) {
      throw new HttpError(409, "此账本已有其他上报密钥。");
    }
    const range = stricterRange(current?.range, options.range);
    if (!requestId && range) throw new HttpError(409, "Update the device CLI to preserve its history limit.");
    if (requestId) fs.rmSync(path.join(snapshots(dataDir), id + ".pending"), { force: true });
    const entry = requestId ? { key: normalized, requestId, expires, name, range, autoSync } : stored ?? normalized;
    uploaders[id] = entry;
    writeJSON(file, uploaders);
    return uploader(entry);
  });
}

function readIncoming(dataDir, { from, to } = {}) {
  const dir = snapshots(dataDir);
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const uploaders = fileJSON(uploaderFile(dataDir), {});
  return files
    .filter((file) => file.endsWith(".json") && isLedgerId(file.slice(0, -5)))
    .map((file) => fileJSON(path.join(dir, file), null))
    .filter(Boolean)
    .map(({ _snapshot, _connection, _enrollment, ...report }) => redactSnapshotModels({
      ...report,
      ...(_connection?.range ? { historyStart: _connection.range.start } : {}),
      signedAuthorized: Object.hasOwn(uploaders, report.ledger_id),
      ...(from || to ? { rows: report.rows.filter(({ date }) => (!from || date >= from) && (!to || date <= to)) } : {}),
    }));
}

const signaturePrefix = (id, method = "PUT") => Buffer.from((
  method === "PATCH" ? "aiusage-device-connection-v1\n"
    : method === "GET" ? "aiusage-prices-v1\n"
      : "aiusage-daily-snapshot-v1\n"
) + id + "\n");
const validSentAt = (sentAt) => Number.isSafeInteger(sentAt) && sentAt > 0 && sentAt <= Date.now() + 5 * 60_000;

function latestAutoSync(entry, connection) {
  const status = entry.autoSyncStatus;
  return status && status.sentAt >= connection.sentAt ? status.value : connection.autoSync;
}

function saveConnectionStatus(dataDir, id, entry, body) {
  const status = parseObject(body);
  const { requestId, autoSync, sentAt } = status;
  if (!entry.requestId || entry.requestId !== requestId) {
    throw new HttpError(403, "This request does not match the active device enrollment.");
  }
  if (Object.keys(status).length !== 3 || typeof autoSync !== "boolean" || !validSentAt(sentAt)) {
    throw new HttpError(400, "Invalid signed device status.");
  }
  const current = fileJSON(reportFile(dataDir, id), null)?._connection;
  const pending = fileJSON(path.join(snapshots(dataDir), id + ".pending"), null)?._connection;
  const activeTime = (value) => value?.requestId === requestId ? value.sentAt : 0;
  if (sentAt <= Math.max(activeTime(current), activeTime(pending), entry.autoSyncStatus?.sentAt ?? 0)) {
    return { updated: false };
  }
  const file = uploaderFile(dataDir);
  const uploaders = readJSON(file, {});
  uploaders[id] = { ...entry, autoSyncStatus: { value: autoSync, sentAt } };
  writeJSON(file, uploaders);
  return { updated: true };
}

function parseSnapshot(id, body, localId) {
  const value = parseObject(body);
  const { name, revision, lastSync, rows, hourly, hourlyTools, hourlyModelCosts, earlierHourly, hourlyCache,
    taskSessions, base } = value;
  if (typeof name !== "string" || !name.trim() || name.length > 100 ||
      /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name) || !Array.isArray(rows) ||
      (base !== undefined && (value.version !== 2 || !value.window || typeof base?.lastSync !== "string" ||
        !Number.isSafeInteger(base.revision))) ||
      rows.some((row) => typeof row?.costPartial !== "boolean")) {
    throw new HttpError(400, "用量快照格式无效。");
  }
  let layout;
  try {
    layout = validateReceivedSnapshot(value, { version: value.version, ledgerId: id, localId });
  } catch {
    throw new HttpError(400, "用量快照格式无效。");
  }
  const retained = rows.map(({ date, source, totalTokens, costUSD, costPartial,
    credits, requests, tokenPlanRequests, modelTokens, modelCosts, cache, sessionUsage, sessionMetrics }) =>
    ({ date, source, totalTokens, costUSD, costPartial, credits, requests, tokenPlanRequests, modelTokens, modelCosts,
      cache, sessionUsage, sessionMetrics }));
  let connection;
  if (value.connection !== undefined) {
    try {
      const { requestId, range, agents, autoSync, sentAt } = value.connection;
      if (Object.keys(value.connection).length < 2 ||
          Object.keys(value.connection).some((key) => !["requestId", "range", "agents", "autoSync", "sentAt"].includes(key)) ||
          (requestId !== undefined && !isRequestId(requestId)) || !validRange(range) ||
          (autoSync !== undefined && typeof autoSync !== "boolean") || !validSentAt(sentAt)) throw Error("Invalid connection metadata.");
      connection = { requestId, range, agents: agents === undefined ? undefined : agentStatuses(agents), autoSync, sentAt };
    } catch {
      throw new HttpError(400, "Invalid signed device metadata.");
    }
  }
  return { report: { ledger_id: id, name, revision, lastSync, rows: retained,
    hourly, hourlyTools, hourlyModelCosts, earlierHourly, hourlyCache,
    ...(taskSessions !== undefined ? { taskSessions } : {}) }, layout, connection, base };
}

const hasHourlyUsage = (hour) => hour.totalTokens !== 0 || hour.costUSD !== 0 || hour.costPartial;

function checkConnection(entry, report, connection) {
  const bound = entry.range;
  const range = connection?.range;
  if (bound && (!range || range.since < bound.since || range.start < bound.start)) {
    throw new HttpError(403, "This device requires a signed history limit.");
  }
  const beforeCutoff = (hour) => Date.parse(hour.start) < range.start;
  if (range && (report.rows.some(({ date, sessionUsage, sessionMetrics }) => date < range.since ||
    sessionUsage?.some(row => row.lastActive < range.start) ||
    sessionMetrics?.some(row => row.dayStart < range.start)) ||
    report.taskSessions?.some((item) =>
      (item.lastAt > 0 && item.lastAt < range.start) ||
      (item.firstAt > 0 && item.firstAt < range.start) ||
      Object.keys(item.turns ?? {}).some((date) =>
        date < range.since || Date.parse(date + "T00:00:00") < range.start)) ||
    report.earlierHourly?.some((hour) => beforeCutoff(hour) && hasHourlyUsage(hour)) ||
    report.hourly?.some((hour, index) => beforeCutoff(hour) && (hasHourlyUsage(hour) ||
      report.hourlyCache?.[index] || report.hourlyTools?.[index].length ||
      Object.keys(report.hourlyModelCosts?.[index] ?? {}).length)))) {
    throw new HttpError(400, "The snapshot exceeds the signed history limit.");
  }
  if (entry.requestId && connection?.requestId && entry.requestId !== connection.requestId) {
    throw new HttpError(409, "The device enrollment changed. Link this device again.");
  }
}

function saveSnapshot(dataDir, { report, layout, connection, base }, entry) {
  const file = reportFile(dataDir, report.ledger_id);
  const pending = path.join(snapshots(dataDir), report.ledger_id + ".pending");
  const previous = readJSON(file, null);
  const staged = readJSON(pending, null);
  checkConnection(entry, report, connection);
  if (entry.name) report.name = entry.name;
  const linked = connection?.requestId && connection.requestId === entry.requestId;
  const first = linked && previous?._connection?.requestId !== entry.requestId;
  if (base && (first || previous?.lastSync !== base.lastSync || previous?.revision !== base.revision)) {
    throw new HttpError(409, "Send a full snapshot to refresh this dashboard.", "SNAPSHOT_BASE_MISSING");
  }
  if (first && entry.autoSync === false && !entry.autoSyncStatus?.value) connection.autoSync = false;
  const order = previous ? compareVersion(report, previous) : 1;
  if (first && (order < 0 || (layout.window && !layout.part))) {
    throw new HttpError(409, "Send a current full snapshot for this enrollment.");
  }
  const partsIdentity = (item) => JSON.stringify([item?.requestId, item?.range]);
  if (layout.part && staged && compareVersion(report, staged) === 0 &&
      partsIdentity(staged._connection) !== partsIdentity(connection)) {
    throw new HttpError(409, "Signed device metadata changed during the upload.");
  }
  let accepted;
  try {
    // A new signed history boundary must also apply to cached task metadata.
    const prior = first ? null : previous;
    const limit = connection?.range;
    const oldLimit = prior?._connection?.range;
    const narrowed = limit && (!oldLimit || limit.start > oldLimit.start || limit.since > oldLimit.since);
    accepted = acceptSnapshot(prior && narrowed ? { ...prior, taskSessions: undefined } : prior, staged, report, layout);
  } catch (error) {
    if (error instanceof SnapshotConflict) throw new HttpError(409, error.message);
    throw error;
  }
  const last = !layout.part || (accepted.complete && layout.part.index === layout.part.count - 1);
  const metadata = linked || (connection && !entry.requestId);
  const current = previous?._connection;
  const updateMetadata = metadata && last && (first ||
    (order >= 0 && connection.sentAt > (current?.sentAt ?? 0)));
  let enrollment = previous?._enrollment;
  if (first && accepted.report && entry.expires > Date.now()) {
    const hasUsage = accepted.report.rows.length || accepted.report.hourly?.some(hasHourlyUsage) ||
      accepted.report.earlierHourly?.some(hasHourlyUsage);
    enrollment = { requestId: entry.requestId, status: hasUsage ? "synced" : "empty",
      name: accepted.report.name, agents: connection.agents, autoSync: latestAutoSync(entry, connection) ?? false };
  }
  if (accepted.report || updateMetadata) {
    writeJSON(file, { ...(accepted.report ?? previous), ...(accepted.report ? { receivedAt: new Date().toISOString() } : {}),
      _connection: updateMetadata ? connection : current, _enrollment: enrollment });
  }
  if (accepted.stage) writeJSON(pending, { ...accepted.stage, _connection: connection });
  else if (accepted.stage === null) fs.rmSync(pending, { force: true });
  const priceVersion = last ? safePriceVersion() : null;
  return {
    updated: !!accepted.report,
    ...(layout.part ? { accepted: accepted.accepted, complete: accepted.complete } : {}),
    ...(priceVersion ? { priceVersion } : {}),
  };
}

function localHost(host) {
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? "");
}

function snapshotLedger(pathname) {
  const id = pathname.startsWith(root) ? pathname.slice(root.length, -"/daily-snapshot".length) : "";
  return isLedgerId(id) && pathname === root + id + "/daily-snapshot" ? id : null;
}

const isSnapshotPath = (pathname) => snapshotLedger(pathname) !== null;

function pricesLedger(pathname) {
  const id = pathname.startsWith(root) ? pathname.slice(root.length, -"/prices".length) : "";
  return isLedgerId(id) && pathname === root + id + "/prices" ? id : null;
}

const isPricesPath = (pathname) => pricesLedger(pathname) !== null;

function localLedgerId() {
  const { dbPath, openLedger } = require("../lib/ledger-store.js");
  if (!fs.existsSync(dbPath())) return null;
  const db = openLedger();
  try {
    return db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
  } finally {
    db.close();
  }
}

function createReceiverHandler({ dataDir, origin, trustedProxy = false }) {
  const publicOrigin = origin ? new URL(origin) : null;
  const uploaders = uploaderFile(dataDir);
  const failures = accessLimiter();
  const maxFailures = 8;
  let active = 0;
  return async function handle(req, res) {
    const transport = requestTransport(req, publicOrigin, trustedProxy);
    if (!transport) throw new HttpError(403, "请使用配置的上报地址。");
    const snapshotId = snapshotLedger(req.url);
    const pricesId = req.method === "GET" ? pricesLedger(req.url) : null;
    const id = pricesId ?? snapshotId;
    if ((!pricesId && !["PUT", "PATCH"].includes(req.method)) || !id) throw new HttpError(404, "找不到该接口。");
    const limit = req.method === "PATCH" ? 1024 : maxSnapshotBytes;
    const encoding = req.headers["content-encoding"] || "identity";
    if (encoding !== "identity" && !(encoding === "gzip" && req.method === "PUT")) {
      throw new HttpError(415, "Unsupported snapshot encoding.");
    }
    if (req.method !== "GET") checkBodyHeaders(req, limit);
    if (active >= 2) throw rateError("上报繁忙，请稍后重试。", 1);
    const supplied = req.headers["x-aiusage-signature"];
    const record = fileJSON(uploaders, {})[id];
    const entry = uploader(record);
    const key = entry?.key;
    // Separate senders behind an unidentified proxy without storing arbitrary unknown ledger IDs.
    const source = transport.client === "proxy" ? "proxy:" + (key ? id : "unknown") : transport.client;
    function invalid() {
      failures(source, maxFailures);
      throw new HttpError(401, "来源签名无效。");
    }
    failures.check(source, maxFailures);
    if (!key || typeof supplied !== "string" || !/^[\w-]{86}$/.test(supplied)) invalid();
    if (pricesId) {
      const ts = req.headers["x-aiusage-timestamp"];
      const ms = Number(ts);
      if (typeof ts !== "string" || !/^\d+$/.test(ts) || !validSentAt(ms) || ms < Date.now() - 5 * 60_000) invalid();
      const prefix = signaturePrefix(id, "GET");
      if (!crypto.verify(null, Buffer.concat([prefix, Buffer.from(ts)]), key, Buffer.from(supplied, "base64url"))) invalid();
      json(res, 200, priceBundle());
      return;
    }
    if (entry.range && req.headers["x-aiusage-connection"] !== "1") {
      throw new HttpError(403, "Update the reporting client to preserve this device's history limit.");
    }
    if ((entry.requestId || req.method === "PATCH") && !transport.secure) {
      throw new HttpError(403, "Use the dashboard HTTPS origin.");
    }
    active++;
    try {
      const prefix = signaturePrefix(id, req.method);
      const signed = await readBody(req, limit, prefix);
      if (!crypto.verify(null, signed, key, Buffer.from(supplied, "base64url"))) invalid();
      // Verify the wire bytes before decompressing. Both forms have the same hard limit.
      let body = signed.subarray(prefix.length);
      if (encoding === "gzip") {
        try { body = gunzipSync(body, { maxOutputLength: limit }); }
        catch (error) {
          if (error.code === "ERR_BUFFER_TOO_LARGE") throw new HttpError(413, "Snapshot too large.");
          throw new HttpError(400, "Invalid compressed snapshot.");
        }
      }
      const receipt = withUploadLock(dataDir, () => {
        // Authorization may have changed while the request was in flight.
        const current = uploader(readJSON(uploaders, {})[id]);
        if (current?.key !== key || current.requestId !== entry.requestId) invalid();
        return req.method === "PATCH" ? saveConnectionStatus(dataDir, id, current, body)
          : saveSnapshot(dataDir, parseSnapshot(id, body, localLedgerId()), current);
      });
      res.setHeader("X-Aiusage-Snapshot", "compact-v1");
      json(res, 200, receipt);
    } finally {
      active--;
    }
  };
}

function createReceiver(options) {
  const handle = createReceiverHandler(options);
  const origin = options.origin ? new URL(options.origin) : null;
  return http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    const context = startRequest(req, res);
    const transport = requestTransport(req, origin, options.trustedProxy);
    if (!transport) {
      fail(res, new HttpError(403, "请使用配置的上报地址。"));
      return;
    }
    context.transport = transport.secure ? "https" : "loopback";
    if (transport.secure) res.setHeader("Strict-Transport-Security", "max-age=86400");
    if (req.method === "GET" && req.url === "/health") {
      context.path = "/health";
      json(res, 200, { ok: true });
      return;
    }
    if (isSnapshotPath(req.url)) context.path = "/api/v1/ledgers/:id/daily-snapshot";
    else if (isPricesPath(req.url)) context.path = "/api/v1/ledgers/:id/prices";
    handle(req, res).catch((error) => fail(res, error));
  });
}

function readSigningKey(file, passphrase) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (fs.lstatSync(file).isSymbolicLink()) throw Object.assign(Error("Use a regular signing key file."), { code: "ELOOP" });
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  let pem;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077))) {
      throw Error("Use an owner-only signing key file (chmod 600).");
    }
    pem = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  if (!pem.startsWith("-----BEGIN ENCRYPTED PRIVATE KEY-----")) {
    throw Error("Use an encrypted signing key generated by node dashboard/cli.js keygen.");
  }
  let key;
  try {
    key = crypto.createPrivateKey({ key: pem, passphrase });
  } catch {
    throw Error("Could not unlock the signing key. Check the passphrase and key file.");
  }
  if (key.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 private key.");
  return key;
}

function uploadState(target) {
  const { dbPath } = require("../lib/ledger-store.js");
  return path.join(path.dirname(dbPath()), "sent-snapshots", crypto
    .createHash("sha256").update(target.origin).digest("hex"));
}

function rememberConnection(base, id, changes, { markSend = false, onlyLinked = false, legacyDashboard = false } = {}) {
  const file = uploadState(new URL(base)) + ".connection.json";
  return withUploadLock(path.dirname(file), () => {
    const connections = readJSON(file, {});
    const previous = connections[id];
    if (onlyLinked && !previous?.requestId) return null;
    if (previous && !validRange(previous.range)) throw Error("Invalid saved device history limit.");
    const next = { ...previous, ...changes, range: stricterRange(previous?.range, changes.range) };
    if (legacyDashboard && next.range) {
      next.upgradeRequired = true;
      next.autoSync = false;
    }
    if (markSend && next.upgradeRequired) {
      throw Object.assign(Error("Update the dashboard before uploading restricted history."),
        { code: "DEVICE_ENROLLMENT_UPGRADE_REQUIRED" });
    }
    if (markSend) next.sentAt = Math.max(Date.now(), (previous?.sentAt ?? 0) + 1);
    connections[id] = next;
    writeJSON(file, connections);
    return next;
  });
}

async function pushSnapshot(base, keyFile, passphrase, options = {}) {
  const target = new URL(base);
  if ((target.protocol !== "https:" && !(target.protocol === "http:" && localHost(target.host))) ||
      target.username || target.password || target.search || target.hash || target.pathname !== "/") {
    throw Error("Use an HTTPS receiver origin, such as https://usage-upload.example.com.");
  }
  const key = readSigningKey(keyFile, passphrase);
  const { get, openLedger } = require("../lib/ledger-store.js");
  const { summarizeRowCost } = require("../lib/ledger-query.js");
  const statePath = uploadState(target) + ".json";
  const connectionPath = uploadState(target) + ".connection.json";
  const db = openLedger();
  try {
    if (!get(db, "last_sync")) throw Error("Collect local usage with abacat ledger sync first.");
    const id = validLedger(db.prepare("SELECT ledger_id FROM identity").get().ledger_id);
    const { since, cutoff, requestId, autoSync, agents, name: customName } = options;
    if (requestId !== undefined && !isRequestId(requestId)) throw Error("Invalid device enrollment ID.");
    const range = cutoff != null ? { since, start: cutoff } : since == null ? null : historyRange(since);
    if (!validRange(range)) throw Error("Invalid device history limit.");
    if (autoSync !== undefined && typeof autoSync !== "boolean") throw Error("Invalid automatic sync setting.");
    const statuses = agents === undefined ? undefined : agentStatuses(agents);
    const changes = {
      ...(range ? { range } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(autoSync !== undefined ? { autoSync } : {}),
      ...(customName !== undefined ? { name: deviceName(customName, 100) } : {}),
    };
    const savedLink = (Object.keys(changes).length || readJSON(connectionPath, {})[id]) &&
      rememberConnection(target, id, changes, { markSend: true });
    if (savedLink && !validRange(savedLink.range)) throw Error("Invalid saved device history limit.");
    if (savedLink?.requestId && target.protocol !== "https:") throw Error("Use the dashboard HTTPS origin.");
    const name = savedLink?.name || friendlyName();
    const connection = savedLink || statuses ? { requestId: savedLink?.requestId, range: savedLink?.range ?? null,
      autoSync: savedLink?.autoSync, agents: statuses, sentAt: savedLink?.sentAt ?? Date.now() } : undefined;
    const saved = readJSON(statePath, {});
    const scope = JSON.stringify([connection?.requestId, connection?.range]);
    const signer = crypto.createHash("sha256").update(crypto.createPublicKey(key)
      .export({ type: "spki", format: "der" })).digest("hex");
    const previous = saved.id === id && (!saved.signer || saved.signer === signer) &&
      (saved.scope === scope || (!saved.scope && !savedLink)) ? saved : {};
    const filter = (report) => {
      if (report.rulesPending) {
        throw Object.assign(Error("Rebuild the local ledger before uploading usage."), { code: "DEVICE_RULES_PENDING" });
      }
      return filterHistory(report, connection?.range);
    };
    function encode(report, version, window, part) {
      const rows = report.rows.map(({ date, source, totalTokens, credits, requests,
        tokenPlanRequests, modelTokens, modelCosts, cache, sessionUsage, sessionMetrics, ...row }) => ({
        date, source, totalTokens, credits, requests, tokenPlanRequests, modelTokens, modelCosts, cache, sessionUsage, sessionMetrics,
        ...summarizeRowCost({ source, requests, ...row }),
      }));
      return Buffer.from(JSON.stringify({ version, ledger_id: id, name, lastSync: report.lastSync,
        revision: report.revision, rows, hourly: report.hourly, hourlyTools: report.hourlyTools,
        ...(version === 2 && window && previous.checkpoint ?
          { base: { lastSync: previous.lastSync, revision: previous.revision } } : {}),
        hourlyModelCosts: report.hourlyModelCosts, earlierHourly: report.earlierHourly,
        hourlyCache: report.hourlyCache, ...(report.taskSessions ? { taskSessions: report.taskSessions } : {}),
        connection,
        ...(version >= 2 ? { window } : {}), ...(part ? { part } : {}) }));
    }
    const endpoint = new URL(root + id + "/daily-snapshot", target);
    const send = (body, compressed) => {
      const current = readJSON(connectionPath, {})[id];
      if (JSON.stringify([current?.requestId, current?.range ?? connection?.range]) !== scope) {
        throw Error("Device history settings changed. Retry the upload.");
      }
      return fetch(endpoint, {
        method: "PUT",
        body,
        headers: {
          "Content-Type": "application/json",
          ...(compressed ? { "Content-Encoding": "gzip" } : {}),
          "X-Aiusage-Signature": crypto.sign(null, Buffer.concat([signaturePrefix(id), body]), key).toString("base64url"),
          ...(connection ? { "X-Aiusage-Connection": "1" } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    };
    let legacyEncoding = previous.plainUntil > Date.now();
    async function upload({ body }) {
      if (!legacyEncoding && target.protocol === "https:" && body.length >= 64 * 1024) {
        const response = await send(gzipSync(body, { level: 3 }), true);
        if (![400, 415].includes(response.status)) return response;
        await response.body?.cancel();
        legacyEncoding = true;
      }
      return send(body, false);
    }
    const plan = (prior) => snapshotPayload(db, prior, encode, 2, maxSnapshotBytes, filter, { compact: true });
    let payload = plan(previous);
    let first = await upload(payload.parts[0]);
    // A restored or downgraded receiver may no longer have the acknowledged
    // base. Old receivers also accept a small window without checking its base.
    if (previous.checkpoint && !payload.full && (first.status === 409 ||
        (first.ok && first.headers.get("X-Aiusage-Snapshot") !== "compact-v1"))) {
      await first.body?.cancel();
      payload = plan({});
      first = await upload(payload.parts[0]);
    }
    if (first.status === 400 && payload.version === 2 && !(previous.protocol >= 2) && !connection?.requestId) {
      await first.body?.cancel();
      payload = snapshotPayload(db, previous, encode, 1, maxSnapshotBytes, filter);
      first = await upload(payload.parts[0]);
    }
    let updated = false;
    let remotePriceVersion;
    for (const [index, chunk] of payload.parts.entries()) {
      const response = index === 0 ? first : await upload(chunk);
      if (!response.ok) {
        if (!response.bodyUsed) await response.body?.cancel();
        throw Error("Snapshot upload rejected (HTTP " + response.status + ").");
      }
      const receipt = await response.json();
      const last = index === payload.parts.length - 1;
      if (typeof receipt.updated !== "boolean" || (payload.version === 3 &&
          (receipt.accepted !== true || (last && receipt.complete !== true)))) {
        throw Error("Invalid snapshot receipt.");
      }
      if (last && validVersion(receipt.priceVersion)) remotePriceVersion = receipt.priceVersion;
      updated ||= receipt.updated;
    }
    let priceSync;
    let syncedPriceVersion = previous.priceVersion;
    if (options.syncPrices !== false && remotePriceVersion && remotePriceVersion !== previous.priceVersion) {
      try {
        const ts = String(Date.now());
        const signature = crypto.sign(null, Buffer.concat([signaturePrefix(id, "GET"), Buffer.from(ts)]), key).toString("base64url");
        const priceResponse = await fetch(new URL(root + id + "/prices", target), {
          method: "GET",
          headers: { "X-Aiusage-Timestamp": ts, "X-Aiusage-Signature": signature },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        if (priceResponse.ok) {
          priceSync = applyPriceBundle(await priceResponse.json());
          syncedPriceVersion = priceSync.version;
        } else {
          await priceResponse.body?.cancel();
        }
      } catch {
        // Price sync is best-effort so snapshot uploads remain unaffected.
      }
    }
    if (updated || !previous.revision || payload.version === 3 ||
        (payload.full && compareVersion(payload.report, previous) === 0) ||
        syncedPriceVersion !== previous.priceVersion) {
      const next = { id, scope, signer, lastSync: payload.report.lastSync, revision: payload.report.revision,
        protocol: payload.version, fullAt: payload.full ? Date.now() : previous.fullAt,
        ...(legacyEncoding ? { plainUntil: previous.plainUntil > Date.now() ? previous.plainUntil : Date.now() + 86_400_000 } : {}),
        ...(updated && first.headers?.get("X-Aiusage-Snapshot") === "compact-v1" ? { checkpoint: payload.checkpoint } : {}),
        ...(syncedPriceVersion ? { priceVersion: syncedPriceVersion } : {}) };
      withUploadLock(path.dirname(statePath), () => {
        const latest = readJSON(statePath, {});
        if (latest.id !== id || latest.scope !== scope || !latest.lastSync || compareVersion(next, latest) >= 0) {
          if (latest.id === id && latest.scope === scope) next.fullAt = Math.max(next.fullAt ?? 0, latest.fullAt ?? 0) || undefined;
          writeJSON(statePath, next);
        }
      });
    }
    return { updated, ...(priceSync ? { priceSync } : {}) };
  } finally {
    db.close();
  }
}

async function updateConnection(base, keyFile, passphrase, { autoSync } = {}) {
  const target = new URL(base);
  if (target.protocol !== "https:" || target.username || target.password || target.search || target.hash ||
      target.pathname !== "/" || typeof autoSync !== "boolean") throw Error("Invalid device status update.");
  const { openLedger } = require("../lib/ledger-store.js");
  const db = openLedger();
  let id;
  try {
    id = validLedger(db.prepare("SELECT ledger_id FROM identity").get().ledger_id);
  } finally {
    db.close();
  }
  const connection = rememberConnection(target, id, { autoSync }, { markSend: true, onlyLinked: true });
  if (!connection) return { updated: false };
  const { requestId, sentAt } = connection;
  const body = Buffer.from(JSON.stringify({ requestId, autoSync, sentAt }));
  const key = readSigningKey(keyFile, passphrase);
  const signature = crypto.sign(null, Buffer.concat([signaturePrefix(id, "PATCH"), body]), key).toString("base64url");
  const response = await fetch(new URL(root + id + "/daily-snapshot", target), {
    method: "PATCH", body, headers: { "Content-Type": "application/json", "X-Aiusage-Connection": "1",
      "X-Aiusage-Signature": signature }, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error("Device status update rejected (HTTP " + response.status + ").");
  }
  const receipt = await response.json();
  if (typeof receipt.updated !== "boolean") throw Error("Invalid device status receipt.");
  return receipt;
}

module.exports = {
  changeUploader, connectionInfo, createReceiver, createReceiverHandler, isPricesPath, isSnapshotPath, keypair, pushSnapshot,
  readIncoming, readSigningKey, registerUploader, registeredUploader, rememberConnection, updateConnection, uploaderIds,
};
