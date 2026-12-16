"use strict";

const { todayTrend } = require("../public/mobile-usage.mjs");
const { shiftDate, sumUsage, syncedBeforeDay } = require("../public/usage-math.mjs");

const widgetTrendDays = 7;

function widgetTodaySources(visible, date, timezone) {
  return visible.map(source => source.state === "no_usage" &&
    (source.stale || syncedBeforeDay(source.lastSync, date, timezone))
    ? { state: "waiting", costUSD: null } : source);
}

function widgetTrends({ date, timezone, sources }) {
  const visible = sources.filter(source => !source.hidden);
  const hourly = todayTrend(visible, timezone, "en-US", date)
    .map(({ label, totalTokens }) => ({ hour: label, totalTokens }));
  const totals = new Map();
  for (const source of visible) {
    for (const { date: day, totalTokens } of source.daily ?? []) {
      if (Number.isFinite(totalTokens)) totals.set(day, (totals.get(day) ?? 0) + totalTokens);
    }
  }
  const daily = Array.from({ length: widgetTrendDays - 1 }, (_, index) =>
    totals.get(shiftDate(date, 1 - widgetTrendDays + index)) ?? null);
  daily.push(sumUsage(widgetTodaySources(visible, date, timezone)).totalTokens);
  return { hourly, daily };
}

module.exports = { widgetTodaySources, widgetTrendDays, widgetTrends };
