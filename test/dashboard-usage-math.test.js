"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { dailyUsage, hourLabels, rangeDays, shiftDate, sumUsage,
  trendTickIndices, usageFormatters } = require("../dashboard/public/usage-math.mjs");
const { adjacentPeriod } = require("../dashboard/public/usage-days.mjs");

test("report navigation keeps the span and restores presets at today's boundary", () => {
  const today = "2025-01-01";
  const shift = (from, to, direction) => adjacentPeriod({ from, to, today }, direction);
  assert.deepEqual(shift(today, today, -1), { from: "2024-12-31", to: "2024-12-31", preset: "yesterday" });
  assert.deepEqual(shift("2024-12-31", "2024-12-31", 1), { from: today, to: today, preset: "today" });
  for (const days of [7, 30, 90]) {
    const from = shiftDate(today, 1 - days);
    const earlier = shift(from, today, -1);
    assert.equal(earlier.to, shiftDate(from, -1));
    assert.equal(rangeDays(earlier.from, earlier.to), days);
    assert.equal(earlier.preset, undefined);
    assert.deepEqual(shift(earlier.from, earlier.to, 1), { from, to: today, preset: days + "d" });
  }
  assert.deepEqual(shift("2024-12-27", "2024-12-30", 1), { from: "2024-12-29", to: today });
});

function usage(totalTokens, costUSD, state = "ok", costPartial = false) {
  return { totalTokens, costUSD, state, costPartial };
}

test("dashboard date arithmetic is inclusive across calendar and DST boundaries", () => {
  assert.equal(shiftDate("2024-02-28", 1), "2024-02-29");
  assert.equal(shiftDate("2024-03-01", -2), "2024-02-28");
  assert.equal(shiftDate("2025-01-01", -1), "2024-12-31");
  assert.equal(shiftDate("2024-03-09", 2), "2024-03-11");
  assert.equal(rangeDays("2024-03-09", "2024-03-11"), 3);
  assert.equal(rangeDays("2024-11-02", "2024-11-04"), 3);
  assert.equal(rangeDays("2024-12-31", "2024-12-31"), 1);
});

test("trend hour labels preserve local clock time and distinguish repeated hours in details", () => {
  const beforeFallBack = Date.UTC(2026, 10, 1, 4);
  const beforeSpringForward = Date.UTC(2026, 2, 8, 5);
  const starts = (first, hours) => Array.from({ length: hours },
    (_, index) => new Date(first + index * 3_600_000).toISOString());
  const zone = "America/New_York";
  const fall = starts(beforeFallBack, 25);
  const spring = starts(beforeSpringForward, 23);
  const fallTicks = hourLabels(fall, zone);
  const springTicks = hourLabels(spring, zone);
  assert.deepEqual(fallTicks.slice(0, 4), ["00:00", "01:00", "01:00", "02:00"]);
  assert.deepEqual(springTicks.slice(0, 4), ["00:00", "01:00", "03:00", "04:00"]);
  assert.deepEqual(hourLabels(fall, zone, { distinguishRepeated: true }).slice(0, 4),
    ["00:00", "01:00 GMT-4", "01:00 GMT-5", "02:00"]);
  const troll = hourLabels(starts(Date.UTC(2026, 9, 24, 22), 6), "Antarctica/Troll", {
    distinguishRepeated: true,
  });
  assert.deepEqual(troll.map((label) => label.replace(/ GMT\+0$/, " GMT")),
    ["00:00", "01:00 GMT+2", "02:00 GMT+2", "01:00 GMT", "02:00 GMT", "03:00"]);
  for (const hours of [fallTicks, springTicks, hourLabels(starts(Date.UTC(2026, 0, 1, 5), 24), zone)]) {
    assert.deepEqual(trendTickIndices(hours.length, { hours }).map((i) => hours[i]),
      ["00:00", "04:00", "08:00", "12:00", "16:00", "20:00", "23:00"]);
    assert.deepEqual(trendTickIndices(hours.length, { hours, limit: 3 }).map((i) => hours[i]),
      ["00:00", "12:00", "23:00"]);
  }
});

test("trend day ticks keep the endpoints and distribute labels across the range", () => {
  assert.deepEqual(trendTickIndices(0), []);
  assert.deepEqual(trendTickIndices(1), [0]);
  assert.deepEqual(trendTickIndices(7), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(trendTickIndices(30), [0, 5, 10, 15, 19, 24, 29]);
  assert.deepEqual(trendTickIndices(30, { limit: 3 }), [0, 15, 29]);
});

test("trend numbers share localized compact counts and signed USD precision", () => {
  for (const [language, short] of [["en", "12.3K"], ["zh-CN", "1.2万"]]) {
    const { compact, cost } = usageFormatters(language);
    assert.equal(compact(12345), short);
    assert.equal(compact(null), "—");
    assert.equal(cost(null), "—");
    assert.equal(cost(0), "$0.00");
    assert.equal(cost(-12.345), "-$12.35");
    assert.equal(cost(0.00125), "$0.0013");
    assert.equal(cost(0.0000125), "$0.000013");
    assert.equal(cost(0.0000009), "<$0.000001");
    assert.equal(cost(-0.0000009), ">−$0.000001");
    assert.equal(cost(-12345, { axis: true }), "−$" + short);
    assert.equal(cost(0, { axis: true }), "$0");
  }
});

test("dashboard usage totals preserve unknown, partial, and known zero costs", () => {
  assert.deepEqual(sumUsage([usage(null, null, "waiting")]), {
    totalTokens: null, costUSD: null, costPartial: true,
  });
  assert.deepEqual(sumUsage([usage(0, 0, "no_usage")]), {
    totalTokens: 0, costUSD: 0, costPartial: false,
  });
  assert.deepEqual(sumUsage([usage(15, null), usage(0, 0, "no_usage")]), {
    totalTokens: 15, costUSD: null, costPartial: true,
  });
  assert.deepEqual(sumUsage([usage(5, 0.25), usage(7, 0.5), usage(8, null), usage(null, null, "waiting")]), {
    totalTokens: 20, costUSD: 0.75, costPartial: true,
  });
  assert.deepEqual(sumUsage([usage(5, 0.25, "ok", true)]), {
    totalTokens: 5, costUSD: 0.25, costPartial: true,
  });
});

test("daily usage fills missing days and carries partial cumulative costs across devices", () => {
  const range = { from: "2024-02-28", to: "2024-03-03" };
  const active = { state: "ok", daily: [
    { date: "2024-02-29", ...usage(5, 0.25) },
    { date: "2024-03-01", ...usage(30, null) },
    { date: "2024-03-03", ...usage(8, 0.5) },
  ] };
  const second = { state: "ok", daily: [{ date: "2024-02-29", ...usage(15, 0.5) }] };
  const values = ({ date, totalTokens, costUSD, costPartial, cumulativePartial, cumulativeCost }) =>
    [date, totalTokens, costUSD, costPartial, cumulativePartial, cumulativeCost];

  assert.deepEqual(dailyUsage([active, second], range).map(values), [
    ["2024-02-28", 0, 0, false, false, 0],
    ["2024-02-29", 20, 0.75, false, false, 0.75],
    ["2024-03-01", 30, null, true, true, 0.75],
    ["2024-03-02", 0, 0, false, true, 0.75],
    ["2024-03-03", 8, 0.5, false, true, 1.25],
  ]);
  const waiting = { state: "waiting", daily: [] };
  const oneDay = { from: range.from, to: range.from };
  assert.deepEqual(dailyUsage([waiting], oneDay).map(values), [
    ["2024-02-28", null, null, true, true, null],
  ]);
  assert.deepEqual(dailyUsage([active, waiting], range).slice(0, 2).map(values), [
    ["2024-02-28", 0, 0, true, true, null],
    ["2024-02-29", 5, 0.25, true, true, 0.25],
  ]);
  assert.deepEqual(dailyUsage([{ state: "no_usage", daily: [] }], oneDay).map(values), [
    ["2024-02-28", 0, 0, false, false, 0],
  ]);
});
