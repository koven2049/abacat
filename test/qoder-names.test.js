"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { nameResolver } = require("../lib/qoder-names.js");

const UUID = "bc62bc66-4781-4938-a021-c28369e86a59";
const T0 = Date.parse("2026-11-20T02:00:00.000Z");
const iso = (off) => new Date(T0 + off).toISOString();

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-qnames-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const oldCache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(home, "cache");
  t.after(() => {
    if (oldCache == null) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldCache;
  });
  const projects = path.join(home, "projects");
  const segDir = path.join(home, "logs", "sessions", "slug", "task", "segments");
  fs.mkdirSync(segDir, { recursive: true });
  fs.mkdirSync(projects, { recursive: true });
  return { projects, segDir };
}

const turn = (off, model) => ({ type: "turn.started", ts: iso(off), data: { model } });
const hook = (off, model) => ({ type: "hook.started", ts: iso(off), data: { hook_input: { model } } });
const writeSeg = (segDir, events) =>
  fs.writeFileSync(path.join(segDir, "s.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));

test("model cache is owner-only on first write and on a cache hit, and never follows links", {
  skip: process.platform === "win32",
}, (t) => {
  const { projects, segDir } = setup(t);
  writeSeg(segDir, [turn(1000, UUID), hook(2000, "fixture-model")]);
  const dir = path.join(process.env.XDG_CACHE_HOME, "aiusage");
  const file = path.join(dir, "qoder-model-names.json");
  const lookup = () => assert.equal(nameResolver([projects])(UUID, T0 + 3000), "fixture-model");
  for (let i = 0; i < 2; i++) {
    if (i) {
      fs.chmodSync(dir, 0o755);
      fs.chmodSync(file, 0o644);
    }
    lookup();
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const target = path.join(projects, "untouched");
  fs.writeFileSync(target, "untouched");
  fs.unlinkSync(file);
  fs.symlinkSync(target, file);
  lookup();
  assert.equal(fs.readFileSync(target, "utf8"), "untouched");
});

test("resolves custom-model UUID to display name, time-aware across reconfiguration", (t) => {
  const { projects, segDir } = setup(t);
  writeSeg(segDir, [
    turn(1000, UUID),
    hook(2000, "Qwen-4.0-Max-Preview"),
    turn(5000, UUID),
    hook(6000, "Qwen-3.8-Flash"), // 同一 UUID 改配到另一模型
  ]);
  const resolve = nameResolver([projects]);
  assert.equal(resolve(UUID, T0 + 3000), "Qwen-4.0-Max-Preview");
  assert.equal(resolve(UUID, T0 + 7000), "Qwen-3.8-Flash");
});

test("subscription aliases and unknown UUIDs fall back unchanged", (t) => {
  const { projects, segDir } = setup(t);
  writeSeg(segDir, [turn(1000, UUID), hook(2000, "Qwen-4.0-Max-Preview")]);
  const resolve = nameResolver([projects]);
  assert.equal(resolve("qmodel_latest", T0 + 3000), "qmodel_latest");
  assert.equal(resolve("ffffffff-ffff-ffff-ffff-ffffffffffff", T0 + 3000), "ffffffff-ffff-ffff-ffff-ffffffffffff");
});

test("missing segment logs degrade to UUID", (t) => {
  const { projects } = setup(t);
  const resolve = nameResolver([projects]);
  assert.equal(resolve(UUID, T0 + 3000), UUID);
});
