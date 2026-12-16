"use strict";

const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { HttpError } = require("./http.js");
const { openPrivateStore } = require("./private-store.js");

const scopes = new Set(["usage:read", "prices:read", "sources:read"]);
const dayMs = 86_400_000;
const maxActive = 100;

const digest = (token) => createHash("sha256").update(token).digest();
const iso = (ms) => ms == null ? null : new Date(ms).toISOString();

function publicEntry(row) {
  return { id: row.id, name: row.name, scopes: JSON.parse(row.scopes), createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at), revokedAt: iso(row.revoked_at) };
}

function openTokens(dataDir, defaultEnabled = false) {
  const db = openPrivateStore(dataDir, "api-tokens.sqlite3");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        digest BLOB NOT NULL UNIQUE,
        name TEXT NOT NULL,
        scopes TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS api_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      )
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  const setting = db.prepare("SELECT enabled FROM api_settings WHERE id = 1");
  const saveSetting = db.prepare(`
    INSERT INTO api_settings (id, enabled) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled
  `);
  const activeToken = db.prepare("SELECT id, scopes FROM api_tokens WHERE digest = ? AND expires_at > ? AND revoked_at IS NULL");
  const getEntry = db.prepare("SELECT id, name, scopes, created_at, expires_at, revoked_at FROM api_tokens WHERE id = ?");
  const listEntries = db.prepare(`
    SELECT id, name, scopes, created_at, expires_at, revoked_at FROM api_tokens
    ORDER BY (revoked_at IS NULL AND expires_at > ?) DESC, created_at DESC, id LIMIT 250
  `);
  const insert = db.prepare(`
    INSERT INTO api_tokens (id,digest,name,scopes,created_at,expires_at)
    SELECT ?,?,?,?,?,? WHERE (
      SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL AND expires_at > ?
    ) < ?
  `);
  const revoke = db.prepare("UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?");
  const prune = db.prepare("DELETE FROM api_tokens WHERE COALESCE(revoked_at,expires_at) < ?");
  const list = () => listEntries.all(Date.now()).map(publicEntry);
  return {
    list,
    isEnabled: () => Boolean(setting.get()?.enabled ?? defaultEnabled),
    setEnabled(enabled) {
      if (typeof enabled !== "boolean") throw new HttpError(400, "Expected a boolean API setting.");
      saveSetting.run(Number(enabled));
      return { enabled, tokens: list() };
    },
    issue({ name, scopes: selected, expiresDays = 90 }) {
      if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\p{Cc}]/u.test(name)) {
        throw new HttpError(400, "Enter a token name of up to 80 characters.");
      }
      if (!Array.isArray(selected) || !selected.length || selected.length > scopes.size ||
          selected.some((scope) => !scopes.has(scope)) || new Set(selected).size !== selected.length) {
        throw new HttpError(400, "Choose one or more supported read scopes.");
      }
      if (!Number.isSafeInteger(expiresDays) || expiresDays < 1 || expiresDays > 365) {
        throw new HttpError(400, "Token expiry must be between 1 and 365 days.");
      }
      const now = Date.now();
      const id = randomUUID();
      const token = "aiu_" + randomBytes(32).toString("base64url");
      prune.run(now - 90 * dayMs);
      if (!insert.run(id, digest(token), name.trim(), JSON.stringify(selected), now,
        now + expiresDays * dayMs, now, maxActive).changes) {
        throw new HttpError(409, "Revoke an active token before issuing another.");
      }
      return { token, entry: publicEntry(getEntry.get(id)) };
    },
    revoke(id) {
      if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id) || !revoke.run(Date.now(), id).changes) {
        throw new HttpError(404, "Token not found.");
      }
    },
    verify(header) {
      const token = typeof header === "string" && /^Bearer (aiu_[A-Za-z0-9_-]{43})$/i.exec(header)?.[1];
      if (!token) return null;
      const row = activeToken.get(digest(token), Date.now());
      return row ? { id: row.id, scopes: JSON.parse(row.scopes) } : null;
    },
    close: () => db.close(),
  };
}

function rateError(message, retryAfter) {
  return Object.assign(new HttpError(429, message), { retryAfter });
}

function smoothLimiter(burst, intervalMs, message = "Too many API requests.") {
  let next = -Infinity;
  return () => {
    const now = Date.now();
    const wait = next - (burst - 1) * intervalMs - now;
    if (wait > 0) throw rateError(message, Math.ceil(wait / 1000));
    // Only admitted requests spend a slot. One slot becomes available at each interval.
    next = Math.max(next, now) + intervalMs;
  };
}

function accessLimiter({ windowMs = 60_000, message = "Too many API requests." } = {}) {
  const maxBuckets = 1024;
  const buckets = new Map();
  const limited = (until, now) => rateError(message, Math.ceil((until - now) / 1000));
  function reclaimable(now) {
    let retryAt = Infinity;
    for (const [key, bucket] of buckets) {
      if (bucket.inFlight) {
        retryAt = Math.min(retryAt, now + 1000);
      } else {
        if (bucket.until <= now || bucket.count < bucket.limit) return key;
        retryAt = Math.min(retryAt, bucket.until);
      }
    }
    throw limited(retryAt, now);
  }
  function check(key, limit, now) {
    const bucket = buckets.get(key);
    if (bucket) {
      const count = bucket.until > now ? bucket.count : 0;
      if (count >= limit) throw limited(bucket.until, now);
      if (count + bucket.inFlight >= limit) throw limited(now + 1000, now);
      return { bucket };
    }
    return buckets.size < maxBuckets ? {} : { evict: reclaimable(now) };
  }
  function charge(key, limit) {
    const now = Date.now();
    let { bucket, evict } = check(key, limit, now);
    if (!bucket || bucket.until <= now) {
      if (bucket) buckets.delete(key);
      else if (buckets.size >= maxBuckets) buckets.delete(evict);
      // Keep the same object when the window rolls over during a reservation.
      bucket ??= { inFlight: 0 };
      bucket.until = now + windowMs;
      bucket.count = 0;
      buckets.set(key, bucket);
    }
    bucket.limit = limit;
    return bucket;
  }
  const take = (key, limit) => { charge(key, limit).count++; };
  take.check = (key, limit) => { check(key, limit, Date.now()); };
  take.reserve = (key, limit) => {
    const bucket = charge(key, limit);
    bucket.inFlight++;
    let settled = false;
    return (failed) => {
      if (settled) return;
      settled = true;
      bucket.inFlight--;
      const expired = bucket.until <= Date.now();
      if (failed && !expired) bucket.count++;
      if (!bucket.inFlight && (expired || !bucket.count) && buckets.get(key) === bucket) buckets.delete(key);
    };
  };
  take.reset = () => buckets.clear();
  return take;
}

module.exports = { openTokens, accessLimiter, rateError, smoothLimiter };
