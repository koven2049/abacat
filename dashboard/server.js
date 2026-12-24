"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { brotliCompressSync, constants, gzipSync } = require("node:zlib");
const { fileJSON } = require("../lib/file-json.js");
const { createAuth, validFetchSite } = require("./auth.js");
const { createCollection } = require("./collection.js");
const { readUsage, readUsageComparison, readSourceDirectory } = require("./data.js");
const { createDeviceSync } = require("./device-sync.js");
const { claimPath, createEnrollment, enrollmentPath } = require("./enrollment.js");
const { isRequestId, uniqueName } = require("./link-policy.js");
const prices = require("./prices.js");
const { createSourceChecks } = require("./source-checks.js");
const { HttpError, acceptsEncoding, acceptsGzip, fail, json, parseObject, readBody, startRequest, writeJSON } = require("./http.js");
const { createMobileLinks, WIDGET_FILENAME } = require("./mobile-link.js");
const { accessLimiter, openTokens } = require("./tokens.js");
const { createReceiverHandler, isPricesPath, isSnapshotPath, readIncoming } = require("./transfer.js");
const { createWidget } = require("./widgets/api.js");
const { widgetFile } = require("./widgets/iphone/widget-setup.mjs");

const publicDir = path.join(__dirname, "public");
const defaultVerificationDir = path.join(__dirname, "..", "verification");
const verificationPath = /^\/([0-9a-f]{32}\.txt)$/;
const pwa = require("./pwa.js");
const js = "text/javascript; charset=utf-8";
const managementScripts = ["core-ui.mjs", "core-controls.mjs", "management.js", "app-actions.js", "app.js"];
const reportScripts = ["tasks-public.mjs", "usage-days.mjs", "desktop-dates.mjs"];
const dateStyles = ["core.css", "styles.css", "date-filters.css"];
const assets = {
  ...pwa.assets,
  // Keep browser imports and Scriptable downloads independent of the source layout.
  "/iphone-widget.txt": ["text/plain; charset=utf-8", "../widgets/iphone/iphone-widget.txt"],
  "/widget-setup.mjs": [js, "../widgets/iphone/widget-setup.mjs"],
  "/mobile-link.css": ["text/css; charset=utf-8", "mobile-link.css"],
  "/mobile-link.mjs": [js, "mobile-link.mjs"],
  "/mobile.css": ["text/css; charset=utf-8", "core.css", "mobile.css", "mobile-chart.css", "session.css", "cache.css"],
  "/mobile-preview.css": ["text/css; charset=utf-8", "mobile.css", "mobile-chart.css"],
  "/desktop-compare.mjs": [js, "desktop-compare.mjs"],
  "/compare-math.mjs": [js, "compare-math.mjs"],
  "/compare-charts.mjs": [js, "compare-charts.mjs"],
  "/desktop-dates.mjs": [js, "desktop-dates.mjs"],
  "/desktop-sessions.mjs": [js, "desktop-sessions.mjs"],
  "/desktop-tasks.mjs": [js, ...reportScripts, "desktop-tasks.mjs"],
  "/desktop-tools.mjs": [js, ...reportScripts, "desktop-tools.mjs"],
  "/tasks-public.mjs": [js, "tasks-public.mjs"],
  "/compare.css": ["text/css; charset=utf-8", ...dateStyles, "compare.css"],
  "/tasks.css": ["text/css; charset=utf-8", ...dateStyles, "reports.css", "tasks.css"],
  "/tools.css": ["text/css; charset=utf-8", ...dateStyles, "reports.css", "tools.css"],
  "/desktop-cache.mjs": [js, "cache-view.mjs", "desktop-cache.mjs"],
  "/cache-view.mjs": [js, "cache-view.mjs"],
  "/session-format.mjs": [js, "session-format.mjs"],
  "/session-view.mjs": [js, "session-view.mjs"],
  "/session.css": ["text/css; charset=utf-8", "session.css"],
  "/mobile.js": [js, "core-ui.mjs", "core-controls.mjs", "mobile-view.mjs", "mobile.js"],
  "/mobile-view.mjs": [js, "mobile-view.mjs"],
  "/mobile-tools.mjs": [js, "mobile-tools.mjs"],
  "/mobile-usage.mjs": [js, "mobile-usage.mjs"],
  "/mobile-chart.mjs": [js, "mobile-chart.mjs"],
  "/usage-math.mjs": [js, "usage-math.mjs"],
  "/usage-days.mjs": [js, "usage-days.mjs"],
  "/styles.css": ["text/css; charset=utf-8", ...dateStyles, "usage.css", "prices.css", "session.css", "cache.css"],
  "/usage.css": ["text/css; charset=utf-8", ...dateStyles, "usage.css", "session.css", "cache.css"],
  "/prices.css": ["text/css; charset=utf-8", "core.css", "styles.css", "prices.css"],
  "/signin.css": ["text/css; charset=utf-8", "core.css", "signin.css", "tasks.css"],
  "/guide.css": ["text/css; charset=utf-8", "core.css", "guide.css"],
  "/app.js": ["text/javascript; charset=utf-8", "core-ui.mjs", "usage-start.js"],
  "/usage-app.js": ["text/javascript; charset=utf-8", "core-ui.mjs", "core-controls.mjs", "usage-days.mjs", "usage-view.mjs", "app.js"],
  "/shell.js": [js, "core-ui.mjs", "core-controls.mjs", "app.js"],
  "/prices-entry.js": ["text/javascript; charset=utf-8", "core-ui.mjs", "core-controls.mjs", "prices-view.mjs", "app.js"],
  "/usage-view.js": ["text/javascript; charset=utf-8", "usage-days.mjs", "usage-view.mjs"],
  "/prices-view.js": ["text/javascript; charset=utf-8", "prices-view.mjs"],
  "/price-dialogs.mjs": ["text/javascript; charset=utf-8", "price-dialogs.mjs"],
  "/signin.js": ["text/javascript; charset=utf-8", "core-ui.mjs", "core-controls.mjs", "tasks-public.mjs", "signin.js"],
  "/api-guide.js": [js, "api-guide.js"],
  "/management.js": ["text/javascript; charset=utf-8", "management.js"],
  "/source-controls.js": ["text/javascript; charset=utf-8", "source-controls.js"],
  "/management.css": ["text/css; charset=utf-8", "management.css", "source-controls.css", "api-guide.css"],
  "/operations.js": ["text/javascript; charset=utf-8", "operations.js"],
  "/manage-entry.js": [js, ...managementScripts],
  "/sources-entry.js": [js, ...managementScripts, "source-controls.js"],
  "/manage-entry.css": ["text/css; charset=utf-8", "core.css", "styles.css",
    "management.css", "source-controls.css", "api-guide.css"],
  "/app-actions.js": ["text/javascript; charset=utf-8", "app-actions.js"],
  "/device-actions.js": ["text/javascript; charset=utf-8", "device-actions.js"],
  "/favicon.svg": ["image/svg+xml", "favicon.svg"],
  "/favicon-dark.svg": ["image/svg+xml", "favicon-dark.svg"],
  "/og.png": ["image/png", "og.png"],
};
const entryAssets = new Set(["/mobile.js", "/manage-entry.js", "/sources-entry.js", "/manage-entry.css",
  "/app.js", "/shell.js", "/prices-entry.js", "/signin.js", "/usage.css", "/compare.css", "/tasks.css", "/tools.css",
  "/prices.css", "/signin.css"]);
const highCompression = new Set([...entryAssets, "/desktop-compare.mjs", "/desktop-tasks.mjs", "/desktop-tools.mjs"]);
const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; " +
    "img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};
const hsts = "max-age=31536000";
const prefix = "/api/v1";

function countsRequested(params) {
  if (!params.has("cache")) return false;
  if (params.getAll("cache").length !== 1 || params.get("cache") !== "counts") {
    throw new HttpError(400, "Expected cache=counts.");
  }
  return true;
}

// Project only the wire response. Remote snapshots and cached reports retain
// their original fields, including savings for clients that request them.
function countsReplacer(key, value) {
  if (key !== "cache" || typeof value?.input !== "number" ||
      typeof value.read !== "number" || typeof value.write !== "number") return value;
  const { input, read, write } = value;
  return { input, read, write };
}
const externalScopes = new Map([["usage", "usage:read"], ["prices", "prices:read"], ["sources", "sources:read"]]);

function requestPath(url) {
  if (!url?.startsWith("/") || url.startsWith("//") || url.includes("\\")) {
    throw new HttpError(400, "请求地址无效。");
  }
  return new URL(url, "http://127.0.0.1");
}

function pathPart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "请求地址无效。");
  }
}

async function readObject(req) {
  return parseObject(await readBody(req, 12 * 1024));
}

function prepareAsset(body, type, brotliQuality = 9) {
  if (type === "image/png") return { body, type };
  return { body, type, gzip: gzipSync(body), br: brotliCompressSync(body, {
    params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT },
  }) };
}

function assetContents(parts) {
  const bundled = parts.includes("signin.js") || parts.includes("desktop-tasks.mjs") || parts.includes("desktop-tools.mjs");
  const files = parts.map((part) => {
    let source = fs.readFileSync(path.join(publicDir, part), "utf8");
    // Concatenated bundles share one module scope; drop module exports there.
    if (bundled && reportScripts.includes(part)) source = source.replace(/^export /gm, "");
    if (bundled) source = source.replace(/^import .*from "\.\/([^"]+)";\n/gm,
      (line, file) => parts.includes(file) ? "" : line);
    return source;
  });
  if (parts.includes("prices-view.mjs")) {
    const markup = fs.readFileSync(path.join(publicDir, "prices.html"), "utf8");
    files.unshift("const pricesMarkup = " + JSON.stringify(markup) + ";");
  }
  const source = files.join("\n");
  if (!parts[0].endsWith(".css")) return Buffer.from(source);
  // Trim declaration separators without changing quoted text or selector spacing.
  return Buffer.from(source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\s*([;{}])\s*|(:)\s+/g,
    (match, separator, colon) => separator || colon || match));
}

// WeChat domain verification: serve instance-specific proof files from an
// untracked directory. Symlinks and non-regular files are ignored.
function readVerification(dir, name) {
  const target = path.join(dir, name);
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > 4096) return null;
    const body = Buffer.alloc(info.size);
    const read = fs.readSync(fd, body, 0, info.size, 0);
    return read === info.size ? body : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readDeviceSettings(file) {
  try {
    const prefs = fileJSON(file, {});
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) throw Error("Invalid device settings");
    return prefs;
  } catch {
    throw new HttpError(503, "Check devices.json in the dashboard state directory.", "DEVICE_SETTINGS_INVALID");
  }
}

function setDevice(file, id, change) {
  if (!/^[\w.@:-]{1,160}$/.test(id) || ["__proto__", "constructor", "prototype"].includes(id)) {
    throw new HttpError(400, "机器标识无效。");
  }
  const settings = { ...readDeviceSettings(file) };
  const current = Object.hasOwn(settings, id) ? settings[id] : {};
  const { name, hidden } = change;
  if ((name === undefined && hidden === undefined) ||
      (name !== undefined && (typeof name !== "string" || name.length > 80 ||
        /[\u0000-\u001f\u007f]/.test(name))) ||
      (hidden !== undefined && typeof hidden !== "boolean")) {
    throw new HttpError(400, "请填写有效的机器名称或显示状态。");
  }
  const next = { ...current };
  if (name !== undefined) next.name = name.trim();
  if (hidden !== undefined) next.hidden = hidden;
  settings[id] = next;
  writeJSON(file, settings);
  return next;
}

// Installers can check every bundled asset before opening a database or a socket.
function stripGuestDashboard(html) {
  return html
    .replace(/\s*<a href="#(?:sources|settings)"[^>]*>[^<]*<\/a>/g, "")
    .replace(/\s*<button id="phone-qr"[^>]*>[^<]*<\/button>/g, "")
    .replace(/\s*<section id="(?:sources|settings)"[\s\S]*?<\/section>/g, "");
}

function prepareDashboard({ allowAnonymous = false } = {}) {
  const assetHash = createHash("sha256");
  // HTML normalizes CRLF and lone CR before the browser checks the inline script's CSP hash.
  const bootstrap = fs.readFileSync(path.join(publicDir, "boot.js"), "utf8").replace(/\r\n?/g, "\n");
  const bootstrapHash = createHash("sha256").update(bootstrap).digest("base64");
  const activeCsp = securityHeaders["Content-Security-Policy"]
    .replace("script-src 'self'", `script-src 'self' 'sha256-${bootstrapHash}'`);
  const entries = Object.entries(assets).flatMap(([key, [type, ...parts]]) => {
    if (key === "/og.png" && !fs.existsSync(path.join(publicDir, parts[0]))) return [];
    if (entryAssets.has(key) && type === js) parts.push("register-sw.js");
    const body = type === "image/png" ? fs.readFileSync(path.join(publicDir, parts[0])) : assetContents(parts);
    assetHash.update(key).update(body);
    return [[key, prepareAsset(body, type, highCompression.has(key) ? 11 : 9)]];
  });
  // The public proxy can extend cache lifetimes for static files.
  const assetPrefix = `/assets/${assetHash.digest("hex").slice(0, 16)}`;
  const files = Object.fromEntries([
    ...entries,
    ...entries.map(([key, asset]) => [assetPrefix + key, asset]),
  ]);
  pwa.install(files, assetPrefix, prepareAsset);
  const readTemplate = (file) => entries.reduce(
    (html, [key]) => html.replaceAll(`"${key}"`, `"${assetPrefix}${key}"`),
    fs.readFileSync(path.join(publicDir, file), "utf8"),
  );
  const dashboard = readTemplate("index.html")
    .replace('data-asset-prefix=""', `data-asset-prefix="${assetPrefix}"`)
    .replace("<!-- DASHBOARD_BOOT -->", () => `<script>${bootstrap}</script>`);
  const guestDashboard = stripGuestDashboard(dashboard);
  const signin = readTemplate("signin.html");
  const anonymousTemplate = signin
    .replace('data-initial-session="unknown"',
      `data-initial-session="anonymous" data-allow-anonymous="${allowAnonymous ? "true" : "false"}"`);
  const landing = Object.fromEntries(["active", "guest", "anonymous", "setup"].map((state) => {
    const template = state === "active" ? dashboard : state === "guest" ? guestDashboard : signin;
    const replacement = state === "active" || state === "guest"
      ? `data-initial-session="${state}"`
      : `data-initial-session="${state}" data-allow-anonymous="${allowAnonymous ? "true" : "false"}"`;
    const html = template.replace('data-initial-session="unknown"', replacement);
    return [state, prepareAsset(Buffer.from(html), "text/html; charset=utf-8", 11)];
  }));
  return { files, assetPrefix, landing, activeCsp, anonymousTemplate };
}

function publicDemo(origin, signin) {
  const title = "账房猫 Abacat | Claude Code、Codex 的 Token 用量与费用统计";
  const summary = "查看 Claude Code、Codex 等工具的 Token 用量、缓存命中率和预估费用。";
  const description = summary + "匿名登录体验账房猫看板，或从 GitHub 安装到本机。";
  const install = "https://github.com/koven2049/abacat";
  const guide = `${origin}/guides/cache-hit-rate`;
  const updated = "2026-12-23";
  const intro = `<div class="demo-intro">
    <p data-en="See token usage, cache hit rates and estimated costs for Claude Code, Codex and other tools.">${summary}</p>
    <a href="${install}/blob/main/README.zh.md#快速开始" class="demo-zh">在 GitHub 查看安装指南</a>
    <a href="${install}#quick-start" class="demo-en">View installation instructions on GitHub</a>
    <a href="/guides/cache-hit-rate" class="demo-zh">缓存命中率怎么算？看示例</a>
    <a href="/guides/cache-hit-rate" class="demo-en">How is the cache hit rate calculated?</a>
  </div>`;
  const structured = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", "name": "账房猫 Abacat", "url": origin + "/", "inLanguage": "zh-CN" },
      { "@type": "SoftwareApplication", "name": "账房猫 Abacat", "url": origin + "/", "operatingSystem": "macOS, Linux, Windows",
        "applicationCategory": "DeveloperApplication",
        "description": description, "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" } },
    ],
  };
  const template = signin
    .replace("<title>账房猫</title>", `<title data-en="Abacat | Token usage and costs for Claude Code and Codex">${title}</title>
  <meta name="description" content="${description}">
  <link rel="canonical" href="${origin}/">
  <meta property="og:url" content="${origin}/">
  <meta property="og:type" content="website">
  <script type="application/ld+json">${JSON.stringify(structured).replace(/</g, "\\u003c")}</script>`)
    .replace(/<meta property="og:title"[^>]*>/, `<meta property="og:title" content="${title}">`)
    .replace(/<meta property="og:description"[^>]*>/, `<meta property="og:description" content="${description}">`)
    .replace('property="og:image" content="/', `property="og:image" content="${origin}/`)
    .replace('<h1 id="login-title" data-en="Sign in">登录</h1>',
      `<h1 id="login-title" data-seo-title="1" data-en="Abacat | Token usage and costs for Claude Code and Codex">${title}</h1>`)
    .replace("<!-- DEMO_INTRO -->", intro)
    .replace("<!-- PUBLIC_TASKS_DATA -->", `<noscript><div class="public-tasks">${intro}</div></noscript><!-- PUBLIC_TASKS_DATA -->`);
  const guideHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>缓存命中率怎么算？Token 用量与预估费用示例 | 账房猫 Abacat</title>
<meta name="description" content="用一组 10,000 Token 的示例说明账房猫如何计算缓存命中率，为什么预估费用会和订阅账单不同，以及本机复现步骤。">
<link rel="canonical" href="${guide}">
<meta property="og:url" content="${guide}">
<meta property="og:type" content="article">
<meta property="og:title" content="缓存命中率怎么算？ | 账房猫 Abacat">
<meta property="og:description" content="用一组 10,000 Token 的示例说明缓存命中率、费用估算口径与本机复现步骤。">
<link rel="stylesheet" href="/guide.css">
</head>
<body>
<main class="guide">
<h1>缓存命中率怎么算？一个 10,000 Token 的算例</h1>
<p class="lede">账房猫 Abacat 统计 Claude Code、Codex 等工具的 Token 用量、缓存命中率和预估费用。下面用同一组示例拆开说明计算口径。</p>
<h2>示例数据</h2>
<div class="example">
<dl>
<dt>总输入</dt><dd>10,000 Token</dd>
<dt>缓存写入</dt><dd>1,000 Token</dd>
<dt>缓存读取</dt><dd>6,000 Token</dd>
<dt>未缓存输入</dt><dd>3,000 Token</dd>
</dl>
<p>缓存命中率 = 缓存读取 ÷ 全部输入 = 6,000 ÷ (6,000 + 1,000 + 3,000) = 60%。</p>
</div>
<h2>口径说明</h2>
<ul>
<li>全部输入包括未缓存输入、缓存读取和缓存写入三部分；多次请求先分别汇总各项 Token，再计算比例。</li>
<li>没有输入时显示「—」，避免把 0 当作命中率。</li>
<li>旧设备或旧客户端可能缺少缓存计数，缓存分析会注明缺报，不把缺失当作 0。</li>
<li>命中率只描述输入 Token 的构成，不代表费用节省比例；不同模型的缓存读取费率不同。</li>
</ul>
<h2>为什么预估费用和订阅账单不同</h2>
<p>看板的美元列是按模型 API 价目估算的等价费用。客户端直接提供费用时，账本保留客户端记录；缺少金额时才按价目估算。</p>
<p>订阅套餐（例如月付订阅）的扣款方式与按 Token 计价的 API 不同，所以预估费用不能用来推断订阅实际扣款。实际费用请以厂商账单为准。</p>
<p>估算使用的价表带版本、生效日期和来源；价表缺失或未匹配时显示不可用或部分已知。你可以为模型填写本地价格，或关联到另一个模型的费率；手填价格优先，刷新时保留。</p>
<h2>在本机复现</h2>
<ol>
<li>按<a href="${install}#quick-start">安装指南</a>在本机安装并启动账房猫。</li>
<li>运行你的 AI 工具产生用量，等待账本同步。</li>
<li>在看板查看「缓存」视图：汇总命中率、费用与缺报说明。</li>
</ol>
<h2>看匿名演示</h2>
<div class="next">
<a href="/">打开账房猫演示首页</a>
<a href="${install}/blob/main/README.zh.md#快速开始">在 GitHub 查看安装指南</a>
<a href="${install}/blob/main/docs/pricing.zh.md">阅读定价与本地覆盖说明</a>
</div>
</main>
</body>
</html>
`;
  const robots = `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`;
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${origin}/</loc><lastmod>${updated}</lastmod></url>
  <url><loc>${guide}</loc><lastmod>${updated}</lastmod></url>
</urlset>\n`;
  return { template, files: {
    "/robots.txt": prepareAsset(Buffer.from(robots), "text/plain; charset=utf-8"),
    "/sitemap.xml": prepareAsset(Buffer.from(sitemap), "application/xml; charset=utf-8"),
    "/guides/cache-hit-rate": prepareAsset(Buffer.from(guideHtml), "text/html; charset=utf-8", 11),
  } };
}

function createServer({ dataDir, origin, revision = null, trustedProxy = false, enableExternalApi = false,
  allowAnonymous = false, autoRefreshSeconds = 0, staleAfterSeconds, collection = createCollection(),
  verificationDir = defaultVerificationDir, trafficOrigin = process.env.AIUSAGE_DASHBOARD_TRAFFIC_ORIGIN,
  searchOrigin = process.env.AIUSAGE_DASHBOARD_SEARCH_ORIGIN,
  deploymentDir = path.resolve(__dirname, "..") }) {
  const { files, assetPrefix, landing, activeCsp, anonymousTemplate } = prepareDashboard({ allowAnonymous });
  const demo = allowAnonymous && origin?.startsWith("https://") && searchOrigin === origin
    ? publicDemo(origin, anonymousTemplate) : null;
  const traffic = allowAnonymous && origin?.startsWith("https://") && trafficOrigin === origin
    ? require("./traffic.js").createTraffic(origin, deploymentDir) : null;
  if (traffic) files["/visible-time.js"] = prepareAsset(fs.readFileSync(path.join(publicDir, "visible-time.js")), js);
  let anonymousAsset = { at: 0, json: "", asset: null };
  // Embed the public aggregate in the sign-in HTML so the page needs no extra request.
  function anonymousLanding(showDemo) {
    const now = Date.now();
    if (now - anonymousAsset.at > 15000) {
      let json = "";
      try {
        const { publicSummary } = require("./tasks.js");
        const data = publicSummary(new URLSearchParams({ preset: "30d" }), { ...usageOptions(), dataDir });
        if ((data.categories ?? []).some((row) => row.sessions || row.tokens)) json = JSON.stringify(data);
      } catch { /* sign-in still works without the public aggregate */ }
      if (json !== anonymousAsset.json || !anonymousAsset.asset) {
        const render = template => json
          ? template.replace("<!-- PUBLIC_TASKS_DATA -->",
            () => `<script id="public-tasks-data" type="application/json">${json.replace(/</g, "\\u003c")}</script>`)
          : template.replace("<!-- PUBLIC_TASKS_DATA -->", "");
        const prepare = template => prepareAsset(Buffer.from(render(template)), "text/html; charset=utf-8", 11);
        anonymousAsset = { at: now, json, asset: prepare(anonymousTemplate), demo: demo && prepare(demo.template) };
      } else anonymousAsset.at = now;
    }
    return showDemo ? anonymousAsset.demo : anonymousAsset.asset;
  }
  const auth = createAuth({ dataDir, origin, trustedProxy, allowAnonymous });
  const settings = path.join(dataDir, "devices.json");
  const guestSource = allowAnonymous && fileJSON(path.join(dataDir, "guest-tools.json"), null);
  const guestTools = guestSource && require("./guest-tools.js").createGuestToolsSource(guestSource.origin, origin);
  const deviceSync = createDeviceSync({ dataDir, origin, staleAfterSeconds, readPrefs: () => readDeviceSettings(settings) });
  const sourceChecks = createSourceChecks(dataDir);
  const enrollment = createEnrollment(dataDir, {
    chooseName(id, manual, proposed) {
      const { devices } = deviceSync.list();
      const current = readDeviceSettings(settings)[id]?.name;
      const existing = devices.filter((device) => device.id !== id).map((device) => device.name);
      return uniqueName(manual || current || proposed, existing);
    },
    saveName: (id, name) => setDevice(settings, id, { name }),
  });
  const receiver = createReceiverHandler({ dataDir, origin, trustedProxy });
  const externalLimit = accessLimiter();
  const invalidExternalLimit = accessLimiter();
  const mobileLinkLimit = accessLimiter();
  let widget;
  let mobileLinks;
  let tokenStore;
  const tokens = () => (tokenStore ??= openTokens(dataDir, enableExternalApi));
  const externalEnabled = () => tokenStore || fs.existsSync(path.join(dataDir, "api-tokens.sqlite3"))
    ? tokens().isEnabled() : enableExternalApi;
  const server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    const context = startRequest(req, res);
    handle(req, res, context).catch((error) => fail(res, error));
  });
  server.once("close", () => {
    deviceSync.close();
    collection.close();
    sourceChecks.close();
    enrollment.clear();
    widget?.close();
    auth.close();
    tokenStore?.close();
  });

  function usageOptions() {
    return {
      prefs: readDeviceSettings(settings),
      incoming: (range) => readIncoming(dataDir, range),
      autoRefreshSeconds,
      staleAfterSeconds,
    };
  }

  function readers(name, url, external = false) {
    if (name === "prices") {
      return prices.listPrices({
        review: external ? undefined : url.searchParams.get("review"),
        q: url.searchParams.get("q") ?? "",
        limit: url.searchParams.get("limit") ?? undefined,
        offset: url.searchParams.get("offset") ?? undefined,
      });
    }
    const params = url.searchParams;
    const options = { ...usageOptions(), external };
    if (name === "sources") return readSourceDirectory({ ...options, lookup: sourceChecks.lookup });
    const format = !external && params.get("format");
    const panel = format === "panel";
    const compare = format === "compare";
    options.cacheCountsOnly = panel || (format === "mobile" && countsRequested(params));
    const selectors = ["date", "preset", "from", "to"];
    if (!external && !panel && !compare) {
      options.mobile = format === "mobile";
      options.hourly = params.get("hourly") === "1";
      if ((options.mobile && selectors.some(key => params.has(key))) ||
          (params.has("hourly") && (!options.hourly || params.getAll("hourly").length > 1))) {
        throw new HttpError(400, "请选择有效的日期。");
      }
    }
    if (selectors.some((key) => params.getAll(key).length > 1)) {
      throw new HttpError(400, "请选择有效的日期。");
    }
    try {
      for (const key of selectors) if (params.has(key)) options[key] = params.get(key);
      if (panel || compare) {
        options.panel = panel;
        if (options.date !== undefined) throw new RangeError("Use a date range.");
        if (options.preset === undefined && options.from === undefined && options.to === undefined) {
          options.preset = "7d";
        }
      }
      return compare ? readUsageComparison(options) : readUsage(options);
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(400, "请选择有效的日期。");
      throw error;
    }
  }

  function refreshWithReprice(status = prices.refreshStatus()) {
    let repriceNeeded = null;
    try {
      repriceNeeded = prices.repriceNeeded();
    } catch (error) {
      if (error.code !== "PRICE_CACHE_INVALID" && error.code !== "LEDGER_UNAVAILABLE") throw error;
    }
    return { ...status, repriceNeeded };
  }

  async function handle(req, res, context) {
    const url = requestPath(req.url);
    const pathname = url.pathname;
    const method = req.method;
    const shortLink = req.url.startsWith("/m/") || pathname.startsWith("/m/");
    if (shortLink) context.path = "/m/:id";
    const transport = auth.transport(req);
    if (!transport) throw new HttpError(403, "请通过配置的看板地址访问。");
    context.transport = transport.secure ? "https" : "loopback";
    for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
    if (transport.secure) res.setHeader("Strict-Transport-Security", hsts);
    const verification = (method === "GET" || method === "HEAD") ? pathname.match(verificationPath) : null;
    if (verification) {
      context.path = "/verification";
      const body = readVerification(verificationDir, verification[1]);
      if (!body) throw new HttpError(404, "找不到该页面。");
      res.setHeader("Cache-Control", "private, no-store");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": body.length });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }
    if ((method === "GET" || method === "HEAD") && shortLink) {
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      const scriptDownload = pathname.endsWith("/" + WIDGET_FILENAME);
      const { origin: sourceOrigin } = req.headers;
      const crossOrigin = (sourceOrigin !== undefined && sourceOrigin !== transport.origin) ||
        !validFetchSite(req);
      if (!transport.secure || req.url !== pathname || !mobileLinks?.valid(pathname) ||
          (scriptDownload && crossOrigin)) {
        res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("二维码已过期，请在看板重新生成。\nThis QR code has expired. Generate a new one in the dashboard.");
        return;
      }
      if (scriptDownload) {
        const template = files["/iphone-widget.txt"].body.toString("utf8");
        const body = JSON.stringify(widgetFile(template, transport.origin));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": 'attachment; filename="' + WIDGET_FILENAME + '"',
          "Content-Length": Buffer.byteLength(body),
          "Cross-Origin-Resource-Policy": "same-origin",
        });
        res.end(method === "HEAD" ? undefined : body);
        return;
      }
      res.writeHead(302, { Location: "/#mobile" });
      res.end();
      return;
    }
    if (method === "GET" && pathname === "/health") {
      context.path = "/health";
      const canSeeRevision = !transport.secure || auth.authenticated(req);
      return json(res, 200, { ok: true, ...(canSeeRevision ? { revision } : {}) });
    }

    if (traffic && method === "POST" && pathname === "/traffic/duration") {
      context.path = pathname;
      if (req.url !== pathname || !transport.secure || !auth.acceptsMutation(req)) {
        throw new HttpError(403, "Use the configured dashboard origin.");
      }
      traffic.report(req, parseObject(await readBody(req, 256)));
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    // Open PWAs can first load widget setup after a deployment. Its template fetch rejects redirects.
    const staleWidget = !Object.hasOwn(files, pathname) &&
      /^\/assets\/[a-f0-9]{16}(\/(?:widget-setup\.mjs|iphone-widget\.txt))$/.exec(pathname)?.[1];
    const showDemo = demo && transport.secure && transport.origin === origin;
    const searchFile = showDemo && Object.hasOwn(demo.files, pathname) && !auth.setupRequired() && demo.files[pathname];
    if ((method === "GET" || method === "HEAD") && (pathname === "/" || searchFile || staleWidget || Object.hasOwn(files, pathname))) {
      const entrypoint = pathname === "/";
      context.path = entrypoint || searchFile ? pathname : "/assets";
      const role = entrypoint ? auth.session(req) : null;
      const active = role === "admin" || role === "guest";
      if (active) res.setHeader("Content-Security-Policy", activeCsp);
      let file = entrypoint
        ? role === "admin" ? landing.active
          : role === "guest" ? landing.guest
          : auth.setupRequired() ? landing.setup : anonymousLanding(showDemo)
        : searchFile || files[staleWidget || pathname];
      if (showDemo && entrypoint && (active || file === landing.setup)) res.setHeader("X-Robots-Tag", "noindex");
      if (traffic && entrypoint && role !== "admin" && file !== landing.setup) {
        const id = traffic.begin(req, res, transport, url);
        if (id) {
          // Never cache an individual page ID in a shared landing asset.
          const script = `<script defer src="/visible-time.js" data-id="${id}" data-endpoint="/traffic/duration"></script>`;
          const html = file.body.toString().replace("</head>", script + "</head>");
          file = prepareAsset(Buffer.from(html), file.type, 2);
        }
      }
      const accept = req.headers["accept-encoding"];
      const encoding = file.br && acceptsEncoding(accept, "br") ? "br"
        : file.gzip && acceptsGzip(accept) ? "gzip" : null;
      const body = file[encoding] ?? file.body;
      res.writeHead(200, {
        "Content-Type": file.type,
        "Cache-Control": entrypoint || staleWidget || pathname === "/sw.js" ? "private, no-store"
          : pathname.startsWith(assetPrefix + "/") ? "public, max-age=31536000, immutable" : "no-cache",
        Vary: "Accept-Encoding", "Content-Length": body.length,
        ...(encoding ? { "Content-Encoding": encoding } : {}),
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }
    if (["PUT", "PATCH"].includes(method) && isSnapshotPath(pathname)) {
      context.path = "/api/v1/ledgers/:id/daily-snapshot";
      return receiver(req, res);
    }
    if (method === "GET" && isPricesPath(pathname)) {
      context.path = "/api/v1/ledgers/:id/prices";
      return receiver(req, res);
    }
    if (method === "POST" && pathname === claimPath) {
      context.path = claimPath;
      if (!transport.secure || !validFetchSite(req) ||
          (req.headers.origin !== undefined && req.headers.origin !== transport.origin)) {
        throw new HttpError(403, "Device enrollment requires the configured HTTPS origin.");
      }
      if (req.url !== pathname) throw new HttpError(400, "Unexpected enrollment parameters.");
      const grant = enrollment.authorize(req.headers.authorization, transport.client);
      return json(res, 200, enrollment.claim(grant, await readObject(req)));
    }
    const widgetRoute = pathname.match(/^\/api\/v1\/widget\/(pairing|claim|today)$/);
    if (widgetRoute) {
      context.path = pathname;
      if (!transport.secure || (method !== "GET" && !validFetchSite(req)) ||
          (req.headers.origin !== undefined && req.headers.origin !== transport.origin)) {
        throw new HttpError(403, "Use the configured dashboard HTTPS origin.");
      }
      if (req.url !== pathname) throw new HttpError(400, "Unexpected widget parameters.");
      widget ??= createWidget(dataDir, auth);
      return json(res, 200, await widget.handle(widgetRoute[1], req, transport,
        (options) => readUsage({ ...usageOptions(), ...options })));
    }
    if (pathname.startsWith(prefix + "/ext/")) {
      const name = pathname.slice((prefix + "/ext/").length);
      const scope = externalScopes.get(name);
      if (!scope || method !== "GET" || !externalEnabled()) throw new HttpError(404, "找不到该接口。");
      context.path = prefix + "/ext/" + name;
      if (req.headers.origin && req.headers.origin !== transport.origin) {
        throw new HttpError(403, "Use the configured dashboard origin.");
      }
      const token = tokens().verify(req.headers.authorization);
      if (!token) {
        invalidExternalLimit(transport.client, 20);
        res.setHeader("WWW-Authenticate", "Bearer");
        throw new HttpError(401, "A valid API token is required.");
      }
      context.tokenId = token.id;
      externalLimit(token.id, 60);
      if (!token.scopes.includes(scope)) throw new HttpError(403, "The API token does not have the required scope.");
      return json(res, 200, readers(name, url, true), req.headers["accept-encoding"] ?? "");
    }
    if (method === "GET" && pathname === prefix + "/session") {
      context.path = pathname;
      const role = auth.session(req);
      return json(res, 200, {
        authenticated: Boolean(role),
        setupRequired: !role && auth.setupRequired(),
        ...(allowAnonymous ? { allowAnonymous: true } : {}),
        ...(role === "guest" ? { role: "guest" } : {}),
      });
    }
    // Whitelisted aggregate only: no project names, titles, rounds or session keys.
    if (method === "GET" && pathname === prefix + "/tasks/summary") {
      context.path = pathname;
      const { publicSummary } = require("./tasks.js");
      const result = publicSummary(url.searchParams, { ...usageOptions(), dataDir });
      return json(res, 200, result, req.headers["accept-encoding"] ?? "");
    }
    if (!["GET", "HEAD"].includes(method) && !auth.acceptsMutation(req)) {
      throw new HttpError(403, "请从看板页面发起操作。");
    }
    if (method === "POST" && pathname === prefix + "/login") {
      context.path = pathname;
      const { password } = await readObject(req);
      if (!await auth.login(req, res, password)) throw new HttpError(401, "密码不正确。");
      return json(res, 200, { authenticated: true });
    }
    if (method === "POST" && pathname === prefix + "/login/anonymous") {
      context.path = pathname;
      if (!allowAnonymous) throw new HttpError(404, "找不到该接口。");
      if (!auth.loginAnonymous(req, res)) throw new HttpError(503, "暂时无法匿名登录，请稍后再试。");
      return json(res, 200, { authenticated: true, role: "guest" });
    }
    const role = auth.session(req);
    if (!role) throw new HttpError(401, "请先登录。");
    const isGuest = role === "guest";
    if (method === "POST" && pathname === prefix + "/logout") {
      context.path = pathname;
      auth.logout(req, res, { all: false });
      return json(res, 200, { authenticated: false });
    }
    if (method === "GET" && (pathname === prefix + "/usage/sessions" || pathname === prefix + "/usage/cache")) {
      context.path = pathname;
      const { readSessions, readCache } = require("./sessions.js");
      const params = url.searchParams;
      const cacheCountsOnly = countsRequested(params);
      if (cacheCountsOnly) params.delete("cache");
      const options = { ...usageOptions(), cacheCountsOnly };
      const read = pathname.endsWith("/cache") ? readCache : readSessions;
      const result = read(params, options);
      return json(res, 200, result, req.headers["accept-encoding"] ?? "",
        { replacer: cacheCountsOnly ? countsReplacer : undefined });
    }
    const reader = pathname.slice(prefix.length + 1);
    if (method === "GET" && pathname.startsWith(prefix + "/") && externalScopes.has(reader)) {
      if (isGuest && reader === "sources") throw new HttpError(403, "匿名模式下不允许此操作。");
      context.path = pathname;
      const format = reader === "usage" && url.searchParams.get("format");
      const panel = format === "panel";
      let result = readers(reader, url);
      if (panel) {
        const { renderUsagePanel } = require("./usage-panel.js");
        const language = url.searchParams.get("lang") === "zh-CN" ? "zh-CN" : "en";
        const device = url.searchParams.get("device") ?? "";
        result = renderUsagePanel(result, {
          language, device, preset: url.searchParams.get("preset") ?? "", readonly: isGuest,
        });
      } else if (isGuest && reader === "usage" && format !== "compare" && Array.isArray(result.sources)) {
        result = { ...result, sources: result.sources.filter((source) => !source.hidden) };
      }
      if (!isGuest && reader === "prices" && url.searchParams.get("includeRefresh") === "1") {
        result.refresh = refreshWithReprice();
      }
      return json(res, 200, result, req.headers["accept-encoding"] ?? "", {
        brotli: panel || format === "mobile" || format === "compare",
        replacer: format === "mobile" && url.searchParams.get("cache") === "counts" ? countsReplacer : undefined,
      });
    }
    if (method === "GET" && pathname === prefix + "/tools") {
      context.path = pathname;
      const { toolsReport } = require("./tools.js");
      const report = isGuest && guestTools
        ? await guestTools(url.searchParams, usageOptions())
        : toolsReport(url.searchParams, { ...usageOptions(), dataDir, guest: isGuest });
      return json(res, 200, report, req.headers["accept-encoding"] ?? "");
    }
    if (isGuest) {
      throw new HttpError(403, "匿名模式下不允许此操作。");
    }
    if (method === "PUT" && pathname === prefix + "/tools/actions") {
      context.path = pathname;
      const body = await readObject(req);
      const { setToolAction } = require("./tools-store.js");
      try {
        return json(res, 200, setToolAction(dataDir, body));
      } catch {
        throw new HttpError(400, "请填写有效的优化操作。");
      }
    }
    if (method === "GET" && pathname === prefix + "/tasks") {
      context.path = pathname;
      const { adminReport } = require("./tasks.js");
      return json(res, 200, adminReport(url.searchParams, { ...usageOptions(), dataDir }),
        req.headers["accept-encoding"] ?? "");
    }
    if (method === "PATCH" && pathname === prefix + "/tasks/session") {
      context.path = pathname;
      const body = await readObject(req);
      if (Object.keys(body).length !== 2 || !Object.hasOwn(body, "id") || !Object.hasOwn(body, "category")) {
        throw new HttpError(400, "请选择有效的任务类别。");
      }
      const { setCategoryOverride, validSessionKey } = require("./tasks-store.js");
      if (!validSessionKey(body.id) ||
          !(body.category === null || (Number.isInteger(body.category) && body.category >= 0 && body.category <= 6))) {
        throw new HttpError(400, "请选择有效的任务类别。");
      }
      setCategoryOverride(dataDir, body.id, body.category);
      return json(res, 200, { id: body.id, category: body.category });
    }
    if (method === "PATCH" && pathname === prefix + "/tasks/project") {
      context.path = pathname;
      const body = await readObject(req);
      const { setProjectOverride, validProjectKey } = require("./tasks-store.js");
      const keys = Object.keys(body);
      if (!validProjectKey(body.id) || keys.some((key) => !["id", "name", "mergeInto"].includes(key)) ||
          !(body.name === undefined || body.name === null ||
            (typeof body.name === "string" && body.name.trim().length <= 80 && !/[\u0000-\u001f\u007f]/.test(body.name))) ||
          !(body.mergeInto === undefined || body.mergeInto === null || validProjectKey(body.mergeInto))) {
        throw new HttpError(400, "请填写有效的项目设置。");
      }
      try {
        setProjectOverride(dataDir, body.id, {
          ...(body.name !== undefined ? { name: body.name === null ? null : body.name.trim() || null } : {}),
          ...(body.mergeInto !== undefined ? { mergeInto: body.mergeInto } : {}),
        });
      } catch {
        throw new HttpError(400, "请填写有效的项目设置。");
      }
      return json(res, 200, { ok: true });
    }
    if (method === "POST" && pathname === prefix + "/mobile-link") {
      context.path = pathname;
      if (!transport.secure || req.url !== pathname || req.headers.authorization !== undefined) {
        throw new HttpError(403, "Use the dashboard HTTPS session.");
      }
      mobileLinkLimit(transport.client, 12);
      mobileLinks ??= createMobileLinks();
      return json(res, 200, mobileLinks.issuePair(transport.origin), req.headers["accept-encoding"] ?? "");
    }
    if (method === "POST" && pathname === prefix + "/sessions/revoke") {
      context.path = pathname;
      auth.logout(req, res, { all: true });
      enrollment.clear();
      return json(res, 200, { authenticated: false });
    }
    const sourceAction = pathname.match(/^\/api\/v1\/sources\/(scan|test|config)$/)?.[1];
    if (sourceAction && method === (sourceAction === "config" ? "PUT" : "POST")) {
      context.path = pathname;
      const check = await sourceChecks.request(sourceAction, await readObject(req));
      return json(res, 200, check ?? readers("sources", url), req.headers["accept-encoding"] ?? "");
    }
    if (pathname === prefix + "/collect" && ["GET", "POST"].includes(method)) {
      context.path = pathname;
      if (method === "GET") return json(res, 200, collection.status());
      return json(res, 202, collection.start("collect"));
    }
    const syncRoute = pathname.match(/^\/api\/v1\/device-sync(?:\/(test|push))?$/);
    if (syncRoute && method === (syncRoute[1] ? "POST" : "GET")) {
      context.path = pathname;
      if (req.headers.authorization !== undefined ||
          (req.headers.origin !== undefined && req.headers.origin !== transport.origin)) {
        throw new HttpError(403, "Use the dashboard session and origin.");
      }
      if (url.search) throw new HttpError(400, "Unexpected device parameters.", "DEVICE_SYNC_INVALID");
      const result = syncRoute[1] ? await deviceSync.run(syncRoute[1], await readObject(req)) : deviceSync.list();
      return json(res, 200, result);
    }
    if (pathname === enrollmentPath && method === "POST") {
      context.path = enrollmentPath;
      if (!transport.secure) {
        throw new HttpError(409, "Configure the dashboard HTTPS origin before adding a device.", "ENROLLMENT_HTTPS_REQUIRED");
      }
      if (req.url !== pathname || req.headers.authorization !== undefined) {
        throw new HttpError(403, "Use the dashboard HTTPS session.");
      }
      return json(res, 201, enrollment.issue(await readObject(req), transport.origin));
    }
    if (method === "GET" && pathname.startsWith(enrollmentPath + "/")) {
      context.path = enrollmentPath + "/:requestId";
      if (!transport.secure || req.headers.authorization !== undefined || !validFetchSite(req) ||
          (req.headers.origin !== undefined && req.headers.origin !== transport.origin)) {
        throw new HttpError(403, "Use the dashboard HTTPS session.");
      }
      const id = pathname.slice(enrollmentPath.length + 1);
      if (req.url !== pathname || !isRequestId(id)) throw new HttpError(400, "Invalid enrollment request ID.");
      return json(res, 200, enrollment.status(id));
    }
    const device = pathname.match(/^\/api\/v1\/devices\/([^/]+)$/);
    if (method === "PATCH" && device) {
      context.path = prefix + "/devices/:id";
      return json(res, 200, setDevice(settings, pathPart(device[1]), await readObject(req)));
    }
    if (pathname === prefix + "/tokens/settings" && method === "PUT") {
      context.path = pathname;
      return json(res, 200, tokens().setEnabled((await readObject(req)).enabled));
    }
    if (pathname === prefix + "/tokens") {
      context.path = pathname;
      if (method === "GET") return json(res, 200, { enabled: externalEnabled(), tokens: tokens().list() });
      if (method === "POST") {
        const options = await readObject(req);
        if (externalEnabled()) return json(res, 201, tokens().issue(options));
      }
    }
    const token = pathname.match(/^\/api\/v1\/tokens\/([^/]+)$/);
    if (method === "DELETE" && token) {
      context.path = prefix + "/tokens/:id";
      tokens().revoke(pathPart(token[1]));
      return json(res, 200, { ok: true });
    }
    if (pathname === prefix + "/prices/targets" && method === "GET") {
      context.path = pathname;
      const result = prices.priceTargets(url.searchParams.get("model"), url.searchParams.get("q") ?? "");
      return json(res, 200, result, req.headers["accept-encoding"] ?? "");
    }
    if (pathname === prefix + "/prices/refresh") {
      context.path = pathname;
      if (method === "GET") return json(res, 200, refreshWithReprice());
      if (method === "POST") return json(res, 202, refreshWithReprice(prices.startRefresh((await readObject(req)).model)));
      if (method === "DELETE") return json(res, 200, refreshWithReprice(prices.cancelRefresh()));
    }
    if (pathname === prefix + "/prices/reprice" && method === "POST") {
      context.path = pathname;
      return json(res, 202, collection.start("reprice"));
    }
    const price = pathname.match(/^\/api\/v1\/prices\/([^/]+)$/);
    if (method === "PUT" && price) {
      context.path = prefix + "/prices/:model";
      try {
        const result = prices.updatePrice(pathPart(price[1]), await readObject(req));
        return json(res, 200, { ...result, repriceNeeded: refreshWithReprice().repriceNeeded });
      } catch (error) {
        if (error.code !== "ERR_AIUSAGE_PRICE_CACHE") throw error;
        throw new HttpError(503, "Check pricing-cache.json, then refresh prices in the dashboard.", "PRICE_CACHE_INVALID");
      }
    }
    throw new HttpError(404, "找不到该接口。");
  }

  return server;
}

module.exports = { createServer, prepareDashboard };
