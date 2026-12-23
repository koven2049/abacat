import { adjacentPeriod, rangeDays } from "./usage-days.mjs";

const reportPresets = [
  ["today", "今天", "Today"], ["yesterday", "昨天", "Yesterday"],
  ["7d", "最近 7 天", "Last 7 days"], ["30d", "最近 30 天", "Last 30 days"],
  ["90d", "最近 90 天", "Last 90 days"],
];

const presetKey = view => view === "compare" ? "compare" : view === "tasks" ? "task" : "tool";

export function reportHeading(view, title, action) {
  const key = presetKey(view);
  return `
    <header class="page-header usage-heading">
      <div>
        ${title}
        <p id="${view}-as-of" class="muted usage-as-of" hidden></p>
      </div>
      <div id="${view}-stepper" class="date-stepper" role="group" aria-label="浏览日期" data-en-aria-label="Browse dates" hidden>
        <button id="${view}-previous" type="button" class="button arrow previous"><span aria-hidden="true"></span></button>
        <span id="${view}-period" aria-live="polite"></span>
        <button id="${view}-next" type="button" class="button arrow"><span aria-hidden="true"></span></button>
      </div>
    </header>
    <div class="usage-filters report-filters">
      <div id="${view}-presets" class="date-presets" role="group" aria-label="时间范围" data-en-aria-label="Date range">
        ${reportPresets.map(([value, zh, en]) =>
          `<button class="button" type="button" data-${key}-preset="${value}" aria-pressed="false" data-en="${en}">${zh}</button>`
        ).join("")}
        <button id="${view}-date-custom" class="button" type="button" aria-expanded="false" aria-controls="${view}-custom-dates" disabled data-en="Custom">自定义</button>
      </div>
      <div class="report-actions">
        <label class="device-filter" hidden>
          <span class="visually-hidden" data-en="Filter devices">筛选设备</span>
          <select id="${view}-device"></select>
        </label>
        ${action}
      </div>
    </div>
    <form id="${view}-custom-dates" class="custom-dates" hidden>
      <label><span data-en="Start date">开始日期</span><input id="${view}-date-start" type="date" min="0001-01-01" required></label>
      <label><span data-en="End date">结束日期</span><input id="${view}-date-end" type="date" min="0001-01-01" required></label>
      <button class="button primary" type="submit" data-en="Apply">应用</button>
      <p id="${view}-date-error" class="field-error" role="alert" hidden></p>
    </form>`;
}

export function createReportDates(view, { byId, dateFilter, language, showMessage, t }, load) {
  const get = id => byId(view + "-" + id);
  const attribute = "data-" + presetKey(view) + "-preset";
  let range;

  function highlight() {
    const selection = dateFilter.value;
    for (const button of get("presets").querySelectorAll(`[${attribute}]`)) {
      button.setAttribute("aria-pressed", String(button.getAttribute(attribute) === selection.preset));
    }
    get("date-custom").toggleAttribute("data-selected", !selection.preset);
  }

  function setForm(open) {
    get("custom-dates").hidden = !open;
    get("date-custom").setAttribute("aria-expanded", String(open));
    showMessage(get("date-error"), "");
    if (!open) return;
    get("date-start").value = range.from;
    get("date-end").value = range.to;
    get("date-start").focus();
  }

  function change({ preset, from, to }) {
    dateFilter.value = preset ? { preset } : { from, to };
    setForm(false);
    load();
  }

  function mount() {
    highlight();
    get("presets").addEventListener("click", event => {
      const preset = event.target.closest("button")?.getAttribute(attribute);
      if (preset) change({ preset });
    });
    const form = get("custom-dates");
    get("date-custom").addEventListener("click", () => setForm(form.hidden));
    get("previous").addEventListener("click", () => change(adjacentPeriod(range, -1)));
    get("next").addEventListener("click", () => change(adjacentPeriod(range, 1)));
    form.addEventListener("input", () => showMessage(get("date-error"), ""));
    form.addEventListener("submit", event => {
      event.preventDefault();
      const from = get("date-start").value;
      const to = get("date-end").value;
      if (from > to) return showMessage(get("date-error"),
        t("结束日期须在开始日期当天或之后。", "The end date must be on or after the start date."));
      if (rangeDays(from, to) > 90) return showMessage(get("date-error"),
        t("一次最多查看 90 天。", "Select up to 90 days at a time."));
      change({ from, to });
      get("date-custom").focus();
    });
  }

  function render({ from, to, today, timezone, lastSync }) {
    range = { from, to, today };
    highlight();
    const stamp = get("as-of");
    stamp.hidden = !Number.isFinite(Date.parse(lastSync));
    if (!stamp.hidden) {
      const time = document.createElement("time");
      time.dateTime = time.title = lastSync;
      time.textContent = new Intl.DateTimeFormat(language(), {
        dateStyle: "medium", timeStyle: "short", timeZone: timezone,
      }).format(new Date(lastSync));
      stamp.replaceChildren(t("数据截至", "Data as of") + " ", time);
    }
    const single = from === to;
    const end = to.slice(from.slice(0, 4) === to.slice(0, 4) ? 5 : 0);
    get("period").textContent = (single ? from : `${from} – ${end}`).replaceAll("-", "/");
    const previous = get("previous"), next = get("next");
    previous.title = single ? t("前一天", "Previous day") : t("上一时段", "Previous period");
    next.title = single ? t("后一天", "Next day") : t("下一时段", "Next period");
    for (const button of [previous, next]) button.setAttribute("aria-label", button.title);
    const active = document.activeElement;
    previous.disabled = from <= "0001-01-01";
    next.disabled = to >= today;
    get("stepper").hidden = false;
    get("date-start").max = get("date-end").max = today;
    get("date-custom").disabled = false;
    if ((active === previous || active === next) && active.disabled) get("date-custom").focus();
  }

  function reset() {
    highlight();
    get("stepper").hidden = true;
    get("date-custom").disabled = true;
  }

  return { mount, render, reset, close: () => setForm(false), params: () => new URLSearchParams(dateFilter.value) };
}
