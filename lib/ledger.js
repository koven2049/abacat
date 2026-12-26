#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { helpPath } = require("./cli-help.js");
const { handleCliOutput, terminalJson, terminalText } = require("./cli-io.js");
const { formatOf } = require("./source-config.js");
const helpFlags = ["-h", "--help"];
const valueOptions = ["--as-of", "--reason", "--source", "--peer", "--model", "--since", "--prices"];
const publicEntry = "abacat ledger";
const operatorEntry = "node ledger.js";
const publicUsageLine = `Usage: ${publicEntry} COMMAND`;
const operatorUsageLine = `Usage: ${operatorEntry} COMMAND [OPTIONS]`;
const publicUsage = `${publicUsageLine}

Import and inspect the local usage ledger.

Commands:
  sync                 Import local evidence and backfill missing prices
  status               Show ledger identity, coverage and integrity
  install-schedule     Register the 15-minute maintenance job

Run '${publicEntry} COMMAND -h' for details.

Example:
  ${publicEntry} sync`;

const operatorUsage = `${operatorUsageLine}

Store usage evidence and revisioned bills in ~/.ai/aiusage/ledger.sqlite3.

Commands:
  sync                 Import local evidence and backfill missing prices
  status               Show ledger identity, coverage and integrity
  report               Read usage reports in JSON
  history              List revisions and reasons
  entries              List matching entry keys
  entry                Show an entry and its evidence
  rebuild              Recalculate entries from saved evidence
  restore              Reverse the latest revision if it was a rebuild
  adjust               Add a signed manual correction
  undo                 Reverse a manual correction
  backup               Write a consistent SQLite snapshot
  maintain             Sync, push to a configured peer and back up daily
  install-schedule     Register the 15-minute maintenance job
  receive-peer         Accept a daily snapshot from an allowed peer
  export-prices        Export the local pricing bundle to an allowed peer

Run '${operatorEntry} COMMAND -h' for options and examples.

Example:
  ${operatorEntry} report -h`;

const sourceOption = "  --source NAME        Limit to one source (default: all sources).";
const dateOption = `  --since DATE         Include entries from this local date, inclusive.
                       Use YYYYMMDD or YYYY-MM-DD (default: all history).`;
const revisionOption = "  --as-of ID           Read this revision (default: latest).";
const reportViews = {
  daily: "Group local daily usage by source, with token totals by model.",
  monthly: "Group usage by source and local calendar month.",
  hourly: "Group usage by source and local hour.",
  session: "Group usage by source and session.",
  days: "Count distinct active dates per source and across all sources.",
};
const reportHelp = `Usage: ${operatorEntry} report [VIEW] [OPTIONS]

Read usage in JSON from the local ledger or a received daily snapshot.

Views:
  daily     Usage by local date (default)
  monthly   Usage by local calendar month
  hourly    Usage by local hour
  session   Usage by session
  days      Count of distinct active dates

Run '${operatorEntry} report VIEW -h' for options and examples.

Example:
  ${operatorEntry} report daily --source workbuddy`;

function reportViewHelp(view) {
  const peerOption = view === "daily"
    ? `\n  --peer ID           Read the latest snapshot from this peer. Use either
                       --peer or --as-of. Run 'abacat peers' to find IDs.`
    : "";
  return `Usage: ${operatorEntry} report ${view} [OPTIONS]

${reportViews[view]} Output is JSON.

Options:
${sourceOption}
${dateOption}
${revisionOption}${peerOption}

Example:
  ${operatorEntry} report ${view} --source workbuddy`;
}

const routineCommands = {
  sync: `Import changed local usage records and backfill missing prices. Creates the
ledger on first import.`,
  status: `Show the local ledger's identity, path, last sync, source coverage and
SQLite integrity check in JSON.`,
  "install-schedule": `Run ledger maintenance at login and every 15 minutes in the current macOS
user's graphical session. Run '${publicEntry} sync' first.`,
};

function routineHelp(command, entry) {
  return `Usage: ${entry} ${command}

${routineCommands[command]}

Example:
  ${entry} ${command}`;
}

const commandHelp = {
  history: `Usage: ${operatorEntry} history

List revisions and their audit reasons in JSON, newest first.

Example:
  ${operatorEntry} history`,
  entries: `Usage: ${operatorEntry} entries --source NAME [OPTIONS]

List billable entry keys, times, models and amounts in JSON.

Options:
  --source NAME        Select one source (required).
  --model NAME         Match a model name, ignoring case (default: all models).
${dateOption}
${revisionOption}

Example:
  ${operatorEntry} entries --source claude --since 20261101`,
  entry: `Usage: ${operatorEntry} entry SOURCE KEY [--as-of ID]

Show a billable entry and its supporting evidence in JSON. Get the source
and key from '${operatorEntry} entries --source NAME'.

Options:
${revisionOption}

Example:
  ${operatorEntry} entry claude 'ENTRY_KEY'`,
  rebuild: `Usage: ${operatorEntry} rebuild [OPTIONS]

Preview recalculation from saved evidence. The default scope is all entries.

Options:
${sourceOption}
${dateOption}
  --model NAME         Match a model name, ignoring case (default: all models).
  --prices FILE        Read a JSON price catalog (default: saved prices).
  --apply              Commit the rebuild (default: preview).
  --reason TEXT        Record an audit note (required with --apply).
  --accept-conflicts   Keep affected manual adjustments when applying.

Examples:
  ${operatorEntry} rebuild --source claude --since 20261101
  ${operatorEntry} rebuild --apply --reason 'Update accounting rules'`,
  restore: `Usage: ${operatorEntry} restore REV [OPTIONS]

Preview reversing a rebuild. Use the revision immediately before the rebuild
as REV. The rebuild must be the latest revision.

Options:
  --apply              Commit the restoration (default: preview).
  --reason TEXT        Record an audit note (required with --apply).
  --accept-conflicts   Keep affected manual adjustments when applying.

Example:
  ${operatorEntry} restore 19 --reason 'Restore previous accounting results'`,
  adjust: `Usage: ${operatorEntry} adjust FILE --reason TEXT [--apply]

Preview a signed correction from a JSON file. The file requires source,
time (Unix milliseconds), model and session. Supply signed changes using
input, output, read, write, requests, cost or credits.

Options:
  --reason TEXT        Record an audit note (required).
  --apply              Commit the correction (default: preview).

Example:
  ${operatorEntry} adjust correction.json --reason 'Add a missing request'`,
  undo: `Usage: ${operatorEntry} undo ID --reason TEXT [--apply]

Preview reversing an active manual correction by its revision ID.

Options:
  --reason TEXT        Record an audit note (required).
  --apply              Commit the reversal (default: preview).

Example:
  ${operatorEntry} undo 20 --reason 'Remove duplicate correction'`,
  backup: `Usage: ${operatorEntry} backup FILE

Write and verify a consistent SQLite snapshot. Use a new file in an
existing directory.

Example:
  ${operatorEntry} backup ~/usage-backup.sqlite3`,
  maintain: `Usage: ${operatorEntry} maintain

Sync local evidence, push a snapshot when a peer is configured, and keep
scheduled ledger backups (default: weekly, keep 1). Configure via
backup.json next to the ledger or AIUSAGE_BACKUP_INTERVAL_DAYS /
AIUSAGE_BACKUP_KEEP.

Example:
  ${operatorEntry} maintain`,
  "receive-peer": `Usage: ${operatorEntry} receive-peer ID

Read a daily snapshot as JSON from standard input and save it for the given
sender ID. The sender must be allowed through 'abacat peers setup'.

Example:
  ${operatorEntry} receive-peer user@host < snapshot.json`,
  "export-prices": `Usage: ${operatorEntry} export-prices ID

Print the local pricing cache bundle as JSON for an allowed peer sender ID.
The sender must be allowed through 'abacat peers setup'.

Example:
  ${operatorEntry} export-prices user@host`,
};

const operandCounts = { entry: 2, restore: 1, adjust: 1, undo: 1, backup: 1, "receive-peer": 1, "export-prices": 1 };

function showHelp([cmd, ...operands]) {
  if (!cmd) {
    console.log(operatorUsage);
    return;
  }
  if (cmd === "report") {
    const [view] = operands;
    if (!view) console.log(reportHelp);
    else if (!Object.hasOwn(reportViews, view))
      throw Error(`Unknown ledger report view ${view}. Run '${operatorEntry} report -h'.`);
    else if (operands.length > 1)
      throw Error(`Unexpected argument. Run '${operatorEntry} report ${view} -h'.`);
    else console.log(reportViewHelp(view));
    return;
  }
  const routine = Object.hasOwn(routineCommands, cmd);
  if (!routine && !Object.hasOwn(commandHelp, cmd))
    throw Error("Unknown ledger command " + cmd);
  if (operands.length > (operandCounts[cmd] ?? 0))
    throw Error(`Unexpected argument. Run '${operatorEntry} ${cmd} -h'.`);
  console.log(routine ? routineHelp(cmd, operatorEntry) : commandHelp[cmd]);
}

function publicHelpOrValidate(args) {
  const [command, operand] = args;
  // Existing SSH senders use these exact commands through the public launcher.
  if (["receive-peer", "export-prices"].includes(command) && args.length === 2 && operand && !operand.startsWith("-"))
    return false;

  if (!args.length || (args.length === 1 && helpFlags.includes(command))) {
    console.log(publicUsage);
    return true;
  }
  if (!Object.hasOwn(routineCommands, command))
    throw Error("Unknown ledger command " + command);
  if (args.length === 2 && helpFlags.includes(operand)) {
    console.log(routineHelp(command, publicEntry));
    return true;
  }
  if (args.length !== 1) throw Error(`Unexpected argument. Run '${publicEntry} ${command} -h'.`);
  return false;
}

function parse(args) {
  const opts = {},
    pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valueOptions.includes(a)) {
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw Error("Missing value for " + a);
      opts[a.slice(2)] = args[++i];
    } else if (a === "--apply") opts.apply = true;
    else if (a === "--accept-conflicts") opts.acceptConflicts = true;
    else if (a.startsWith("-")) throw Error("Unknown option " + a);
    else pos.push(a);
  }
  return { opts, pos };
}
function manual(db, cmd, arg, opts) {
  const { latest, revision, savedPrices } = require("./ledger-store.js");
  if (!opts.reason?.trim()) throw Error("--reason is required");
  db.exec("BEGIN IMMEDIATE");
  try {
    const prev = latest(db);
    if (!prev) throw Error("Import evidence first");
    const rev = revision(db, opts.reason, savedPrices(db), prev.rule);
    let result;
    if (cmd === "undo") {
      const id = Number(arg);
      const existing = db
        .prepare("SELECT * FROM adjustments WHERE id=? AND undone IS NULL")
        .get(id);
      if (!existing) throw Error("No active adjustment for that revision");
      db.prepare("UPDATE adjustments SET undone=? WHERE id=?").run(rev, id);
      result = { reversed: id, delta: JSON.parse(existing.payload) };
    } else {
      const f = JSON.parse(fs.readFileSync(arg, "utf8"));
      if (!formatOf(f.source) || !Number.isSafeInteger(f.time) || !f.model || !f.session)
        throw Error("Adjustment requires source, epoch milliseconds time, model and session");
      for (const k of ["input", "output", "read", "write", "requests"]) {
        f[k] ??= 0;
        if (!Number.isSafeInteger(f[k])) throw Error("Invalid integer delta " + k);
      }
      for (const k of ["cost", "credits"])
        if (f[k] != null && !Number.isFinite(f[k])) throw Error("Invalid delta " + k);
      f.total = f.input + f.read + f.write + f.output;
      if (
        f.factKey &&
        !db
          .prepare("SELECT 1 FROM facts WHERE source=? AND key=? AND until_rev IS NULL")
          .get(f.source, f.factKey)
      )
        throw Error("Unknown factKey for source");
      db.prepare("INSERT INTO adjustments VALUES(?,?,?,?,?,NULL)").run(
        rev,
        f.source,
        f.factKey || null,
        JSON.stringify(f),
        opts.reason,
      );
      result = { delta: f };
    }
    db.exec(opts.apply ? "COMMIT" : "ROLLBACK");
    return { applied: !!opts.apply, revision: opts.apply ? rev : null, ...result };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
function backup(db, dest) {
  if (!dest) throw Error("Backup destination required");
  dest = path.resolve(dest);
  const tmp = dest + "." + require("node:crypto").randomUUID() + ".tmp";
  try {
    db.prepare("VACUUM INTO ?").run(tmp);
    const { DatabaseSync } = require("node:sqlite");
    const copy = new DatabaseSync(tmp, { readOnly: true });
    try {
      if (copy.prepare("PRAGMA quick_check").get().quick_check !== "ok")
        throw Error("Backup integrity check failed");
    } finally {
      copy.close();
    }
    fs.linkSync(tmp, dest);
    return { backup: dest };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
const defaultBackupConfig = Object.freeze({ intervalDays: 7, keep: 1 });

function parseNonNegativeInt(value, name) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  throw Object.assign(new Error(`Invalid ${name}`), { code: "ERR_AIUSAGE_BACKUP_CONFIG" });
}

function readBackupConfig(ledgerPath, env = process.env) {
  let fileConfig = {};
  const file = path.join(path.dirname(ledgerPath), "backup.json");
  if (fs.existsSync(file)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw Object.assign(new Error("Invalid backup.json"), { code: "ERR_AIUSAGE_BACKUP_CONFIG" });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw Object.assign(new Error("Invalid backup.json"), { code: "ERR_AIUSAGE_BACKUP_CONFIG" });
    }
    fileConfig = parsed;
  }
  const rawInterval =
    env.AIUSAGE_BACKUP_INTERVAL_DAYS !== undefined && env.AIUSAGE_BACKUP_INTERVAL_DAYS !== ""
      ? env.AIUSAGE_BACKUP_INTERVAL_DAYS
      : (fileConfig.intervalDays ?? defaultBackupConfig.intervalDays);
  const rawKeep =
    env.AIUSAGE_BACKUP_KEEP !== undefined && env.AIUSAGE_BACKUP_KEEP !== ""
      ? env.AIUSAGE_BACKUP_KEEP
      : (fileConfig.keep ?? defaultBackupConfig.keep);
  return {
    intervalDays: parseNonNegativeInt(rawInterval, "backup intervalDays"),
    keep: parseNonNegativeInt(rawKeep, "backup keep"),
  };
}

function scheduledBackup(db, ledgerPath, { now = new Date(), env = process.env } = {}) {
  const { intervalDays, keep } = readBackupConfig(ledgerPath, env);
  if (intervalDays === 0 || keep === 0) return null;
  const dir = path.join(path.dirname(ledgerPath), "backups");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const today = now.toISOString().slice(0, 10);
  const readDates = () =>
    fs
      .readdirSync(dir)
      .filter((x) => /^\d{4}-\d{2}-\d{2}\.sqlite3$/.test(x))
      .sort();
  let files = readDates();
  const latest = files.at(-1);
  const daysSinceLatest = latest
    ? Math.floor(
        (Date.parse(today + "T00:00:00Z") - Date.parse(latest.slice(0, 10) + "T00:00:00Z")) /
          86_400_000,
      )
    : Infinity;
  let resultPath = latest ? path.join(dir, latest) : null;
  if (daysSinceLatest >= intervalDays) {
    const dest = path.join(dir, today + ".sqlite3");
    if (!fs.existsSync(dest)) backup(db, dest);
    files = readDates();
    resultPath = dest;
  }
  for (const old of files.slice(0, -keep)) fs.unlinkSync(path.join(dir, old));
  return resultPath;
}
async function main(args, isPublic) {
  if (isPublic) {
    if (publicHelpOrValidate(args)) return;
  } else {
    const requestedHelp = helpPath(args, valueOptions);
    if (!args.length || requestedHelp) {
      showHelp(requestedHelp ?? []);
      return;
    }
  }
  const {
    opts,
    pos: [cmd, arg, key],
  } = parse(args);
  // Loading the store emits a SQLite warning even before it opens the ledger.
  const { openLedger, dbPath, sync, reprice, get, latest, restoreFacts } =
    require("./ledger-store.js");
  const { query, revisionAt, sourceStatus } = require("./ledger-query.js");
  const { collectorLog, schedule } = require("./ledger-schedule.js");
  const { errorCode, logIssue } = require("../providers/provider.js");
  const { pushPeerReport, receivePeerReport, queryPeerReport } = require("./ledger-peer.js");
  if (opts.source && !formatOf(opts.source)) throw Error("Unknown source");
  process.umask(0o077);
  if (cmd === "receive-peer") {
    if (args.length !== 2 || !arg) throw Error("Expected one sending peer ID.");
    console.log(terminalJson(await receivePeerReport(arg)));
    return;
  }
  if (cmd === "export-prices") {
    if (args.length !== 2 || !arg) throw Error("Expected one sending peer ID.");
    const config = require("./ledger-peer.js").readPeerConfig();
    if (!config?.receiveFrom?.includes(arg)) {
      throw Error("Allow " + arg + " on the receiving account with abacat peers setup.");
    }
    console.log(JSON.stringify(require("./price-sync.js").priceBundle()));
    return;
  }
  if (opts.peer && (cmd !== "report" || (arg && arg !== "daily") || opts["as-of"]))
    throw Error("--peer selects the latest received daily report.");
  const writable = ["sync", "maintain", "rebuild", "restore", "adjust", "undo"].includes(cmd);
  const db = openLedger(writable);
  let result;
  try {
    if (
      opts.apply &&
      ["rebuild", "restore", "adjust", "undo"].includes(cmd) &&
      !opts.reason?.trim()
    )
      throw Error("--reason is required when applying a revision");
    if (cmd === "sync" || cmd === "maintain") {
      if (cmd === "maintain") {
        try {
          collectorLog(dbPath());
        } catch {
          logIssue({ source: "collector", code: "log-rotation-failed" });
        }
      }
      result = await sync(db);
      if (cmd === "maintain") {
        let push;
        try {
          if (!result.rulesPending) push = pushPeerReport(db);
        } catch (error) {
          push = { error: error.message };
        }
        if (push) {
          result.peerPush = push;
          if (push.error) logIssue({ source: "collector", code: "peer-push-failed" });
        }
        try {
          result.backup = scheduledBackup(db, dbPath());
        } catch (error) {
          result.backupError = errorCode(error);
          logIssue({ source: "collector", code: "backup-failed" });
        }
      }
    } else if (cmd === "status") {
      result = {
        ...db.prepare("SELECT * FROM identity").get(),
        path: dbPath(),
        revision: latest(db)?.id,
        lastSync: get(db, "last_sync"),
        lastCollectionAttempt: get(db, "last_collection_attempt"),
        rulesPending: get(db, "rules_pending") === "1",
        sources: sourceStatus(db),
        pendingSources: db.prepare("SELECT source FROM pending_sources ORDER BY source").all(),
        integrity: db.prepare("PRAGMA quick_check").get().quick_check,
        evidence: db
          .prepare(
            "SELECT source,COUNT(*) observations,COUNT(DISTINCT json_extract(payload,'$.origin')) origins, MIN(json_extract(payload,'$.time')) earliest,MAX(json_extract(payload,'$.time')) latest FROM evidence GROUP BY source",
          )
          .all(),
        totals: db
          .prepare(
            "SELECT source,COUNT(*) entries,SUM(json_extract(payload,'$.total')) tokens FROM facts WHERE until_rev IS NULL GROUP BY source",
          )
          .all(),
      };
    } else if (cmd === "report") {
      if (arg && !Object.hasOwn(reportViews, arg))
        throw Error("Unknown report view");
      const options = {
        cmd: arg,
        since: opts.since,
        only: opts.source ? [opts.source] : null,
        asOf: opts["as-of"],
        peer: opts.peer,
      };
      result = opts.peer ? queryPeerReport(db, options) : query(db, options);
    } else if (cmd === "entries") {
      if (!opts.source) throw Error("Select --source NAME");
      const rev = revisionAt(db, opts["as-of"]);
      const since = (opts.since || "").replaceAll("-", "");
      if (since && !/^\d{8}$/.test(since)) throw Error("Expected --since YYYYMMDD");
      const sql = `SELECT key, json_extract(payload,'$.time') AS time,
        json_extract(payload,'$.model') AS model, json_extract(payload,'$.total') AS tokens,
        json_extract(payload,'$.cost') AS cost, json_extract(payload,'$.credits') AS credits
        FROM facts WHERE source=? AND since_rev<=? AND (until_rev IS NULL OR until_rev>?)
        AND strftime('%Y%m%d',json_extract(payload,'$.time')/1000,'unixepoch','localtime')>=?
        AND (? IS NULL OR json_extract(payload,'$.model')=? COLLATE NOCASE) ORDER BY time`;
      result = db
        .prepare(sql)
        .all(opts.source, rev, rev, since, opts.model ?? null, opts.model ?? null);
    } else if (cmd === "entry") {
      const rev = revisionAt(db, opts["as-of"]);
      const row = db
        .prepare(
          "SELECT payload FROM facts WHERE source=? AND key=? AND since_rev<=? AND (until_rev IS NULL OR until_rev>?)",
        )
        .get(arg, key, rev, rev);
      if (!row) throw Error("Entry not found");
      const fact = JSON.parse(row.payload);
      const fetch = db.prepare("SELECT payload FROM evidence WHERE id=?");
      result = { fact, evidence: fact.evidenceIds.map((i) => JSON.parse(fetch.get(i).payload)) };
    } else if (cmd === "history")
      result = db
        .prepare(
          "SELECT r.*,b.scope AS rebuild_scope,b.rule AS rebuild_rule,b.price_id AS rebuild_price FROM revisions r LEFT JOIN rebuilds b ON b.id=r.id ORDER BY r.id DESC",
        )
        .all();
    else if (cmd === "rebuild") result = reprice(db, opts);
    else if (cmd === "restore") result = restoreFacts(db, Number(arg), opts);
    else if (cmd === "adjust" || cmd === "undo") result = manual(db, cmd, arg, opts);
    else if (cmd === "backup") result = backup(db, arg);
    else if (cmd === "install-schedule") result = schedule(dbPath());
    else throw Error("Unknown command " + cmd);
    if (["maintain", "sync", "status"].includes(cmd)) {
      try {
        result.taskCoverage = require("./session-report.js").recentTaskCoverage(db);
        if (cmd === "maintain") {
          for (const { source, missingSessions, ungroupedTokens } of result.taskCoverage.gaps) {
            if (missingSessions) logIssue({ source, code: "task-metadata-missing", count: missingSessions });
            if (ungroupedTokens) logIssue({ source, code: "session-usage-mismatch" });
          }
        }
      } catch {
        result.taskCoverage = null;
        logIssue({ source: "collector", code: "task-coverage-failed" });
      }
    }
    console.log(terminalJson(result, 2));
  } finally {
    db.close();
  }
}
function runCli(argv = process.argv.slice(2)) {
  handleCliOutput();
  const args = [...argv];
  const isPublic = args[0] === "--public";
  if (isPublic) args.shift();
  return main(args, isPublic).catch((e) => {
    if (!isPublic && args[0] === "maintain") {
      require("../providers/provider.js").logIssue({ source: "collector", code: "maintenance-failed" });
    } else {
      console.error(terminalText(e.message) + "\n" + (isPublic ? publicUsageLine : operatorUsageLine));
    }
    process.exitCode = 1;
  });
}

if (require.main === module) runCli();
module.exports = { main, runCli, readBackupConfig, scheduledBackup };
