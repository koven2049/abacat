"use strict";

const { createHash, timingSafeEqual } = require("node:crypto");
const { HttpError, parseObject, readBody } = require("../http.js");
const { openPrivateStore } = require("../private-store.js");
const { widgetLeaders } = require("../public/mobile-usage.mjs");
const { sumUsage } = require("../public/usage-math.mjs");
const { accessLimiter, smoothLimiter } = require("../tokens.js");
const { widgetTodaySources, widgetTrends } = require("./trends.js");

const lifetime = 5 * 60_000;
const digest = value => createHash("sha256").update(value).digest();
const denied = () => new HttpError(401, "Invalid or expired widget credential.");
const changed = () => new HttpError(409, "Widget pairing has changed.");

function readPairingBody(req) {
  return readBody(req, 128).then(parseObject);
}

function codeDigest(body, allowedKeys) {
  if (Object.keys(body).some(key => !allowedKeys.includes(key)) ||
      typeof body.code !== "string" || !/^\d{8}$/.test(body.code)) {
    throw new HttpError(400, "Enter an eight-digit pairing code.");
  }
  return digest(body.code);
}

function todaySummary(report, leaders, mode) {
  const { date, timezone, sources } = report;
  const visible = sources.filter(source => !source.hidden);
  const measured = widgetTodaySources(visible, date, timezone);
  const { totalTokens, costUSD, costPartial } = sumUsage(measured);
  const latest = visible.reduce((time, source) => Math.max(time, Date.parse(source.lastSync) || 0), 0);
  return {
    date, timezone, totalTokens,
    ...(mode === undefined ? { costUSD, costPartial } : {}),
    lastSync: latest ? new Date(latest).toISOString() : null,
    incomplete: !visible.length || measured.some(source => source.stale || source.state === "waiting"),
    ...(leaders === 1 ? widgetLeaders(visible.flatMap(source => source.tools)) : {}),
    ...(mode === "trends" ? widgetTrends(report) : {}),
  };
}

function createWidget(dataDir, auth) {
  // Bind to the same generation that invalidates logins, including password changes from the CLI.
  const db = openPrivateStore(dataDir, "auth.sqlite3");
  const epoch = db.prepare("SELECT generation FROM auth_epoch WHERE id = 1");
  const active = db.prepare("SELECT generation, digest, leaders FROM widget_access JOIN auth_epoch USING (id, generation)");
  const save = db.prepare(`
    INSERT OR REPLACE INTO widget_access (id, generation, digest, leaders)
    SELECT id, generation, ?, ? FROM auth_epoch WHERE id = 1 AND generation = ?
  `);
  const updateLeaders = db.prepare(`
    UPDATE widget_access SET leaders = ?
    WHERE id = 1 AND generation = ? AND digest = ?
      AND generation = (SELECT generation FROM auth_epoch WHERE id = 1)
  `);
  const revoke = db.prepare("DELETE FROM widget_access");
  const limitAuthenticated = accessLimiter();
  const limitInvalidCredential = accessLimiter();
  const limitClaimClient = accessLimiter();
  const limitAnonymousClaim = smoothLimiter(3, 6_000);
  const limitCodeGuesses = smoothLimiter(10, 2_000);
  let pending;
  let revision = 0;

  async function handle(action, req, transport, readToday) {
    const { method, headers } = req;
    if (action === "pairing") {
      if (headers.authorization !== undefined || (method !== "GET" && !auth.acceptsMutation(req))) {
        throw new HttpError(403, "Use the dashboard session and origin.");
      }
      const { generation } = epoch.get();
      if (!auth.authenticated(req)) throw new HttpError(401, "Sign in to the dashboard.");
      if (method === "POST") {
        limitAuthenticated("issue", 5);
        const beforeRead = revision;
        const body = await readPairingBody(req);
        const code = codeDigest(body, ["code", "leaders"]);
        const { leaders = false } = body;
        if (typeof leaders !== "boolean") throw new HttpError(400, "Expected a boolean leaders setting.");
        // A slow request must not undo a revocation or replace a newer code.
        if (!auth.authenticated(req)) throw new HttpError(401, "Sign in to the dashboard.");
        if (beforeRead !== revision || epoch.get().generation !== generation) throw changed();
        revision++;
        pending = { code, leaders, generation, expires: Date.now() + lifetime };
      } else if (method === "PATCH") {
        const beforeRead = revision;
        const paired = active.get();
        const body = await readPairingBody(req);
        if (Object.keys(body).length !== 1 || typeof body.leaders !== "boolean") {
          throw new HttpError(400, "Expected a boolean leaders setting.");
        }
        if (!auth.authenticated(req)) throw new HttpError(401, "Sign in to the dashboard.");
        if (beforeRead !== revision || epoch.get().generation !== generation) throw changed();
        if (paired) {
          if (!updateLeaders.run(Number(body.leaders), paired.generation, paired.digest).changes) throw changed();
          revision++;
        }
      } else if (method === "DELETE") {
        revision++;
        pending = undefined;
        revoke.run();
      } else if (method !== "GET") throw new HttpError(405, "Unsupported widget method.");
      const paired = active.get();
      return paired?.leaders === 1 ? { paired: true, leaders: true } : { paired: Boolean(paired) };
    }

    const token = /^Bearer (aiw_[a-f0-9]{64})$/.exec(headers.authorization)?.[1];
    if (action === "claim" && method === "POST") {
      if (transport.client === "proxy") limitAnonymousClaim();
      else limitClaimClient(transport.client, 10);
      if (!token) throw denied();
      const current = pending;
      const code = codeDigest(await readPairingBody(req), ["code"]);
      // No asynchronous work between checking the current code and consuming it.
      if (current !== pending) throw denied();
      if (!pending || pending.expires <= Date.now()) {
        pending = undefined;
        throw denied();
      }
      // Bound guesses across sources without letting a failed claim consume the code.
      limitCodeGuesses();
      if (!timingSafeEqual(code, pending.code)) throw denied();
      const { generation, leaders } = pending;
      revision++;
      pending = undefined;
      if (!save.run(digest(token), Number(leaders), generation).changes) throw denied();
      return { paired: true };
    }
    if (action === "today" && method === "GET") {
      const stored = token && active.get();
      if (!stored || !timingSafeEqual(stored.digest, digest(token))) {
        limitInvalidCredential(transport.client, 20);
        throw denied();
      }
      limitAuthenticated("today", 60);
      const mode = headers["x-abacat-widget"];
      if (mode !== undefined && mode !== "tokens" && mode !== "trends") {
        throw new HttpError(400, "Unsupported widget response format.");
      }
      const report = readToday(mode === "trends" ? { widgetTrends: true } : {});
      return todaySummary(report, stored.leaders, mode);
    }
    throw new HttpError(405, "Unsupported widget method.");
  }

  return { handle, close: () => db.close() };
}

module.exports = { createWidget };
