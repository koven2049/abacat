"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { setPassword } = require("../dashboard/auth.js");
const { createServer } = require("../dashboard/server.js");

async function dashboard(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-pwa-"));
  t.mock.method(console, "error", () => {});
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  server = createServer({ dataDir });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { dataDir, origin: `http://127.0.0.1:${server.address().port}` };
}

test("the same installable app is available before and after sign-in", async (t) => {
  const { dataDir, origin } = await dashboard(t);
  const setup = await fetch(origin);
  const password = randomBytes(24).toString("base64url");
  await setPassword(dataDir, password);
  const anonymous = await fetch(origin);
  const login = await fetch(origin + "/api/v1/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const active = await fetch(origin, { headers: { Cookie: login.headers.get("set-cookie").split(";")[0] } });
  const prefix = (await anonymous.clone().text()).match(/href="(\/assets\/[a-f0-9]{16})\/manifest\.webmanifest"/)?.[1];
  assert.ok(prefix);
  for (const [page, state] of [[setup, "setup"], [anonymous, "anonymous"], [active, "active"]]) {
    assert.equal(page.headers.get("cache-control"), "private, no-store");
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
    const html = await page.text();
    assert.ok(html.includes("<title>账房猫</title>"));
    assert.ok(html.includes(`data-initial-session="${state}"`));
    assert.ok(html.includes(`id="app-manifest" rel="manifest" href="${prefix}/manifest.webmanifest" crossorigin="use-credentials"`));
    assert.ok(html.includes('id="app-title" name="apple-mobile-web-app-title" content="Abacat"'));
    assert.ok(html.includes(`rel="apple-touch-icon" sizes="180x180" href="${prefix}/apple-touch-icon.png"`));
    assert.ok(html.includes(`rel="icon" href="${prefix}/favicon.svg"`));
    assert.ok(html.includes(`rel="icon" href="${prefix}/favicon-dark.svg"`));
    assert.doesNotMatch(html, /src="[^"]*register-sw/);
    assert.ok(html.includes('<meta property="og:title" content="Abacat">'));
    assert.ok(html.includes('<span id="brand-name" data-en="Abacat">账房猫</span>'));
    assert.ok(html.includes('aria-label="账房猫用量" data-en-aria-label="Abacat usage"'));
    assert.ok(html.includes('aria-label="外观与语言" data-en-aria-label="Appearance and language"'));
    assert.ok(html.includes('<span data-en="Appearance">外观</span>'));
  }
  const response = await fetch(origin + prefix + "/manifest.webmanifest");
  assert.match(response.headers.get("content-type"), /^application\/manifest\+json/);
  const manifest = await response.json();
  assert.equal(manifest.name, "Abacat");
  assert.equal(manifest.short_name, "Abacat");
  assert.equal(manifest.lang, "en");
  const chinese = await fetch(origin + prefix + "/manifest.zh.webmanifest");
  assert.match(chinese.headers.get("content-type"), /^application\/manifest\+json/);
  assert.match(chinese.headers.get("cache-control"), /immutable/);
  assert.deepEqual(await chinese.json(), { ...manifest, lang: "zh-CN", name: "账房猫", short_name: "账房猫" });
  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.deepEqual(manifest.icons.map(({ sizes, purpose }) => [sizes, purpose]),
    [["192x192", "any"], ["512x512", "any"], ["512x512", "maskable"]]);
  for (const { src, sizes } of [...manifest.icons, { src: "apple-touch-icon.png", sizes: "180x180" }]) {
    const icon = await fetch(new URL(src, response.url));
    assert.equal(icon.headers.get("content-type"), "image/png");
    assert.match(icon.headers.get("cache-control"), /immutable/);
    const bytes = Buffer.from(await icon.arrayBuffer());
    assert.equal(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`, sizes);
  }
  const register = fs.readFileSync(path.join(__dirname, "../dashboard/public/register-sw.js"), "utf8");
  for (const entry of ["app.js", "mobile.js", "signin.js", "manage-entry.js", "sources-entry.js", "prices-entry.js"]) {
    const bundle = await (await fetch(origin + prefix + "/" + entry)).text();
    assert.ok(bundle.endsWith(register), entry);
  }
  const calls = [];
  const navigator = { serviceWorker: { register: async (...args) => calls.push(args) } };
  vm.runInNewContext(register, { window: { isSecureContext: false }, navigator });
  vm.runInNewContext(register, { window: { isSecureContext: true }, navigator: {} });
  vm.runInNewContext(register, { window: { isSecureContext: true }, navigator });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/sw.js?v=3");
  assert.equal(calls[0][1].scope, "/");
  assert.equal(calls[0][1].updateViaCache, "none");
});

test("sign-in localizes the brand but keeps the tab title, preferences and expiry", async t => {
  const { origin } = await dashboard(t);
  const bundle = await (await fetch(origin + "/signin.js")).text();
  const storage = new Map([["aiusage.language", "zh-CN"], ["aiusage.theme", "dark"]]);
  const session = new Map([["aiusage.expired", "1"]]);
  const elements = new Map();
  function byId(id) {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, replaceChildren() {}, addEventListener(name, fn) { this[name] = fn; },
    });
    return elements.get(id);
  }
  const brand = byId("brand-name");
  const assets = origin + "/assets/0123456789abcdef/";
  const manifest = byId("app-manifest");
  manifest.href = assets + "manifest.webmanifest";
  brand.textContent = "账房猫";
  brand.getAttribute = key => key === "data-en" ? "Abacat" : null;
  byId("login-form").querySelector = () => byId("login-error");
  const document = {
    title: "账房猫", documentElement: { dataset: { initialSession: "anonymous" } }, getElementById: byId,
    querySelectorAll: () => [brand], addEventListener() {},
  };
  vm.runInNewContext(bundle, {
    document, URL, navigator: { language: "en" }, window: {}, matchMedia: () => ({ addEventListener() {} }),
    getComputedStyle: element => ({
      getPropertyValue: key => key === "--canvas" && element.dataset.theme === "dark" ? " #123456" : "",
    }),
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    sessionStorage: { getItem: key => session.get(key), removeItem: key => session.delete(key) },
  });
  assert.equal(document.title, "账房猫");
  assert.equal(byId("app-title").content, "账房猫");
  assert.equal(manifest.href, assets + "manifest.zh.webmanifest");
  assert.equal(document.documentElement.dataset.theme, "dark");
  assert.equal(byId("theme-color").content, "#123456");
  assert.equal(byId("login-error").textContent, "登录已过期，请重新登录。");
  assert.equal(session.size, 0);
  for (const [value, name, heading] of [["en", "Abacat", "Sign in"], ["zh-CN", "账房猫", "登录"]]) {
    byId("language").change({ target: { value } });
    assert.equal(storage.get("aiusage.language"), value);
    assert.equal(brand.textContent, name);
    assert.equal(byId("app-title").content, name);
    assert.equal(manifest.href, assets + (value === "en" ? "manifest.webmanifest" : "manifest.zh.webmanifest"));
    assert.equal(byId("login-title").textContent, heading);
    assert.equal(document.title, "账房猫");
  }
});

test("existing installs retire old subscriptions without blocking offline updates", async t => {
  const { origin } = await dashboard(t);
  const response = await fetch(origin + "/sw.js?v=3");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const handlers = {};
  let attempts = 0, claims = 0;
  const self = {
    addEventListener(name, handler) { handlers[name] = handler; },
    clients: { async claim() { claims++; } },
    registration: { pushManager: { async getSubscription() {
      return { async unsubscribe() { attempts++; } };
    } } },
  };
  vm.runInNewContext(await response.text(), { self, caches: { keys: async () => [] } });
  assert.deepEqual(Object.keys(handlers).sort(), ["activate", "fetch", "install"]);
  let work;
  async function activate() {
    handlers.activate({ waitUntil(task) { work = task; } });
    await work;
  }
  await activate();
  self.registration.pushManager.getSubscription = async () => { throw Error("unavailable"); };
  await activate();
  delete self.registration.pushManager;
  await activate();
  assert.equal(attempts, 1);
  assert.equal(claims, 3);
});

test("the worker pins a public offline page and never catches API calls or stores live responses", async (t) => {
  const { origin } = await dashboard(t);
  const response = await fetch(origin + "/sw.js");
  assert.match(response.headers.get("content-type"), /javascript/);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const source = await response.text();
  const handlers = {};
  const entries = new Map();
  const deleted = [];
  let current, claimed = false, installed = false, unavailable = true;
  const self = {
    location: { origin }, addEventListener(name, handler) { handlers[name] = handler; },
    skipWaiting() { installed = true; }, clients: { claim() { claimed = true; } },
  };
  const caches = {
    async open(name) {
      current = name;
      return { async addAll(requests) {
        if (unavailable) throw Error("offline files unavailable");
        await Promise.all(requests.map(async (request) => {
          const url = new URL(request.url);
          assert.equal(url.origin, origin);
          assert.equal(request.credentials, "same-origin");
          assert.equal(request.cache, "no-store");
          assert.deepEqual([...request.headers], []);
          assert.equal(request.redirect, "error");
          assert.equal(request.mode, "same-origin");
          assert.match(request.integrity, /^sha256-/);
          const asset = await fetch(request); // Native fetch verifies the worker's integrity pin.
          assert.match(asset.headers.get("cache-control"), /public, .*immutable/);
          assert.equal(asset.headers.get("set-cookie"), null);
          entries.set(url.pathname, await asset.text());
        }));
      } };
    },
    async keys() { return ["another-app", "aiusage-offline-old", current]; },
    async delete(name) { deleted.push(name); },
    async match(url, { cacheName }) {
      assert.equal(cacheName, current);
      return entries.get(url);
    },
  };
  let online;
  vm.runInNewContext(source, { self, caches, URL, Request, Response, fetch: async () => {
    if (!online) throw Error("offline");
    return online;
  } });
  function dispatch(kind, request) {
    let result;
    const respond = (promise) => { result = promise; };
    handlers[kind]({ request, respondWith: respond, waitUntil: respond });
    return result;
  }
  await assert.rejects(dispatch("install"), /offline files unavailable/);
  assert.equal(installed, false);
  assert.deepEqual(deleted, []);
  unavailable = false;
  await dispatch("install");
  assert.ok(installed);
  const prefix = [...entries.keys()][0].match(/^\/assets\/[a-f0-9]{16}/)[0];
  assert.equal(current, "aiusage-offline-" + prefix);
  assert.deepEqual([...entries.keys()].sort(),
    ["/favicon-dark.svg", "/favicon.svg", "/offline.css", "/offline.html", "/offline.js"].map((name) => prefix + name));
  await dispatch("activate");
  assert.ok(claimed);
  assert.deepEqual(deleted, ["aiusage-offline-old"]);
  const navigate = { url: origin + "/", mode: "navigate", method: "GET" };
  for (const path of ["/api/v1/usage", "/api/v1/login", "/api/v1/devices", "/api/v1/tokens", "/?key=test",
    "/signin.html", "/offline.js", prefix + "/offline.js?key=test", prefix + "/signin.js"]) {
    assert.equal(dispatch("fetch", { ...navigate, url: origin + path }), undefined);
  }
  assert.equal(dispatch("fetch", { ...navigate, mode: "cors" }), undefined);
  assert.equal(dispatch("fetch", { ...navigate, method: "POST" }), undefined);
  assert.equal(dispatch("fetch", { ...navigate, url: "https://other.example/" }), undefined);
  const fallback = await dispatch("fetch", navigate);
  assert.match(fallback, /id="offline-retry"/);
  assert.ok(fallback.includes("<title>账房猫</title>"));
  assert.ok(fallback.includes('<span data-en="Abacat">账房猫</span>'));
  assert.doesNotMatch(fallback, /password|initial-session|\/api\/|<form/);
  for (const [, url] of fallback.matchAll(/(?:href|src)="([^"]+)"/g)) {
    assert.ok(entries.has(url));
    assert.equal(await dispatch("fetch", { ...navigate, mode: "no-cors", url: origin + url }), entries.get(url));
  }
  for (const status of [200, 401, 503]) {
    online = new Response("private", { status });
    assert.equal(await dispatch("fetch", navigate), online);
  }
  online = null;
  assert.equal(await dispatch("fetch", navigate), fallback);
});

test("the offline page respects language and theme and retries the original navigation", () => {
  const source = fs.readFileSync(path.join(__dirname, "../dashboard/public/offline.js"), "utf8");
  for (const storage of [null, { "aiusage.language": "en", "aiusage.theme": "light" }]) {
    const root = { dataset: {} };
    const label = { textContent: "重试", dataset: { en: "Try again" } };
    const listeners = {};
    const addEventListener = (name, callback) => { listeners[name] = callback; };
    let retries = 0;
    vm.runInNewContext(source, {
      navigator: { language: "zh-CN" }, matchMedia: () => ({ matches: true }),
      localStorage: { getItem(key) {
        if (!storage) throw Error("storage blocked");
        assert.ok(Object.hasOwn(storage, key));
        return storage[key];
      } },
      document: {
        documentElement: root, querySelectorAll: () => [label],
        getElementById(id) { assert.equal(id, "offline-retry"); return { addEventListener }; },
      },
      window: { addEventListener }, location: { pathname: "/", reload() { retries++; } },
    });
    assert.equal(root.lang, storage ? "en" : "zh-CN");
    assert.equal(root.dataset.theme, storage ? "light" : "dark");
    assert.equal(label.textContent, storage ? "Try again" : "重试");
    assert.equal(retries, 0);
    listeners.click();
    listeners.online();
    assert.equal(retries, 2);
  }
});
