"use strict";

const childProcess = require("node:child_process");
const { HttpError } = require("./http.js");

const timeoutMs = 15 * 60_000;

function createCollection() {
  let job = { status: "idle", kind: null, startedAt: null, finishedAt: null, error: null };
  let retryAt = 0;
  let failures = 0;
  let child;
  const status = () => ({
    ...job,
    retryAfterSeconds: Math.max(job.status === "running" ? 1 : 0, Math.ceil((retryAt - Date.now()) / 1000)),
  });
  return {
    status,
    start(kind) {
      if (job.status === "running") {
        if (job.kind === kind) return status();
        throw new HttpError(409, "A ledger operation is already running.");
      }
      if (retryAt > Date.now()) {
        const error = new HttpError(429, "Wait before retrying the ledger operation.");
        error.retryAfter = status().retryAfterSeconds;
        throw error;
      }
      const current = {
        status: "running", kind, startedAt: new Date().toISOString(), finishedAt: null, error: null,
      };
      job = current;
      let timer;
      function finish(error) {
        if (job !== current) return;
        clearTimeout(timer);
        job = { ...current, status: error ? "failed" : "succeeded", finishedAt: new Date().toISOString(), error };
        failures = error ? failures + 1 : 0;
        retryAt = error ? Date.now() + Math.min(300, 5 * (2 ** Math.min(6, failures - 1))) * 1000 : 0;
        child = undefined;
      }
      const failed = "Ledger operation failed. Run abacat ledger status to check the local account.";
      const expired = "Ledger operation timed out. Run abacat ledger status to check the local account.";
      try {
        const worker = childProcess.fork(__filename, [kind], {
          execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        child = worker;
        let result, timedOut = false;
        worker.once("message", (message) => { result = message; });
        // Failed spawns also emit close. Wait for the worker to release ledger locks.
        worker.on("error", () => { result = undefined; });
        worker.once("close", (code) => {
          if (timedOut) finish(expired);
          else if (code === 0 && result?.ok === true) finish(null);
          else finish(result?.error || failed);
        });
        timer = setTimeout(() => {
          timedOut = worker.kill("SIGKILL");
        }, timeoutMs);
        timer.unref();
      } catch {
        finish(failed);
      }
      return status();
    },
    close() { child?.kill(); },
  };
}

if (require.main === module && process.send) {
  const run = async () => {
    const { openLedger, reprice, sync } = require("../lib/ledger-store.js");
    const db = openLedger(true);
    try {
      if (process.argv[2] === "reprice") {
        reprice(db, { apply: true, useCache: true, reason: "Apply dashboard prices" });
      } else if (process.argv[2] === "collect") {
        await sync(db);
      } else throw Error("Unknown ledger operation.");
    } finally {
      db.close();
    }
  };
  run().then(() => process.send({ ok: true }), (error) => {
    const message = error.message === "Import evidence first"
      ? "Run abacat ledger sync to import evidence before repricing."
      : error.message.startsWith("Manual corrections affected.")
        ? "Review manual corrections with node ledger.js rebuild before applying new prices."
        : null;
    process.send({ ok: false, error: message });
  });
}

module.exports = { createCollection };
