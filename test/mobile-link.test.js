"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const { createMobileLinks } = require("../dashboard/mobile-link.js");

const origin = "https://dashboard.example.test:8443";

test("mobile links are unique, local to one instance and stop working at exactly five minutes", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const links = createMobileLinks();
  const first = links.issue(origin);
  const path = new URL(first.url).pathname;
  assert.match(path, /^\/m\/[A-Za-z0-9_-]{22}$/);
  assert.equal(first.url, origin + path);
  assert.equal(first.expiresAt, now + 300_000);
  assert.deepEqual(Object.keys(first).sort(), ["expiresAt", "matrix", "url"]);
  assert.equal(links.valid(path), true);
  assert.equal(createMobileLinks().valid(path), false);
  for (const invalid of [first.url, path + "/", path + "?next=/", path.slice(0, -1), "/#mobile"]) {
    assert.equal(links.valid(invalid), false);
  }
  now += 299_999;
  const second = links.issue(origin);
  assert.notEqual(first.url, second.url);
  assert.equal(links.valid(path), true);
  now++;
  assert.equal(links.valid(path), false);
  assert.equal(links.valid(new URL(second.url).pathname), true);
});

test("a pair of mobile QR links uses separate exact paths with a shared deadline", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now++);
  const links = createMobileLinks();
  const { url, expiresAt, matrix, widget } = links.issuePair(origin);
  assert.equal(widget.expiresAt, expiresAt);
  const home = new URL(url).pathname;
  const script = new URL(widget.url).pathname;
  assert.match(home, /^\/m\/[A-Za-z0-9_-]{22}$/);
  assert.match(script, /^\/m\/[A-Za-z0-9_-]{22}\/Abacat\.scriptable$/);
  assert.notEqual(script.replace(/\/Abacat\.scriptable$/, ""), home);
  assert.equal(widget.url, origin + script);
  assert.notDeepEqual(widget.matrix, matrix);
  assert.equal(links.valid(home + "/Abacat.scriptable"), false);
  assert.equal(links.valid(script.slice(0, -"/Abacat.scriptable".length)), false);
  assert.equal(links.valid(home), true);
  assert.equal(links.valid(script), true);
  now = expiresAt - 2;
  assert.equal(links.valid(home), true);
  assert.equal(links.valid(script), true);
  assert.equal(links.valid(home), false);
  assert.equal(links.valid(script), false);
});

test("mobile links reject unsafe origins without echoing their contents", () => {
  const links = createMobileLinks();
  for (const invalid of [
    undefined, null, 123, {}, "", "not a URL", "http://127.0.0.1", "https://",
    "https://user:secret@example.test", "https://user@example.test", "https://secret@example.test/",
    origin + "/path", origin + "/../", origin + "?key=secret", origin + "#secret", origin + "\n",
  ]) {
    assert.throws(() => links.issue(invalid), { message: "Expected an HTTPS origin." });
  }
});

test("mobile links evict the oldest entry at the in-memory limit", () => {
  const links = createMobileLinks();
  const first = new URL(links.issue(origin).url).pathname;
  const second = new URL(links.issue(origin).url).pathname;
  for (let i = 2; i < 128; i++) links.issue(origin);
  assert.equal(links.valid(first), true);
  const last = new URL(links.issue(origin).url).pathname;
  assert.equal(links.valid(first), false);
  assert.equal(links.valid(second), true);
  assert.equal(links.valid(last), true);
});

test("the borderless QR matrix encodes the entire HTTPS URL including the port and random path", t => {
  t.mock.method(crypto, "randomBytes", size => Buffer.alloc(size, 0xfb));
  const { url, matrix } = createMobileLinks().issue(origin);
  assert.equal(url, origin + "/m/-_v7-_v7-_v7-_v7-_v7-w");
  assert.match(matrix[0], /^11111110.*01111111$/);
  for (const row of matrix) {
    assert.match(row, /^[01]+$/);
    assert.equal(row.length, matrix.length);
  }
  // This fixture was independently decoded with Apple's Core Image QR detector.
  assert.equal(crypto.createHash("sha256").update(matrix.join("\n")).digest("hex"),
    "4ece301840b35865d74a7c61e944b0e50fe38974032c5cbe423dc5e9a184a086");
});
