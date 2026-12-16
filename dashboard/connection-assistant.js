"use strict";

const { randomBytes, timingSafeEqual } = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const { homedir } = require("node:os");
const path = require("node:path");
const { providers } = require("../providers");
const { openAssistant, pickAssistantPath } = require("./assistant/system.js");

const host = "127.0.0.1";
const assets = new Map([
  ["/", ["assistant/index.html", "text/html; charset=utf-8"]],
  ["/assistant.css", ["assistant/assistant.css", "text/css; charset=utf-8"]],
  ["/assistant.mjs", ["assistant/assistant.mjs", "text/javascript; charset=utf-8"]],
  ["/messages.mjs", ["assistant/messages.mjs", "text/javascript; charset=utf-8"]],
  ["/core.css", ["public/core.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["public/favicon.svg", "image/svg+xml"]],
  ["/favicon-dark.svg", ["public/favicon-dark.svg", "image/svg+xml"]],
]);
const tools = new Map(providers.map(({ id, label, defaultDb }) =>
  [id, { id, label, kind: defaultDb ? "database" : "directory" }]));
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const localReasons = new Set(["invalid-format", "invalid-path", "permission-denied", "read-failed",
  "runtime-unavailable", "timeout"]);
const sourceStates = new Set(["ok", "empty", "blocked"]);
const publicErrors = new Set([
  "DEVICE_ALREADY_LINKED", "DEVICE_NOT_LINKED", "DEVICE_INVALID_ORIGIN", "DEVICE_INVALID_CODE",
  "DEVICE_ENROLLMENT_UNCERTAIN", "DEVICE_ENROLLMENT_UPGRADE_REQUIRED", "DEVICE_CONNECTION_STATE_FAILED",
  "DEVICE_ENROLLMENT_FAILED", "DEVICE_ENROLLMENT_CONFLICT", "DEVICE_LINK_STATE_FAILED",
  "DEVICE_SIGNING_KEY_UNAVAILABLE", "DEVICE_LEDGER_CHANGED", "DEVICE_RULES_PENDING",
  "DEVICE_SYNC_BUSY", "DEVICE_NAME_NOT_SAVED", "DEVICE_STATUS_UPLOAD_PENDING",
  "DEVICE_SCHEDULE_CLEANUP_PENDING", "AUTO_SYNC_UNAVAILABLE", "DEVICE_LINKED_UPLOAD_PENDING",
  "SOURCE_CONFIGURED", "INVALID_SOURCE", "INVALID_PATH", "OVERLAPPING_PATH", "NO_USAGE",
  "INVALID_FORMAT", "PERMISSION_DENIED", "READ_FAILED", "MISSING", "TIMEOUT",
  "RUNTIME_UNAVAILABLE", "SOURCE_BUSY", "PICKER_UNAVAILABLE",
]);
const codes = new Set(["DEVICE_LINKED_UPLOAD_PENDING", "DEVICE_RULES_PENDING"]);
const securityHeaders = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
    "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

class AssistantError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function write(res, status, type, body) {
  res.writeHead(status, { ...securityHeaders, "Content-Type": type });
  res.end(body);
}

function respond(res, status, document) {
  write(res, status, "application/json; charset=utf-8", JSON.stringify(document));
}

function localHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function authorized(req, address, secret) {
  const provided = localHeader(req, "x-abacat-assistant");
  return secret && localHeader(req, "origin") === "http://" + address &&
    (!req.headersDistinct["sec-fetch-site"] || localHeader(req, "sec-fetch-site") === "same-origin") &&
    typeof provided === "string" && tokenPattern.test(provided) &&
    timingSafeEqual(Buffer.from(provided), secret);
}

async function readBody(req) {
  const limit = 20_000;
  if (Number(localHeader(req, "content-length")) > limit) {
    throw new AssistantError("ASSISTANT_INVALID_REQUEST", 413);
  }
  const parts = [];
  let size = 0;
  req.setTimeout(6_000, () => req.destroy());
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) throw new AssistantError("ASSISTANT_INVALID_REQUEST", 413);
      parts.push(chunk);
    }
  } finally {
    req.setTimeout(0);
  }
  try {
    const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {}
  throw new AssistantError("ASSISTANT_INVALID_REQUEST");
}

function httpsOrigin(value) {
  if (typeof value !== "string" || value.length > 2048 ||
      !/^https:\/\/[^/?#@\\\s\p{Cc}]+\/?$/iu.test(value.trim())) return undefined;
  try {
    return new URL(value.trim()).origin;
  } catch {
    return undefined;
  }
}

function connectFields({ origin, code, history, autoSync, name }) {
  origin = httpsOrigin(origin);
  if (!origin) throw new AssistantError("DEVICE_INVALID_ORIGIN");
  if (typeof code !== "string" || !tokenPattern.test(code.trim())) {
    throw new AssistantError("DEVICE_INVALID_CODE");
  }
  if (history !== "all" && history !== "today" || typeof autoSync !== "boolean" ||
      typeof name !== "string" || name.length > 80 || /[\p{Cc}]/u.test(name)) {
    throw new AssistantError("ASSISTANT_INVALID_REQUEST");
  }
  return { origin, code: code.trim(), history, autoSync, name: name.trim() || undefined };
}

function safeState(input = {}, local = false) {
  const { linked, origin, history, since, autoSync, lastSync, lastError, warning, schedulerIssue, agents, pending } = input;
  const sourceList = Array.isArray(agents) ? agents.flatMap(({ id, status, reason }) => {
    if (!tools.has(id) || !sourceStates.has(status)) return [];
    return [{ id, status, ...(local && status === "blocked" && localReasons.has(reason) ? { reason } : {}) }];
  }) : [];
  const time = typeof lastSync === "string" ? Date.parse(lastSync) : NaN;
  return {
    linked: linked === true,
    origin: httpsOrigin(origin),
    history: history === "all" || history === "today" ? history : undefined,
    since: typeof since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : undefined,
    autoSync: autoSync === true,
    lastSync: Number.isFinite(time) ? new Date(time).toISOString() : undefined,
    pending: pending === true,
    lastError: publicErrors.has(lastError) ? lastError : undefined,
    warning: publicErrors.has(warning) ? warning : undefined,
    schedulerIssue: publicErrors.has(schedulerIssue) ? schedulerIssue : undefined,
    agents: sourceList,
  };
}

function outsideHome(value) {
  const relative = path.relative(homedir(), value);
  return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
}

async function startAssistant({
  openBrowser = openAssistant,
  pickPath = pickAssistantPath,
  client = require("../lib/linked-client.js"),
  sources = require("../lib/linked-sources.js"),
  idleMs = 10 * 60_000,
  lifetimeMs = 30 * 60_000,
} = {}) {
  const files = new Map(await Promise.all([...assets].map(async ([url, [file, type]]) =>
    [url, { type, data: await fs.readFile(path.join(__dirname, file)) }])));
  const launchSecret = Buffer.from(randomBytes(32).toString("base64url"));
  let sessionSecret, launchTimer, selection, progress, active = false;
  let idleTimer, lifetimeTimer, expiresAt, closing = false, address;
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  function close() {
    if (!closing) {
      closing = true;
      launchSecret.fill(0);
      sessionSecret?.fill(0);
      sessionSecret = undefined;
      selection = undefined;
      clearTimeout(launchTimer);
      clearTimeout(idleTimer);
      clearTimeout(lifetimeTimer);
      // Chromium may have speculative sockets that have never sent a request.
      server.close(resolveClosed);
      server.closeAllConnections();
    }
    return closed;
  }

  function renew() {
    clearTimeout(idleTimer);
    const idleRemaining = Math.min(idleMs, Math.max(0, expiresAt - Date.now()));
    idleTimer = setTimeout(close, idleRemaining);
    return Date.now() + idleRemaining;
  }

  function select(id, candidate) {
    if (typeof candidate !== "string" || candidate.length > 4096 || /[\p{Cc}]/u.test(candidate) ||
        !path.isAbsolute(candidate) || (process.platform === "win32" && !/^[a-z]:[/\\]/i.test(candidate))) {
      throw new AssistantError("INVALID_PATH");
    }
    selection = { id, candidate, outsideHome: outsideHome(candidate) };
    return { selected: true, outsideHome: selection.outsideHome };
  }

  const actions = new Map([
    ["/api/connect", async (body) => {
      try {
        const fields = connectFields(body);
        const onProgress = (stage) => {
          if (stage === "collecting" || stage === "uploading") progress = stage;
        };
        return { state: safeState(await client.connect({ ...fields, onProgress })) };
      } catch (error) {
        if (!codes.has(error?.code ?? error?.message)) throw error;
        return { state: safeState(await client.status()) };
      } finally {
        progress = undefined;
      }
    }],
    ["/api/sync", async () => {
      try {
        return { state: safeState(await client.syncNow()) };
      } catch (error) {
        if (!codes.has(error?.code ?? error?.message)) throw error;
        return { state: safeState(await client.status()) };
      }
    }],
    ["/api/automatic", async ({ enabled }) => {
      if (typeof enabled !== "boolean") throw new AssistantError("ASSISTANT_INVALID_REQUEST");
      return { state: safeState(await client.setAutoSync(enabled)) };
    }],
    ["/api/disconnect", async () => {
      return { state: safeState(await client.disable()) };
    }],
    ["/api/source-selection", async ({ id, candidate, language }) => {
      selection = undefined;
      const tool = tools.get(id);
      if (!tool) throw new AssistantError("INVALID_SOURCE");
      const selected = candidate === undefined ? await pickPath(tool.kind, language) : candidate;
      return selected == null ? { selected: false } : select(id, selected);
    }],
    ["/api/source-cancel", () => {
      selection = undefined;
      return {};
    }],
    ["/api/source-authorization", async ({ id, confirmOutside }) => {
      if (!selection || selection.id !== id) throw new AssistantError("INVALID_PATH");
      if (selection.outsideHome && confirmOutside !== true) throw new AssistantError("SOURCE_CONFIRM_REQUIRED", 403);
      const { candidate } = selection;
      selection = undefined;
      await sources.authorizeSource(id, candidate);
      return { saved: true };
    }],
    ["/api/close", (_body, res) => {
      res.once("finish", close);
      return { closed: true };
    }],
  ]);

  async function handle(req, res) {
    if (closing || req.socket.remoteAddress !== host || localHeader(req, "host") !== address) {
      respond(res, 403, { error: "ASSISTANT_FORBIDDEN" });
      return;
    }
    if (req.method === "GET" && files.has(req.url)) {
      const { type, data } = files.get(req.url);
      write(res, 200, type, data);
      return;
    }
    const bootstrap = req.url === "/api/session";
    const secret = bootstrap && !sessionSecret ? launchSecret : bootstrap ? undefined : sessionSecret;
    if (req.method !== "POST" || !authorized(req, address, secret)) {
      respond(res, 403, { error: "ASSISTANT_FORBIDDEN" });
      return;
    }
    if (localHeader(req, "content-type") !== "application/json") {
      respond(res, 415, { error: "ASSISTANT_INVALID_REQUEST" });
      return;
    }
    if (req.url === "/api/progress") {
      await readBody(req);
      if (closing) throw new AssistantError("ASSISTANT_FORBIDDEN", 403);
      respond(res, 200, { progress });
      return;
    }
    if (active) throw new AssistantError("ASSISTANT_BUSY", 409);

    const body = await readBody(req);
    if (closing) throw new AssistantError("ASSISTANT_FORBIDDEN", 403);
    if (active) throw new AssistantError("ASSISTANT_BUSY", 409);
    active = true;
    const expires = renew();
    try {
      let result;
      if (bootstrap) {
        if (sessionSecret || typeof body.token !== "string" || !tokenPattern.test(body.token)) {
          throw new AssistantError("ASSISTANT_FORBIDDEN", 403);
        }
        sessionSecret = Buffer.from(body.token);
        launchSecret.fill(0);
        clearTimeout(launchTimer);
        result = {};
      } else if (req.url === "/api/status") {
        result = { state: safeState(await client.status()), tools: [...tools.values()] };
      } else if (req.url === "/api/sources") {
        result = { agents: safeState({ agents: await sources.inspectSources({ remember: false, diagnostics: true }) }, true).agents };
      } else {
        const action = actions.get(req.url);
        if (!action) throw new AssistantError("ASSISTANT_INVALID_REQUEST", 404);
        result = await action(body, res);
      }
      const deadline = closing ? expires : renew();
      respond(res, 200, { ...result, expiresAt: deadline });
    } finally {
      active = false;
    }
  }

  const server = http.createServer({
    headersTimeout: 8_000,
    requestTimeout: 12_000,
    keepAliveTimeout: 1_000,
    connectionsCheckingInterval: 2_000,
    maxHeaderSize: 8192,
  }, (req, res) => {
    handle(req, res).catch((error) => {
      if (res.destroyed || res.headersSent) return;
      const code = error?.code ?? error?.message;
      const safe = error instanceof AssistantError ? code : publicErrors.has(code) ? code : "ASSISTANT_ACTION_FAILED";
      respond(res, error instanceof AssistantError ? error.status : 422, { error: safe });
    });
  });
  server.maxConnections = 16;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.removeListener("error", reject);
      address = host + ":" + server.address().port;
      resolve();
    });
  });
  expiresAt = Date.now() + lifetimeMs;
  lifetimeTimer = setTimeout(close, lifetimeMs);
  launchTimer = setTimeout(close, 45_000);
  renew();
  const origin = "http://" + address;
  try {
    await openBrowser(origin + "/#" + launchSecret.toString());
  } catch {
    await close();
    throw new AssistantError("ASSISTANT_BROWSER_UNAVAILABLE", 500);
  }
  return { origin, close, closed, browserOpened: true };
}

module.exports = { startAssistant };
