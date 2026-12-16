"use strict";

const { fork } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { configPath, configuredProviders, previewSource, saveSource } = require("../lib/source-config.js");
const { buildProvider, probe, probeOptions } = require("../lib/source-registry.js");
const { HttpError } = require("./http.js");
const { openPrivateStore } = require("./private-store.js");

const failure = (code) => ({ ok: false, code, checkedAt: new Date().toISOString() });
function digestOf(provider) {
  const { format, paths, localPaths } = probeOptions(provider);
  const samePaths = !localPaths || localPaths.length === paths.length &&
    localPaths.every(({ value, external, blocked }, i) => value === paths[i] && !external && !blocked);
  return createHash("sha256").update(JSON.stringify(samePaths ? [format, paths] : [format, paths, localPaths])).digest();
}

// SQLite and compressed log parsers can block. Keep them off the HTTP event loop,
// and return completed results if a different reader stalls.
if (require.main === module) {
  process.once("message", async (jobs) => {
    async function run() {
      while (jobs.length) {
        const job = jobs.shift();
        let result;
        try { result = await probe(buildProvider(job)); }
        catch { result = failure("read-failed"); }
        process.send({ id: job.id, result });
      }
    }
    await Promise.all(Array.from({ length: Math.min(jobs.length, 6) }, run));
    process.disconnect();
  });
}

const storeName = "source-checks.sqlite3";

function openChecks(directory) {
  const db = openPrivateStore(directory, storeName);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS source_checks (
        id BLOB NOT NULL PRIMARY KEY,
        config_digest BLOB NOT NULL,
        ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
        code TEXT NOT NULL,
        checked_at TEXT NOT NULL
      )
    `);
    const lookup = db.prepare(
      "SELECT ok, code, checked_at AS checkedAt FROM source_checks WHERE id = ? AND config_digest = ?",
    );
    const remove = db.prepare("DELETE FROM source_checks WHERE id = ?");
    const save = db.prepare(`
      INSERT INTO source_checks (id, config_digest, ok, code, checked_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET config_digest = excluded.config_digest, ok = excluded.ok,
        code = excluded.code, checked_at = excluded.checked_at
    `);
    return { lookup, remove, save, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

function createSourceChecks(dataDir) {
  // Keep checks beside sources.json, leaving standalone external auth directories intact.
  const directory = path.dirname(configPath());
  const instance = path.resolve(dataDir);
  const sourceKey = (id) => createHash("sha256").update(JSON.stringify([instance, id])).digest();
  let store;
  const writable = () => (store ??= openChecks(directory));
  const existing = () => store ?? (fs.existsSync(path.join(directory, storeName)) ? writable() : null);
  const running = new Map();
  const pending = new Map();
  let closed = false;

  function batch(providers) {
    const jobs = providers.map(probeOptions);
    const key = JSON.stringify(jobs);
    if (running.has(key)) return running.get(key).promise;
    if (running.size >= 3) throw new HttpError(429, "A scan is already running.");
    const child = fork(__filename, [], {
      execArgv: ["--max-old-space-size=128"], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const results = new Map();
    const promise = new Promise((resolve) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, 8000);
      child.on("message", ({ id, result }) => results.set(id, result));
      child.once("error", () => child.kill());
      child.once("close", () => {
        clearTimeout(timer);
        running.delete(key);
        for (const { id } of jobs) {
          if (!results.has(id)) results.set(id, failure(timedOut ? "timeout" : "read-failed"));
        }
        resolve(results);
      });
    });
    running.set(key, { child, promise });
    child.send(jobs);
    return promise;
  }

  async function request(action, input) {
    if (closed) throw new HttpError(503, "Source checks are unavailable.");
    try {
      if (action === "test") {
        const provider = previewSource(input);
        return (await batch([provider])).get(provider.id);
      }
      let targets;
      if (action === "config") {
        if (running.size >= 3) throw new HttpError(429, "A scan is already running.");
        const provider = saveSource(input);
        pending.delete(provider.id);
        existing()?.remove.run(sourceKey(provider.id));
        if (provider.disabled) return;
        targets = [provider];
      } else {
        targets = configuredProviders().filter((p) => !p.disabled && (input.id === undefined || input.id === p.id));
        if (!targets.length) throw new HttpError(400, "Unknown source.", "INVALID_SOURCE");
      }
      const work = batch(targets);
      for (const p of targets) pending.set(p.id, work);
      const results = await work;
      for (const p of targets) {
        if (pending.get(p.id) !== work) continue;
        pending.delete(p.id);
        const { ok, code, checkedAt } = results.get(p.id);
        writable().save.run(sourceKey(p.id), digestOf(p), Number(ok), code, checkedAt);
      }
    } catch (error) {
      if (["INVALID_PATH", "SINGLE_DATABASE", "OVERLAPPING_PATH", "DUPLICATE_SOURCE", "INVALID_SOURCE"].includes(error.code))
        throw new HttpError(400, "Check the log format, name and paths.", error.code);
      throw error;
    }
  }

  return {
    request,
    lookup(provider) {
      if (closed || provider.disabled) return null;
      const row = existing()?.lookup.get(sourceKey(provider.id), digestOf(provider));
      return row ? { ok: Boolean(row.ok), code: row.code, checkedAt: row.checkedAt } : null;
    },
    close() {
      if (closed) return;
      closed = true;
      pending.clear();
      for (const { child } of running.values()) child.kill();
      store?.close();
    },
  };
}

module.exports = { createSourceChecks };
