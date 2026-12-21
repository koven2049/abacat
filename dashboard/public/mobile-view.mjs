import { createTrendChart } from "./mobile-chart.mjs";
import { mobileUsage, widgetLeaders, delta, dailyTrend, hourlyTrend, todayTrend } from "./mobile-usage.mjs";
import { shiftDate } from "./usage-days.mjs";
import { deviceChoices, splitUsageRanks, sumUsage } from "./usage-math.mjs";
import { renderCacheSummary } from "./session-format.mjs";

const icons = {
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3.5"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  devices:
    '<rect x="2" y="4" width="15" height="12" rx="2"/><path d="M6 20h5m-3-4v4"/><rect x="14" y="9" width="8" height="12" rx="1.6" fill="var(--surface)"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  right: '<path d="m9 5 7 7-7 7"/>',
  refresh: '<path d="M20 10a8 8 0 1 0-1 6m1-12v6h-6"/>',
  overview:
    '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/>',
  detail: '<path d="M10 3.2a9 9 0 1 0 10.8 10.9H10z"/><path d="M14 2.4v7.7h7.6A9 9 0 0 0 14 2.4z"/>',
  sessions: '<path d="M20.5 13a4 4 0 0 1-4 4H10l-6 4v-4.8a4 4 0 0 1-1-2.7V7a4 4 0 0 1 4-4h9.5a4 4 0 0 1 4 4zM7.5 8h8m-8 4H12"/>',
  tools: '<path d="M21 6.5a6 6 0 0 1-7.6 7.6l-6.5 6.5a2.5 2.5 0 0 1-3.5-3.5l6.5-6.5A6 6 0 0 1 17.5 3l-4 4 3.5 3.5z"/>',
  monitor:
    '<rect x="2.5" y="3.8" width="19" height="13.2" rx="2.6"/><path d="M8 20.5h8M12 17v3.5"/><path d="m6 12 3-3 3 2.6L17 7"/>',
  shrink: '<path d="M9 4v5H4m11-5v5h5M9 20v-5H4m11 5v-5h5"/>',
  laptop:
    '<path d="M4 15V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9M3 16h18l1.1 2A1.3 1.3 0 0 1 21 20H3a1.3 1.3 0 0 1-1-2z"/>',
  offline:
    '<path d="m3 3 18 18M9 5a16 16 0 0 1 13 3M2 8l3-1.5m.4 5A10 10 0 0 1 9 10m5 .1a10 10 0 0 1 4.6 1.4M9 15a5 5 0 0 1 5-.7M12 19h.1"/>',
};

const badges = [
    '<svg viewBox="0 0 28 28" fill="none" stroke="#1167b8" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.3"><path d="M7 21a6 6 0 0 1-2-11 9 9 0 0 1 17.4 1.2 5.2 5.2 0 0 1-1 10.3H18"/><path d="m10 11 4 3.5-4 3.5m6 0h4"/></svg>',
    '<svg viewBox="0 0 28 28">' +
      Array.from(
        { length: 12 },
        (_, i) =>
          '<path transform="rotate(' +
          i * 30 +
          ' 14 14)" d="M12.6 14 12.4 2.5 15 1.3 15.3 14Z" fill="#d36d49"/>',
      ).join("") +
      "</svg>",
    '<svg viewBox="0 0 28 28"><path d="M5 4h4.7v9.2l8-8.4h5.7l-9.3 9.8L24 24h-6l-8.3-8.3V24H5z" fill="#182b47"/><circle cx="22.3" cy="5.2" r="3.1" fill="#498ae4"/></svg>',
];

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(child => child != null));
  return node;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("glyph");
  svg.innerHTML = icons[name];
  return svg;
}

function control(action, value, cls, ...children) {
  const button = el("button", cls, ...children);
  button.type = "button";
  button.dataset.action = action;
  if (value != null) button.dataset.value = value;
  return button;
}

function named(button, label) {
  button.setAttribute("aria-label", label);
  return button;
}

function pressed(button, active) {
  button.setAttribute("aria-pressed", active);
  return button;
}

function toggle(key, options, active, cls = "segmented") {
  return el("div", cls, ...Object.entries(options).map(([value, label]) =>
    pressed(control(key, value, "", label), String(active) === value)));
}

function compact(n, digits) {
  if (n == null) return "—";
  let i = Math.min(digits == null ? 4 : 5, Math.floor(Math.log10(Math.max(1, Math.abs(n))) / 3));
  if (!i) return String(n);
  const places = digits ?? (Math.abs(n / 1000 ** i) >= 100 ? 1 : 2);
  if (digits != null && i < 5 && Math.abs(Number((n / 1000 ** i).toFixed(places))) >= 1000) i++;
  return (n / 1000 ** i).toFixed(places) + " KMBTP"[i];
}

function dollars({ costUSD: n, costPartial }) {
  if (n == null) return "—";
  const value = Math.abs(n) >= 100000 ? compact(n)
    : Math.abs(n) > 0 && Math.abs(n) < 0.005 ? Number(n.toPrecision(2)).toString() : n.toFixed(2);
  return "$" + value + (costPartial ? "*" : "");
}

function amount(item, metric) {
  return metric === "costUSD" ? dollars(item) : compact(item.totalTokens);
}

function brand() {
  return el("h1", "brand", document.getElementById("brand-name").textContent);
}

function badge(row) {
  const index = ["codex", "claude", "kimi"].indexOf(row.id);
  const frame = el("span", "agent-badge");
  frame.setAttribute("aria-hidden", "true");
  if (index < 0) frame.textContent = Array.from(row.name)[0]?.toUpperCase() ?? "·";
  else {
    frame.classList.add("logo-" + index);
    frame.innerHTML = badges[index];
  }
  return frame;
}

const palette = ["#0b7659", "#55ac91", "#96d0b5", "#d6a376", "#6492bc", "#9788bf", "#b6707a"];
const color = i => palette[i % palette.length];
const fraction = (value, total) => total > 0 && value != null ? value / total : null;
const percent = share => share == null ? "—" : (share * 100).toFixed(1) + "%";

export function createMobileView({ screen, sheet, state: s, t, api, language, clearSessionFilter, openSessions, preview }) {
  const localId = id => preview ? "mobile-preview-" + id : id;
  const overviewCache = ".summary > .cache-summary";
  const appearance = preview ? null : document.querySelector(".appearance-panel");
  const logout = preview ? null : document.getElementById("logout");
  function restoreMenu() {
    if (!appearance || !sheet.contains(appearance)) return;
    document.getElementById("appearance").append(appearance);
    document.querySelector(".topbar-actions").append(logout);
  }
  sheet.addEventListener("close", () => {
    if (sheet.open) return;
    if (document.activeElement === document.body && opener) {
      const trigger = Array.from(screen.querySelectorAll("[data-action]")).find(button =>
        button.dataset.action === opener.action && button.dataset.value === opener.value && button.getClientRects().length);
      trigger?.focus({ preventScroll: true });
    }
    restoreMenu();
    sheet.replaceChildren();
  });
  const all = () => t("全部设备", "All devices");
  const monthDay = date => date.slice(5).replace("-", "/");
  const periodNames = () => ({
    today: s.outdated ? monthDay(s.report.today) : t("今天", "Today"),
    "24h": t(s.outdated ? "24 小时" : "近 24 小时", "24 hours"),
    "7d": t(s.outdated ? "7 天" : "近 7 天", "7 days"),
    "30d": t(s.outdated ? "30 天" : "近 30 天", "30 days"),
  });
  const range = (period = s.period) => ({ today: 1, "24h": "24h", "7d": 7, "30d": 30, "90d": 90 })[period];
  const periodName = () => periodNames()[s.period];
  const groups = () => ({
    model: t("模型", "Models"), agent: t("Agent", "Agents"), device: t("设备", "Devices"),
  });
  function detailToggle() {
    const sections = { tokens: t("Token 用量", "Token usage"), cache: t("缓存", "Cache") };
    const controls = toggle("detail-section", sections, s.section, "segmented detail-toggle");
    controls.setAttribute("role", "group");
    return named(controls, t("明细内容", "Details sections"));
  }
  function groupToggle() {
    const group = toggle("group", groups(), s.group, "segmented group-toggle");
    group.setAttribute("role", "group");
    return named(group, t("明细分组", "Breakdown by"));
  }
  const adjust = (label, action = "periods") => named(control(action, null, "adjust", label, icon("down")),
    label + (action === "periods" ? t("，切换时间范围", ", change period") : t("，切换排行", ", change ranking")));
  const metricName = () => s.ambient ? "displayMetric" : "metric";
  const timezone = () => s.report.timezone;
  const format = (time, options) => new Intl.DateTimeFormat(language(), { timeZone: timezone(), ...options })
    .format(time);
  const clock = time => format(time, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const shortDate = time => format(time, { month: "short", day: "numeric" });
  let data, opener, sessions, cacheView, tools, loadedReport, overviewCacheOpen;

  function stopAnalysis() {
    sessions?.destroy();
    cacheView?.destroy();
    tools?.destroy();
    sessions = cacheView = tools = loadedReport = null;
  }

  function cacheSummary(open) {
    const { cache, totalTokens } = data.total;
    if (!cache && !(totalTokens > 0)) return null;
    const template = el("template");
    template.innerHTML = renderCacheSummary(cache, { locale: language(), open, id: localId("mobile-cache-summary"),
      showUnavailable: totalTokens > 0 });
    return template.content.firstElementChild;
  }

  function overviewLinks() {
    return el("div", "overview-links",
      control("detail-section", "cache", "open-sessions", t("缓存分析", "Cache analysis"), icon("right")),
      sessionsLink());
  }

  function sessionsLink(value, label) {
    const link = control("sessions", value, "open-sessions", t("查看会话", "View sessions"), icon("right"));
    return label ? named(link, t("查看会话 · ", "View sessions · ") + label) : link;
  }

  function analysisScope() {
    const days = range(sessions ? s.sessionPeriod ?? s.period : s.period);
    const rolling = days === "24h";
    const to = s.report.today;
    return { to, from: shiftDate(to, rolling ? -1 : 1 - days), device: data.device, rolling };
  }

  function sessionFilters(scope) {
    const { model, agent, device = scope.device } = s.sessionFilter ?? {};
    const label = agent && !model ? data.groups.agent.find(row => row.id === agent)?.name ?? agent : undefined;
    const deviceName = device ? data.devices.find(row => row.id === device)?.name ?? device : all();
    return { ...scope, model, agent, device, deviceName, label };
  }

  // Keep the overview independent of the interactive detail views. Ignore
  // late module loads when the user changes sections or leaves the preview.
  function lazyAnalysis(root, create) {
    let view, generation = 0;
    return {
      async load(filters, options) {
        const current = ++generation;
        if (!view) {
          root.replaceChildren(el("p", "session-status", t("正在加载…", "Loading…")));
          try {
            const factory = await create();
            if (current !== generation) return;
            view = factory(root);
          } catch {
            if (current === generation) root.replaceChildren(el("p", "session-status",
              t("加载失败，请重试。", "Couldn’t load this section. Try again.")));
            return;
          }
        }
        return view.load(filters, options);
      },
      destroy() {
        generation++;
        view?.destroy();
      },
    };
  }

  function analysisMount() {
    const root = el("div");
    if (s.page === "tools") {
      tools = lazyAnalysis(root, async () => {
        const { createMobileTools } = await import("./mobile-tools.mjs");
        return target => createMobileTools(target, { api, language, t, el, icon, state: s.tools });
      });
    } else if (s.page === "sessions") {
      sessions = lazyAnalysis(root, async () => {
        const { createSessionView } = await import("./session-view.mjs");
        return target => createSessionView(target, {
          mode: "mobile", locale: language, timezone, fetcher: api,
          onClearFilter: clearSessionFilter,
          onDetailChange: opened => screen.classList.toggle("is-session-detail", opened),
        });
      });
    } else {
      cacheView = lazyAnalysis(root, async () => {
        const { createCacheView } = await import("./cache-view.mjs");
        return target => createCacheView(target, { locale: language, mode: "mobile", fetcher: api, onSessions: openSessions });
      });
    }
    return el("section", "details details-" + (cacheView ? "cache" : s.page), root);
  }

  function loadAnalysis() {
    if (!sessions && !cacheView && !tools) return;
    const refresh = loadedReport != null && loadedReport !== s.report;
    if (tools) tools.load(s.tools.preset, { refresh });
    else if (sessions) sessions.load(sessionFilters(analysisScope()), { refresh });
    else cacheView.load(analysisScope(), { refresh });
    loadedReport = s.report;
  }

  function snapshotDate() {
    const { today } = s.report;
    if (range() > 1) return monthDay(shiftDate(today, 1 - range())) + " – " + monthDay(today);
    // A calendar date has no UTC offset. Interpret and format it in the same zone.
    return format(Date.parse(today), { timeZone: "UTC", month: "short", day: "numeric", weekday: "short" });
  }

  function devicePicker() {
    const name = data.devices.find(source => source.id === data.device)?.name ?? all();
    return named(control("devices", null, "device-picker", s.ambient ? null : icon("devices"),
      el("span", "", name), icon("down")), name + t("，切换设备", ", switch device"));
  }

  function sync() {
    const last = Math.max(...data.scope.map(source => Date.parse(source.lastSync) || 0));
    const time = last ? clock(last) : "—";
    const stale = data.scope.some(source => source.stale);
    const text = !last ? t("待同步", "Waiting") : stale ? t("延迟", "Delayed") + " · " + time
      : time + t(" 更新", " synced");
    const warning = s.error || s.offline ? t("数据刷新失败", "Refresh failed") : "";
    const row = el("span", "sync-time", s.offline ? icon("offline") : el("i"), text, icon("refresh"));
    const button = named(control("refresh", null, "sync", row, warning ? el("small", "sync-failed", warning) : null),
      [t("刷新用量", "Refresh usage"), text, warning].filter(Boolean).join(" · "));
    button.title = (last ? shortDate(last) + " " + time + " · " : "") + timezone();
    button.classList.toggle("warn", stale || !last);
    return button;
  }

  function change(key) {
    if (!data.comparable) return null;
    const diff = delta(data.total, data.prior, key);
    const caption = s.period === "today" && s.outdated ? t("较 ", "vs ") + monthDay(shiftDate(s.report.today, -1))
      : s.period === "today" ? t("较昨日", "vs yesterday")
      : s.period === "7d" ? t("较前 7 天", "vs prior 7d") : t("较前 30 天", "vs prior 30d");
    if (diff == null) return null;
    const value = (diff > 0 ? "↗ " : diff < 0 ? "↘ " : "") + Math.abs(diff).toFixed(1) + "%";
    return el("span", "change", el("b", "", value), caption);
  }

  function totals() {
    return el("section", "numbers", ...["totalTokens", "costUSD"].map(key => {
      const cost = key === "costUSD";
      const label = cost ? t("费用估算 · USD", "Est. cost · USD")
        : !s.ambient ? t("Token 用量", "Tokens")
        : s.period === "today" && !s.outdated ? t("今日 Token", "Today’s tokens")
        : t(periodName() + " Token", "Tokens · " + periodName());
      const text = amount(data.total, key);
      const value = el("span", "figure");
      if (cost && text.startsWith("$")) value.append(el("span", "unit", "$"), text.slice(1));
      else if (!cost && /[KMBT]$/.test(text)) value.append(text.slice(0, -1), el("span", "unit", text.at(-1)));
      else value.textContent = text;
      value.classList.toggle("long-number", text.length > 7);
      value.id = localId(cost ? "total-cost" : "total-tokens");
      value.title = data.total[key]?.toLocaleString(language(), { maximumFractionDigits: 8 }) ?? "—";
      const heading = el("span", "number-heading", el("i"), label, s.ambient ? change(key) : null);
      return pressed(control(metricName(), key, cost ? "cost" : "tokens", heading, value,
        s.ambient ? null : change(key)), s[metricName()] === key);
    }));
  }

  function plot() {
    const metric = s[metricName()];
    const today = s.period === "today";
    const hourly = s.period === "24h" || today;
    const series = today ? todayTrend(data.scope, timezone(), language(), s.report.today)
      : hourly ? hourlyTrend(data.scope, timezone(), language())
      : dailyTrend(data.scope, s.report.today, language(), range());
    if (s.outdated && !hourly) series.at(-1).label = monthDay(s.report.today);
    const box = el("div", "chart-slot");
    if (series.some(item => item[metric] != null)) {
      box.append(createTrendChart({ series, metric, ambient: s.ambient, locale: language() }));
    } else {
      const text = hourly && !series.some(item => item.totalTokens != null)
        ? t("所选设备暂无完整的小时数据。", "Hourly data unavailable for this selection.")
        : metric === "costUSD" ? t("暂无美元估算。", "No USD estimate available.")
        : t("等待设备同步。", "Waiting for a device to sync.");
      box.append(el("div", "chart-empty", text,
        hourly ? control("period", "7d", "text-link", t("查看近 7 天", "Show 7 days")) : null));
    }
    if (s.ambient) return box;
    const title = s.outdated && today ? periodName()
      : s.outdated && hourly ? monthDay(s.report.today) + " · " + periodName()
      : s.outdated ? snapshotDate()
      : today ? t("今日趋势", "Today’s trend") : hourly ? t("近 24 小时趋势", "24-hour trend")
      : t(`近 ${range()} 天趋势`, `${range()}-day trend`);
    return el("section", metric === "costUSD" ? "plot is-cost" : "plot",
      el("div", "split", el("h2", "", adjust(title)),
        toggle("metric", { totalTokens: t("Token", "Tokens"), costUSD: t("费用", "Cost") }, metric)),
      box);
  }

  function notes(partialModelCost = false) {
    const lines = [];
    if (s.wakeFailed && s.ambient) lines.push(control("retry-wake", null, "text-link",
      t("屏幕可能会熄灭，点按重试", "Screen may sleep. Tap to retry.")));
    if (!data.devices.length) lines.push(t("没有可见设备。请在完整版看板中显示设备。", "No visible devices. Show a device in the full dashboard."));
    else if (data.scope.some(source => source.state === "waiting")) lines.push(
      data.scope.every(source => source.state === "waiting")
        ? t("等待首次同步。请在设备上运行 abacat ledger sync。", "Waiting for first sync. Run abacat ledger sync on the device.")
        : t("部分设备尚未同步。", "Some devices haven’t synced."));
    const partialTotalCost = data.total.costPartial && data.total.totalTokens != null;
    if (partialTotalCost && data.total.costUSD == null) lines.push(t("暂无美元估算。", "No USD estimate available."));
    if (partialModelCost || (partialTotalCost && data.total.costUSD != null)) {
      lines.push(t("* 仅含已知费用", "* Known costs only"));
    }
    if (data.hourlyIncomplete && data.total.totalTokens != null) {
      lines.push(t("部分小时缺报，仅统计已同步的用量。", "Some hours are missing. Totals include reported usage only."));
    }
    if (data.breakdownUnavailable && !s.ambient && (s.page === "overview" || (s.section === "tokens" && s.group !== "device"))) {
      lines.push(t("部分设备缺少小时明细。", "Some devices lack hourly breakdowns."));
    }
    if (!lines.length) return null;
    const note = el("div", "mobile-notes", ...lines.map(line => el("span", "", line)));
    note.setAttribute("role", "status");
    return note;
  }

  function ranks() {
    const agents = s.rank === "agent";
    const title = agents ? t("Agent 用量", "Usage by agent") : t("模型用量", "Usage by model");
    const section = el("section", "ranking", el("div", "split",
      el("h2", "", adjust(title, "ranking")), control("ranks", null, "see-all", t("查看明细", "Details"), icon("right"))));
    const rows = agents ? data.groups.agent : data.groups.model.filter(row => row.totalTokens !== 0);
    if (!agents && data.incompleteModels) section.append(modelNotice());
    if (!rows.length && data.total.totalTokens === 0) section.append(empty());
    for (const [i, row] of rows.slice(0, 5).entries()) {
      const meter = el("meter");
      meter.min = 0;
      meter.max = Math.max(1, data.total.totalTokens, Math.abs(row.totalTokens));
      meter.value = Math.abs(row.totalTokens);
      meter.setAttribute("aria-hidden", "true");
      meter.style.setProperty("--bar", color(i));
      const name = el("strong", "", row.name);
      name.title = row.name;
      const number = el("span", "rank-amount", compact(row.totalTokens),
        agents ? el("small", "", dollars(row)) : null);
      section.append(named(control(s.rank, row.id, "rank-row", agents ? badge(row) : null,
        el("span", "rank-main", el("span", "split", name, number), meter)),
      row.name + t(" 明细", " details") + " · " + compact(row.totalTokens) + " Token"));
    }
    return section;
  }

  function modelNotice() {
    return el("p", "model-notice", t("部分 Token 缺少模型明细。", "Some tokens lack model details."));
  }

  function empty() {
    return el("p", "empty-message", t("所选时段暂无用量。", "No usage in this period."));
  }

  function markSelection(trigger, selected) {
    pressed(trigger, selected);
    if (s.group === "agent") {
      trigger.setAttribute("aria-expanded", selected);
      if (selected) trigger.setAttribute("aria-controls", localId("agent-model-details"));
    }
    return trigger;
  }

  function donut(rows, selected, expanded) {
    const total = data.total.totalTokens;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 220 220");
    svg.setAttribute("role", "group");
    named(svg, t("Token 占比", "Token share"));
    let offset = 0;
    function segment(share, index, row) {
      const arc = document.createElementNS(svg.namespaceURI, "circle");
      const gap = share === 1 ? 0 : Math.min(share * 25, 0.85);
      const attrs = { cx: 110, cy: 110, r: 90, pathLength: 100, fill: "none",
        stroke: row?.other ? "var(--muted)" : row ? color(index) : "var(--soft)",
        "stroke-width": row && row === selected ? 24 : 19,
        "stroke-dasharray": (share * 100 - gap) + " 100",
        "stroke-dashoffset": -offset - gap / 2, opacity: row && selected && row !== selected ? 0.38 : 1 };
      for (const [name, value] of Object.entries(attrs)) arc.setAttribute(name, value);
      if (row) {
        arc.dataset.action = row.other ? "tail" : "select";
        if (!row.other) arc.dataset.value = row.id;
        arc.setAttribute("tabindex", "0");
        arc.setAttribute("role", "button");
        if (row.other) arc.setAttribute("aria-expanded", expanded);
        else markSelection(arc, selected === row);
        named(arc, row.name + " · " + percent(share));
        offset += share * 100;
      }
      svg.append(arc);
    }
    segment(1);
    if (total > 0 && rows.every(row => row.totalTokens == null || row.totalTokens >= 0)) {
      rows.forEach((row, i) => {
        if (row.totalTokens > 0) segment(Math.min(1, row.totalTokens / total), i, row);
      });
    }
    const item = selected ?? data.total;
    const showCost = item.costUSD != null && !(s.group === "model" && selected);
    return el("div", "donut", svg, el("div", "donut-label",
      el("span", "", selected?.name ?? t("Token 总量", "Total tokens")),
      el("b", "", compact(item.totalTokens)), showCost ? el("small", "", dollars(item)) : null));
  }

  function agentModels(agent, tokens) {
    const title = el("h2", "", agent.name + t(" · 模型用量", " · Model usage"));
    title.id = localId("agent-model-heading");
    const section = el("section", "agent-models", el("div", "split", title, sessionsLink(agent.id, agent.name)),
      agent.incomplete ? modelNotice() : null);
    section.id = localId("agent-model-details");
    section.setAttribute("aria-labelledby", title.id);
    if (!agent.models.length) {
      if (!agent.incomplete) section.append(empty());
      return section;
    }
    const usd = t("估算 USD", "Est. USD");
    const header = el("tr", "", el("th", "", t("模型", "Model")),
      el("th", "", t("Token", "Tokens"), el("span", "agent-model-cost-stacked", usd)),
      el("th", "agent-model-cost", usd));
    for (const cell of header.children) cell.scope = "col";
    const body = el("tbody", "", ...agent.models.map(model => {
      const name = el("th", "", model.name);
      name.scope = "row";
      const cost = dollars(model);
      return el("tr", "", name, el("td", "", el("span", "model-token", tokens.format(model.totalTokens)),
        el("span", "agent-model-cost-stacked", cost)), el("td", "agent-model-cost", cost));
    }));
    section.append(el("table", "agent-model-table", el("thead", "", header), body));
    return section;
  }

  function details() {
    const rows = data.groups[s.group];
    const selected = rows.find(row => row.id === s.selected);
    const { leaders, tail } = splitUsageRanks(rows, data.total.totalTokens);
    const other = tail.length ? { other: true, name: t(`其他 · ${tail.length} 项`,
      `Other · ${tail.length} items`), ...sumUsage(tail) } : null;
    const expanded = s.tailExpanded || (selected != null && tail.includes(selected));
    const chartRows = other ? [...leaders, other] : leaders;
    const visible = expanded ? rows : chartRows;
    const models = s.group === "model";
    const agent = s.group === "agent" ? selected : null;
    const tokens = new Intl.NumberFormat(language());
    const usd = t("估算 USD", "Est. USD");
    const heading = () => el("div", "detail-head",
      el("span", "", groups()[s.group] + t(" / 占比", " / Share")),
      el("span", "", t("Token", "Tokens") + (models ? " / " + usd : "")), models ? null : el("span", "", usd));
    const buttons = visible.map((row, i) => {
      const line = el("i");
      line.style.backgroundColor = i < leaders.length ? color(i) : "var(--muted)";
      const share = percent(fraction(row.totalTokens, data.total.totalTokens));
      const label = el("span", "detail-name", line, el("span", "",
        el("b", "", row.name), el("small", "detail-share", share,
          row.other ? icon("down") : s.group === "agent" ? null : icon("right"))));
      const volume = models ? el("span", "detail-amount", el("span", "model-token", tokens.format(row.totalTokens)),
        el("small", "model-estimate", dollars(row))) : el("span", "", compact(row.totalTokens));
      const action = row.other ? "tail" : s.group === "agent" ? "select" : "sessions";
      const button = control(action, row.id, "detail-row",
        label, volume, models ? null : el("span", "", dollars(row)));
      if (row.other) {
        button.setAttribute("aria-expanded", "false");
        button.setAttribute("aria-controls", localId("token-rank-list"));
        return button;
      }
      return s.group === "agent" ? markSelection(button, row === selected) : named(
        pressed(button, row === selected), t("查看会话 · ", "View sessions · ") + row.name +
          " · " + share + " · " + tokens.format(row.totalTokens) + " Token · " + dollars(row));
    });
    const noUsage = rows.length === 0 && data.total.totalTokens === 0 ? empty() : null;
    const list = el("div", "breakdown");
    list.id = localId("token-rank-list");
    const tailButton = expanded && other ? control("tail", null, "open-sessions",
      t("收起次要项", "Collapse smaller entries"), icon("down")) : null;
    if (tailButton) {
      tailButton.setAttribute("aria-expanded", "true");
      tailButton.setAttribute("aria-controls", list.id);
    }
    if (models) {
      const middle = Math.ceil(buttons.length / 2);
      const first = el("div", "model-column", heading(), ...buttons.slice(0, middle));
      const second = buttons.length < 2 ? null : el("div", "model-column", heading(), ...buttons.slice(middle));
      if (data.incompleteModels) list.append(modelNotice());
      list.append(el("div", "model-columns", first, second));
    } else {
      list.append(heading(), ...buttons);
    }
    if (tailButton || noUsage) list.append(...[tailButton, noUsage].filter(Boolean));
    const partialCost = [...visible, ...(agent?.models ?? [])].some(row => row.costUSD != null && row.costPartial);
    return [notes(partialCost), el("section", "details details-" + s.group,
      groupToggle(), donut(chartRows, selected, expanded), list, agent ? agentModels(agent, tokens) : null)];
  }

  function dateTabs() {
    if (s.page === "tools") return toggle("tool-period", {
      "7d": t("近 7 天", "7 days"), "30d": t("近 30 天", "30 days"), "90d": t("近 90 天", "90 days"),
    }, s.tools.preset, "date-tabs");
    const periods = periodNames();
    if (s.page === "sessions") return toggle("period", {
      today: periods.today, "24h": "24h", "7d": t("7 天", "7d"), "30d": t("30 天", "30d"), "90d": t("90 天", "90d"),
    }, s.sessionPeriod ?? s.period, "date-tabs");
    return toggle("period", { ...periods, "24h": t("24 小时", "24h") }, s.period, "date-tabs");
  }

  function header() {
    const titles = { details: t("用量明细", "Breakdown"), sessions: t("会话分析", "Session analysis"),
      tools: t("工具与技能", "Tools & skills") };
    const title = s.page === "overview" ? brand() : el("h1", "detail-title", titles[s.page]);
    return el("header", "mobile-header",
      el("div", "split", title, el("div", "mobile-tools", data && !sessions && !tools ? devicePicker() : null,
        preview ? null : named(control("menu", null, "icon-button", icon("more")), t("更多", "More")))),
      data ? el("div", "date-row split", dateTabs(), tools ? control("tool-refresh", null, "adjust",
        t("刷新", "Refresh"), icon("refresh")) : sync()) : null);
  }

  function navigation() {
    const nav = named(el("nav", "mobile-nav"), t("主要功能", "Main navigation"));
    for (const [key, symbol, label] of [["overview", "overview", t("概览", "Overview")],
      ["details", "detail", t("明细", "Details")], ["sessions", "sessions", t("会话", "Sessions")],
      ["tools", "tools", t("工具", "Tools")], ["ambient", "monitor", t("看板", "Display")]]) {
      if (key === "tools" && !s.tools) continue;
      const button = control(key === "sessions" ? "session-list" : key, null, "", icon(symbol), label);
      if (s.page === key) button.setAttribute("aria-current", "page");
      nav.append(button);
    }
    return nav;
  }

  function display() {
    const duration = periodName();
    const date = snapshotDate();
    const head = el("header", "display-head", brand(), devicePicker(), adjust(duration),
      el("span", "calendar", date), el("time", "display-time"),
      named(control("exit", null, "icon-button", icon("shrink")), t("退出看板", "Exit display")));
    const devices = el("div", "display-devices");
    for (const row of deviceChoices(data.devices, language())) {
      const active = row.id === data.device;
      devices.append(pressed(control("device", active ? "" : row.id, "", icon("laptop"),
        el("span", "", row.name), el("b", "", amount(row, s.displayMetric))), active));
    }
    return el("div", "display", head, totals(), el("div", "display-graph",
      el("div", "split", adjust(duration + (s.displayMetric === "costUSD" ? t(" · 费用", " · Cost") : t(" · Token", " · Tokens"))),
        el("span", "calendar", date)), plot()),
      notes(), el("footer", "display-foot", sync(), devices));
  }

  function tick() {
    screen.querySelector(".display-time").textContent = clock(new Date());
  }

  function dayChanged(report = s.report, time = new Date()) {
    const today = new Intl.DateTimeFormat("sv-SE", {
      timeZone: report.timezone, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(time);
    return today !== report.today;
  }

  const reopen = () => control("reopen", null, "button", t("重新打开看板", "Reopen dashboard"));

  function render(resetScroll) {
    const active = document.activeElement;
    const previousScroller = screen.querySelector(".mobile-scroll");
    const scroll = resetScroll ? 0 : previousScroller?.scrollTop ?? 0;
    const activeCache = active?.closest(overviewCache);
    overviewCacheOpen = screen.querySelector(overviewCache)?.open ?? overviewCacheOpen;
    const showDetails = !s.ambient && s.page === "details";
    const showSessions = !s.ambient && s.page === "sessions";
    const showTools = !s.ambient && s.page === "tools";
    const showCache = showDetails && s.section === "cache";
    screen.classList.toggle("is-ambient", s.ambient);
    if (!s.report || (sessions && !showSessions) || (cacheView && !showCache) || (tools && !showTools)) stopAnalysis();
    if (!s.report) {
      const message = s.error || (s.offline ? t("无法连接看板", "Can’t connect to the dashboard")
        : t("正在加载用量…", "Loading usage…"));
      screen.replaceChildren(header(), el("div", "loading", message,
        s.error || s.offline ? reopen() : null));
      return;
    }
    data = mobileUsage(s.report, range(), s.device);
    s.device = data.device;
    if (s.ambient) {
      screen.replaceChildren(display());
      tick();
    } else if (sessions || cacheView || tools) {
      screen.querySelector(".mobile-header").replaceWith(header());
      screen.querySelector(".mobile-nav").replaceWith(navigation());
      if (cacheView) previousScroller.querySelector(".detail-toggle").replaceWith(detailToggle());
      if (resetScroll) previousScroller.scrollTop = 0;
      loadAnalysis();
    } else {
      const content = showSessions || showTools ? [analysisMount()]
        : showDetails ? [detailToggle(), ...(showCache ? [analysisMount()] : details())]
        : [notes(), el("div", "overview",
          el("div", "summary", totals(), cacheSummary(overviewCacheOpen), plot(), overviewLinks()), ranks())];
      const scroller = el("div", "mobile-scroll", ...content);
      screen.replaceChildren(header(), scroller, navigation());
      scroller.scrollTop = scroll;
      loadAnalysis();
    }
    screen.dataset.ready = "mobile";
    const heading = screen.querySelector("h1");
    heading.tabIndex = -1;
    if (!sheet.open && active && !active.isConnected) {
      const next = Array.from(screen.querySelectorAll("[data-action]")).find(item =>
        item.localName === active.localName && item.dataset.action === active.dataset.action &&
        item.dataset.value === active.dataset.value && item.getClientRects().length);
      const fallback = activeCache ? screen.querySelector(overviewCache + " > summary")
        : showDetails ? screen.querySelector(`.detail-toggle [data-value="${s.section}"]`) : heading;
      (next ?? fallback ?? heading).focus({ preventScroll: true });
    }
  }

  function widgetPreview() {
    if (!s.report || dayChanged()) return null;
    const { total, devices, scope } = mobileUsage(s.report, 1);
    const { topAgent, topModel } = widgetLeaders(devices.flatMap(device =>
      device.daily.flatMap(day => day.tools ?? [])));
    const latest = Math.max(0, ...scope.map(source => Date.parse(source.lastSync) || 0));
    const delayed = scope.some(source => source.stale || source.state === "waiting");
    const count = compact(total.totalTokens, 2);
    const status = s.offline || s.error ? t("离线", "Stale")
      : !latest ? t("待同步", "Waiting") : delayed ? t("延迟", "Lag") : "";
    const showTime = latest && (!status || (count.length < 8 && !dayChanged(s.report, latest)));
    const leader = (row, label) => el("div", "split widget-leader",
      el("span", "", row?.name ?? label), el("b", "", compact(row?.totalTokens, 1)));
    return el("div", "widget-sample",
      el("div", "split", el("strong", "", t("今日 ", "Today ") + count),
        el("small", "", [status, showTime && clock(latest)].filter(Boolean).join(" "))),
      leader(topAgent, "Agent"), leader(topModel, t("模型", "Model")));
  }

  function openSheet(key, value) {
    if (!sheet.open) opener = { action: key, value };
    restoreMenu();
    const content = el("div", "sheet-body");
    const titles = { devices: t("选择设备", "Choose device"), periods: t("时间范围", "Time range"),
      ranking: t("首页排行", "Rank by"),
      widget: t("锁屏小组件", "Lock Screen widget"), menu: t("更多", "More") };
    let title = titles[key];
    if (key === "periods" || key === "ranking") {
      content.append(key === "periods" ? toggle("period", periodNames(), s.period)
        : toggle("rank", { agent: "Agent", model: t("模型", "Model") }, s.rank));
    } else if (key === "devices") {
      const items = [{ id: "", name: all(), ...(!sessions && mobileUsage(s.report, range()).total) },
        ...deviceChoices(data.devices, language())];
      const current = sessions ? s.sessionFilter?.device ?? data.device : data.device;
      for (const row of items) {
        const active = row.id === current;
        const values = sessions ? null : el("small", "", compact(row.totalTokens) + t(" Token", " tokens") + " · " + dollars(row));
        content.append(pressed(control("device", row.id, "device-option", icon(row.id ? "laptop" : "devices"),
          el("span", "", row.name, values)), active));
      }
    } else if (key === "agent") {
      const agent = data.groups.agent.find(row => row.id === value);
      title = agent.name;
      content.append(el("div", "line-item split", periodName(), el("strong", "",
        compact(agent.totalTokens) + " · " + dollars(agent))));
      if (agent.incomplete) content.append(modelNotice());
      for (const model of agent.models) content.append(control("model", model.id, "line-item split",
        el("span", "", model.name), el("strong", "", compact(model.totalTokens)), icon("right")));
    } else if (key === "widget") {
      content.textContent = t("正在加载…", "Loading…");
      import("./widget-setup.mjs").then(({ setupWidget }) => {
        if (content.isConnected && sheet.open) return setupWidget({ content, sheet, api, t, el, preview: widgetPreview() });
      }).catch(() => {
        content.replaceChildren(t("无法加载小组件设置，请稍后重试。", "Couldn’t load widget setup. Try again later."), reopen());
      });
    } else {
      const link = el("a", "button", t("打开完整版看板", "Open full dashboard"));
      link.href = "#usage";
      content.append(appearance, control("widget", null, "button", titles.widget), link, logout);
    }
    const heading = el("h2", "", title);
    heading.id = localId("sheet-title");
    sheet.setAttribute("aria-labelledby", heading.id);
    // Set the target before showModal: focusing the language select can open the iOS picker.
    if (key === "menu") {
      heading.tabIndex = -1;
      heading.autofocus = true;
    }
    const closeButton = preview ? named(control("close-sheet", null, "icon-button", icon("close")),
      t("关闭", "Close")) : null;
    sheet.replaceChildren(preview ? el("div", "split", heading, closeButton) : heading, content);
    if (!sheet.open) {
      if (preview) {
        sheet.show();
        screen.inert = true;
      } else sheet.showModal();
    }
    if (key === "widget") {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    sheet.scrollTop = 0;
  }

  return { render, openSheet, tick, dayChanged, destroy: stopAnalysis,
    refreshTools: () => tools?.load(s.tools.preset, { refresh: true }) };
}
