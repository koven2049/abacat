const dayMilliseconds = 86_400_000;

export function shiftDate(date, days) {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

export function rangeDays(from, to) {
  return 1 + (Date.parse(to) - Date.parse(from)) / dayMilliseconds;
}
