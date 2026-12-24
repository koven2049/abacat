"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { setPassword } = require("../dashboard/auth.js");
const { createServer } = require("../dashboard/server.js");

const host = "demo.example.org";
const origin = "https://" + host;
const durationPath = "/traffic/duration";
const proxy = { host, "x-forwarded-proto": "https", "cf-connecting-ip": "192.0.2.41", "cf-ipcountry": "SG" };

async function fixture(t, options = {}) {
  const deploymentDir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-traffic-"));
  const dataDir = path.join(deploymentDir, "data");
  const log = path.join(deploymentDir, "logs/traffic.jsonl");
  const password = randomBytes(24).toString("hex");
  await setPassword(dataDir, password);
  const server = createServer({ dataDir, origin, deploymentDir, trustedProxy: true, allowAnonymous: true,
    trafficOrigin: origin, ...options });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
    fs.rmSync(deploymentDir, { recursive: true, force: true });
  });
  async function request(route = "/", headers = {}, body, method = body ? "POST" : "GET") {
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, path: route, method,
      headers: { ...proxy, ...(body && { origin, "content-type": "application/json" }), ...headers },
    });
    req.end(body && JSON.stringify(body));
    const [res] = await once(req, "response");
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const html = Buffer.concat(chunks).toString();
    return { html, headers: res.headers, status: res.statusCode, id: /data-id="([^"]+)" data-endpoint=/.exec(html)?.[1],
      cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] };
  }
  return { request, password, log, rows: () => fs.readFileSync(log, "utf8").trim().split("\n").map(row => JSON.parse(row)) };
}

test("the default dashboard has no traffic cookie, script, report or log", async t => {
  const { request, log } = await fixture(t, { trafficOrigin: undefined });
  const page = await request();
  assert.equal(page.cookie, undefined);
  assert.doesNotMatch(page.html, /visible-time/);
  assert.notEqual((await request("/visible-time.js")).status, 200);
  assert.notEqual((await request(durationPath, {}, {})).status, 204);
  assert.equal(fs.existsSync(log), false);
});

test("search discovery is independent of telemetry and limited to the public demo", async t => {
  const { request, log, password } = await fixture(t, { searchOrigin: origin, trafficOrigin: null });
  const robots = await request("/robots.txt");
  const map = await request("/sitemap.xml");
  assert.equal(robots.status, 200);
  assert.match(robots.headers["content-type"], /^text\/plain/);
  assert.ok(robots.html.includes("Sitemap: " + origin + "/sitemap.xml"));
  assert.equal(map.status, 200);
  assert.match(map.headers["content-type"], /^application\/xml/);
  assert.deepEqual([...map.html.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]),
    [origin + "/", origin + "/guides/cache-hit-rate"]);
  assert.equal(map.cookie, undefined);
  const head = await request("/sitemap.xml", {}, undefined, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.html, "");
  assert.equal(Number(head.headers["content-length"]), Buffer.byteLength(map.html));
  const page = await request("/?utm_source=demo");
  assert.ok(page.html.includes('rel="canonical" href="' + origin + '/"'));
  assert.match(page.html, /<title[^>]*>账房猫.*Claude Code.*Codex/);
  assert.match(page.html, /name="description" content="[^"]*Token/);
  assert.match(page.html, /在 GitHub 查看安装指南/);
  assert.match(page.html, /<h1 id="login-title" data-seo-title="1"[^>]*>账房猫 Abacat \| Claude Code/);
  assert.match(page.html, /"@type":"SoftwareApplication"/);
  const guide = await request("/guides/cache-hit-rate");
  assert.equal(guide.status, 200);
  assert.match(guide.html, /缓存命中率 = 缓存读取 ÷ 全部输入/);
  assert.ok(guide.html.includes('rel="canonical" href="' + origin + '/guides/cache-hit-rate"'));
  assert.equal(guide.cookie, undefined);
  assert.equal(page.cookie, undefined);
  const admin = await request("/api/v1/login", {}, { password });
  const signedIn = await request("/", { cookie: admin.cookie });
  assert.equal(signedIn.headers["x-robots-tag"], "noindex");
  assert.doesNotMatch(signedIn.html, /rel="canonical"|在 GitHub 查看安装指南/);
  assert.equal(fs.existsSync(log), false);
});

test("ordinary installations and private dashboards do not advertise a demo", async t => {
  for (const options of [{ searchOrigin: null }, { searchOrigin: "https://example.com" },
    { searchOrigin: origin, allowAnonymous: false }]) {
    const { request } = await fixture(t, options);
    assert.notEqual((await request("/sitemap.xml")).status, 200);
    assert.doesNotMatch((await request("/")).html, /rel="canonical"|在 GitHub 查看安装指南/);
  }
});

test("only public document views count, even without JavaScript, and identifiers remain anonymous", async t => {
  const { request, log, password, rows } = await fixture(t);
  const admin = await request("/api/v1/login", {}, { password });
  assert.equal(admin.status, 200);
  for (const [route, headers, method] of [
    ["/", { cookie: admin.cookie }], ["/", {}, "HEAD"], ["/", { "sec-purpose": "prefetch;prerender" }],
    ["/", { "x-moz": "prefetch" }], ["/", { purpose: "prefetch" }], ["/", { "sec-fetch-dest": "empty" }],
    ["/", { cookie: "foo=1; traffic_exclude=1" }], ["/", { "user-agent": "agent-tag/2" }],
    ["/", { host: "wrong.example.org" }], ["/health"], ["/api/v1/session"], ["/favicon.svg"],
    ["/missing/../"], ["/visible-time.js"], ["/m/example"],
  ]) {
    const result = await request(route, headers, undefined, method);
    assert.equal(result.id, undefined, route);
    assert.equal(result.cookie, undefined, route);
  }
  assert.equal(fs.existsSync(log), false);
  const marker = "never-record-this";
  const page = await request("/?utm_source=Reddit&payload=" + marker, {
    referer: "https://" + marker + ".reddit.com/r/example?key=" + marker, authorization: "Bearer " + marker,
    "user-agent": "Mozilla/5.0 (Macintosh) Chrome/132 " + marker, cookie: "private=" + marker,
  });
  assert.equal(page.status, 200);
  assert.match(page.headers["cache-control"], /private, no-store/);
  assert.match(page.headers["set-cookie"][0], /Secure; HttpOnly; SameSite=Lax; Max-Age=2592000/);
  assert.match(page.id, /^[\da-f-]{36}$/);
  const guest = await request("/api/v1/login/anonymous", {}, {});
  assert.equal(guest.status, 200);
  const second = await request("/?utm_source=" + marker, {
    cookie: guest.cookie + "; " + page.cookie, "user-agent": "ChatGPT-User/1.0",
    referer: "https://user:" + marker + "@example.org/private",
  });
  assert.match(second.html, /data-initial-session="guest"/);
  assert.notEqual(page.id, second.id);
  assert.equal(second.cookie, undefined);
  const [one, two] = rows();
  assert.equal(one.id, page.id);
  assert.equal(one.visitor, two.visitor);
  assert.match(one.visitor, /^[a-f0-9]{64}$/);
  assert.deepEqual(one, { time: one.time, host, path: "/", id: page.id, visitor: one.visitor, source: "reddit.com",
    country: "SG", device: "desktop", type: "human", utm_source: "reddit" });
  assert.equal(new Date(one.time).toISOString(), one.time);
  assert.equal(two.type, "ai");
  assert.equal(two.source, "direct");
  assert.equal(two.utm_source, undefined);
  const text = fs.readFileSync(log, "utf8");
  for (const value of [marker, password, page.cookie.split("=")[1], guest.cookie.split("=")[1],
    proxy["cf-connecting-ip"], "ChatGPT-User", "https://"]) assert.ok(!text.includes(value));
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  assert.ok(text.endsWith("\n"));
});

test("source, device and traffic categories are independent of channel labels", async t => {
  const { request, rows } = await fixture(t, { trustedProxy: false });
  for (const [name, ua] of [["linuxdo", "Mozilla (Linux; Android) Chrome/123"], ["hackernews", "Googlebot/2.1"],
    ["github", "curl/8"], ["xiaohongshu", "iPhone Mobile Safari/17"], ["reddit", ""]]) {
    await request("/?utm_source=" + name, { "user-agent": ua, referer: "https://foo.example.co.uk/profile" });
  }
  const records = rows();
  assert.deepEqual(records.map(r => r.utm_source), ["linuxdo", "hackernews", "github", "xiaohongshu", "reddit"]);
  assert.deepEqual(records.map(r => r.type), ["human", "crawler", "bot", "human", "unknown"]);
  assert.deepEqual(records.map(r => r.device), ["tablet", "unknown", "unknown", "mobile", "unknown"]);
  assert.ok(records.every(r => r.country === "unknown" && r.source === "example.co.uk"));
  assert.equal(new Set(records.map(r => r.visitor)).size, records.length);
});

test("duration checks origin, age, owner and elapsed time and only writes increasing totals", async t => {
  const { request, rows } = await fixture(t);
  const { cookie, id } = await request();
  const send = (duration, headers, values) => request(durationPath, { cookie, ...headers }, { id, duration, ...values });
  assert.equal((await send(0, { origin: "https://elsewhere.example.org" })).status, 403);
  assert.equal((await send(0, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await send(0, { cookie: "" })).status, 403);
  assert.equal((await send(0, { cookie: cookie + "; traffic_exclude=1" })).status, 403);
  assert.equal((await send(0, { cookie: cookie.replace(/.$/, cookie.endsWith("1") ? "2" : "1") })).status, 403);
  assert.equal((await send(0, {}, { id: "unissued" })).status, 403);
  assert.equal((await send(0, {}, { extra: "a".repeat(300) })).status, 413);
  for (const value of [-1, 0.1, 600, 86401, "0", null]) assert.equal((await send(value)).status, 400);
  for (const value of [0, 0, 1, 0, 1]) assert.equal((await send(value)).status, 204);
  t.mock.method(performance, "now", () => 1e10);
  assert.equal((await send(2)).status, 403);
  const [first, ...reports] = rows();
  assert.equal(first.id, id);
  assert.deepEqual(reports.map(({ time, ...rest }) => rest), [0, 1].map(duration => ({
    event: "duration", host, id, duration,
  })));
});

test("rotation seals old rows, repairs partial writes and rejects linked files without breaking the site",
  { skip: process.platform === "win32" }, async t => {
    const { request, log, rows } = await fixture(t);
    const first = await request();
    fs.appendFileSync(log, '{"partial":');
    await request();
    assert.equal(rows().length, 2);
    for (let i = 0; i < 2; i++) {
      fs.truncateSync(log, 8 * 1024 * 1024);
      fs.appendFileSync(log, "\n");
      assert.equal((await request()).status, 200);
      assert.equal(rows().length, 1);
    }
    assert.ok(fs.readFileSync(log + ".2", "utf8").startsWith('{"time":'));
    assert.ok(fs.readFileSync(log + ".2", "utf8").includes(first.id));
    const before = fs.readFileSync(log);
    fs.renameSync(log, log + ".saved");
    fs.symlinkSync(log + ".saved", log);
    assert.equal((await request()).status, 200);
    fs.unlinkSync(log);
    fs.linkSync(log + ".saved", log);
    assert.equal((await request()).status, 200);
    assert.deepEqual(fs.readFileSync(log), before);
  });

test("the same-origin script counts foreground time across hide, restore and page exit", () => {
  const listeners = {};
  const addEventListener = (name, handler) => { listeners[name] = handler; };
  const document = { currentScript: { dataset: { id: "page", endpoint: durationPath } },
    visibilityState: "visible", addEventListener };
  let now = 0;
  const reports = [];
  const code = fs.readFileSync(path.join(__dirname, "../dashboard/public/visible-time.js"), "utf8");
  vm.runInNewContext(code, { URL, document, location: { origin }, addEventListener, performance: { now: () => now },
    setInterval: fn => { listeners.interval = fn; }, fetch: (url, init) => {
      assert.equal(url.href, origin + durationPath);
      assert.equal(init.keepalive, true);
      reports.push(JSON.parse(init.body).duration);
      return Promise.resolve();
    } });
  now = 3000;
  document.visibilityState = "hidden";
  listeners.visibilitychange();
  listeners.pagehide();
  now += 60000;
  document.visibilityState = "visible";
  listeners.pageshow();
  now += 2000;
  listeners.interval();
  listeners.pagehide();
  assert.deepEqual(reports, [3, 5]);
});
