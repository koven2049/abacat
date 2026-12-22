"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { isGitPath } = require("./source-paths.js");
const { moduleFingerprint } = require("./ledger-fingerprint.js");
const { dbPath, openLedger, get } = require("./ledger-store");
const { roots, walk } = require("./ledger-json");
const { collector, scanSource, windowCoverage, skillSources } = require("./skills");
const { iterateRows } = require("./sqlite-rows.js");

async function* inputs(source) {
  if (source === "zcode") {
    const db = require("./zcode-usage").defaultDb();
    yield db;
    yield db + "-wal";
    const index = require("./skills-zcode").desktopIndex(db);
    if (index) {
      yield index;
      yield index + "-wal";
    }
  } else if (source === "pi" || source === "dsh") {
    const reader = require("./" + source + "-usage");
    yield* reader.defaultDirs().flatMap(reader.sessionFiles).sort();
    if (source === "dsh") {
      const cache = reader.projcacheDir();
      if (cache && !isGitPath(cache) && fs.existsSync(cache)) {
        for (const name of fs.readdirSync(cache).sort())
          if (name.endsWith(".json")) yield path.join(cache, name);
      }
    }
  } else {
    for (const r of roots().filter((r) => r.source === source)) {
      if (source === "workbuddy") {
        const index = require("./skills-clients").workbuddyIndex(r.dir);
        yield index;
        yield index + "-wal";
      }
      for await (const file of walk(r.dir, r.filename)) {
        yield file;
        if (source === "kimi")
          yield require("./skills-sessions").kimiState(file);
      }
    }
  }
}

async function signature(source, version) {
  const hash = createHash("sha256").update(version);
  try {
    for await (const file of inputs(source)) {
      const st = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      if (st)
        hash.update(
          JSON.stringify([
            file,
            String(st.ino),
            String(st.size),
            String(st.ctimeNs),
          ]),
        );
    }
    return hash.digest("hex");
  } catch {
    // An unreadable input should get another chance on the next sync.
    return null;
  }
}

function initSkillsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_events (
      source TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, time INTEGER NOT NULL,
      name TEXT, session TEXT, turn TEXT, chunk INTEGER NOT NULL,
      PRIMARY KEY(source,kind,id));
    CREATE TABLE IF NOT EXISTS skill_aliases (
      source TEXT NOT NULL, kind TEXT NOT NULL, alias TEXT NOT NULL, id TEXT NOT NULL,
      PRIMARY KEY(source,kind,alias));
    CREATE TABLE IF NOT EXISTS skill_edits (
      source TEXT NOT NULL, turn_key TEXT NOT NULL, PRIMARY KEY(source,turn_key));
    CREATE TABLE IF NOT EXISTS skill_sources (
      source TEXT PRIMARY KEY, signature TEXT, coverage TEXT NOT NULL);
  `);
}

// Called inside the usage import transaction. Replays and overlapping scans
// share one stable event key, including after an original transcript is pruned.
async function syncSkills(db) {
  const insert = db.prepare(`INSERT INTO skill_events VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(source,kind,id) DO UPDATE SET time=min(time,excluded.time),
      name=coalesce(excluded.name,name), session=coalesce(excluded.session,session),
      turn=coalesce(excluded.turn,turn), chunk=excluded.chunk
    WHERE excluded.time <= time OR (name IS NULL AND excluded.name IS NOT NULL)`);
  const findAlias = db.prepare(
    "SELECT id FROM skill_aliases WHERE source=? AND kind=? AND alias=?",
  );
  const saveAlias = db.prepare(
    "INSERT OR REPLACE INTO skill_aliases VALUES(?,?,?,?)",
  );
  // Promote a usage-only call ID once its original transcript position is known.
  const promote = db.prepare(`INSERT INTO skill_events
    SELECT source, kind, ?, time, name, session, turn, chunk FROM skill_events
    WHERE source=? AND kind=? AND id=? ON CONFLICT DO NOTHING`);
  const removeAlias = db.prepare(
    "DELETE FROM skill_events WHERE source=? AND kind=? AND id=?",
  );
  const addEdit = db.prepare("INSERT OR IGNORE INTO skill_edits VALUES(?,?)");
  const last = db.prepare("SELECT signature FROM skill_sources WHERE source=?");
  const save = db.prepare("INSERT OR REPLACE INTO skill_sources VALUES(?,?,?)");
  const fingerprint = moduleFingerprint(db, "skills", [
    "skills",
    "skills-read",
    "skills-sessions",
    "skills-clients",
    "skills-transcripts",
    "skills-zcode",
    "skills-jsonl",
    "skills-ledger",
    "ledger-json",
    "pi-usage",
    "dsh-usage",
    "zcode-usage",
    "providers/pi",
    "providers/dsh",
    "providers/zcode",
  ].map((file) => (file.startsWith("providers/") ? "../" : "./") + file));
  for (const source of skillSources) {
    const sig = await signature(source, fingerprint);
    if (sig && sig === last.get(source)?.signature) continue;
    const scan = await scanSource(source, true);
    for (const e of scan.events.values()) {
      const id = e.alias
        ? e.id
        : (findAlias.get(source, e.kind, e.id)?.id ?? e.id);
      // The richer transcript is already saved when a usage-only alias reappears.
      if (id !== e.id) continue;
      if (e.alias && e.alias !== id) {
        saveAlias.run(source, e.kind, e.alias, id);
        promote.run(id, source, e.kind, e.alias);
        removeAlias.run(source, e.kind, e.alias);
      }
      insert.run(
        source,
        e.kind,
        id,
        e.time,
        e.name,
        e.session ?? null,
        e.turn ?? null,
        Number(!!e.chunk),
      );
    }
    for (const edit of scan.edits) addEdit.run(source, edit);
    save.run(
      source,
      scan.incomplete ? null : sig,
      JSON.stringify([
        scan.coverage(false),
        scan.coverage(true),
        scan.datedGaps,
      ]),
    );
  }
}

function readSkills(keys, inferred, range) {
  if (!fs.existsSync(dbPath())) return null;
  const db = openLedger();
  try {
    db.exec("BEGIN");
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='skill_sources'")
        .get()
    )
      return null;
    const states = db.prepare(
      "SELECT coverage FROM skill_sources WHERE source=?",
    );
    const events = db.prepare(
      "SELECT * FROM skill_events WHERE source=? AND (kind='explicit' OR ?)",
    );
    const edits = db.prepare("SELECT turn_key FROM skill_edits WHERE source=?");
    const results = {};
    for (const source of keys) {
      const state = states.get(source);
      if (!state) return null;
      const stored = JSON.parse(state.coverage);
      const coverage = windowCoverage(
        stored[Number(inferred)],
        stored[2] ?? [],
        range,
      );
      const c = collector(inferred);
      // A linked read or explicit call can fall on the other side of midnight.
      // Reconcile the complete turn before applying the requested window.
      for (const event of iterateRows(events, source, Number(inferred)))
        c.ctx.event(event);
      if (inferred)
        for (const row of iterateRows(edits, source)) c.edits.add(row.turn_key);
      if (coverage.status === "unavailable" && c.events.size) {
        coverage.status = "partial";
        coverage.notes.push("保留已入账的历史调用");
      }
      results[source] = { counts: c.finish(range).counts, coverage };
    }
    return {
      results,
      syncedAt: new Date(Number(get(db, "last_sync"))).toISOString(),
    };
  } finally {
    db.close();
  }
}

module.exports = { initSkillsSchema, syncSkills, readSkills };
