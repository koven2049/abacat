"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { readUsage } = require("../dashboard/data.js");
const { widgetTrends } = require("../dashboard/widgets/trends.js");
const { openLedger, put, revision } = require("../lib/ledger-store.js");

const hourMs = 3_600_000;
const noDays = Array(7).fill(null);
const row = (date, totalTokens) => ({ date, totalTokens, source: "codex", costUSD: 4 });
const hours = (end) => Array.from({ length: 24 }, (_, index) => ({
  start: new Date(Date.parse(end) + (index - 23) * hourMs).toISOString(),
  totalTokens: 0, costUSD: 0, costPartial: false,
}));
const point = (hour, totalTokens) => ({ hour, totalTokens });

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test("widget reads seven local dates once and keeps the existing today report", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-widget-trends-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setEnv(t, "AIUSAGE_LEDGER_DB", path.join(dir, "ledger.sqlite3"));
  setEnv(t, "TZ", "Asia/Shanghai");
  const sync = "2026-12-31T17:17:00Z"; // January 1, 01:17 in Shanghai.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(sync) });
  const ledger = openLedger(true);
  try {
    const rev = revision(ledger, "widget fixture", {}, "fixture");
    const insert = ledger.prepare("INSERT INTO facts(source,key,since_rev,payload) VALUES (?,?,?,?)");
    for (const [time, total] of [
      ["2026-12-25T15:59:59Z", 99], ["2026-12-25T16:00:00Z", 10], ["2026-12-31T16:00:00Z", 7],
    ]) {
      insert.run("codex", time, rev, JSON.stringify({
        source: "codex", time: Date.parse(time), total, input: total, output: 0, read: 0, write: 0,
      }));
    }
    put(ledger, "last_sync", Date.parse(sync));
  } finally {
    ledger.close();
  }

  const snapshots = [
    { ledger_id: "visible-device", name: "Private Name", lastSync: "2026-12-31T16:17:00Z",
      rows: [row("2026-12-25", 99), row("2026-12-26", 3), row("2026-12-27", 0),
        row("2027-01-01", 2), row("2027-01-02", 99)],
      hourly: hours("2026-12-31T16:00:00Z") },
    { ledger_id: "hidden-device", lastSync: sync,
      rows: [row("2026-12-26", 100), row("2027-01-01", 100)] },
  ];
  const prefs = { "hidden-device": { hidden: true } };
  const readSnapshots = t.mock.fn(() => snapshots);
  const standard = readUsage({ incoming: snapshots, prefs });
  const report = readUsage({ incoming: readSnapshots, prefs, widgetTrends: true, preset: "30d" });
  assert.equal(readSnapshots.mock.callCount(), 1);
  assert.deepEqual(readSnapshots.mock.calls[0].arguments, [{ from: "2026-12-26", to: "2027-01-01" }]);
  assert.equal(report.date, "2027-01-01");
  assert.equal(report.timezone, "Asia/Shanghai");
  assert.deepEqual({ ...report, sources: report.sources.map(({ daily, hourly, ...source }) => source) }, standard);
  assert.deepEqual(widgetTrends(report), {
    hourly: [point("00", 7), point("01", null)], daily: [13, 0, null, null, null, null, 9],
  });

  for (const options of [{ mobile: true, hourly: true }, { external: true, hourly: true }]) {
    assert.deepEqual(readUsage({ incoming: snapshots, prefs, ...options, widgetTrends: true }),
      readUsage({ incoming: snapshots, prefs, ...options }));
  }
});

test("absent days stay unknown while today's reported zero and historical rows still count", () => {
  const date = "2026-12-10";
  const timezone = "Asia/Shanghai";
  const report = (...sources) => widgetTrends({ date, timezone, sources });
  const noUsage = { state: "no_usage", totalTokens: 0, daily: [] };
  const previousDay = { ...noUsage, lastSync: "2026-12-09T15:58:00Z", daily: [row("2026-12-09", 4)] };
  const today = { ...noUsage, lastSync: "2026-12-09T16:01:00Z" };
  const unreported = { state: "waiting", totalTokens: 0, daily: [] };
  assert.deepEqual(report(), { hourly: [], daily: noDays });
  assert.deepEqual(report(unreported, { ...today, hidden: true }), { hourly: [], daily: noDays });
  assert.deepEqual(report(previousDay, { ...today, stale: true }),
    { hourly: [], daily: [...noDays.slice(0, 5), 4, null] });
  assert.deepEqual(report(previousDay, today, unreported),
    { hourly: [], daily: [...noDays.slice(0, 5), 4, 0] });
});

test("hourly trends follow local daylight saving changes and require support from every visible device", () => {
  const timezone = "America/New_York";
  const fall = { date: "2026-11-01", timezone, sources: [
    { state: "ready", totalTokens: 9, daily: [],
      hourly: hours("2026-11-02T04:00:00Z").with(1, {
        start: "2026-11-01T06:00:00.000Z", totalTokens: 9, costUSD: 17, costPartial: false,
      }) },
    { state: "waiting", hidden: true },
  ] };
  const fallHours = widgetTrends(fall).hourly;
  assert.equal(fallHours.length, 25);
  assert.deepEqual(fallHours.slice(0, 4), [point("00", null), point("01", 0), point("01", 9), point("02", 0)]);
  assert.deepEqual(fallHours.at(-1), point("23", 0));
  assert.deepEqual(widgetTrends({ ...fall, sources: [...fall.sources, { state: "waiting" }] }).hourly, []);
  const spring = { date: "2026-03-08", timezone, sources: [
    { state: "no_usage", lastSync: "2026-03-08T09:14:00Z", totalTokens: 0, daily: [],
      hourly: hours("2026-03-08T09:00:00Z") },
  ] };
  assert.deepEqual(widgetTrends(spring).hourly, ["00", "01", "03", "04", "05"].map(hour => point(hour, 0)));
});
