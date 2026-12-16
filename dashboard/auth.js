"use strict";

const { createHash, randomBytes, scrypt: scryptCallback, timingSafeEqual } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isIP } = require("node:net");
const { promisify } = require("node:util");
const { HttpError } = require("./http.js");
const { openPrivateStore } = require("./private-store.js");
const { readHiddenLine, readPipedLine } = require("./terminal.js");
const { accessLimiter, rateError, smoothLimiter } = require("./tokens.js");

const scrypt = promisify(scryptCallback);
const SCRYPT_OPTIONS = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const PASSWORD_BYTES = 1024;
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const GUEST_SESSION_SECONDS = 24 * 60 * 60;
const GUEST_IDLE_MS = 6 * 60 * 60 * 1000;
const MAX_GUEST_ATTEMPTS = 30;
const TOUCH_INTERVAL_MS = 60_000;
const REVOKE_ALL_SQL = `
  UPDATE auth_epoch SET generation = generation + 1;
  DELETE FROM sessions;
  DELETE FROM widget_access;
`;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_IP_ATTEMPTS = 5;
const MAX_PUBLIC_VERIFICATIONS = 2;
const MAX_LOCAL_VERIFICATIONS = 1;
const MAX_LOGIN_QUEUE = 8;
const WAIT_MS = 2_000;
const PUBLIC_COOKIE = "__Host-aiusage_session";
const LOCAL_COOKIE = "aiusage_dashboard_session";
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function retirePushStore(db, dataDir) {
  const legacy = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name IN ('push_keys', 'push_subscriptions')").get();
  db.exec(`
    DROP TRIGGER IF EXISTS revoke_push;
    DROP TABLE IF EXISTS push_subscriptions;
    DROP TABLE IF EXISTS push_keys;
  `);
  if (!legacy) return;
  // Only the old store owned a 32-byte, single-link key at this exact path.
  const key = path.join(dataDir, "push-secret.key");
  const stat = fs.lstatSync(key, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.nlink === 1 && stat.size === 32 && (!process.getuid || stat.uid === process.getuid())) {
    fs.unlinkSync(key);
  }
}

function openStore(dataDir) {
  const db = openPrivateStore(dataDir, "auth.sqlite3");
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS password (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        salt BLOB NOT NULL,
        hash BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        digest BLOB PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin'
      );
      CREATE TABLE IF NOT EXISTS auth_epoch (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        generation INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO auth_epoch VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS widget_access (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        generation INTEGER NOT NULL,
        digest BLOB NOT NULL,
        leaders INTEGER NOT NULL DEFAULT 0
      );
    `);
    if (!db.prepare("PRAGMA table_info(sessions)").all().some(({ name }) => name === "last_seen_at")) {
      db.exec("ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0");
      db.prepare("UPDATE sessions SET last_seen_at = ?").run(Date.now());
    }
    if (!db.prepare("PRAGMA table_info(sessions)").all().some(({ name }) => name === "role")) {
      db.exec("ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
    }
    if (!db.prepare("PRAGMA table_info(widget_access)").all().some(({ name }) => name === "leaders")) {
      db.exec("ALTER TABLE widget_access ADD COLUMN leaders INTEGER NOT NULL DEFAULT 0");
    }
    retirePushStore(db, dataDir);
    db.exec("COMMIT");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function validPassword(password) {
  return typeof password === "string" && password.length > 0 &&
    Buffer.byteLength(password) <= PASSWORD_BYTES && !/[\r\n\0]/.test(password);
}

async function hashPassword(password) {
  if (!validPassword(password)) {
    throw Error(`Password must contain 1 to ${PASSWORD_BYTES} bytes on one line.`);
  }
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64, SCRYPT_OPTIONS);
  return { salt, hash };
}

async function setPassword(dataDir, password) {
  const { salt, hash } = await hashPassword(password);
  const db = openStore(dataDir);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare(`
      INSERT INTO password (id, salt, hash) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET salt = excluded.salt, hash = excluded.hash
    `).run(salt, hash);
    db.exec(`${REVOKE_ALL_SQL} COMMIT`);
  } finally {
    db.close();
  }
}

async function readHiddenPassword() {
  if (!process.stdin.isTTY) throw Error("A terminal or explicit --stdin is required.");
  const password = await readHiddenLine("New password: ", PASSWORD_BYTES);
  const confirmation = await readHiddenLine("Confirm new password: ", PASSWORD_BYTES);
  if (password !== confirmation) throw Error("Passwords do not match.");
  return password;
}

function readPassword(stdin) {
  return stdin ? readPipedLine("--stdin", PASSWORD_BYTES) : readHiddenPassword();
}

async function changePassword(dataDir, { stdin = false } = {}) {
  await setPassword(dataDir, await readPassword(stdin));
}

function passwordExists(db) {
  const current = db.prepare("SELECT salt, hash FROM password WHERE id = 1").get();
  if (!current) return false;
  if (current.salt?.byteLength !== 16 || current.hash?.byteLength !== 64)
    throw Error("Invalid dashboard password record.");
  return true;
}

function requireExistingPassword(dataDir) {
  const file = path.join(dataDir, "auth.sqlite3");
  let db;
  try {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      const { DatabaseSync } = require("node:sqlite");
      db = new DatabaseSync(file, { readOnly: true });
      if (passwordExists(db)) return;
    }
  } catch {
    // Sign-in startup can only proceed with a usable, previously set password.
  } finally {
    db?.close();
  }
  throw Error("A dashboard password is required. Run abacat start in a terminal first.");
}

async function initializePassword(dataDir, { stdin = false, nonInteractive = false } = {}) {
  if (nonInteractive) {
    requireExistingPassword(dataDir);
    return false;
  }
  const db = openStore(dataDir);
  try {
    if (passwordExists(db)) return false;
    // Another process may set a password while the operator is typing.
    const { salt, hash } = await hashPassword(await readPassword(stdin));
    db.exec("BEGIN IMMEDIATE");
    const result = db.prepare(`
      INSERT INTO password (id, salt, hash) VALUES (1, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(salt, hash);
    db.exec("COMMIT");
    return result.changes === 1;
  } finally {
    db.close();
  }
}

function publicOrigin(value) {
  if (value == null) return null;
  const url = typeof value === "string" ? URL.parse(value) : null;
  // Comparing the raw input also rejects characters the URL parser would discard.
  if (!url || url.protocol !== "https:" || url.origin !== value.replace(/\/$/, "") ||
      !/^[-\w.:[\]]+$/.test(url.hostname)) {
    throw Error("Expected an HTTPS origin without a path or credentials.");
  }
  return url;
}

function clientNetwork(ip) {
  if (typeof ip !== "string") return null;
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return null;
  const address = URL.parse(`http://[${ip}]`)?.hostname.slice(1, -1);
  if (!address) return null;
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(address);
  if (mapped) {
    const hi = Number.parseInt(mapped[1], 16);
    const lo = Number.parseInt(mapped[2], 16);
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  }
  const [leading, trailing] = address.split("::");
  const groups = leading ? leading.split(":") : [];
  if (trailing !== undefined) {
    const tail = trailing ? trailing.split(":") : [];
    groups.push(...Array(8 - groups.length - tail.length).fill("0"), ...tail);
  }
  return groups.slice(0, 4).join(":") + "::/64";
}

function requestTransport(req, publicUrl, trustedProxy = false) {
  if (!LOOPBACK.has(req.socket.remoteAddress)) return null;
  const { host, "x-forwarded-proto": forwardedProto } = req.headers;
  if (publicUrl && host?.toLowerCase() === publicUrl.host && forwardedProto === "https") {
    // This opt-in requires a Cloudflare-only ingress that replaces the client IP header.
    const visitor = trustedProxy === true ? clientNetwork(req.headers["cf-connecting-ip"]) : null;
    return { secure: true, origin: publicUrl.origin, client: visitor ?? "proxy" };
  }
  if (Object.keys(req.headers).some((name) => /^(?:forwarded$|x-forwarded-|cf-)/.test(name))) {
    return null;
  }
  if (typeof host !== "string" || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) {
    return null;
  }
  const url = URL.parse(`http://${host}`);
  return url && { secure: false, origin: url.origin, client: "loopback" };
}

function validFetchSite(req) {
  return [undefined, "same-origin", "none"].includes(req.headers["sec-fetch-site"]);
}

function validMutation(req, transport) {
  if (!transport || !validFetchSite(req)) return false;
  const { origin } = req.headers;
  return origin === transport.origin || (!transport.secure && origin === undefined);
}

function createVerifier(maxActive) {
  const queued = new Map();
  const occupied = new Set();
  let active = 0;
  const busy = () => rateError("Login is busy. Try again shortly.", 1);
  function advance() {
    while (active < maxActive && queued.size) {
      const [ip, waiting] = queued.entries().next().value;
      queued.delete(ip);
      clearTimeout(waiting.timer);
      active++;
      waiting.resolve();
    }
  }
  return async function verify(client, check) {
    if (occupied.has(client) || queued.size >= MAX_LOGIN_QUEUE) throw busy();
    occupied.add(client);
    try {
      if (active < maxActive) active++;
      else await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          queued.delete(client);
          reject(busy());
        }, WAIT_MS);
        queued.set(client, { resolve, timer });
      });
      try {
        return await check();
      } finally {
        active--;
        advance();
      }
    } finally {
      occupied.delete(client);
    }
  };
}

function cookieName(transport) {
  return transport.secure ? PUBLIC_COOKIE : LOCAL_COOKIE;
}

function sessionDigest(token) {
  return createHash("sha256").update(token).digest();
}

function requestDigest(req, transport) {
  const prefix = `${cookieName(transport)}=`;
  const cookie = (req.headers.cookie ?? "").split(";")
    .map((value) => value.trim()).find((value) => value.startsWith(prefix));
  const token = cookie?.slice(prefix.length);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? sessionDigest(token) : null;
}

function setCookie(res, transport, token, maxAge) {
  const attributes = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
  res.setHeader("Set-Cookie", `${cookieName(transport)}=${token}; ${attributes}${transport.secure ? "; Secure" : ""}`);
}

function createAuth({ dataDir, origin, trustedProxy = false, allowAnonymous = false }) {
  const publicUrl = publicOrigin(origin);
  const db = openStore(dataDir);
  const getTransport = (req) => requestTransport(req, publicUrl, trustedProxy);
  const getPassword = db.prepare("SELECT salt, hash, generation FROM password JOIN auth_epoch USING (id) WHERE id = 1");
  const getSession = db.prepare("SELECT last_seen_at, role FROM sessions WHERE digest = ? AND expires_at > ? AND last_seen_at > ?");
  const touchSession = db.prepare("UPDATE sessions SET last_seen_at = ? WHERE digest = ?");
  const deleteSession = db.prepare("DELETE FROM sessions WHERE digest = ?");
  const deleteExpired = db.prepare("DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at <= ? OR (role = 'guest' AND last_seen_at <= ?)");
  const cleanup = setInterval(() => {
    const now = Date.now();
    try {
      deleteExpired.run(now, now - IDLE_MS, now - GUEST_IDLE_MS);
    } catch (error) {
      if (error.errcode !== 5) console.error(JSON.stringify({ event: "session_cleanup_failed" }));
    }
  }, 15 * 60_000);
  cleanup.unref();
  const insertSession = db.prepare(`
    INSERT INTO sessions (digest, expires_at, last_seen_at, role)
    SELECT ?, ?, ?, 'admin' FROM password JOIN auth_epoch USING (id) WHERE id = 1 AND salt = ? AND generation = ?
  `);
  const insertGuestSession = db.prepare(`
    INSERT INTO sessions (digest, expires_at, last_seen_at, role)
    SELECT ?, ?, ?, 'guest' FROM password JOIN auth_epoch USING (id) WHERE id = 1 AND generation = ?
  `);
  const loginMessage = "Too many login attempts.";
  const publicAttempts = accessLimiter({ windowMs: RATE_WINDOW_MS, message: loginMessage });
  const localAttempts = accessLimiter({ windowMs: RATE_WINDOW_MS, message: loginMessage });
  const guestAttempts = accessLimiter({ windowMs: RATE_WINDOW_MS, message: loginMessage });
  const verifyPublic = createVerifier(MAX_PUBLIC_VERIFICATIONS);
  const verifyLocal = createVerifier(MAX_LOCAL_VERIFICATIONS);
  let rateSalt;
  let limitAnonymous;

  function sessionRole(req) {
    const transport = getTransport(req);
    const digest = transport && requestDigest(req, transport);
    if (!digest) return null;
    const now = Date.now();
    const session = getSession.get(digest, now, now - IDLE_MS);
    if (!session) return null;
    const role = session.role === "guest" ? "guest" : "admin";
    if (role === "guest") {
      if (!allowAnonymous || session.last_seen_at <= now - GUEST_IDLE_MS) return null;
    }
    if (now - session.last_seen_at >= TOUCH_INTERVAL_MS) touchSession.run(now, digest);
    return role;
  }

  return {
    transport: getTransport,
    acceptsRequest: (req) => Boolean(getTransport(req)),
    acceptsMutation: (req) => validMutation(req, getTransport(req)),
    setupRequired: () => !getPassword.get(),
    allowAnonymous: () => Boolean(allowAnonymous),
    session: sessionRole,

    loginAnonymous(req, res) {
      if (!allowAnonymous) throw new HttpError(404, "找不到该接口。");
      const transport = getTransport(req);
      if (!validMutation(req, transport)) throw new HttpError(403, "Login requires a trusted origin.");
      const credential = getPassword.get();
      if (!credential) throw new HttpError(503, "Run abacat ui init to set the dashboard password.", "PASSWORD_SETUP_REQUIRED");
      guestAttempts(transport.client, MAX_GUEST_ATTEMPTS);
      const token = randomBytes(32).toString("base64url");
      const now = Date.now();
      if (!insertGuestSession.run(sessionDigest(token), now + GUEST_SESSION_SECONDS * 1000, now,
        credential.generation).changes) {
        return false;
      }
      setCookie(res, transport, token, GUEST_SESSION_SECONDS);
      return true;
    },

    async login(req, res, password) {
      const transport = getTransport(req);
      if (!validMutation(req, transport)) throw new HttpError(403, "Login requires a trusted origin.");
      const credential = getPassword.get();
      if (!credential) throw new HttpError(503, "Run abacat ui init to set the dashboard password.", "PASSWORD_SETUP_REQUIRED");
      const salt = Buffer.from(credential.salt).toString("hex");
      if (salt !== rateSalt) {
        rateSalt = salt;
        publicAttempts.reset();
        localAttempts.reset();
        limitAnonymous = smoothLimiter(3, 10_000, loginMessage);
      }
      if (!validPassword(password)) return false;
      const verify = transport.secure ? verifyPublic : verifyLocal;
      const attempts = transport.secure ? publicAttempts : localAttempts;
      const chargeAnonymous = transport.client === "proxy" ? limitAnonymous : null;
      const settle = chargeAnonymous ? null : attempts.reserve(transport.client, MAX_IP_ATTEMPTS);
      let verified = false;
      let failed = false;
      try {
        verified = await verify(transport.client, async () => {
          chargeAnonymous?.();
          const hash = await scrypt(password, credential.salt, 64, SCRYPT_OPTIONS);
          return timingSafeEqual(hash, credential.hash);
        });
        failed = !verified;
      } finally {
        settle?.(failed);
      }
      if (!verified) return false;
      const token = randomBytes(32).toString("base64url");
      const now = Date.now();
      if (!insertSession.run(sessionDigest(token), now + SESSION_SECONDS * 1000, now,
        credential.salt, credential.generation).changes) {
        return false;
      }
      setCookie(res, transport, token, SESSION_SECONDS);
      return true;
    },

    authenticated(req) {
      return sessionRole(req) === "admin";
    },

    logout(req, res, { all = false } = {}) {
      const transport = getTransport(req);
      if (!validMutation(req, transport)) throw new HttpError(403, "Logout requires a trusted origin.");
      const digest = requestDigest(req, transport);
      if (all) {
        db.exec(`BEGIN IMMEDIATE; ${REVOKE_ALL_SQL} COMMIT`);
      } else if (digest) deleteSession.run(digest);
      setCookie(res, transport, "", 0);
    },

    close() {
      clearInterval(cleanup);
      db.close();
    },
  };
}

module.exports = { changePassword, createAuth, initializePassword, publicOrigin, requestTransport, setPassword, validFetchSite };
