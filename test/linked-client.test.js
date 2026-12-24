"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createPublicKey, randomBytes } = require("node:crypto");
const { createLinkedClient } = require("../lib/linked-client.js");
const { createVault } = require("../lib/linked-vault.js");
const { privateDirectory } = require("../lib/linked-storage.js");
const { enrollmentKey } = require("../dashboard/enrollment.js");
const { keypair, readSigningKey } = require("../dashboard/transfer.js");

const origin = "https://usage.example.test";
const ledgerId = "b18f02b3-ac79-484d-a2df-e139cb87be1f";
const options = { origin, code: "a".repeat(43) };
const refused = (code, reason) => Object.assign(Error("Raw upstream details"), { code, reason });

function homeFixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "abacat-device-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function fixture(t) {
  const home = homeFixture(t);
  const ledger = path.join(home, "ledger.sqlite3");
  fs.writeFileSync(ledger, "");
  const env = { AIUSAGE_LEDGER_DB: ledger };
  const stateDir = path.join(home, ".abacat-device-link");
  const kekDir = path.join(home, ".abacat-device-secrets");
  const stateFile = path.join(stateDir, "connection.json");
  const effects = [];
  const behavior = { enabled: false, autoSyncAllowed: true, now: Date.parse("2026-05-02T10:00:00.000Z") };
  let scope = false;
  const client = createLinkedClient({
    home, env, now: () => behavior.now,
    jobs: {
      enable() {
        effects.push("enable");
        if (behavior.enableFailure) throw Error("Unavailable manager");
        if (!behavior.silentSchedulerFailure) behavior.enabled = true;
      },
      status: () => behavior.enabled,
      disable() {
        effects.push("disable");
        if (behavior.disableFailure) throw Error("Unavailable manager");
        behavior.enabled = false;
      },
    },
    async withLinkedSources(operation) {
      assert.equal(scope, false);
      scope = true;
      try { return await operation(); } finally { scope = false; }
    },
    async enrollDevice({ origin: address, code, file, passphrase, name, onLinked, onAttempt, getAgents, autoSync, history, onProgress }) {
      const enrollment = { address, code, file, passphrase: Buffer.from(passphrase), autoSync, history };
      behavior.enrollment = enrollment;
      assert.equal(scope, true);
      assert.equal(address, origin);
      if (!fs.existsSync(file)) keypair(file, passphrase);
      enrollment.publicKey = createPublicKey(readSigningKey(file, passphrase)).export({ format: "pem", type: "spki" });
      await onAttempt({ ledgerId: behavior.attemptLedgerId ?? ledgerId });
      effects.push("claim");
      if (behavior.claimFailure) throw behavior.claimFailure;
      const exactHistory = behavior.enforcedHistory ?? history;
      const receipt = { ledgerId, name: name || "Device", autoSync: autoSync && behavior.autoSyncAllowed,
        history: exactHistory, since: exactHistory === "today" ? "2026-05-02" : null,
        requestId: "test-request-id", cutoff: exactHistory === "today" ? Date.parse("2026-05-02") : null };
      behavior.registration = await onLinked(receipt);
      assert.equal((await client.status()).pending, true);
      await onProgress?.("linked");
      await onProgress?.("collecting");
      await getAgents();
      await onProgress?.("uploading");
      if (behavior.uploadFailure) throw behavior.uploadFailure;
      return { updated: false, warning: undefined };
    },
    openLedger(writable) {
      assert.equal(writable, true);
      effects.push("open");
      return { prepare: () => ({ get: () => ({ ledger_id: behavior.changedLedger || ledgerId }) }),
        close: () => effects.push("close") };
    },
    async inspectSources(options) {
      assert.equal(scope, true);
      assert.deepEqual(options, { remember: true });
      effects.push("inspect");
      return [{ id: "codex", status: "ok", path: path.join(home, "private-root") },
        { id: "opencode", status: "blocked" }, { id: "custom-untrusted", status: "ok" }];
    },
    async collect() {
      assert.equal(scope, true);
      effects.push("collect");
      await behavior.duringCollect?.();
      if (behavior.collectionError) throw behavior.collectionError;
      return { rulesPending: behavior.rulesPending };
    },
    async pushSnapshot(address, file, passphrase, settings) {
      assert.equal(scope, true);
      assert.equal(address, origin);
      assert.equal(readSigningKey(file, passphrase).asymmetricKeyType, "ed25519");
      effects.push(["send", settings]);
      if (behavior.uploadFailure) throw behavior.uploadFailure;
      return { updated: false };
    },
    async updateConnection(address, file, passphrase, settings) {
      assert.equal(address, origin);
      assert.equal(readSigningKey(file, passphrase).asymmetricKeyType, "ed25519");
      effects.push(["settings", settings]);
      if (behavior.statusUploadFailure) throw behavior.statusUploadFailure;
    },
  });
  return { client, home, stateDir, kekDir, stateFile, behavior, effects, env };
}

test("enrollment records intent before collection and reports only a verified active job", async (t) => {
  const { client, stateFile, behavior, effects } = fixture(t);
  assert.deepEqual(await client.status(), { linked: false, autoSync: false });
  assert.equal(fs.existsSync(stateFile), false);
  const progress = [];
  const state = await client.connect({ ...options, onProgress: (stage) => progress.push(stage) });
  assert.deepEqual(progress, ["linked", "collecting", "uploading"]);
  assert.deepEqual(effects, ["claim", "enable", "inspect"]);
  assert.deepEqual(behavior.registration, { autoSync: true });
  assert.equal(state.history, "all");
  assert.equal(state.since, null);
  assert.equal(state.name, "Device");
  assert.equal(state.autoSync, true);
  assert.equal(state.linked, true);
  assert.equal(state.pending, false);
  assert.equal(state.lastSync, "2026-05-02T10:00:00.000Z");
  assert.deepEqual(state.agents, [{ id: "codex", status: "ok" }, { id: "opencode", status: "blocked" }]);
  assert.equal(JSON.stringify(state).includes("private-root"), false);

  behavior.enabled = false;
  const inactive = await client.status();
  assert.equal(inactive.autoSync, false);
  assert.equal(inactive.schedulerIssue, "AUTO_SYNC_UNAVAILABLE");
});

test("server-granted range and manual policy take precedence at enrollment", async (t) => {
  const { client, behavior, effects } = fixture(t);
  behavior.autoSyncAllowed = false;
  behavior.enforcedHistory = "today";
  const state = await client.connect(options);
  assert.equal(state.autoSync, false);
  assert.equal(state.history, "today");
  assert.equal(state.since, "2026-05-02");
  assert.equal(effects.includes("enable"), false);
  assert.equal(await client.runBackground(), null);
  const manual = await client.syncNow();
  assert.equal(manual.pending, false);
  assert.deepEqual(effects.at(-1)[1], {
    since: "2026-05-02", requestId: "test-request-id", cutoff: Date.parse("2026-05-02"),
    autoSync: false, agents: state.agents, name: "Device",
  });
});

test("authorization survives a failed initial upload and the next run retries without the code", async (t) => {
  const { client, behavior, effects, env } = fixture(t);
  behavior.uploadFailure = refused("DEVICE_LINKED_UPLOAD_PENDING");
  await assert.rejects(client.connect({ ...options, history: "today" }), { code: "DEVICE_LINKED_UPLOAD_PENDING" });
  const pending = await client.status();
  assert.equal(pending.linked, true);
  assert.equal(pending.autoSync, true);
  assert.equal(pending.pending, true);
  assert.equal(pending.lastSync, undefined);
  assert.equal(pending.since, "2026-05-02");

  behavior.uploadFailure = null;
  behavior.now += 15 * 60_000;
  delete env.AIUSAGE_LEDGER_DB;
  const retried = await client.runBackground();
  assert.equal(env.AIUSAGE_LEDGER_DB, undefined);
  assert.equal(retried.since, pending.since);
  assert.equal(retried.pending, false);
  assert.equal(retried.lastSync, "2026-05-02T10:15:00.000Z");
  assert.equal(effects.filter((value) => value === "claim").length, 1);
});

test("schedule failure can be resumed and pause and disconnect send only signed settings", async (t) => {
  const { client, behavior, effects, stateFile, kekDir } = fixture(t);
  behavior.silentSchedulerFailure = true;
  const linked = await client.connect(options);
  assert.equal(linked.autoSync, false);
  assert.equal(linked.schedulerIssue, "AUTO_SYNC_UNAVAILABLE");
  assert.equal(behavior.registration.autoSync, false);

  behavior.silentSchedulerFailure = false;
  const resumed = await client.setAutoSync(true);
  assert.equal(resumed.autoSync, true);
  assert.deepEqual(effects.at(-1), ["settings", { autoSync: true }]);
  const paused = await client.setAutoSync(false);
  assert.equal(paused.autoSync, false);
  assert.deepEqual(effects.at(-1), ["settings", { autoSync: false }]);
  assert.equal(await client.runBackground(), null);
  assert.equal(effects.includes("collect"), false);

  behavior.statusUploadFailure = Error("temporarily offline");
  assert.deepEqual(await client.disable(), {
    linked: false, autoSync: false, warning: "DEVICE_STATUS_UPLOAD_PENDING",
  });
  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(fs.existsSync(path.join(kekDir, "push-secret.key")), false);
  await assert.rejects(client.syncNow(), { code: "DEVICE_NOT_LINKED" });
});

test("lock excludes another sync and connection changes while a scheduled upload is collecting", async (t) => {
  const { client, behavior, effects } = fixture(t);
  await client.connect(options);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  behavior.duringCollect = () => { entered.resolve(); return release.promise; };
  const scheduled = client.runBackground();
  try {
    await entered.promise;
    await assert.rejects(client.syncNow(), { code: "DEVICE_SYNC_BUSY" });
    await assert.rejects(client.disable(), { code: "DEVICE_SYNC_BUSY" });
    await assert.rejects(client.connect(options), { code: "DEVICE_SYNC_BUSY" });
    assert.equal(await client.runBackground(), null);
  } finally {
    release.resolve();
    await scheduled;
  }
  assert.equal(effects.filter((event) => Array.isArray(event) && event[0] === "send").length, 1);
  assert.equal((await client.status()).pending, false);
});

test("pending rebuild and changed ledger never advance the last successful upload", async (t) => {
  const { client, behavior, effects } = fixture(t);
  const initial = await client.connect(options);
  behavior.now += 15 * 60_000;
  behavior.rulesPending = true;
  await assert.rejects(client.syncNow(), {
    code: "DEVICE_LINKED_UPLOAD_PENDING", reason: "DEVICE_RULES_PENDING",
  });
  const pending = await client.status();
  assert.equal(pending.lastSync, initial.lastSync);
  assert.equal(pending.lastError, "DEVICE_RULES_PENDING");
  assert.equal(pending.pending, true);

  behavior.changedLedger = "different";
  await assert.rejects(client.syncNow(), {
    code: "DEVICE_LINKED_UPLOAD_PENDING", reason: "DEVICE_LEDGER_CHANGED",
  });
  assert.equal(effects.some((event) => Array.isArray(event) && event[0] === "send"), false);
});

test("a new dashboard requires explicit disconnect and a rejected reset preserves the old signing key", async (t) => {
  const { client, behavior, stateDir, stateFile, effects } = fixture(t);
  await client.connect(options);
  const previous = fs.readFileSync(stateFile);
  const original = behavior.enrollment;
  const originalKey = fs.readFileSync(original.file);
  await assert.rejects(client.connect({ ...options, origin: "https://other.example.test" }), {
    code: "DEVICE_ALREADY_LINKED",
  });
  assert.deepEqual(fs.readFileSync(stateFile), previous);

  behavior.claimFailure = refused("DEVICE_INVALID_CODE");
  await assert.rejects(client.connect(options), { code: "DEVICE_INVALID_CODE" });
  assert.deepEqual(fs.readFileSync(stateFile), previous);
  assert.deepEqual(fs.readFileSync(original.file), originalKey);
  assert.equal(fs.readdirSync(stateDir).filter((entry) => entry.startsWith("key-")).length, 1);
  assert.equal(effects.filter((item) => item === "enable").length, 1);

  behavior.claimFailure = null;
  await client.connect(options);
  assert.notEqual(behavior.enrollment.publicKey, original.publicKey);
  assert.equal(fs.existsSync(original.file), false);
  assert.equal(fs.readdirSync(stateDir).filter((entry) => entry.startsWith("key-")).length, 1);
});

test("an ambiguous claim preserves its staged key until the same ledger is reauthorized", async (t) => {
  const { client, behavior, stateDir, stateFile, effects } = fixture(t);
  await client.connect(options);
  const previous = fs.readFileSync(stateFile);
  const original = behavior.enrollment;
  const attemptFile = path.join(stateDir, "pending-enrollment.json");

  behavior.claimFailure = refused("DEVICE_ENROLLMENT_UNCERTAIN");
  await assert.rejects(client.connect(options), { code: "DEVICE_ENROLLMENT_UNCERTAIN" });
  const draft = behavior.enrollment;
  assert.notEqual(draft.publicKey, original.publicKey);
  assert.equal(fs.existsSync(draft.file), true);
  assert.equal(fs.existsSync(original.file), true);
  assert.deepEqual(fs.readFileSync(stateFile), previous);
  assert.equal(fs.readFileSync(attemptFile, "utf8").includes(options.code), false);
  assert.equal((await client.status()).warning, "DEVICE_ENROLLMENT_UNCERTAIN");

  behavior.claimFailure = refused("DEVICE_INVALID_CODE");
  await assert.rejects(client.connect({ ...options, code: "b".repeat(43) }), { code: "DEVICE_INVALID_CODE" });
  assert.equal(behavior.enrollment.publicKey, draft.publicKey);
  assert.equal(fs.existsSync(attemptFile), true);

  behavior.attemptLedgerId = "changed";
  const attempts = effects.filter((item) => item === "claim").length;
  await assert.rejects(client.connect({ ...options, code: "c".repeat(43) }), { code: "DEVICE_LEDGER_CHANGED" });
  assert.equal(effects.filter((item) => item === "claim").length, attempts);

  behavior.attemptLedgerId = ledgerId;
  behavior.claimFailure = null;
  await client.connect({ ...options, code: "d".repeat(43) });
  assert.equal(behavior.enrollment.publicKey, draft.publicKey);
  assert.equal(fs.existsSync(attemptFile), false);
  assert.equal(fs.existsSync(original.file), false);
});

test("an unreadable secondary cannot keep the primary uploading after disconnect", async (t) => {
  const { client, stateDir, stateFile, behavior } = fixture(t);
  await client.connect(options);
  const secondary = path.join(stateDir, "secondary-connection.json");
  fs.writeFileSync(secondary, "{", { mode: 0o600 });
  const result = await client.disable();
  assert.equal(result.linked, false);
  assert.equal(result.warning, "DEVICE_SCHEDULE_CLEANUP_PENDING");
  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(fs.existsSync(behavior.enrollment.file), false);
  assert.equal(fs.readFileSync(secondary, "utf8"), "{");
});

test("disconnecting an unconfirmed first enrollment removes its staged credentials", async (t) => {
  const { client, behavior, stateDir } = fixture(t);
  behavior.claimFailure = refused("DEVICE_ENROLLMENT_UNCERTAIN");
  await assert.rejects(client.connect(options), { code: "DEVICE_ENROLLMENT_UNCERTAIN" });
  assert.deepEqual(await client.status(), { linked: false, autoSync: false, warning: "DEVICE_ENROLLMENT_UNCERTAIN" });
  const pendingKey = behavior.enrollment.file;
  await client.disable();
  assert.equal(fs.existsSync(pendingKey), false);
  assert.equal(fs.existsSync(path.join(stateDir, "pending-enrollment.json")), false);
});

test("a manually paired key can be reused without overwriting either original file", async (t) => {
  const { client, home, behavior, effects } = fixture(t);
  const passphrase = randomBytes(32).toString("base64url");
  const file = enrollmentKey(path.join(home, ".ai", "aiusage", "ui"), origin);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  keypair(file, passphrase);
  const original = fs.readFileSync(file);
  const publicKey = fs.readFileSync(file + ".pub", "utf8");

  await assert.rejects(client.connect({ ...options, passphrase: "wrong" }), {
    code: "DEVICE_SIGNING_KEY_UNAVAILABLE",
  });
  assert.equal(effects.includes("claim"), false);
  await client.connect({ ...options, passphrase });
  assert.equal(behavior.enrollment.publicKey, publicKey);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.notDeepEqual(fs.readFileSync(behavior.enrollment.file), original);
  await client.disable();
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.readFileSync(file + ".pub", "utf8"), publicKey);
});

test("only a bare HTTPS origin and well-formed authorization are sent", async (t) => {
  const { client, effects, stateFile } = fixture(t);
  for (const address of ["http://usage.example.test", "http://127.0.0.1", origin + "/settings",
    "https://alice:secret@usage.example.test", origin + "?", "https://usage.examp\nle.test"]) {
    await assert.rejects(client.connect({ ...options, origin: address }), { code: "DEVICE_INVALID_ORIGIN" });
  }
  await assert.rejects(client.connect({ ...options, code: "bad" }), { code: "DEVICE_INVALID_CODE" });
  assert.deepEqual(effects, []);
  assert.equal(fs.existsSync(stateFile), false);
});

test("vault uses separate owner-only storage, unique encryption and authentication", (t) => {
  const home = homeFixture(t);
  const state = path.join(home, "state");
  const secrets = path.join(home, "secrets");
  privateDirectory(state, true);
  const vault = createVault(state, secrets);
  const entry = vault.stage();
  const other = vault.stage();
  const plaintext = Buffer.from("test only secret");
  keypair(entry.file, plaintext);
  keypair(other.file, plaintext);
  vault.storeSecret(entry, plaintext);

  const file = path.join(entry.folder, "push-secret.key");
  const kek = path.join(secrets, "push-secret.key");
  const raw = fs.readFileSync(file, "utf8");
  assert.match(raw, /^enc:v1:/);
  assert.equal(raw.includes(plaintext), false);
  assert.deepEqual(vault.unlock(entry.id).passphrase, plaintext);
  assert.equal(fs.readFileSync(kek).length, 32);
  assert.notEqual(path.dirname(kek), path.dirname(file));
  if (process.platform !== "win32") {
    for (const dir of [state, secrets, entry.folder]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    for (const privateFile of [file, kek, entry.file]) assert.equal(fs.statSync(privateFile).mode & 0o777, 0o600);
  }

  vault.storeSecret(entry, plaintext);
  assert.notEqual(fs.readFileSync(file, "utf8"), raw);
  fs.writeFileSync(path.join(other.folder, "push-secret.key"), raw, { mode: 0o600 });
  assert.equal(vault.unlock(other.id), null);
  fs.writeFileSync(file, raw.replace(/^enc:v1:./, (prefix) => prefix.endsWith("A") ? "enc:v1:B" : "enc:v1:A"));
  assert.equal(vault.unlock(entry.id), null);
});

test("local connection status never exposes the authorization, passphrase, KEK or signing paths", async (t) => {
  const { client, stateFile, behavior, kekDir } = fixture(t);
  const status = await client.connect(options);
  const local = fs.readFileSync(stateFile, "utf8");
  const value = JSON.stringify(status);
  const credentials = [options.code, behavior.enrollment.passphrase.toString("hex"),
    fs.readFileSync(path.join(kekDir, "push-secret.key")).toString("hex"), behavior.enrollment.file];
  for (const secret of credentials) {
    assert.equal(local.includes(secret), false);
    assert.equal(value.includes(secret), false);
  }
});
