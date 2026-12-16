"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { records } = require("../lib/skills-jsonl");
const { readTool, editedSkill } = require("../lib/skills-read");

test("skill log scanning resumes after a line over its byte limit", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-skill-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "s.jsonl");
  fs.writeFileSync(file, '{"turn":1}\r\n');
  fs.appendFileSync(file, Buffer.alloc(32 * 1024 * 1024 + 1, 97));
  fs.appendFileSync(file, '\r{"turn":2}');
  const rows = [], gaps = [];
  for await (const row of records(file, { gap: (message) => gaps.push(message) })) rows.push(row);
  assert.deepEqual(rows, [{ turn: 1 }, { turn: 2 }]);
  assert.deepEqual(gaps, ["部分日志行超过读取上限"]);
});

test("reads a named installed skill through a file or a literal shell read", () => {
  const path = "~/.agents/skills/example/SKILL.md";
  const full = { name: "example", chunk: false };
  const part = { name: "example", chunk: true };
  assert.deepEqual(readTool("Read", { file_path: path }), full);
  assert.deepEqual(readTool("read", { path, offset: 20 }), part);
  assert.deepEqual(
    readTool("Bash", { command: "cat " + path + " | head -120" }),
    part,
  );
  assert.deepEqual(
    readTool("Read", {
      file_path: "~/.zcode/cli/plugins/cache/r/p/v/skills/example/SKILL.md",
    }),
    full,
  );
  assert.deepEqual(
    readTool("exec_command", { cmd: "sed -n '21,40p' " + path }),
    part,
  );
  assert.deepEqual(
    readTool(
      "exec",
      'text((await tools.exec_command({cmd:"cat ' +
        path +
        '",max_output_tokens:200})).output)',
    ),
    full,
  );
  assert.deepEqual(
    readTool("Read", {
      path: "~/Library/Application Support/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home/plugins/managed/test/skills/example/SKILL.md",
    }),
    full,
  );
});

test("paths in variables, code, search, writes or tool output do not imply a load", () => {
  const path = "~/.agents/skills/example/SKILL.md";
  for (const cmd of [
    "cat ~/.agents/skills/$d/SKILL.md",
    "cat /tmp/checkout/skills/example/SKILL.md",
    "cat " + path + " && echo done",
    "echo cat " + path,
    "rg content " + path,
    "echo " + path + " | head -1",
    "cat " + path + " | grep example | head",
    "cat " + path + " | head; echo done",
    "cat ../skills/example/SKILL.md",
    "ls " + path,
    "cat '~/.agents/skills/example/SKILL.md'",
    "cat " + path + " > /tmp/copy",
    "cat " + path + ".bak",
  ])
    assert.equal(readTool("Bash", { command: cmd }), null, cmd);
  assert.equal(readTool("Edit", { file_path: path }), null);
  assert.equal(readTool("function_call_output", { path }), null);
  assert.equal(
    readTool(
      "exec",
      'if(false) text(await tools.exec_command({cmd:"cat ' + path + '"}))',
    ),
    null,
  );
});

test("edits require an installed skill as the target", () => {
  const target = ".agents/skills/example/SKILL.md";
  const source = "/repo/skills/example/SKILL.md";
  assert.deepEqual(readTool("Read", { path: "./" + target }), {
    name: "example",
    chunk: false,
  });
  assert.equal(editedSkill("Edit", { file_path: target }), "example");
  assert.equal(editedSkill("Write", { path: source, content: target }), null);
  assert.equal(editedSkill("Read", { file_path: target }), null);
  const patch = (file) =>
    [
      "*** Begin Patch",
      "*** Update File: " + file,
      "@@",
      "+*** Add File: " + target,
      "*** End Patch",
    ].join("\n");
  assert.equal(editedSkill("apply_patch", patch(target)), "example");
  assert.equal(editedSkill("ApplyPatch", { patch: patch(source) }), null);
});
