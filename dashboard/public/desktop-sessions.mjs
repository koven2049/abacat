import { deviceChoices, rangeDays, shiftDate } from "./usage-math.mjs";
import { adjacentPeriod } from "./usage-days.mjs";
import { createSessionView } from "./session-view.mjs";
import { icon } from "./session-format.mjs";

const minDate = "0001-01-01";
const presetDays = { today: 1, yesterday: 1, "7d": 7, "30d": 30, "90d": 90 };

const markup = `
  <header class="page-header usage-heading">
    <h1 id="sessions-title" tabindex="-1" data-en="Session analysis">会话分析</h1>
    <div id="session-date-stepper" class="date-stepper" role="group" aria-label="浏览日期" data-en-aria-label="Browse dates" hidden>
      <button id="session-date-previous" class="button arrow previous" type="button" aria-label="上一时段" data-en-aria-label="Previous period"><span aria-hidden="true"></span></button>
      <span id="session-period" aria-live="polite"></span>
      <button id="session-date-next" class="button arrow" type="button" aria-label="下一时段" data-en-aria-label="Next period"><span aria-hidden="true"></span></button>
    </div>
  </header>
  <div id="session-scope" class="usage-filters" hidden>
    <div id="session-evidence" hidden>
      <a class="button quiet" href="#tools" data-en="Back to suggestion">返回优化建议</a>
      <span id="session-evidence-project" class="muted"></span>
    </div>
    <div id="session-presets" class="date-presets" role="group" aria-label="时间范围" data-en-aria-label="Date range">
      <button class="button" type="button" data-session-preset="today" aria-pressed="false" data-en="Today">今天</button>
      <button class="button" type="button" data-session-preset="yesterday" aria-pressed="false" data-en="Yesterday">昨天</button>
      <button class="button" type="button" data-session-preset="7d" aria-pressed="false" data-en="Last 7 days">最近 7 天</button>
      <button class="button" type="button" data-session-preset="30d" aria-pressed="false" data-en="Last 30 days">最近 30 天</button>
      <button class="button" type="button" data-session-preset="90d" aria-pressed="false" data-en="Last 90 days">最近 90 天</button>
      <button id="session-date-custom" class="button" type="button" aria-expanded="false" aria-controls="session-custom-dates" data-en="Custom">自定义</button>
    </div>
    <div class="session-filters" role="group" aria-label="筛选会话" data-en-aria-label="Filter sessions">
      ${icon("filter")}
      <label class="session-filter">
        <span class="visually-hidden" data-en="Filter devices">筛选设备</span>
        <select id="session-device"></select>${icon("down")}
      </label>
      <div id="session-facets"></div>
    </div>
  </div>
  <form id="session-custom-dates" class="custom-dates" hidden>
    <label><span data-en="Start date">开始日期</span><input id="session-date-start" type="date" min="0001-01-01" required></label>
    <label><span data-en="End date">结束日期</span><input id="session-date-end" type="date" min="0001-01-01" required></label>
    <button class="button primary" type="submit" data-en="Apply">应用</button>
    <p id="session-date-error" class="field-error" role="alert" hidden></p>
  </form>
  <p id="session-scope-loading" class="muted" role="status" hidden data-en="Loading sessions…">正在加载会话…</p>
  <div id="session-scope-error" class="callout" hidden>
    <p role="alert" data-en="Couldn't load session analysis.">无法加载会话分析。</p>
    <button id="session-scope-retry" class="button" type="button" data-en="Retry">重试</button>
  </div>
  <div id="sessions-content"></div>
`;

export function sessionDatesForPreset(today, preset) {
  const to = preset === "yesterday" ? shiftDate(today, -1) : today;
  return { from: shiftDate(to, 1 - presetDays[preset]), to };
}

export function createDesktopSessions({ api, byId, dateFilter, language, mountMarkup, node, showMessage, t }) {
  mountMarkup("sessions", markup);
  const root = byId("sessions-content");
  const deviceSelect = byId("session-device");
  const previous = byId("session-date-previous");
  const next = byId("session-date-next");
  const dateForm = byId("session-custom-dates");
  const startDate = byId("session-date-start");
  const endDate = byId("session-date-end");
  const dateError = byId("session-date-error");
  const presets = byId("session-presets");
  const custom = byId("session-date-custom");
  let scope, filters, pending, component, preset, priorScope;

  function setForm(open) {
    dateForm.hidden = !open;
    custom.setAttribute("aria-expanded", String(open));
    showMessage(dateError, "");
    if (!open) return;
    startDate.value = filters.from;
    endDate.value = filters.to;
    startDate.focus();
  }

  function renderScope() {
    const { from, to, device, projectName, sessionKeys } = filters;
    const evidence = Boolean(sessionKeys);
    const period = byId("session-period");
    period.textContent = from === to ? from.replaceAll("-", "/")
      : `${from.replaceAll("-", "/")} – ${to.slice(from.slice(0, 4) === to.slice(0, 4) ? 5 : 0).replaceAll("-", "/")}`;
    const active = root.ownerDocument.activeElement;
    previous.hidden = next.hidden = presets.hidden = evidence;
    byId("session-evidence").hidden = !evidence;
    byId("session-evidence-project").textContent = projectName ?? "";
    previous.disabled = from <= minDate;
    next.disabled = to >= scope.today;
    if ((active === previous && previous.disabled) || (active === next && next.disabled)) custom.focus();
    for (const button of presets.querySelectorAll("[data-session-preset]")) {
      button.setAttribute("aria-pressed", String(button.dataset.sessionPreset === preset));
    }
    custom.toggleAttribute("data-selected", !preset);
    const devices = deviceChoices(scope.devices.filter((item) => !item.hidden), language());
    const all = node("option", "", t("全部设备", "All devices"));
    all.value = "";
    deviceSelect.replaceChildren(all, ...devices.map(({ id, name }) => {
      const option = node("option", "", name);
      option.value = id;
      return option;
    }));
    deviceSelect.value = device ?? "";
    deviceSelect.title = deviceSelect.selectedOptions[0]?.textContent ?? "";
    deviceSelect.disabled = devices.length < 2 && !device;
    startDate.max = endDate.max = scope.today;
    byId("session-scope").hidden = false;
    const stepper = byId("session-date-stepper");
    stepper.setAttribute("aria-label", evidence ? t("时间范围", "Date range") : t("浏览日期", "Browse dates"));
    stepper.hidden = false;
  }

  function load(options) {
    component ??= createSessionView(root, { locale: language, timezone: () => scope.timezone, mode: "desktop",
      fetcher: api, filterHost: byId("session-facets"), sessionKeys: filters.sessionKeys, onClearFilter: () => {
        delete filters.agent;
        delete filters.model;
        delete filters.label;
      },
    });
    renderScope();
    return component.load(filters, options);
  }

  function changeRange(dates, nextPreset) {
    preset = nextPreset;
    dateFilter.value = preset ? { preset } : dates;
    filters = { ...filters, ...dates };
    setForm(false);
    return load();
  }

  async function open(intent) {
    if (intent) {
      if (intent.filters.sessionKeys) priorScope = { scope, filters, preset };
      ({ scope, filters, preset } = intent);
      filters = { ...filters };
      return load({ resetFilters: true });
    }
    pending?.abort();
    const request = pending = new AbortController();
    byId("session-scope-error").hidden = true;
    byId("session-scope-loading").hidden = false;
    try {
      // Resolve relative dates against the dashboard day, even after midnight.
      const selection = dateFilter.value;
      const params = new URLSearchParams(selection);
      if (!selection.preset) params.set("scope", "1");
      if (filters?.device) params.set("device", filters.device);
      const initialList = await api(`/usage/sessions?${params}&cache=counts`, { signal: request.signal });
      if (request.signal.aborted) return;
      scope = initialList.scope;
      preset = selection.preset;
      filters = { ...filters, from: scope.from, to: scope.to };
      return load({ initialList });
    } catch (error) {
      if (!request.signal.aborted && error.status !== 401) byId("session-scope-error").hidden = false;
    } finally {
      if (pending === request) {
        pending = undefined;
        byId("session-scope-loading").hidden = true;
      }
    }
  }

  function step(direction) {
    const { from, to, preset } = adjacentPeriod({ ...filters, today: scope.today }, direction);
    return changeRange({ from, to }, preset);
  }

  presets.addEventListener("click", (event) => {
    const choice = event.target.closest("[data-session-preset]")?.dataset.sessionPreset;
    if (choice) changeRange(sessionDatesForPreset(scope.today, choice), choice);
  });
  custom.addEventListener("click", () => setForm(dateForm.hidden));
  previous.addEventListener("click", () => step(-1));
  next.addEventListener("click", () => step(1));
  deviceSelect.addEventListener("change", () => {
    filters.device = deviceSelect.value;
    load();
  });
  dateForm.addEventListener("input", () => showMessage(dateError, ""));
  dateForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const { value: from } = startDate;
    const { value: to } = endDate;
    if (from > to) return showMessage(dateError,
      t("结束日期须在开始日期当天或之后。", "The end date must be on or after the start date."));
    if (rangeDays(from, to) > 90) return showMessage(dateError,
      t("一次最多查看 90 天。", "Select up to 90 days at a time."));
    changeRange({ from, to });
    custom.focus();
  });
  byId("session-scope-retry").addEventListener("click", () => open());
  return {
    open,
    translate: () => { if (component) load(); },
    close: () => {
      pending?.abort();
      if (component) {
        const selection = component.selection();
        if (selection.agent !== (filters.agent || "") || selection.model !== (filters.model || "")) delete filters.label;
        Object.assign(filters, selection);
        component.destroy();
      }
      component = undefined;
      setForm(false);
      if (priorScope) ({ scope, filters, preset } = priorScope);
      priorScope = undefined;
      root.replaceChildren();
      byId("session-scope").hidden = true;
      byId("session-date-stepper").hidden = true;
    },
  };
}
