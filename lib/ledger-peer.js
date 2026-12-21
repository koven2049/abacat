"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { dbPath, openLedger, get, put } = require("./ledger-store.js");
const { normalizeSince } = require("./ledger-query.js");
const {
  acceptSnapshot, compareVersion, maxSnapshotBytes, redactSnapshotModels, snapshotPayload, validateReceivedSnapshot,
} = require("./snapshot.js");
const { fileJSON } = require("./file-json.js");
const { applyPriceBundle, safePriceVersion, validVersion } = require("./price-sync.js");
const configPath = () => path.join(path.dirname(dbPath()), "peers.json");
const validId = (id) => typeof id === "string" &&
  /^[a-zA-Z0-9_][\w.-]*(?:@[a-zA-Z0-9][\w.-]*)?$/.test(id);
const validHostName = (name) => typeof name === "string" && name.length <= 255 &&
  !!name.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name);

function validateConfig(config) {
  if (!validId(config?.id)) throw Error("Set a local peer ID such as user@host.");
  const { pushTo, receiveFrom = [] } = config;
  if (!Array.isArray(receiveFrom) || !receiveFrom.every(validId) || receiveFrom.includes(config.id))
    throw Error("receiveFrom must list peer IDs distinct from this account's ID.");
  if (pushTo !== undefined) {
    if (!validId(pushTo?.ssh) || !pushTo.ssh.includes("@"))
      throw Error("Set the SSH destination as user@host.");
    if (pushTo.taskNames !== undefined && typeof pushTo.taskNames !== "boolean")
      throw Error("Set taskNames to true or false for the SSH destination.");
    if (pushTo.toolStats !== undefined && typeof pushTo.toolStats !== "boolean")
      throw Error("Set toolStats to true or false for the SSH destination.");
    if (pushTo.port !== undefined &&
        (!Number.isInteger(pushTo.port) || pushTo.port < 1 || pushTo.port > 65535))
      throw Error("Set the SSH port to an integer between 1 and 65535.");
    const cli = pushTo.cli;
    if (cli !== undefined && (typeof cli !== "string" || !path.isAbsolute(cli) || /[\x00-\x1f\x7f]/.test(cli)))
      throw Error("Set the remote CLI to an absolute path, or leave it unset to search PATH.");
  }
  return config;
}

function readPeerConfig() {
  const file = configPath();
  try {
    const config = fileJSON(file, null);
    return config === null ? null : structuredClone(validateConfig(config));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    const detail = error instanceof SyntaxError ? "Invalid JSON." : error.message;
    throw Error(`${file}: ${detail}`);
  }
}

function writePeerConfig(config) {
  validateConfig(config);
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function preferredPeerCli(cli) {
  const standard = /^\/(?:usr\/local\/bin|(?:Users|home)\/(?!\.{1,2}\/)[^/]+\/\.local\/bin)\/aiusage$/;
  return standard.test(cli) ? path.posix.join(path.posix.dirname(cli), "abacat") : cli;
}

const defaultRemoteCommand = 'peer_cli="$(command -v abacat || true)"; ' +
  'if [ -z "$peer_cli" ]; then ' +
  'for candidate in "$HOME/.local/bin/abacat" /usr/local/bin/abacat ' +
  '"$HOME/.local/share/aiusage-dashboard/scripts/usage.sh" ' +
  '"$HOME/.local/share/abacat-client/scripts/usage.sh" ' +
  '"$(command -v aiusage || true)" "$HOME/.local/bin/aiusage" /usr/local/bin/aiusage; do ' +
  'if [ -n "$candidate" ] && [ -f "$candidate" ] && [ -x "$candidate" ]; then peer_cli="$candidate"; break; fi; ' +
  'done; fi; "${peer_cli:-abacat}"';

function remoteCommand(cli) {
  if (!cli) return defaultRemoteCommand;
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const preferred = preferredPeerCli(cli);
  if (preferred === cli) return quote(cli);
  // Choose before reading stdin. A broken installation must fail without replaying the push.
  return `peer_cli=${quote(preferred)}; ` +
    `if [ ! -e "$peer_cli" ] && [ ! -L "$peer_cli" ]; then peer_cli=${quote(cli)}; fi; "$peer_cli"`;
}

function sshArgs(config, mode = "push") {
  validateConfig(config);
  const { ssh, port, cli } = config.pushTo;
  const subcommand = mode === true || mode === "test" ? " peers push --help"
    : mode === "prices" ? " ledger export-prices " + config.id
      : " ledger receive-peer " + config.id;
  return [
    "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=8",
    "-oClearAllForwardings=yes", "-oForwardAgent=no", ...(port ? ["-p", String(port)] : []),
    "--", ssh, remoteCommand(cli) + subcommand,
  ];
}

function runSsh(args, timeout, input) {
  return spawnSync("ssh", args, {
    input, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 65536,
  });
}

function testPeerConnection(config) {
  const result = runSsh(sshArgs(config, true), 12000);
  return !result.error && result.status === 0 && /^Usage: (?:abacat|aiusage) peers push[ \t]*$/m.test(result.stdout);
}

// Each grant applies only to the final SSH envelope. Neither extension can
// displace usage, leak into another transport or silently acknowledge itself.
function attachPrivateData(db, payload, { taskNames, toolStats }) {
  if (payload.version < 2 || (taskNames === undefined && toolStats === undefined)) return;
  const last = payload.parts.at(-1);
  const snapshot = JSON.parse(last.body);
  function attach(key, value) {
    snapshot[key] = value;
    const body = Buffer.from(JSON.stringify(snapshot));
    if (body.length <= maxSnapshotBytes) last.body = body;
    else delete snapshot[key];
  }
  if (taskNames !== undefined && (!taskNames || snapshot.report.taskSessions)) {
    attach("taskNames", taskNames ? require("./task-history.js").taskNames(db, snapshot.report.taskSessions) : null);
  }
  if (toolStats !== undefined) {
    try {
      attach("toolStats", toolStats ? require("./peer-tools.js").toolSnapshot(db, snapshot.report) : null);
    } catch {
      // The sender surfaces a missing acknowledgement even if usage succeeded.
    }
  }
}

function sendPeerReport(db, config, previous) {
  if (!get(db, "last_sync")) throw Error("Collect local usage with abacat ledger sync first.");
  const target = config.pushTo.ssh;
  const args = sshArgs(config);
  const hostName = os.hostname();
  const encode = (report, version, window, part) => Buffer.from(JSON.stringify({
    version, report: { ...report, ...(validHostName(hostName) ? { hostName } : {}),
      ...(version >= 2 ? { window } : {}), ...(part ? { part } : {}) },
  }));
  const send = ({ body }) => runSsh(args, 45000, body);
  let payload = snapshotPayload(db, previous, encode);
  const names = config.pushTo.taskNames;
  const tools = config.pushTo.toolStats;
  attachPrivateData(db, payload, config.pushTo);
  let first = send(payload.parts[0]);
  if (payload.version === 2 && !(previous.protocol >= 2) && first.status !== 0 &&
      /Invalid peer daily report/.test(first.stderr ?? "")) {
    payload = snapshotPayload(db, previous, encode, 1);
    first = send(payload.parts[0]);
  }
  let receiver;
  let confirmed = true;
  let updated = false;
  let namesConfirmed = false;
  let toolsConfirmed = false;
  let remotePriceVersion;
  for (const [index, chunk] of payload.parts.entries()) {
    const result = index === 0 ? first : send(chunk);
    if (result.error || result.status !== 0) {
      const code = result.error?.code ?? result.status ?? result.signal;
      throw Error("SSH to " + target + " failed (" + code + ")");
    }
    let receipt;
    try { receipt = JSON.parse(result.stdout); } catch {}
    const last = index === payload.parts.length - 1;
    if (!validId(receipt?.receiver) || (receiver && receiver !== receipt.receiver) ||
        receipt.peer !== config.id || typeof receipt.updated !== "boolean" ||
        !(Date.parse(receipt.lastSync) >= Date.parse(payload.report.lastSync)) ||
        (payload.version === 3 && (receipt.accepted !== true || (last && receipt.complete !== true)))) {
      throw Error("No valid receipt from " + target + ". Check the remote Abacat installation.");
    }
    receiver = receipt.receiver;
    if (last && names !== undefined) namesConfirmed = receipt.taskNames === names;
    if (last && tools !== undefined) toolsConfirmed = receipt.toolStats === tools;
    if (last && validVersion(receipt.priceVersion)) remotePriceVersion = receipt.priceVersion;
    confirmed &&= Date.parse(receipt.lastSync) === Date.parse(payload.report.lastSync) &&
      (receipt.revision === undefined || receipt.revision === payload.report.revision);
    updated ||= receipt.updated;
  }
  let priceSync;
  let syncedPriceVersion = previous.priceVersion;
  if (remotePriceVersion && remotePriceVersion !== previous.priceVersion) {
    try {
      const priceResult = runSsh(sshArgs(config, "prices"), 15000);
      if (!priceResult.error && priceResult.status === 0) {
        priceSync = applyPriceBundle(JSON.parse(priceResult.stdout));
        syncedPriceVersion = priceSync.version;
      }
    } catch {
      // Price sync is best-effort so snapshot pushes remain unaffected.
    }
  }
  return { receiver, updated, protocol: payload.version,
    ...(names !== undefined ? { namesConfirmed } : {}),
    ...(tools !== undefined ? { toolsConfirmed: confirmed && toolsConfirmed } : {}),
    ...(priceSync ? { priceSync } : {}),
    ...(syncedPriceVersion ? { priceVersion: syncedPriceVersion } : {}),
    lastSync: confirmed ? payload.report.lastSync : previous.lastSync,
    revision: confirmed ? payload.report.revision : previous.revision,
    fullAt: confirmed && payload.full ? Date.now() : previous.fullAt };
}

function matchesPushTarget(previous, config) {
  return !!config?.pushTo && previous?.target === config.pushTo.ssh &&
    previous.sender === config.id && previous.port === config.pushTo.port;
}

function pushPeerReport(db, config = readPeerConfig()) {
  if (!config?.pushTo) return null;
  const prior = JSON.parse(get(db, "peer_last_push") ?? "null");
  const target = config.pushTo.ssh;
  const priorForTarget = matchesPushTarget(prior, config) ? prior : {};
  const result = { target, sender: config.id, ...(config.pushTo.port ? { port: config.pushTo.port } : {}) };
  try {
    Object.assign(result, sendPeerReport(db, config, priorForTarget));
  } catch (error) {
    result.error = error.message;
  }
  result.at = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const latest = JSON.parse(get(db, "peer_last_push") ?? "null");
    if (matchesPushTarget(latest, config)) {
      if (result.error || (latest.lastSync && compareVersion(result, latest) < 0)) {
        for (const key of ["lastSync", "revision", "fullAt", "protocol", "priceVersion"]) result[key] = latest[key];
      } else {
        result.fullAt = Math.max(result.fullAt ?? 0, latest.fullAt ?? 0) || undefined;
        result.priceVersion ??= latest.priceVersion;
      }
    }
    put(db, "peer_last_push", JSON.stringify(result));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return result;
}

async function receivePeerReport(peer) {
  const config = readPeerConfig();
  if (!config?.receiveFrom?.includes(peer)) {
    throw Error("Allow " + peer + " on the receiving account with abacat peers setup.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxSnapshotBytes) throw Error("Peer report exceeds 16 MiB.");
    chunks.push(chunk);
  }
  let snapshot;
  try { snapshot = JSON.parse(Buffer.concat(chunks, size)); } catch {}
  const report = snapshot?.report;
  const names = snapshot?.taskNames;
  const tools = snapshot?.toolStats;
  if (report?.hostName !== undefined && !validHostName(report.hostName)) {
    throw Error("Invalid daily snapshot host name.");
  }
  const db = openLedger(true);
  try {
    const localId = db.prepare("SELECT ledger_id FROM identity").get().ledger_id;
    const layout = validateReceivedSnapshot(report, { version: snapshot?.version, localId, ssh: true });
    if (names !== undefined) {
      if (snapshot.version < 2 || (layout.part && layout.part.index !== layout.part.count - 1))
        throw Error("Private task names require the final snapshot part.");
      if (names !== null) require("./peer-task-names.js").checkTaskNames(names, report.taskSessions);
    }
    if (tools !== undefined) {
      if (snapshot.version < 2 || (layout.part && layout.part.index !== layout.part.count - 1))
        throw Error("Private tool stats require the final snapshot part.");
      if (tools !== null) require("./peer-tools.js").checkPeerTools(tools, report);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("CREATE TABLE IF NOT EXISTS peer_reports (peer TEXT PRIMARY KEY, last_sync INTEGER NOT NULL, " +
        "received_at INTEGER NOT NULL, report TEXT NOT NULL)");
      db.exec("CREATE TABLE IF NOT EXISTS peer_snapshot_staging (peer TEXT PRIMARY KEY, stage TEXT NOT NULL)");
      const matching = db.prepare("SELECT peer FROM peer_reports WHERE peer <> ? " +
        "AND json_extract(report,'$.ledger_id') = ?").get(peer, report.ledger_id);
      const stored = db.prepare("SELECT report,received_at FROM peer_reports WHERE peer = ?").get(peer);
      const previous = stored && JSON.parse(stored.report);
      const stagedRow = db.prepare("SELECT stage FROM peer_snapshot_staging WHERE peer = ?").get(peer);
      const staged = stagedRow && JSON.parse(stagedRow.stage);
      const duplicateStage = db.prepare("SELECT peer FROM peer_snapshot_staging WHERE peer <> ? " +
        "AND json_extract(stage,'$.ledger_id') = ?").get(peer, report.ledger_id);
      if (matching || duplicateStage || (previous?.ledger_id && previous.ledger_id !== report.ledger_id) ||
          (staged?.ledger_id && staged.ledger_id !== report.ledger_id)) {
        throw Error("Peer ledger ID is already assigned or has changed.");
      }
      const { window, part, _snapshot, ...received } = report;
      const accepted = acceptSnapshot(previous, staged, received, layout);
      const replay = previous && compareVersion(report, previous) === 0 && (!part || accepted.complete);
      const refresh = accepted.report || (replay && names !== undefined && previous);
      if (refresh) {
        const { checkTaskNames, storePeerTaskNames } = require("./peer-task-names.js");
        if (!accepted.report && names) checkTaskNames(names, previous.taskSessions);
        storePeerTaskNames(db, peer, refresh, names);
      }
      const toolReport = accepted.report || (replay && tools !== undefined && previous);
      if (toolReport) require("./peer-tools.js").storePeerTools(db, peer, toolReport, tools);
      if (accepted.report) {
        const receivedAt = Math.max(Date.now(), (stored?.received_at ?? 0) + 1);
        db.prepare("INSERT OR REPLACE INTO peer_reports VALUES (?,?,?,?)")
          .run(peer, Date.parse(report.lastSync), receivedAt, JSON.stringify(accepted.report));
      }
      if (accepted.stage) {
        db.prepare("INSERT OR REPLACE INTO peer_snapshot_staging VALUES (?,?)")
          .run(peer, JSON.stringify(accepted.stage));
      } else if (accepted.stage === null) {
        db.prepare("DELETE FROM peer_snapshot_staging WHERE peer=?").run(peer);
      }
      const { lastSync, revision } = accepted.report || (part ? report : previous ?? report);
      db.exec("COMMIT");
      const priceVersion = (!part || accepted.complete) ? safePriceVersion() : null;
      return { peer, receiver: config.id, updated: !!accepted.report, lastSync, revision,
        ...(refresh && names !== undefined ? { taskNames: names !== null } : {}),
        ...(toolReport && tools !== undefined ? { toolStats: tools !== null } : {}),
        ...(part ? { accepted: accepted.accepted, complete: accepted.complete } : {}),
        ...(priceVersion ? { priceVersion } : {}) };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

function hasPeerReports(db) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='peer_reports'").get();
}

function listPeerReports(db, { metadataOnly = false } = {}) {
  if (!hasPeerReports(db)) return [];
  return db.prepare(`SELECT peer,last_sync,received_at,
      json_extract(report,'$.revision') AS revision,
      json_extract(report,'$.hostName') AS hostName,
      ${metadataOnly ? "json_extract(report,'$.ledger_id') AS ledger_id" : "json_array_length(report,'$.rows') AS rows"}
    FROM peer_reports ORDER BY peer`).all().map((r) => ({
    peer: r.peer,
    ...(validHostName(r.hostName) ? { hostName: r.hostName } : {}),
    lastSync: new Date(r.last_sync).toISOString(),
    receivedAt: new Date(r.received_at).toISOString(),
    revision: r.revision,
    ...(metadataOnly ? { ledger_id: r.ledger_id } : { rows: r.rows }),
  }));
}

const peerQueries = new Map();

function queryPeerReport(db, { peer, since = "", to = "", only, hourly = false, generation }) {
  if (!validId(peer)) throw Error("Select a peer ID from abacat peers.");
  const meta = hasPeerReports(db) && db.prepare("SELECT last_sync,received_at FROM peer_reports WHERE peer=?").get(peer);
  if (!meta) throw Error("No snapshot for " + peer + ". Check abacat peers on this account.");
  const start = normalizeSince(since);
  const end = normalizeSince(to);
  const asDay = (value) => value.slice(0, 4) + "-" + value.slice(4, 6) + "-" + value.slice(6);
  const location = db.location?.();
  const key = location && JSON.stringify([location, peer, start, end, only, hourly]);
  const signature = (row) => JSON.stringify([row.last_sync, row.received_at, generation]);
  const hit = key && peerQueries.get(key);
  if (hit?.signature === signature(meta)) return { ...hit.report, since: since || null };

  const sourceFilter = only ? " AND json_extract(row.value,'$.source') IN (SELECT value FROM json_each(?))" : "";
  const remove = hourly ? "'$.rows','$._snapshot'" :
    "'$.rows','$._snapshot','$.hourly','$.hourlyTools','$.hourlyModelCosts','$.earlierHourly','$.hourlyCache'";
  const sql = `SELECT last_sync,received_at,json_set(json_remove(report,${remove}),'$.rows', ` +
    "json((SELECT json_group_array(json(row.value)) FROM json_each(report,'$.rows') AS row " +
    "WHERE json_extract(row.value,'$.date') BETWEEN ? AND ?" + sourceFilter +
    "))) AS report FROM peer_reports WHERE peer=?";
  const args = [start ? asDay(start) : "0000-00-00", end ? asDay(end) : "9999-12-31"];
  if (only) args.push(JSON.stringify(only));
  const row = db.prepare(sql).get(...args, peer);
  const report = { ...redactSnapshotModels(JSON.parse(row.report)), peer,
    receivedAt: new Date(row.received_at).toISOString() };
  if (!validHostName(report.hostName)) delete report.hostName;
  if (key) {
    if (peerQueries.size >= 32) peerQueries.delete(peerQueries.keys().next().value);
    peerQueries.set(key, { signature: signature(row), report });
  }
  return { ...report, since: since || null };
}

module.exports = {
  configPath, readPeerConfig, writePeerConfig, preferredPeerCli, pushPeerReport, receivePeerReport,
  listPeerReports, queryPeerReport, testPeerConnection, matchesPushTarget,
};
