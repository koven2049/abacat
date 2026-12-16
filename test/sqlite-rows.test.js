"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { openSourceDatabase, sourceTableColumns } = require("../lib/sqlite-rows.js");

test("SQLite rows keep their prepared statement across garbage collection", () => {
  execFileSync(process.execPath, ["--expose-gc", "--disable-warning=ExperimentalWarning", "-e", `
    const assert = require("node:assert/strict");
    const { DatabaseSync } = require("node:sqlite");
    const { iterateRows } = require(process.argv[1]);
    const db = new DatabaseSync(":memory:");
    try {
      const rows = iterateRows(db.prepare("SELECT ? AS value UNION ALL SELECT ?"), 17, 23);
      assert.equal(rows[Symbol.iterator](), rows);
      assert.equal(rows.next().value.value, 17);
      global.gc();
      assert.equal(rows.next().value.value, 23);
      assert.equal(rows.next().done, true);
    } finally {
      db.close();
    }
  `, require.resolve("../lib/sqlite-rows.js")], { stdio: ["ignore", "pipe", "pipe"] });
});

test("source databases are query-only and inspect only ordinary tables in the read snapshot", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-readonly-db-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "fixture.db");
  const writer = new DatabaseSync(file);
  let reader;
  try {
    writer.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE Usage(id INTEGER PRIMARY KEY, input);
      INSERT INTO Usage VALUES(1, 2);
      CREATE VIEW projected AS SELECT * FROM Usage;`);
    reader = openSourceDatabase(file, 100);
    assert.equal(reader.prepare("PRAGMA trusted_schema").get().trusted_schema, 0);
    assert.equal(reader.prepare("PRAGMA query_only").get().query_only, 1);
    assert.equal(reader.prepare("PRAGMA busy_timeout").get().timeout, 100);
    assert.throws(() => reader.exec("DELETE FROM Usage"), { code: "ERR_SQLITE_ERROR" });
    assert.deepEqual([...sourceTableColumns(reader, "usage")], ["id", "input"]);
    assert.equal(sourceTableColumns(reader, "projected").size, 0);
    writer.exec("DROP TABLE Usage; CREATE VIEW Usage AS SELECT 1 AS id, 3 AS input");
    assert.equal(reader.prepare("SELECT input FROM Usage").get().input, 2);
  } finally {
    reader?.close();
    writer.close();
  }
});
