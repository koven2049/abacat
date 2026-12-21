const dayMilliseconds = 86_400_000;

export function shiftDate(date, days) {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

export function rangeDays(from, to) {
  return 1 + (Date.parse(to) - Date.parse(from)) / dayMilliseconds;
}

export function adjacentPeriod({ from, to, today }, direction) {
  const days = rangeDays(from, to);
  const min = "0001-01-01";
  const start = direction < 0 && rangeDays(min, from) <= days ? min : shiftDate(from, direction * days);
  const end = shiftDate(start, days - 1);
  const until = end > today ? today : end;
  const since = until === end ? start : shiftDate(until, 1 - days);
  const preset = until === today ? { 1: "today", 7: "7d", 30: "30d", 90: "90d" }[days]
    : days === 1 && until === shiftDate(today, -1) ? "yesterday" : undefined;
  return { from: since, to: until, ...(preset ? { preset } : {}) };
}
