"use strict";

function resolveSince(value, now = new Date()) {
  if (value === "" || value === "all") return "";
  const absolute = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(value);
  if (absolute) {
    const [, year, month, day] = absolute;
    const iso = [year, month, day].join("-");
    if (value !== iso && value !== year + month + day) return null;
    const date = new Date(iso);
    return Number.isFinite(+date) && date.toISOString().startsWith(iso) ? year + month + day : null;
  }
  if (!/^\d{1,3}d?$/.test(value)) return null;
  const date = new Date(now);
  date.setDate(date.getDate() - Number(value.replace(/d$/, "")));
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, index) => String(part).padStart(index ? 2 : 4, "0")).join("");
}

module.exports = { resolveSince };
