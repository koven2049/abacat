"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const javascript = "text/javascript; charset=utf-8";
const assets = {
  "/manifest.webmanifest": ["application/manifest+json; charset=utf-8", "manifest.webmanifest"],
  "/manifest.zh.webmanifest": ["application/manifest+json; charset=utf-8", "manifest.zh.webmanifest"],
  "/apple-touch-icon.png": ["image/png", "apple-touch-icon.png"],
  "/icon-192.png": ["image/png", "icon-192.png"],
  "/icon-512.png": ["image/png", "icon-512.png"],
  "/icon-maskable.png": ["image/png", "icon-maskable.png"],
  "/offline.html": ["text/html; charset=utf-8", "offline.html"],
  "/offline.css": ["text/css; charset=utf-8", "core.css", "offline.css"],
  "/offline.js": [javascript, "offline.js"],
};

function install(files, assetPrefix, prepareAsset) {
  // A navigation fallback is served at /, so its dependencies need absolute URLs.
  const offline = files["/offline.html"];
  const html = offline.body.toString().replaceAll('="/', `="${assetPrefix}/`);
  files["/offline.html"] = files[assetPrefix + "/offline.html"] = prepareAsset(Buffer.from(html), offline.type);

  // Never populate the offline cache from a runtime request or a redirect.
  // Pin the bytes as well as the URLs in case a proxy returns its own login page.
  const integrity = {};
  for (const name of ["/offline.html", "/offline.css", "/offline.js", "/favicon.svg", "/favicon-dark.svg"]) {
    const url = assetPrefix + name;
    integrity[url] = "sha256-" + createHash("sha256").update(files[url].body).digest("base64");
  }
  const worker = fs.readFileSync(path.join(__dirname, "public", "sw.js"), "utf8");
  const config = `const assetPrefix = ${JSON.stringify(assetPrefix)};\nconst integrity = ${JSON.stringify(integrity)};\n`;
  // Keep the worker at the root, outside the immutable asset namespace.
  files["/sw.js"] = prepareAsset(Buffer.from(config + worker), javascript);
}

module.exports = { assets, install };
