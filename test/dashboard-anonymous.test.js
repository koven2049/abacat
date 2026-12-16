"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { setPassword } = require("../dashboard/auth.js");
const { createServer } = require("../dashboard/server.js");

const loopback = "127.0.0.1";
const testPassword = () => randomBytes(24).toString("base64url");

async function listen(server) {
  await once(server.listen(0, loopback), "listening");
  return server.address().port;
}

function stopServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
}

function extractCookie(res) {
  const header = res.headers.getSetCookie?.() || [res.headers.get("set-cookie")].filter(Boolean);
  return header.map((value) => value.split(";")[0]).join("; ");
}

async function startFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-anonymous-"));
  const dataDir = path.join(dir, "ui");
  const password = testPassword();
  await setPassword(dataDir, password);
  const server = createServer({ dataDir, ...options });
  const port = await listen(server);
  const origin = `http://${loopback}:${port}`;
  t.after(async () => {
    await stopServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dataDir, password, server, port, origin };
}

test("anonymous sign-in is disabled by default", async (t) => {
  const { origin } = await startFixture(t);
  const html = await (await fetch(`${origin}/`)).text();
  assert.match(html, /data-allow-anonymous="false"/);

  const session = await (await fetch(`${origin}/api/v1/session`)).json();
  assert.equal(session.authenticated, false);
  assert.equal(session.allowAnonymous, undefined);

  const res = await fetch(`${origin}/api/v1/login/anonymous`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: "{}",
  });
  assert.equal(res.status, 404);
});

test("anonymous guest can read usage, sessions, cache, prices and mobile view but is blocked from all admin endpoints", async (t) => {
  const { origin, password } = await startFixture(t, { allowAnonymous: true });
  const landing = await (await fetch(`${origin}/`)).text();
  assert.match(landing, /data-allow-anonymous="true"/);

  // Admin signs in in parallel to verify guest logout cannot revoke admin session.
  const adminLogin = await fetch(`${origin}/api/v1/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ password }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = extractCookie(adminLogin);

  // Guest signs in anonymously.
  const guestLogin = await fetch(`${origin}/api/v1/login/anonymous`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: "{}",
  });
  assert.equal(guestLogin.status, 200);
  assert.deepEqual(await guestLogin.json(), { authenticated: true, role: "guest" });
  const guestCookie = extractCookie(guestLogin);
  assert.ok(guestCookie.includes("aiusage_dashboard_session="));

  // Guest HTML strips Sources, Manage, and Phone QR controls.
  const guestHtml = await (await fetch(`${origin}/`, { headers: { Cookie: guestCookie } })).text();
  assert.match(guestHtml, /data-initial-session="guest"/);
  assert.match(guestHtml, /href="#usage"/);
  assert.match(guestHtml, /href="#sessions"/);
  assert.match(guestHtml, /href="#prices"/);
  assert.match(guestHtml, /href="#mobile"/);
  assert.doesNotMatch(guestHtml, /href="#sources"/);
  assert.doesNotMatch(guestHtml, /href="#settings"/);
  assert.doesNotMatch(guestHtml, /id="phone-qr"/);
  assert.doesNotMatch(guestHtml, /id="sources"/);
  assert.doesNotMatch(guestHtml, /id="settings"/);

  // Allowed read-only endpoints succeed for guest.
  const guestSession = await (await fetch(`${origin}/api/v1/session`, { headers: { Cookie: guestCookie } })).json();
  assert.deepEqual(guestSession, { authenticated: true, role: "guest", allowAnonymous: true, setupRequired: false });

  const usageRes = await fetch(`${origin}/api/v1/usage?format=panel&lang=zh-CN&preset=7d`, {
    headers: { Cookie: guestCookie },
  });
  assert.equal(usageRes.status, 200);
  const panel = await usageRes.json();
  assert.match(panel.markup, /id="collect-now"[^>]*hidden/);
  assert.match(panel.markup, /id="add-device"[^>]*hidden/);
  assert.doesNotMatch(panel.markup, /data-device-action="rename"/);
  assert.doesNotMatch(panel.markup, /data-device-action="hide"/);

  for (const allowedPath of [
    "/api/v1/usage?format=mobile&hourly=1&cache=counts",
    "/api/v1/usage/sessions?preset=7d&cache=counts",
    "/api/v1/usage/cache?from=2026-12-10&to=2026-12-16&cache=counts",
  ]) {
    const res = await fetch(`${origin}${allowedPath}`, { headers: { Cookie: guestCookie } });
    assert.equal(res.status, 200, `expected 200 for ${allowedPath}`);
  }

  const pricesRes = await fetch(`${origin}/api/v1/prices?q=&limit=10&offset=0&includeRefresh=1&review=all`, {
    headers: { Cookie: guestCookie },
  });
  assert.equal(pricesRes.status, 200);
  const pricesData = await pricesRes.json();
  assert.equal(pricesData.refresh, undefined);

  // All management, sources, QR pairing, token, device, and price-write endpoints must return 403.
  const forbidden = [
    ["GET", "/api/v1/sources"],
    ["POST", "/api/v1/sources/scan", "{}"],
    ["POST", "/api/v1/sources/test", "{}"],
    ["PUT", "/api/v1/sources/config", "{}"],
    ["POST", "/api/v1/mobile-link", "{}"],
    ["POST", "/api/v1/sessions/revoke", "{}"],
    ["GET", "/api/v1/collect"],
    ["POST", "/api/v1/collect", "{}"],
    ["GET", "/api/v1/device-sync"],
    ["POST", "/api/v1/device-sync/test", "{}"],
    ["POST", "/api/v1/devices/enrollment", "{}"],
    ["PATCH", "/api/v1/devices/local", '{"name":"hacked"}'],
    ["GET", "/api/v1/tokens"],
    ["POST", "/api/v1/tokens", '{"name":"x","scopes":["usage:read"]}'],
    ["PUT", "/api/v1/tokens/settings", '{"enabled":true}'],
    ["DELETE", "/api/v1/tokens/nonexistent"],
    ["GET", "/api/v1/prices/targets?model=gpt-4o"],
    ["GET", "/api/v1/prices/refresh"],
    ["POST", "/api/v1/prices/refresh", "{}"],
    ["DELETE", "/api/v1/prices/refresh"],
    ["POST", "/api/v1/prices/reprice", "{}"],
    ["PUT", "/api/v1/prices/gpt-4o", '{"input":1,"output":1}'],
  ];

  for (const [method, endpoint, body] of forbidden) {
    const res = await fetch(`${origin}${endpoint}`, {
      method,
      headers: {
        Cookie: guestCookie,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
    });
    assert.equal(res.status, 403, `expected 403 for guest ${method} ${endpoint}, got ${res.status}`);
  }

  // Guest logout clears only guest session; admin session stays active.
  const logoutRes = await fetch(`${origin}/api/v1/logout`, {
    method: "POST",
    headers: { Cookie: guestCookie, Origin: origin, "Sec-Fetch-Site": "same-origin" },
  });
  assert.equal(logoutRes.status, 200);

  const afterGuest = await (await fetch(`${origin}/api/v1/session`, { headers: { Cookie: guestCookie } })).json();
  assert.equal(afterGuest.authenticated, false);

  const afterAdmin = await (await fetch(`${origin}/api/v1/session`, { headers: { Cookie: adminCookie } })).json();
  assert.equal(afterAdmin.authenticated, true);
  assert.equal(afterAdmin.role, undefined);
});

test("disabling allowAnonymous invalidates existing guest sessions", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-anonymous-off-"));
  const dataDir = path.join(dir, "ui");
  await setPassword(dataDir, testPassword());

  const first = createServer({ dataDir, allowAnonymous: true });
  const port1 = await listen(first);
  const origin1 = `http://${loopback}:${port1}`;
  const login = await fetch(`${origin1}/api/v1/login/anonymous`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin1, "Sec-Fetch-Site": "same-origin" },
    body: "{}",
  });
  assert.equal(login.status, 200);
  const guestCookie = extractCookie(login);
  await stopServer(first);

  const second = createServer({ dataDir, allowAnonymous: false });
  const port2 = await listen(second);
  const origin2 = `http://${loopback}:${port2}`;
  t.after(async () => {
    await stopServer(second);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const session = await (await fetch(`${origin2}/api/v1/session`, { headers: { Cookie: guestCookie } })).json();
  assert.equal(session.authenticated, false);
  const usage = await fetch(`${origin2}/api/v1/usage`, { headers: { Cookie: guestCookie } });
  assert.equal(usage.status, 401);
});
