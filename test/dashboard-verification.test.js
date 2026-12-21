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
const name = "0123456789abcdef0123456789abcdef.txt";

test("WeChat verification files are served at the root path only", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-verification-"));
  const dataDir = path.join(dir, "ui");
  const verificationDir = path.join(dir, "verification");
  fs.mkdirSync(verificationDir);
  fs.writeFileSync(path.join(verificationDir, name), "proof-content\n");
  fs.writeFileSync(path.join(dir, "secret.txt"), "private");
  fs.symlinkSync(path.join(dir, "secret.txt"),
    path.join(verificationDir, "ffffffffffffffffffffffffffffffff.txt"));
  await setPassword(dataDir, randomBytes(24).toString("base64url"));
  const server = createServer({ dataDir, verificationDir });
  await once(server.listen(0, loopback), "listening");
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const origin = `http://${loopback}:${server.address().port}`;
  const res = await fetch(`${origin}/${name}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await res.text(), "proof-content\n");
  assert.equal((await fetch(`${origin}/${name}`, { method: "HEAD" })).status, 200);
  for (const bad of [
    `/verification/${name}`,
    "/ffffffffffffffffffffffffffffffff.txt",
    "/0123456789abcdef.txt",
    "/secret.txt",
    `/assets/${name}`,
  ]) {
    const status = (await fetch(`${origin}${bad}`)).status;
    assert.notEqual(status, 200, bad);
  }
  assert.notEqual((await fetch(`${origin}/${name}`, { method: "POST" })).status, 200);
});
