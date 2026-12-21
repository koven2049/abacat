"use strict";

const os = require("node:os");
const { sources } = require("../providers");

const dayMs = 86_400_000;
const safeName = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const isRequestId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{22}$/.test(id);
const isHistory = (history) => history === "all" || history === "today";

function deviceName(name, max = 80) {
  if (typeof name !== "string" || name.length > max || safeName.test(name)) {
    throw Error("Enter a valid device name of up to " + max + " characters.");
  }
  return name.trim();
}

function friendlyName(platform = process.platform, run = require("node:child_process").execFileSync) {
  let name;
  if (platform === "darwin") {
    try {
      name = run("/usr/sbin/scutil", ["--get", "ComputerName"],
        { encoding: "utf8", timeout: 1500, maxBuffer: 1024, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      // SystemConfiguration may be unavailable outside a graphical session.
    }
  }
  return (name || os.hostname().replace(/\.local$/i, "")).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    .trim().slice(0, 80) || "Device";
}

function uniqueName(name, existing) {
  const names = new Set(existing.filter(Boolean).map((value) => value.normalize("NFKC").toLowerCase()));
  let candidate = name, index = 2;
  while (names.has(candidate.normalize("NFKC").toLowerCase())) {
    const suffix = ` (${index++})`;
    candidate = name.slice(0, 80 - suffix.length).trimEnd() + suffix;
  }
  return candidate;
}

function agentStatuses(agents) {
  if (!Array.isArray(agents) || agents.length > sources.length) throw Error("Invalid agent statuses.");
  const seen = new Set();
  return agents.map((item) => {
    if (!item || Array.isArray(item) || typeof item !== "object" || Object.keys(item).length !== 2 ||
        !Object.hasOwn(item, "id") || !Object.hasOwn(item, "status") || !sources.includes(item.id) ||
        !["ok", "empty", "blocked"].includes(item.status) || seen.has(item.id)) {
      throw Error("Invalid agent statuses.");
    }
    seen.add(item.id);
    return { id: item.id, status: item.status };
  });
}

function validDay(day) {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

function historyRange(since) {
  if (!validDay(since)) throw Error("Expected a history start date in YYYY-MM-DD format.");
  return { since, start: Date.parse(since + "T00:00:00") };
}

function todayRange(now = new Date()) {
  return historyRange([now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0")].join("-"));
}

function validRange(range) {
  return range === null || (!!range && typeof range === "object" && !Array.isArray(range) &&
    Object.keys(range).length === 2 && Object.hasOwn(range, "since") && Object.hasOwn(range, "start") &&
    validDay(range.since) && Number.isSafeInteger(range.start) && Math.abs(range.start - Date.parse(range.since)) <= 2 * dayMs);
}

function freshTodayRange(range, now = Date.now()) {
  return !!range && validRange(range) && Math.abs(range.start - Date.parse(range.since)) <= 15 * 3_600_000 &&
    now - range.start < 27 * 3_600_000 && range.start - now < 5 * 60_000;
}

function stricterRange(left, right) {
  if (!left || !right) return left || right || null;
  return { since: left.since > right.since ? left.since : right.since, start: Math.max(left.start, right.start) };
}

function filterHistory(report, range) {
  if (!range) return report;
  const { since, start } = range;
  const rows = report.rows.filter(({ date }) => date >= since && Date.parse(date + "T00:00:00") >= start)
    .map(row => {
      // Stored diagnostics may use the time zone from before a device moved.
      if (!row.sessionMetrics) return row;
      const { sessionMetrics, ...base } = row;
      const allowed = sessionMetrics.filter(item => item.dayStart >= start);
      return allowed.length ? { ...base, sessionMetrics: allowed } : base;
    });
  const beforeCutoff = (hour) => Date.parse(hour.start) < start;
  const cleanTotal = (hour) => beforeCutoff(hour)
    ? { start: hour.start, totalTokens: 0, costUSD: 0, costPartial: false } : hour;
  const clean = (hour, index, empty) => beforeCutoff(report.hourly[index]) ? empty : hour;
  let taskSessions;
  if (Array.isArray(report.taskSessions)) {
    const recent = report.taskSessions.flatMap((item) => {
      const turns = Object.fromEntries(Object.entries(item.turns ?? {})
        .filter(([date]) => date >= since && Date.parse(date + "T00:00:00") >= start));
      const lastAt = item.lastAt > 0 ? item.lastAt : 0;
      const firstAt = item.firstAt > 0 ? item.firstAt : 0;
      if ((lastAt > 0 && lastAt < start) || (firstAt > 0 && lastAt === 0 && firstAt < start)) return [];
      if (!lastAt && !Object.keys(turns).length) return [];
      return [{ ...item, turns, firstAt: firstAt > 0 ? Math.max(firstAt, start) : 0 }];
    });
    const keys = new Set(recent.map((item) => item.key));
    taskSessions = recent.map((item) => ({ ...item, parent: item.parent && keys.has(item.parent) ? item.parent : null }));
  }
  return {
    ...report, rows,
    ...(taskSessions ? { taskSessions } : {}),
    ...(report.hourly ? { hourly: report.hourly.map(cleanTotal) } : {}),
    ...(report.earlierHourly ? { earlierHourly: report.earlierHourly.map(cleanTotal) } : {}),
    ...(report.hourlyTools ? { hourlyTools: report.hourlyTools.map((hour, index) => clean(hour, index, [])) } : {}),
    ...(report.hourlyModelCosts ? {
      hourlyModelCosts: report.hourlyModelCosts.map((hour, index) => clean(hour, index, {})),
    } : {}),
  };
}

module.exports = { agentStatuses, deviceName, filterHistory, freshTodayRange, friendlyName, historyRange, isHistory,
  isRequestId, stricterRange, todayRange, uniqueName, validRange };
