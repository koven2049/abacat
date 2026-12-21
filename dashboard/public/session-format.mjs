export const escape = value => String(value ?? "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
export const local = locale => (zh, en) => locale === "zh-CN" ? zh : en;
export const positive = n => Number.isFinite(n) && n > 0;
export const validDate = n => Number.isFinite(n) && Math.abs(n) <= 8.64e15;
export const platformNames = new Map([["orca", "Orca"]]);

export const icon = direction => {
  const paths = {
    back: "m15 5-7 7 7 7", next: "m9 5 7 7-7 7", down: "m6 9 6 6 6-6",
    filter: "M3 4h18v2l-7 8v5l-4 2v-7L3 6z",
    sort: "M6 4v16m-4-4 4 4 4-4M11 5h11M11 10h8m-8 5h5",
  };
  return `<svg class="session-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[direction]}"/></svg>`;
};

export function formatters(locale, timezone) {
  const whole = new Intl.NumberFormat(locale);
  const compact = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
  const usd = { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol" };
  const currency = new Intl.NumberFormat(locale, { ...usd, maximumFractionDigits: 2 });
  const smallCurrency = new Intl.NumberFormat(locale, { ...usd, maximumSignificantDigits: 2 });
  const zone = { timeZone: timezone || undefined };
  const date = { month: "short", day: "numeric" };
  const clock = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const displayDate = options => {
    const formatter = new Intl.DateTimeFormat(locale, { ...zone, ...options });
    return n => validDate(n) ? formatter.format(n) : "";
  };
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const seconds = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const t = local(locale);
  return {
    whole: n => Number.isFinite(n) ? whole.format(n) : "—",
    decimal: n => Number.isFinite(n) ? seconds.format(n) : "—",
    compact: n => Number.isFinite(n) ? compact.format(n) : "—",
    money: n => !Number.isFinite(n) ? "—" : n !== 0 && Math.abs(n) < 0.01
      ? smallCurrency.format(n) : currency.format(n),
    date: displayDate({ ...date, ...clock }),
    day: displayDate({ ...date, year: "numeric", weekday: "short" }),
    clock: displayDate(clock),
    compare: new Intl.Collator(locale, { numeric: true, sensitivity: "base" }).compare,
    share: n => Number.isFinite(n) ? percent.format(n) : "—",
    duration(ms) {
      if (!Number.isFinite(ms)) return "—";
      if (ms < 1_000) return seconds.format(ms) + t(" 毫秒", " ms");
      const minutes = Math.floor(ms / 60_000);
      const remainder = seconds.format(ms % 60_000 / 1_000) + t(" 秒", " s");
      return minutes ? whole.format(minutes) + t(" 分 ", " min ") + remainder : remainder;
    },
  };
}

export function cacheMisses(cache) {
  return cache?.input + cache?.write;
}

export function cacheHitRate(cache) {
  const read = cache?.read;
  const base = read + cacheMisses(cache);
  return positive(base) && read >= 0 && read <= base ? read / base : null;
}

export function cacheDetails(cache, { f, t, id, open, showUnavailable }) {
  if (!cache && !showUnavailable) return "";
  const tokens = value => Number.isFinite(value) ? f.whole(value) + " Token" : "—";
  const exactRead = tokens(cache?.read);
  const compactRead = Number.isFinite(cache?.read) ? f.compact(cache.read) + " Token" : "—";
  return `<details class="cache-summary"${id ? ` id="${escape(id)}"` : ""}${open ? " open" : ""}>
    <summary>
      <span>${t("缓存读取", "Cache reads")}
        <strong${compactRead === exactRead ? "" : ` title="${escape(exactRead)}"`}>${compactRead}</strong></span>
      <span>${t("命中率", "Hit rate")} <strong>${f.share(cacheHitRate(cache))}</strong>${icon("down")}</span>
    </summary>
    <div class="cache-summary-body">${cache ? `<dl>
      <div><dt>${t("全部输入", "Total input")}</dt><dd>${tokens(cache.read + cacheMisses(cache))}</dd></div>
      <div><dt>${t("未命中输入", "Cache misses")}</dt><dd>${tokens(cacheMisses(cache))}</dd></div>
    </dl>`
      : `<p>${t("暂无缓存数据。", "No cache data available.")}</p>`}</div>
  </details>`;
}

export function renderCacheSummary(cache, options = {}) {
  const locale = options.locale ?? "zh-CN";
  return cacheDetails(cache, { ...options, f: formatters(locale), t: local(locale) });
}
