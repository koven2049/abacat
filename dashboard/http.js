"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { promisify } = require("node:util");
const zlib = require("node:zlib");
const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);
const panelCompression = { params: {
  [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
  [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
} };
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const root = path.join(__dirname, "..") + path.sep;

class HttpError extends Error {
  constructor(statusCode, message, code = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function checkBodyHeaders(req, limit) {
  const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "请发送 JSON。");
  if (Number(req.headers["content-length"]) > limit) {
    throw new HttpError(413, "请求体过大。");
  }
}

function readBody(req, limit, prefix = Buffer.alloc(0)) {
  checkBodyHeaders(req, limit);
  return new Promise((resolve, reject) => {
    // Bound storage even when the sender uses many tiny HTTP chunks.
    const capacity = limit + prefix.length;
    let buffer = Buffer.allocUnsafe(Math.min(capacity, 16 * 1024));
    let offset = prefix.copy(buffer);
    const timer = setTimeout(() => abort(new HttpError(408, "请求已超时。")), 15_000);
    function abort(error) {
      clearTimeout(timer);
      req.pause();
      req.off("data", append);
      buffer = null;
      reject(error);
    }
    function append(chunk) {
      const end = offset + chunk.length;
      if (end > capacity) return abort(new HttpError(413, "请求体过大。"));
      if (end > buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(capacity, Math.max(end, 2 * buffer.length)));
        buffer.copy(next, 0, 0, offset);
        buffer = next;
      }
      offset += chunk.copy(buffer, offset);
    }
    req.once("error", abort);
    req.once("close", () => {
      if (!req.readableEnded) abort(new HttpError(400, "请求体不完整。"));
    });
    req.once("end", () => {
      clearTimeout(timer);
      if (buffer) resolve(buffer.subarray(0, offset));
    });
    req.on("data", append);
  });
}

function parseObject(body) {
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    throw new HttpError(400, "JSON 格式无效。");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "请求体应为一个对象。");
  }
  return value;
}

function acceptsEncoding(header, target) {
  const entries = (header || "").split(",").map((entry) => entry.trim().toLowerCase().split(";"));
  const match = entries.find(([name]) => name.trim() === target) ||
    entries.find(([name]) => name.trim() === "*");
  if (!match) return false;
  const quality = match.slice(1).find((value) => value.trim().startsWith("q="));
  return quality === undefined || Number(quality.trim().slice(2)) > 0;
}

const acceptsGzip = (header) => acceptsEncoding(header, "gzip");

function json(res, status, value, encoding, { brotli: preferBrotli = false, replacer } = {}) {
  const body = JSON.stringify(value, replacer);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (encoding !== undefined && Buffer.byteLength(body) >= 1024) {
    headers.Vary = "Accept-Encoding";
    const useBrotli = preferBrotli && acceptsEncoding(encoding, "br");
    if (useBrotli || acceptsGzip(encoding)) {
      headers["Content-Encoding"] = useBrotli ? "br" : "gzip";
      const compression = useBrotli ? brotli(body, panelCompression) : gzip(body);
      return compression.then((compressed) => {
        if (res.destroyed) return;
        res.writeHead(status, headers);
        res.end(compressed);
      });
    }
  }
  res.writeHead(status, headers);
  res.end(body);
}

function startRequest(req, res) {
  const context = { id: randomUUID(), path: "unknown", transport: "blocked" };
  const start = performance.now();
  res.setHeader("X-Request-Id", context.id);
  res.once("finish", () => {
    console.error(JSON.stringify({
      event: "request", ...context, method: methods.has(req.method) ? req.method : "other",
      status: res.statusCode, durationMs: Math.round(performance.now() - start),
    }));
  });
  return context;
}

function reportFailure(error, errorCode, id, status) {
  const code = errorCode || (typeof error.code === "string" &&
    /^(?:ENOENT|EACCES|EPERM|EISDIR|SQLITE_[A-Z_]+|ERR_SQLITE_ERROR)$/.test(error.code) ? error.code : undefined);
  const frames = (error.stack || "").split("\n").slice(1).flatMap((line) => {
    const at = line.indexOf(root);
    const match = at >= 0 && /^([\w./\\-]+\.js:\d+:\d+)/.exec(line.slice(at + root.length));
    return match ? [match[0]] : [];
  }).slice(0, 5);
  console.error(JSON.stringify({
    event: "request_error", id, status, code, message: errorCode ? error.message : "Unhandled dashboard error",
    stack: frames,
  }));
}

function fail(res, error) {
  if (res.headersSent || res.destroyed) {
    res.end();
    return;
  }
  const status = Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 600
    ? error.statusCode : 500;
  const errorCode = error instanceof HttpError ? error.code : undefined;
  if (status === 413 || (res.req && !res.req.complete)) {
    // Half-close after sending the error. Allow the peer to receive it before forcing teardown.
    res.setHeader("Connection", "close");
    const req = res.req;
    if (req && !req.complete) {
      const timer = setTimeout(() => req.destroy(), 1_000).unref();
      req.once("close", () => clearTimeout(timer));
    }
  }
  if (error.retryAfter) res.setHeader("Retry-After", String(error.retryAfter));
  const id = res.getHeader("X-Request-Id") || randomUUID();
  if (status >= 500) {
    res.setHeader("X-Request-Id", id);
    reportFailure(error, errorCode, id, status);
  }
  return json(res, status, {
    error: status >= 500 && !errorCode ? "Dashboard request failed." : error.message,
    ...(errorCode ? { code: errorCode } : {}),
    ...(status >= 500 ? { requestId: id } : {}),
  });
}

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

module.exports = { HttpError, acceptsEncoding, acceptsGzip, checkBodyHeaders, fail, json, parseObject, readBody,
  readJSON, startRequest, writeJSON };
