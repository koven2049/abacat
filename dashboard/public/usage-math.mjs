import { rangeDays, shiftDate } from "./usage-days.mjs";

export { rangeDays, shiftDate };

export function hourLabels(starts, timeZone, { distinguishRepeated = false } = {}) {
  const clock = { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const time = new Intl.DateTimeFormat("en-GB", clock);
  const timestamps = starts.map(Date.parse);
  const labels = timestamps.map(time.format);
  if (!distinguishRepeated) return labels;
  const repeated = new Set(labels.filter((label, i) => labels.indexOf(label) !== i));
  if (!repeated.size) return labels;
  const offset = new Intl.DateTimeFormat("en-GB", { ...clock, timeZoneName: "shortOffset" });
  return labels.map((label, i) => repeated.has(label) ? offset.format(timestamps[i]) : label);
}

export function trendTickIndices(count, { hours, limit = 7 } = {}) {
  const last = count - 1;
  const ticks = hours?.flatMap((hour, i) => !i || i === last || /^(04|08|12|16|20):/.test(hour) ? [i] : []);
  const available = ticks?.length ?? count;
  const labels = Math.min(available, limit);
  return Array.from({ length: labels }, (_, i) => {
    const index = labels === 1 ? 0 : Math.round(i * (available - 1) / (labels - 1));
    return ticks ? ticks[index] : index;
  });
}

export function usageFormatters(language) {
  const number = new Intl.NumberFormat(language, { notation: "compact", maximumFractionDigits: 1 });
  const compact = (value) => value == null ? "—" : number.format(value);
  const currency = [2, 4, 6].map((digits) => new Intl.NumberFormat(language, {
    style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  }));
  function cost(value, { axis = false } = {}) {
    if (value == null) return "—";
    const magnitude = Math.abs(value);
    if (axis) return `${value < 0 ? "−" : ""}$${magnitude >= 1000 ? compact(magnitude) : Number(magnitude.toPrecision(3))}`;
    if (magnitude > 0 && magnitude < 0.000001) return value > 0 ? "<$0.000001" : ">−$0.000001";
    return currency[magnitude >= 0.01 || value === 0 ? 0 : magnitude >= 0.0001 ? 1 : 2].format(value);
  }
  return { compact, cost };
}

export function deviceChoices(devices, language) {
  const order = new Intl.Collator(language, { numeric: true, sensitivity: "base" });
  return [...devices].sort((a, b) => order.compare(a.name, b.name));
}

export function syncedBeforeDay(lastSync, day, timeZone) {
  const time = Date.parse(lastSync);
  return Number.isFinite(time) && new Intl.DateTimeFormat("sv-SE", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(time) < day;
}

function sumCache(items) {
  const reports = items.filter((item) => item.state !== "waiting").map((item) => item.cache).filter(Boolean);
  if (!reports.length) return undefined;
  const priced = reports.filter((cache) => Number.isFinite(cache.savedUSD));
  return {
    input: reports.reduce((sum, cache) => sum + cache.input, 0),
    read: reports.reduce((sum, cache) => sum + cache.read, 0),
    write: reports.reduce((sum, cache) => sum + cache.write, 0),
    savedUSD: priced.length ? priced.reduce((sum, cache) => sum + cache.savedUSD, 0) : null,
    partial: priced.length < reports.length || items.some((item) =>
      item.state === "waiting" || (item.cache ? item.cache.partial : !idleHour(item))),
  };
}

export function sumUsage(items) {
  const reported = items.filter((item) => item.state !== "waiting");
  const active = reported.filter((item) => item.state !== "no_usage");
  const priced = (active.length ? active : reported).filter((item) => item.costUSD != null);
  const cache = sumCache(items);
  return {
    totalTokens: reported.length ? reported.reduce((sum, item) => sum + item.totalTokens, 0) : null,
    costUSD: priced.length ? priced.reduce((sum, item) => sum + item.costUSD, 0) : null,
    costPartial: items.some((item) => item.costPartial || item.costUSD == null),
    ...(cache ? { cache } : {}),
  };
}

export function idleHour(row) {
  return row.totalTokens === 0 && row.costUSD === 0 && !row.costPartial;
}

export function sumHours(rows) {
  return sumUsage(rows.map(row => idleHour(row) ? { ...row, state: "no_usage" } : row));
}

export function withCumulative(rows) {
  const activity = rows.filter(row => row.active);
  const priced = activity.some(row => row.costUSD != null);
  let accumulated = null;
  let cumulativePartial = false;
  return rows.map(({ active, ...row }) => {
    if (active && row.costUSD != null) accumulated = (accumulated ?? 0) + row.costUSD;
    cumulativePartial ||= row.costPartial;
    // Idle periods must not turn a wholly unpriced estimate into a known zero.
    const knownEmpty = !active && (!activity.length || (priced && !cumulativePartial));
    const cumulativeCost = row.totalTokens == null ? null : accumulated ?? (knownEmpty ? 0 : null);
    return { ...row, cumulativePartial, cumulativeCost };
  });
}

export function hourlyUsage(scope, starts) {
  return withCumulative(starts.map((start, i) => {
    const reports = scope.map(source => source.hourly?.[i]).filter(hour => hour?.totalTokens != null);
    const values = sumHours(reports);
    const incomplete = reports.length < scope.length;
    if (incomplete && values.cache) values.cache.partial = true;
    return { start, ...values, incomplete, active: reports.some(hour => !idleHour(hour)),
      costPartial: incomplete || values.costPartial };
  }));
}

export function dailyUsage(scope, { from, to }) {
  const byDay = new Map();
  for (const source of scope) {
    for (const row of source.daily) {
      if (!byDay.has(row.date)) byDay.set(row.date, []);
      byDay.get(row.date).push(row);
    }
  }
  const hasSyncedDevice = scope.some((source) => source.state !== "waiting");
  const waiting = scope.some((source) => source.state === "waiting");
  const days = rangeDays(from, to);
  return withCumulative(Array.from({ length: days }, (_, index) => {
    const date = shiftDate(from, index);
    const reports = byDay.get(date);
    const values = reports ? sumUsage(reports) : {
      totalTokens: hasSyncedDevice ? 0 : null,
      costUSD: hasSyncedDevice ? 0 : null,
      costPartial: waiting,
    };
    if (waiting && values.cache) values.cache.partial = true;
    return { date, ...values, active: !!reports, costPartial: values.costPartial || waiting };
  }));
}

export const RANK_ROWS = 5;

export function splitRankRows(rows) {
  // Only reserve a row for Other when the complete list would overflow.
  if (rows.length <= RANK_ROWS) return { leaders: rows, tail: [] };
  return { leaders: rows.slice(0, RANK_ROWS - 1), tail: rows.slice(RANK_ROWS - 1) };
}

export function splitUsageRanks(rows, total) {
  if (!(total > 0) || rows.some(row => !Number.isFinite(row.totalTokens) || row.totalTokens < 0)) {
    return { leaders: rows, tail: [] };
  }
  return splitRankRows(rows);
}
