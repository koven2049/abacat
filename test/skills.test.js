"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { collector, interval, summarize, render } = require("../lib/skills.js");

test("original timestamps, explicit calls, chunked reads and edits share one accounting path", () => {
  const range = interval("20260102", new Date(2026, 0, 2));
  const { ctx, finish } = collector(true);
  ctx.parsed();
  function add(id, kind, turn, time, extra) {
    ctx.event({ id, kind, session: "s", name: "reader", turn, time, ...extra });
  }
  add("replay", "explicit", "a", range.lower + 1);
  add("replay", "explicit", "a", range.lower - 1);
  add("1", "inferred", "b", range.lower);
  add("2", "explicit", "b", range.lower + 1);
  add("3", "explicit", "b", range.lower + 2);
  add("4", "inferred", "c", range.lower + 1, { chunk: true });
  add("5", "inferred", "c", range.lower + 2, { chunk: true });
  add("6", "inferred", "d", range.lower + 2);
  ctx.edit({ session: "s", turn: "d", name: "reader" });
  add("7", "explicit", "e", range.upper);
  add("8", "explicit", "plugin", range.lower, { name: "pkg:guide" });
  add("9", "inferred", "plugin", range.lower, { name: "guide" });
  assert.deepEqual(
    [...finish(range).counts],
    [
      ["reader", { explicit: 2, inferred: 1, total: 3 }],
      ["pkg:guide", { explicit: 1, inferred: 0, total: 1 }],
    ],
  );
});

test("report distinguishes unavailable, zero, unknown names and sorts equal totals", () => {
  const range = interval("", new Date(2026, 0, 2));
  const data = {};
  for (const source of ["claude", "codex", "pi"]) {
    const { ctx, finish } = collector(false);
    if (source !== "pi") ctx.parsed();
    if (source === "claude") {
      for (const [id, name] of ["b", "a", null, "a"].entries())
        ctx.event({
          id: String(id),
          time: 123,
          name,
          kind: "explicit",
          session: "s",
          turn: "t",
        });
    }
    data[source] = finish(range);
  }
  const r = summarize(data, range, false);
  assert.deepEqual(
    r.rows.map((x) => x.name),
    ["a", "b", null],
  );
  assert.equal(r.skillCount, 2);
  assert.equal(r.total.total, 4);
  assert.equal(r.rows[0].bySource.codex.total, 0);
  assert.equal(r.rows[0].bySource.pi, null);
  assert.equal(r.subtotals.pi, null);
  assert.match(render(r), /共 2 个技能，4 次调用。已覆盖 2\/3 个来源/);
});

test("missing indexed sessions affect coverage only during their lifetime", () => {
  const c = collector(false);
  c.ctx.parsed();
  c.ctx.gapDuring("已删除会话缺少日志", 100, 200);
  assert.equal(c.finish({ lower: 100, upper: 120 }).coverage.status, "partial");
  assert.equal(c.finish({ lower: 201, upper: 300 }).coverage.status, "covered");
});

test("strict scope sums only exact public names", async (t) => {
  await t.test("walks linked and nested manifests without following a cycle", {
    skip: process.platform === "win32" && "Directory symlinks require Windows developer mode or admin rights",
  }, (t) => {
    const fs = require("node:fs"),
      path = require("node:path");
    const root = fs.mkdtempSync(
      path.join(require("node:os").tmpdir(), "aiusage-skills-"),
    );
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const library = path.join(root, "skills");
    fs.mkdirSync(path.join(root, "package", "nested"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "package", "nested", "SKILL.md"),
      "---\nname: public-name\n---\n",
    );
    fs.mkdirSync(library);
    fs.symlinkSync(path.join(root, "package"), path.join(library, "linked"));
    fs.symlinkSync(library, path.join(root, "package", "cycle"));
    const { publicSkillNames } = require("../lib/skills");
    assert.deepEqual([...publicSkillNames(library)], ["public-name"]);
    assert.equal(publicSkillNames(path.join(root, "missing")).size, 0);
  });
  const range = interval("", new Date()),
    c = collector(true);
  c.ctx.parsed();
  for (const [id, name] of [
    "public-name",
    "pkg:public-name",
    "private-name",
    null,
  ].entries())
    c.ctx.event({ id: String(id), name, kind: "explicit", time: 1 });
  const results = { kimi: c.finish(range) };
  const strict = summarize(results, range, true, new Set(["public-name"]));
  assert.deepEqual(
    strict.rows.map((r) => r.name),
    ["public-name"],
  );
  assert.equal(strict.subtotals.kimi.total, 1);
  assert.equal(strict.total.total, 1);
  assert.equal(summarize(results, range, true).total.total, 4);
});


test("invalid skill names still count as unknown calls", () => {
  const range = interval("", new Date());
  const c = collector(true);
  c.ctx.parsed();
  const names = [
    "包:技能-読取_2", "\u009dosc", "rtl\u202e", "\u001b[0m",
    "folder/SKILL.md", "a".repeat(257),
  ];
  for (const [id, name] of names.entries())
    c.ctx.event({ id: String(id), name, kind: "explicit", time: 1 });
  const report = summarize({ dsh: c.finish(range) }, range, true);
  assert.equal(report.total.total, 6);
  assert.deepEqual(report.rows.map(({ name, total }) => [name, total.total]),
    [[null, 5], ["包:技能-読取_2", 1]]);
});
