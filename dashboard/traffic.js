"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { HttpError } = require("./http.js");

const visitorCookie = "__Host-abacat_visitor";
const visitorPattern = /(?:^|;\s*)__Host-abacat_visitor=([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})(?:;|$)/;
const monitor = /uptimerobot|uptime.kuma|healthchecks\.io|pingdom|better\s*uptime|checkly|statuscake|kube-probe|blackbox.exporter|agent-tag\b/i;
const ai = /\b(?:gptbot|oai-searchbot|chatgpt-user|claudebot|claude-searchbot|claude-user|anthropic-ai|perplexitybot|perplexity-user|bytespider|ccbot|cohere-ai|google-extended|duckassistbot|meta-externalagent|meta-externalfetcher)\b/i;
const crawler = /googlebot|bingbot|yandexbot|baiduspider|duckduckbot|applebot|petalbot|facebookexternalhit|crawler|spider/i;
const bot = /bot\b|curl\/|wget\/|python-requests\/|python-httpx\/|headless|phantomjs|go-http-client\/|libwww-perl\/|postmanruntime\//i;
const browser = /(?:chrome|chromium|firefox|safari|edg|opr|msie|crios|fxios)[/ ]/i;
const channels = new Set([
  "baidu", "bilibili", "bing", "chatgpt", "claude", "deepseek", "discord", "douyin", "duckduckgo",
  "email", "facebook", "feishu", "github", "google", "hackernews", "instagram", "linkedin", "linuxdo",
  "newsletter", "perplexity", "reddit", "rss", "telegram", "tiktok", "twitter", "wechat", "weibo",
  "x", "xiaohongshu", "yahoo", "youtube", "zhihu",
]);

function classify(ua) {
  const type = ai.test(ua) ? "ai" : crawler.test(ua) ? "crawler" : bot.test(ua) ? "bot"
    : browser.test(ua) ? "human" : "unknown";
  const device = /ipad|tablet|kindle|silk\/|android(?!.*mobile)/i.test(ua) ? "tablet"
    : /mobile|iphone|ipod|windows phone/i.test(ua) ? "mobile"
    : /windows|macintosh|x11|cros|linux/i.test(ua) ? "desktop" : "unknown";
  return { type, device };
}

function source(referer, host) {
  if (!referer || referer.length > 2048 || /[\s\\]/.test(referer)) return "direct";
  const url = URL.parse(referer);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return "direct";
  const name = url.hostname.replace(/\.$/, "");
  if (name === host || name.length > 253 || !name.includes(".")) return "direct";
  const labels = name.split(".");
  const suffix = labels.at(-1);
  if (!/^[a-z]{2,63}$/.test(suffix) || /^(alt|corp|home|internal|invalid|lan|local|localdomain|localhost|test)$/.test(suffix) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return "direct";
  // Strip per-user subdomains, keeping the site for common two-part suffixes.
  const countrySuffix = suffix.length === 2 && /^(ac|co|com|net|org|gov)$/.test(labels.at(-2));
  return labels.slice(countrySuffix ? -3 : -2).join(".");
}

function excluded(headers) {
  return /(?:^|;\s*)traffic_exclude=1(?:;|$)/.test(headers.cookie) || monitor.test(headers["user-agent"]);
}

function privateFile(file, create) {
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_RDWR } = fs.constants;
  const flags = create ? O_APPEND | O_CREAT | O_RDWR : O_RDONLY;
  const fd = fs.openSync(file, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Unexpected traffic file");
    if ((info.mode & 0o7777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return { fd, size: info.size };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function rotate(file) {
  let index = 1;
  for (; index <= 32; index++) {
    try {
      fs.closeSync(privateFile(file + "." + index, false).fd);
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw error;
    }
  }
  for (let i = Math.min(index, 32); i > 0; i--) {
    fs.renameSync(i === 1 ? file : file + "." + (i - 1), file + "." + i);
  }
}

// A single dashboard process serializes complete lines and rotation. Never keep a
// descriptor open across requests, so a sealed archive cannot receive late rows.
function logWriter(root) {
  const dir = path.join(root, "logs");
  const file = path.join(dir, "traffic.jsonl");
  let lastWarning = -Infinity;
  return function append(event) {
    function write() {
      let fd;
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(dir).isDirectory()) throw new Error("Unexpected traffic directory");
        const row = Buffer.from(JSON.stringify({ time: new Date().toISOString(), ...event }) + "\n");
        let size;
        ({ fd, size } = privateFile(file, true));
        // A crash can leave an incomplete final line. Discard only that fragment.
        if (size) {
          const tail = Buffer.alloc(Math.min(size, 4096));
          fs.readSync(fd, tail, 0, tail.length, size - tail.length);
          const end = tail.lastIndexOf(10) + 1;
          if (!end && size > tail.length) throw new Error("Unexpected traffic line");
          if (end !== tail.length) {
            size -= tail.length - end;
            fs.ftruncateSync(fd, size);
          }
        }
        if (size + row.length > 8 * 1024 * 1024) {
          fs.closeSync(fd);
          fd = undefined;
          rotate(file);
          ({ fd, size } = privateFile(file, true));
        }
        if (fs.writeSync(fd, row) !== row.length) {
          fs.ftruncateSync(fd, size);
          throw new Error("Incomplete traffic line");
        }
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
    try {
      write();
      return true;
    } catch {
      if (Date.now() - lastWarning > 60000) {
        lastWarning = Date.now();
        console.error("Cannot append public dashboard traffic log.");
      }
      return false;
    }
  };
}

function createTraffic(origin, root) {
  const host = new URL(origin).hostname;
  const append = logWriter(root);
  const pages = new Map();
  const digest = value => createHash("sha256").update(host + "\0" + value).digest("hex");
  const lifetime = 12 * 3600 * 1000;
  function begin(req, res, transport, url) {
    const headers = req.headers;
    if (!transport.secure || transport.origin !== origin || req.method !== "GET" ||
        req.url.split(/[?#]/, 1)[0] !== "/" || excluded(headers) ||
        (headers["sec-fetch-dest"] && headers["sec-fetch-dest"] !== "document") ||
        ["sec-purpose", "purpose", "x-moz"].some(key => /prefetch|prerender/i.test(headers[key]))) return;

    const cookie = visitorPattern.exec(headers.cookie)?.[1];
    const value = cookie || randomUUID();
    if (!cookie) res.setHeader("Set-Cookie", visitorCookie + "=" + value +
      "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000");
    const id = randomUUID();
    const visitor = digest(value);
    const country = headers["cf-ipcountry"];
    const channel = url.searchParams.get("utm_source")?.toLowerCase();
    const row = {
      host, path: "/", id, visitor, source: source(headers.referer, host),
      country: transport.client !== "proxy" && /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : "unknown",
      ...classify(headers["user-agent"] ?? ""),
      ...(channels.has(channel) ? { utm_source: channel } : {}),
    };
    const opened = performance.now();
    res.once("finish", () => {
      if (res.statusCode !== 200 || !append(row)) return;
      if (pages.size >= 8192) pages.delete(pages.keys().next().value);
      pages.set(id, { visitor, opened, duration: -1, reports: 0 });
    });
    return id;
  }

  function report(req, { id, duration }) {
    const page = pages.get(id);
    const cookie = visitorPattern.exec(req.headers.cookie)?.[1];
    if (!page || !cookie || excluded(req.headers) || page.visitor !== digest(cookie) ||
        performance.now() - page.opened > lifetime) throw new HttpError(403, "Invalid page.");
    if (!Number.isInteger(duration) || duration < 0 || duration > 86400 ||
        duration > (performance.now() - page.opened) / 1000 + 1) throw new HttpError(400, "Invalid duration.");
    if (duration <= page.duration || page.reports >= 120) return;
    if (append({ event: "duration", host, id, duration })) {
      page.duration = duration;
      page.reports++;
    }
  }
  return { begin, report };
}

module.exports = { createTraffic };
