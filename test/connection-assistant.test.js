"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { request } = require("node:http");
const { homedir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { startAssistant } = require("../dashboard/connection-assistant.js");

const token = () => randomBytes(32).toString("base64url");
const dashboard = "https://ledger.example.test";
const connected = { linked: true, origin: dashboard, autoSync: true, history: "all",
  lastSync: "2026-12-15T04:50:00.000Z", agents: [{ id: "codex", status: "ok" }] };

async function rawStatus(url, options) {
  return new Promise((resolve, reject) => {
    const req = request(url, options, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
      res.once("error", reject);
    });
    req.once("error", reject);
    req.end();
  });
}

async function fixture(t, options = {}) {
  let launchUrl;
  const assistant = await startAssistant({
    client: { status: async () => ({ linked: false }) },
    sources: { inspectSources: async () => [] },
    openBrowser: async (url) => { launchUrl = new URL(url); },
    ...options,
  });
  t.after(assistant.close);
  const launch = launchUrl.hash.slice(1);
  const session = token();

  function post(route, body = {}, headers = {}) {
    return fetch(assistant.origin + "/api/" + route, {
      method: "POST",
      headers: { Origin: assistant.origin, "Content-Type": "application/json",
        "X-Abacat-Assistant": session, ...headers },
      body: JSON.stringify(body),
    });
  }

  async function authorize() {
    const res = await post("session", { token: session }, { "X-Abacat-Assistant": launch });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.doesNotMatch(text, new RegExp(launch + "|" + session));
  }

  return { assistant, launchUrl, launch, session, post, authorize };
}

test("assistant assets and APIs enforce a single-use launch and same-origin session", async (t) => {
  const { assistant, launchUrl, launch, session, post, authorize } = await fixture(t);
  assert.equal(launchUrl.hostname, "127.0.0.1");
  assert.equal(launchUrl.pathname, "/");
  assert.equal(launchUrl.search, "");
  assert.match(launch, /^[A-Za-z0-9_-]{43}$/);

  const landing = await fetch(assistant.origin);
  assert.equal(landing.status, 200);
  assert.equal(landing.headers.get("cache-control"), "no-store");
  assert.equal(landing.headers.get("referrer-policy"), "no-referrer");
  assert.match(landing.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.doesNotMatch(await landing.text(), new RegExp(launch + "|" + session));
  assert.equal(await rawStatus(assistant.origin, { headers: { Host: "evil.example.test" } }), 403);
  assert.equal((await fetch(assistant.origin + "/api/status")).status, 403);
  assert.equal((await post("status", {}, { "X-Abacat-Assistant": launch })).status, 403);
  assert.equal((await post("session", { token: session }, {
    Origin: dashboard, "X-Abacat-Assistant": launch,
  })).status, 403);

  await authorize();
  assert.equal((await post("session", { token: token() }, { "X-Abacat-Assistant": launch })).status, 403);
  assert.equal((await post("status", {}, { Origin: dashboard })).status, 403);
  assert.equal((await post("status", {}, { Origin: "" })).status, 403);
  assert.equal((await post("status", {}, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post("status", {}, { "Sec-Fetch-Site": "same-site" })).status, 403);
  assert.equal(await rawStatus(assistant.origin + "/api/status", { method: "POST", headers: {
    Host: "evil.example.test", "X-Forwarded-Host": launchUrl.host, Origin: assistant.origin,
    "X-Abacat-Assistant": session, "Content-Type": "application/json",
  } }), 403);
  assert.equal((await post("status", {}, { "X-Abacat-Assistant": token() })).status, 403);
  assert.equal((await post("status", {}, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await post("status", { large: "X".repeat(21_000) })).status, 413);
  const sameOrigin = await post("status", {}, { "Sec-Fetch-Site": "same-origin" });
  assert.equal(sameOrigin.status, 200);
  assert.equal((await sameOrigin.json()).state.linked, false);
});

test("connection options and actions stay local and only expose the public status fields", async (t) => {
  const code = token();
  const privatePath = path.join(homedir(), "private-usage-path");
  let state = { linked: false }, supplied;
  const { post, authorize } = await fixture(t, {
    client: {
      status: async () => state,
      connect: async ({ onProgress, ...fields }) => {
        supplied = fields;
        state = { ...connected, history: "today", since: "2026-12-15", autoSync: false,
          signingSecret: code, name: code, agents: [{ id: "codex", status: "ok", path: privatePath },
            { id: code, status: "blocked" }, { id: "claude", status: code }],
          lastError: code };
        return state;
      },
      syncNow: async () => state,
      setAutoSync: async (enabled) => (state = { ...state, autoSync: enabled }),
      disable: async () => (state = { linked: false, warning: "DEVICE_SCHEDULE_CLEANUP_PENDING" }),
    },
  });
  await authorize();
  const fields = { origin: dashboard, code, history: "today", autoSync: false, name: "" };
  for (const origin of [dashboard + "/manage", dashboard + "#", dashboard + "?", "http://example.test",
    "https://name:key@ledger.example.test", "https://@ledger.example.test", "https://ledger.example.test\\other"]) {
    const bad = await post("connect", { ...fields, origin });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: "DEVICE_INVALID_ORIGIN" });
  }
  assert.equal(supplied, undefined);
  const res = await post("connect", fields);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes(code));
  assert.ok(!text.includes(privatePath));
  assert.deepEqual(supplied, { ...fields, name: undefined });
  assert.deepEqual(JSON.parse(text).state, { ...connected, history: "today", since: "2026-12-15",
    autoSync: false, pending: false });

  assert.equal((await (await post("automatic", { enabled: true })).json()).state.autoSync, true);
  assert.equal((await (await post("automatic", { enabled: false })).json()).state.autoSync, false);
  assert.equal((await (await post("sync")).json()).state.lastSync, connected.lastSync);
  const disconnected = (await (await post("disconnect")).json()).state;
  assert.equal(disconnected.linked, false);
  assert.equal(disconnected.warning, "DEVICE_SCHEDULE_CLEANUP_PENDING");
});

test("custom source paths only reach the local authorizer and require explicitly allowing outside-home paths", async (t) => {
  const authorizations = [];
  const outside = path.resolve(homedir(), "..", "external-install", "usage.db");
  const { post, authorize } = await fixture(t, {
    pickPath: async (kind, language) => {
      assert.equal(kind, "database");
      assert.equal(language, "zh");
      return outside;
    },
    sources: {
      authorizeSource: async (...args) => authorizations.push(args),
      inspectSources: async (options) => {
        assert.deepEqual(options, { remember: false, diagnostics: true });
        return [{ id: "codex", status: "empty", raw: outside }];
      },
    },
  });
  await authorize();

  assert.equal((await post("source-selection", { id: "opencode", candidate: "relative/path" })).status, 400);
  const selected = await post("source-selection", { id: "opencode", language: "zh" });
  const text = await selected.text();
  assert.ok(!text.includes("external-install"));
  assert.equal(JSON.parse(text).outsideHome, true);
  const refused = await post("source-authorization", { id: "opencode" });
  assert.deepEqual(await refused.json(), { error: "SOURCE_CONFIRM_REQUIRED" });
  assert.equal(refused.status, 403);
  assert.deepEqual(authorizations, []);
  assert.equal((await post("source-authorization", { id: "opencode", confirmOutside: true })).status, 200);
  assert.deepEqual(authorizations, [["opencode", outside]]);
  assert.equal((await post("source-authorization", { id: "opencode", confirmOutside: true })).status, 400);

  const local = path.join(homedir(), "usage");
  const internal = await post("source-selection", { id: "codex", candidate: local });
  assert.equal((await internal.json()).outsideHome, false);
  assert.equal((await post("source-cancel")).status, 200);
  assert.equal((await post("source-authorization", { id: "codex" })).status, 400);
  await post("source-selection", { id: "codex", candidate: local });
  assert.equal((await post("source-authorization", { id: "codex" })).status, 200);
  assert.deepEqual(authorizations.at(-1), ["codex", local]);
  const response = await post("sources");
  const data = await response.text();
  assert.ok(!data.includes("external-install"));
  assert.deepEqual(JSON.parse(data).agents, [{ id: "codex", status: "empty" }]);
});

test("internal errors are scrubbed and an in-progress link excludes competing changes", async (t) => {
  const code = token();
  let enter, release;
  const started = new Promise((resolve) => { enter = resolve; });
  const barrier = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const { post, authorize } = await fixture(t, {
    client: {
      connect: async ({ onProgress }) => {
        onProgress("collecting");
        enter();
        await barrier;
        throw Object.assign(Error("sensitive: " + code), { code: "DEVICE_LINKED_UPLOAD_PENDING" });
      },
      status: async () => ({ ...connected, pending: true, lastError: "DEVICE_RULES_PENDING" }),
      syncNow: async () => { throw Error("safe message refusal: " + code); },
    },
  });
  await authorize();
  const connection = post("connect", { origin: dashboard, code, history: "all", autoSync: true, name: "" });
  await started;
  try {
    assert.equal((await (await post("progress")).json()).progress, "collecting");
    const busy = await post("sync");
    assert.equal(busy.status, 409);
    assert.deepEqual(await busy.json(), { error: "ASSISTANT_BUSY" });
  } finally {
    release();
  }
  const result = await connection;
  const text = await result.text();
  assert.ok(!text.includes(code));
  assert.equal(JSON.parse(text).state.lastError, "DEVICE_RULES_PENDING");
  assert.equal(JSON.parse(text).state.pending, true);
  const failed = await post("sync");
  assert.deepEqual(await failed.json(), { error: "ASSISTANT_ACTION_FAILED" });
});

test("assistant stops after Done or idle timeout and can be reopened", async (t) => {
  const first = await fixture(t);
  await first.authorize();
  const { hostname, port } = new URL(first.assistant.origin);
  const preconnect = require("node:net").connect({ host: hostname, port: Number(port) });
  t.after(() => preconnect.destroy());
  await require("node:events").once(preconnect, "connect");
  let timedOut = false;
  preconnect.setTimeout(2000, () => { timedOut = true; preconnect.destroy(); });
  const done = await first.post("close");
  assert.equal(done.status, 200);
  assert.equal((await done.json()).closed, true);
  await first.assistant.closed;
  assert.equal(timedOut, false, "Closing waited for the browser to time out");
  await assert.rejects(fetch(first.assistant.origin), /fetch failed/);

  const second = await fixture(t, { idleMs: 100, lifetimeMs: 200 });
  assert.notEqual(first.launch, second.launch);
  await second.assistant.closed;
  await assert.rejects(fetch(second.assistant.origin), /fetch failed/);

  await assert.rejects(startAssistant({
    client: {}, sources: {}, openBrowser: async () => { throw Error("private launch details"); },
  }), { code: "ASSISTANT_BROWSER_UNAVAILABLE", message: "ASSISTANT_BROWSER_UNAVAILABLE" });
});

test("only recognized local source issues appear in assistant diagnostics", async (t) => {
  const { authorize, post } = await fixture(t, {
    sources: { inspectSources: async ({ diagnostics }) => {
      assert.equal(diagnostics, true);
      return [{ id: "claude", status: "blocked", reason: "permission-denied" },
        { id: "codex", status: "blocked", reason: "untrusted detail" }];
    } },
  });
  await authorize();
  const response = await post("sources");
  assert.deepEqual((await response.json()).agents, [
    { id: "claude", status: "blocked", reason: "permission-denied" }, { id: "codex", status: "blocked" },
  ]);
});
