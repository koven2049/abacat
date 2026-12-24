import { createReportDates, reportHeading } from "./desktop-dates.mjs";
import { usageFormatters } from "./usage-math.mjs";
import { comparison, choices, csvCell, dateSpan, distribution, rank, totalOf } from "./compare-math.mjs";
import { drawTrend, spark } from "./compare-charts.mjs";

const glyphs = {
  down: "m6 9 6 6 6-6",
  close: "M6 6l12 12M6 18 18 6",

  model: "M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5",
  agent: "M5 8h14q1 0 1 2v8q0 2-2 2H6q-2 0-2-2v-8q0-2 1-2M12 8V4h-2M8.5 12v2M15.5 12v2M2 13v3m20-3v3M10 17h4",
  device: "M4 4h16q1 0 1 1v11q0 1-1 1H4q-1 0-1-1V5q0-1 1-1M9 21h6m-3-4v4",
  filter: "M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  info: "M21 12A9 9 0 1 1 3 12a9 9 0 1 1 18 0M12 11v5M12 7.5v.5",
  plus: "M5 12h14M12 5v14",
  search: "M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0M16 16l5 5",
  download: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  sort: "M5 9l4-4 4 4M9 5v14m2-4 4 4 4-4M15 19V5",
  desc: "M12 3v17m-7-7 7 7 7-7",
  asc: "M12 21V4m-7 7 7-7 7 7",
  metric: "M4 19h16M6 15v-4m6 4V5m6 10V8",
  reset: "M4 11a8 8 0 1 1 2 7M4 5v6h6",
};
const icon = (k) => '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="' + glyphs[k] + '"/></svg>';
const esc = (v) => String(v).replace(/[&<">]/g, (c) => ({ "&": "&amp;", "<": "&lt;", '"': "&quot;", ">": "&gt;" })[c]);
function select(id, label, opts, value, lead = "") {
  return (
    '<label class="select">' +
    (lead ? icon(lead) : "") +
    '<select id="compare-' +
    id +
    '" aria-label="' +
    esc(label) +
    '">' +
    Object.entries(opts)
      .map(([v, w]) => '<option value="' + esc(v) + '" ' + (v == value ? "selected" : "") + ">" + esc(w) + "</option>")
      .join("") +
    "</select>" +
    icon("down") +
    "</label>"
  );
}
function seg(id, label, opts, value, extra = "", icons = false) {
  return (
    '<div class="seg ' +
    extra +
    '" role="group" aria-label="' +
    label +
    '">' +
    Object.entries(opts)
      .map(
        ([v, w]) =>
          '<button data-do="' +
          id +
          '" data-val="' +
          v +
          '" aria-pressed="' +
          (v === value) +
          '">' +
          (icons ? icon(v) : "") +
          w +
          "</button>"
      )
      .join("") +
    "</div>"
  );
}
const act = (a, body, c = "", label = "", val = "", dis = false) =>
  '<button class="' +
  c +
  '" data-do="' +
  a +
  '" data-val="' +
  esc(val) +
  '" ' +
  (label ? 'title="' + esc(label) + '" aria-label="' + esc(label) + '" ' : "") +
  (dis ? "disabled" : "") +
  ">" +
  body +
  "</button>";

const palette = [
  "#2e70da",
  "#079c87",
  "#ec9135",
  "#8c65d8",
  "#d35b83",
  "#399fbe",
  "#ae812e",
  "#758ab3",
  "#65a058",
  "#b76b53",
];
const dot = (index) => `<i class="dot c${index}"></i>`;
const pct = (value) => (value == null ? "—" : (value * 100).toFixed(1) + "%");
const sign = (value) => (value >= 0.0005 ? "pos" : value <= -0.0005 ? "neg" : "muted");
const emptyFilters = () => ({ model: [], agent: [], device: [] });
const search = (id, title, value = "") => `<label class="search">${icon("search")}<input type="search"
  id="compare-${id}" value="${esc(value)}" placeholder="${esc(title)}" aria-label="${esc(title)}"></label>`;
const markup =
  reportHeading("compare", '<h1 id="compare-title" data-en="Usage comparison">用量对比</h1>', "") +
  `
  <p id="compare-loading" role="status" class="muted" data-en="Loading…" hidden>正在加载…</p>
  <div id="compare-error" class="callout" hidden>
    <p role="alert" data-en="Couldn't load the comparison.">无法加载用量对比。</p>
    <button type="button" class="button" id="compare-retry" data-en="Retry">重试</button>
  </div>
  <div class="compare-body">
    <div id="compare-results"></div>
    <dialog id="compare-dialog" aria-labelledby="compare-dialog-title"></dialog>
  </div>`;

export function createDesktopCompare(deps) {
  const { api, byId, t, notify, language, mountMarkup, usageDevice } = deps;
  mountMarkup("compare", markup);
  const view = byId("compare");
  const get = (id) => byId("compare-" + id);
  const results = get("results");
  const popup = get("dialog");
  const dates = createReportDates("compare", deps, load);
  const state = {
    mode: "model",
    by: "model",
    metric: "tokens",
    view: "amount",
    bucket: "day",
    window: 0,
    filters: emptyFilters(),
    sort: "total",
    descending: true,
    query: "",
    pins: null,
    focus: null,
  };
  let report, labels, data, shown, focus, mix, pending, refreshTimer, cleanupChart;
  let active = false;
  let lastSingle = "";
  let format, formatExact, collator;
  const dimension = (dim) =>
    ({
      model: t("模型", "Model"),
      agent: "Agent",
      device: t("设备", "Device"),
      family: t("模型系列", "Family"),
      vendor: t("厂商", "Provider"),
    })[dim];
  const key = () => (state.mode === "model" ? state.by : state.mode);
  const supportsCalls = () => state.mode !== "model" && !state.filters.model.length;
  const metrics = () => ({
    tokens: t("Token 用量", "Tokens"),
    cost: t("估算 USD", "Est. USD"),
    ...(supportsCalls() ? { calls: t("请求数", "Requests") } : {}),
  });
  const help = () => act("guide", icon("info"), "info", t("查看计算方式", "Calculation details"));
  const periods = () =>
    data.long
      ? [t("首 7 天", "First 7 days"), t("末 7 天", "Last 7 days")]
      : [t("上期", "Previous"), t("本期", "Selected")];
  function amount(n, exact = false) {
    if (n == null) return "—";
    if (state.metric === "cost") return format.cost(n);
    return exact ? formatExact.format(n) : format.compact(n);
  }
  function delta(n, pp = false) {
    if (n == null) return "—";
    const number = +(n * 100).toFixed(1);
    return (number > 0 ? "+" : "") + number.toFixed(1) + (pp ? t(" 个百分点", " pp") : "%");
  }
  const growth = (row) => (row.isNew ? t("新增", "New") : delta(row.rate));
  const defaultRows = () => data.list.filter((row) => row.total != null && row.total !== 0).slice(0, 4);
  function clearLines() {
    state.pins = null;
    state.focus = null;
    state.query = "";
  }
  function toolbar() {
    const filters = Object.entries(state.filters).filter(([, values]) => values.length);
    const chips = filters
      .map(([dim, values]) => {
        const label = values.map((id) => labels[dim].get(id) ?? id).join(t("、", ", "));
        return act(
          "remove",
          esc(dimension(dim) + " · " + label) + icon("close"),
          "chip",
          t("清除", "Clear ") + dimension(dim),
          dim
        );
      })
      .join("");
    const modes = seg(
      "mode",
      t("对比维度", "Compare by"),
      { model: t("模型", "Models"), agent: "Agent", device: t("设备", "Devices") },
      state.mode,
      "dim",
      true
    );
    const grouping =
      state.mode === "model"
        ? select(
            "by",
            t("归类方式", "Group models"),
            {
              model: t("按模型", "By model"),
              family: t("按系列", "By family"),
              vendor: t("按厂商", "By provider"),
            },
            state.by
          )
        : "";
    return `<div class="bar compare-bar"><div class="group">${modes}${grouping}</div>
      <div class="group">${select("metric", t("统计指标", "Metric"), metrics(), state.metric, "metric")}
      ${act("filter", icon("filter") + t("筛选", "Filters") + (filters.length ? " (" + filters.length + ")" : ""), "btn" + (filters.length ? " main" : ""))}</div></div>
      ${chips ? '<div class="chips">' + chips + act("clear", t("清空筛选", "Clear filters"), "quiet") + "</div>" : ""}`;
  }
  function insight() {
    if (!focus) return "";
    const options = Object.fromEntries(shown.map((r) => [r.id, r.name]));
    if (data.n === 1) {
      return `<div class="focuspick">${dot(focus.index)}${select("focus", dimension(key()), options, focus.id)}</div>
        <div class="stat"><span class="note">${metrics()[state.metric]}</span><div class="statline">${esc(amount(focus.total))}</div></div>
        <div class="stat"><span class="note">${t("时段占比", "Share")}</span><div class="statline">${pct(focus.share)}</div></div>`;
    }
    const stat = (title, x, y, change, cls) => `<div class="stat"><span class="note">${title}</span>
      <div class="statline">${esc(x)}${icon("arrow")}${esc(y)}<span class="change ${cls}">${change}</span></div></div>`;
    const unit = {
      tokens: t("日均 Token", "Daily avg. tokens"),
      calls: t("日均请求数", "Daily avg. requests"),
      cost: t("日均估算 USD", "Daily avg. USD"),
    }[state.metric];
    return `<div class="focus"><span class="note" title="${data.note}">${periods().join(" → ")}</span>
      <div class="focuspick">${dot(focus.index)}${select("focus", t("查看首尾变化", "Inspect change"), options, focus.id)}</div></div>
      ${stat(unit, amount(focus.before), amount(focus.after), growth(focus), sign(focus.rate))}
      ${stat(t("用量占比", "Share"), pct(focus.fromShare), pct(focus.toShare), delta(focus.pp, true), sign(focus.pp))}`;
  }
  function trend() {
    const opts = { day: t("按日", "Daily") };
    if (data.n >= 8) opts.week = t("按周", "Weekly");
    if (data.n >= 31) opts.month = t("按月", "Monthly");
    const bucket =
      data.n >= 8
        ? select("bucket", t("时间粒度", "Interval"), opts, state.bucket)
        : '<span class="note">' + (data.hourly ? t("按小时", "Hourly") : opts.day) + "</span>";
    const legend = shown
      .map(
        (r) => `<button class="key" data-do="focus" aria-pressed="${r === focus}" data-val="${esc(r.id)}"
      title="${esc(r.name)}"><i class="keymark c${r.index}"></i><span>${esc(r.name)}</span></button>`
      )
      .join("");
    return `<section class="card trend"><div class="bar sectiontop"><div class="row"><h2>${t("用量趋势", "Trend")}</h2>${help()}</div>
      <div class="group">${seg("view", t("趋势指标", "Chart mode"), { amount: t("用量", "Amount"), share: t("占比", "Share") }, state.view, "small")}${bucket}</div></div>
      <div class="legend">${legend}<div class="legendtools">${state.pins ? act("reset", icon("reset") + t("恢复默认", "Reset"), "quiet") : ""}
      ${act("choose", icon("plus") + t("选择对比", "Choose"), "add")}</div></div>
      <div class="plot"></div><div class="insight">${insight()}</div></section>`;
  }
  function mixRow(r, i) {
    return `<button data-do="${r.other ? "others" : "focus"}" data-idx="${i}" data-val="${esc(r.id)}" class="mixrow"
      title="${esc(r.name + " · " + amount(r.amount, true))}">${dot(r.index)}<span class="label">${esc(r.name)}</span>
      <span class="muted">${esc(amount(r.amount))}</span><b>${pct(r.amount / mix.total)}</b></button>`;
  }
  function ring() {
    const days = Math.min(data.n, state.window || data.n);
    mix = distribution(data.list, days);
    const title = dateSpan(data.dates.at(-days), report.to);
    const options = { full: t("所选时段", "Full period") };
    if (data.n > 7) options.last7 = t("末 7 天", "Last 7 days");
    if (data.n > 30) options.last30 = t("末 30 天", "Last 30 days");
    const menu =
      data.n > 7
        ? select("window", t("分布时段", "Distribution period"), options, days === data.n ? "full" : "last" + days)
        : "";
    if (mix.rest.length)
      mix.items.push({
        id: "",
        name: t("其他", "Others") + " (" + mix.rest.length + ")",
        amount: totalOf(mix.rest.map((r) => r.amount)),
        index: "Other",
        color: "#a9bbce",
        other: true,
      });
    let offset = 0;
    const arcs = mix.negative
      ? ""
      : mix.items
          .map((r, i) => {
            const length = (r.amount / mix.total) * 100,
              space = mix.items.length === 1 ? 0 : Math.min(0.38, length / 3);
            const arc = `<circle cx="100" cy="100" r="87" fill="none" pathLength="100" stroke="${r.color}" stroke-width="21"
        stroke-dasharray="${length - space} ${100 - length + space}" stroke-dashoffset="${-offset - space / 2}" data-idx="${i}"
        data-do="${r.other ? "others" : "focus"}" data-val="${esc(r.id)}"/>`;
            offset += length;
            return arc;
          })
          .join("");
    mix.center = `<span>${title}</span><b>${esc(amount(mix.total))}</b><span>${state.metric === "tokens" ? t("总 Token", "Total tokens") : metrics()[state.metric]}</span>`;
    const empty = mix.negative
      ? t("含负数调整，无法显示分布。", "Negative adjustments prevent a distribution.")
      : t("这段时间没有可统计的用量。", "No measured usage for this period.");
    return `<section class="card mix"><div class="bar sectiontop"><h2>${t("用量分布", "Distribution")}</h2>${menu}</div>
      <div class="mixbody">${
        arcs
          ? `<div class="ringWrap"><svg viewBox="0 0 200 200" aria-hidden="true">${arcs}</svg>
        <div class="ringLabel">${mix.center}</div></div><div class="mixlist">${mix.items.map(mixRow).join("")}</div>`
          : `<div class="empty"><span class="muted">${title} · ${empty}</span>${days < data.n ? act("full", t("查看所选时段", "Full period"), "btn") : ""}</div>`
      }</div></section>`;
  }
  function bindRing() {
    function highlight(index) {
      const item = mix.items[index];
      for (const el of results.querySelectorAll(".mix [data-idx]")) {
        el.classList.toggle("hi", Number(el.dataset.idx) === index);
        el.classList.toggle("dimmed", !!item && Number(el.dataset.idx) !== index);
      }
      results.querySelector(".ringLabel").innerHTML = item
        ? `<span>${esc(item.name)}</span><b>${pct(item.amount / mix.total)}</b><span>${esc(amount(item.amount))}</span>`
        : mix.center;
    }
    for (const el of results.querySelectorAll(".mix [data-idx]")) {
      el.onpointerenter = el.onfocus = () => highlight(Number(el.dataset.idx));
      el.onpointerleave = el.onblur = () => highlight(-1);
    }
  }

  function headings() {
    const [a, b] = periods();
    return {
      name: dimension(key()),
      spark: t("用量趋势", "Trend"),
      total: state.metric === "tokens" ? t("总 Token", "Total tokens") : metrics()[state.metric],
      share: t("时段占比", "Share"),
      ...(data.n > 1 ? {
        before: a + t("日均", " avg."),
        after: b + t("日均", " avg."),
        rate: t("日均增幅", "Growth"),
        pp: t("占比变化", "Share Δ"),
      } : {}),
    };
  }
  function sorted() {
    const field = state.sort;
    const query = state.query.trim().toLowerCase();
    return data.list
      .filter((row) => row.name.toLowerCase().includes(query))
      .sort((a, b) => {
        if (field === "name") return (state.descending ? -1 : 1) * collator.compare(a.name, b.name);
        return rank(a[field], b[field], state.descending) || collator.compare(a.name, b.name);
      });
  }
  function tableRows() {
    const rows = sorted();
    const head = Object.entries(headings())
      .map(([k, v]) => {
        if (k === "spark") return "<th>" + v + "</th>";
        const active = state.sort === k,
          dir = state.descending ? "desc" : "asc";
        return `<th aria-sort="${active ? dir + "ending" : "none"}">${act("sort", v + icon(active ? dir : "sort"), "", v + t(" · 排序", " · Sort"), k)}</th>`;
      })
      .join("");
    const number = (v, partial = false) =>
      `<td title="${esc(amount(v, true))}">${esc(amount(v))}${partial && v != null ? " *" : ""}</td>`;
    const changes = r => data.n > 1
      ? `${number(r.before)}${number(r.after)}<td class="strong ${sign(r.rate)}">${growth(r)}</td><td class="${sign(r.pp)}">${delta(r.pp, true)}</td>`
      : "";
    const body = rows
      .map(
        (r) => `<tr class="detailsRow ${r === focus ? "picked" : ""} c${r.index}">
      <td><div class="row"><input type="checkbox" data-pin="${esc(r.id)}" aria-label="${esc(t("对比 ", "Compare ") + r.name)}" ${shown.includes(r) ? "checked" : ""}>
      ${act("inspect", esc(r.name), "name", t("单独查看 ", "Isolate ") + r.name, r.id)}</div></td>
      <td>${spark(r.curve, r.color)}</td>${number(r.total, r.partial)}
      <td><svg class="sharebar" aria-hidden="true" viewBox="0 0 100 8" preserveAspectRatio="none"><rect width="100" height="8" rx="4" fill="var(--line)"/>
      <rect width="${Math.min(100, Math.max(0, 100 * r.share))}" height="8" rx="4" fill="${r.color}"/></svg>${pct(r.share)}</td>
      ${changes(r)}</tr>`
      )
      .join("");
    return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${body ? "" : `<div class="empty">${t("没有匹配的名称", "No matching names")}${act("unsearch", t("清除搜索", "Clear search"), "btn")}</div>`}`;
  }
  function table() {
    return `<section class="card tablecard"><div class="bar tablehead"><div class="row"><h2>${t("对比明细", "Breakdown")}</h2>
      <span class="note" id="compare-count">${sorted().length + t(" 项", " items")}</span>${help()}</div>
      <div class="group">${search("find", t(key() === "agent" ? "搜索 " : "搜索", "Search ") + dimension(key()), state.query)}
      ${act("export", icon("download") + t("导出", "Export"), "btn", t("导出 CSV", "Export CSV"))}</div></div>
      <div class="tablewrap">${tableRows()}</div>
      <div class="bar footer"><span>${data.n > 1 ? t("日均对比", "Daily averages") + "　" + data.note : ""}</span><span>${t("日期时区", "Time zone")}　${esc(report.timezone)}</span></div></section>`;
  }
  function refreshTable() {
    const wrapper = results.querySelector(".tablewrap");
    const left = wrapper.scrollLeft;
    wrapper.innerHTML = tableRows();
    wrapper.scrollLeft = left;
    get("count").textContent = sorted().length + t(" 项", " items");
  }
  function download() {
    const cols = headings();
    const rows = [
      [
        cols.name,
        cols.total,
        cols.share,
        ...(data.n > 1 ? [cols.before, cols.after, cols.rate, cols.pp + t("（百分点）", " (pp)")] : []),
        t("部分已知", "Partial"),
        ...data.dates,
      ],
      ...sorted().map((r) => [
        r.name,
        r.total,
        pct(r.share),
        ...(data.n > 1 ? [
          r.before,
          r.after,
          r.isNew ? t("新增", "New") : r.rate == null ? "" : pct(r.rate),
          r.pp == null ? "" : +(r.pp * 100).toFixed(4),
        ] : []),
        r.partial ? 1 : 0,
        ...r.daily,
      ]),
    ];
    const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8;" }));
    link.href = url;
    link.download = `abacat-${key()}-${state.metric}-${report.from}-${report.to}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  function modal(title, contents, apply, extra = "") {
    popup.innerHTML = `<div class="spread"><h2 id="compare-dialog-title">${esc(title)}</h2>${act("close", icon("close"), "close", t("关闭", "Close"))}</div>
      <div class="dialogbody">${contents}</div>${
        apply
          ? `<div class="actions">${extra}<span class="grow"></span>
      ${act("close", t("取消", "Cancel"), "btn")}<button id="compare-apply" class="btn main">${t("应用", "Apply")}</button></div>`
          : ""
      }`;
    if (apply)
      get("apply").onclick = () => {
        popup.close();
        apply();
        render();
      };
    popup.showModal();
  }
  function guide() {
    modal(
      t("计算方式", "Calculation details"),
      `<div class="guide">
      <h3>${t("趋势与占比", "Trends and shares")}</h3><p>${t(
        "今天和昨天按小时显示，其他日期按天显示。请求数仅按天汇总。费用从所选时段起累计。按周从结束日期往前每 7 天分组，按月使用自然月，Token 和请求数取日均。占比按组内全部已知用量计算，选择折线或搜索明细不改变分母。",
        "Today and yesterday show hourly data. Other dates and requests use daily totals. Cost accumulates from the start of the range. Weeks count back from the end date. Weeks and calendar months show daily averages for tokens and requests. Shares use each bucket’s known usage, even when lines are hidden."
      )}</p>
      <h3>${t("日均与占比变化", "Growth and share change")}</h3><p>${data.note}</p><p>${t(
        "单日不显示日均增幅。2 至 13 天与上一等长时段比较，满 14 天时比较首、末各 7 天。日均增幅为相对变化，占比变化用百分点表示。前期为零且本期有用量时标为「新增」。",
        "Ranges of at least 14 days compare the first and last 7 days. Ranges of 2 to 13 days use the preceding equal period. Single days omit growth. Growth uses daily averages. Share changes use percentage points. New indicates a zero baseline."
      )}</p>
      <h3>${t("数据范围", "Coverage")}</h3><p>${t(
        "账本没有按模型拆分的请求数。按 Agent 或设备对比并取消模型筛选后，可查看请求数。系列和厂商按模型名称归类，未识别的名称单列。",
        "Request counts are available by agent or device without a model filter. Families and providers are inferred from model names. Unrecognized names stay separate."
      )}</p></div>`
    );
  }
  function choose(filterMode) {
    const pendingFilters = structuredClone(state.filters);
    let selected = shown.map((r) => r.id);
    let dim = "model";
    const reset = act("resetFilters", icon("reset") + t("全部重置", "Reset all"), "quiet");
    modal(
      filterMode ? t("筛选用量", "Filter usage") : t("选择对比项", "Choose series"),
      `<div id="compare-tabs"></div>${search("lookup", t("搜索", "Search"))}
      <div class="bar selection"><span id="compare-selected" class="note"></span><button id="compare-default" class="quiet"></button></div>
      <div class="optlist" id="compare-choices"></div>`,
      () => {
        if (filterMode) {
          state.filters = pendingFilters;
          updateFilters();
        } else {
          state.pins = selected;
          if (!selected.includes(state.focus)) state.focus = selected[0];
        }
      },
      filterMode ? reset : ""
    );
    const list = get("choices");
    const input = get("lookup");
    const current = () => (filterMode ? pendingFilters[dim] : selected);
    const defaults = get("default");
    function update() {
      const n = current().length;
      if (filterMode) {
        get("tabs").innerHTML = seg(
          "filtertab",
          t("筛选维度", "Filter by"),
          Object.fromEntries(
            Object.entries(pendingFilters).map(([k, ids]) => [
              k,
              dimension(k) + (ids.length ? " (" + ids.length + ")" : ""),
            ])
          ),
          dim
        );
        get("selected").textContent = n ? t("已选择 ", "Selected ") + n : t("全部", "All ") + dimension(dim);
        defaults.textContent = t("清除本组", "Clear group");
        defaults.disabled = !n;
      } else {
        get("selected").textContent = t("已选择 ", "Selected ") + n + " / 6";
        get("apply").disabled = !n;
        defaults.textContent = t("按用量选前 4 项", "Select top 4");
      }
      for (const cb of list.querySelectorAll("input")) {
        cb.checked = current().includes(cb.value);
        cb.disabled = !filterMode && n >= 6 && !cb.checked;
      }
    }
    function showList() {
      const q = input.value.trim().toLowerCase();
      const source = filterMode ? [...labels[dim]].map(([id, name]) => ({ id, name })) : data.list;
      list.innerHTML =
        source
          .filter((r) => r.name.toLowerCase().includes(q))
          .map(
            (r) => `<label class="option"><input type="checkbox" value="${esc(r.id)}">
       ${filterMode ? "" : dot(r.index)}<span>${esc(r.name)}</span>${filterMode ? "" : '<span class="grow"></span><span class="muted">' + esc(amount(r.total)) + "</span>"}</label>`
          )
          .join("") || "<p>" + t("无匹配结果", "No matches") + "</p>";
      update();
    }
    input.oninput = showList;
    get("tabs").onclick = (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      dim = btn.dataset.val;
      input.value = "";
      showList();
    };
    defaults.onclick = () => {
      if (filterMode) pendingFilters[dim] = [];
      else selected = defaultRows().map((r) => r.id);
      input.value = "";
      showList();
    };
    const resetButton = popup.querySelector('[data-do="resetFilters"]');
    if (resetButton)
      resetButton.onclick = () => {
        Object.assign(pendingFilters, emptyFilters());
        input.value = "";
        showList();
      };
    list.onchange = (e) => {
      const cb = e.target;
      const next = cb.checked ? [...current(), cb.value] : current().filter((v) => v !== cb.value);
      if (filterMode) pendingFilters[dim] = next;
      else selected = next;
      update();
    };
    showList();
  }

  function updateFilters() {
    clearLines();
    lastSingle = usageDevice.value = state.filters.device.length === 1 ? state.filters.device[0] : "";
    if (!supportsCalls() && state.metric === "calls") {
      state.metric = "tokens";
      notify(
        t("没有按模型拆分的请求数，已显示 Token 用量。", "Request counts have no model breakdown. Showing tokens.")
      );
    }
  }
  function render() {
    if (!active || !report) return;
    cleanupChart?.();
    const locale = language();
    formatExact = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
    format = usageFormatters(locale);
    collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    labels = choices(report, locale);
    data = comparison(report, state, labels, locale);
    if (!Object.hasOwn(headings(), state.sort)) {
      state.sort = "total";
      state.descending = true;
    }
    data.list.forEach((r, i) => {
      r.index = i % palette.length;
      r.color = palette[r.index];
    });
    shown = state.pins ? state.pins.map((id) => data.list.find((r) => r.id === id)).filter(Boolean) : defaultRows();
    if (!shown.length) {
      state.pins = null;
      shown = defaultRows();
    }
    if (!shown.length) shown = data.list.slice(0, 4);
    // Avoid repeating a color when manually combining distant ranks.
    const used = new Set();
    for (const row of shown) {
      if (used.has(row.index)) {
        row.index = palette.findIndex((_, index) => !used.has(index));
        row.color = palette[row.index];
      }
      used.add(row.index);
    }
    focus = shown.find((r) => r.id === state.focus) ?? shown[0];
    state.focus = focus?.id;
    const hints = [];
    if (data.flags.waiting) hints.push(t("部分设备尚未同步。", "Some devices have not synced."));
    if (data.flags.missingHours) hints.push(t("部分设备缺少小时明细。", "Some devices lack hourly breakdowns."));
    if (data.flags.missingModels) hints.push(t("部分用量缺少模型明细。", "Some usage lacks model details."));
    if (data.flags.partial)
      hints.push(
        state.metric === "cost"
          ? t("部分费用未知，仅统计已知费用。", "Some prices are missing. Only known costs are counted.")
          : t("部分请求数未知，仅统计已知请求。", "Some counts are missing. Only known requests are counted.")
      );
    const note = hints.length ? '<p class="coverage">* ' + hints.join(" ") + "</p>" : "";
    const empty = `<section class="card empty"><h2>${t("没有符合条件的用量", "No usage in this range")}</h2>
      <p class="muted">${t("试试其他日期或筛选条件。", "Try other dates or filters.")}</p>
      ${Object.values(state.filters).some((a) => a.length) ? act("clear", t("清空筛选", "Clear filters"), "btn") : ""}</section>`;
    results.innerHTML =
      toolbar() + note + (data.list.length ? '<div class="cards">' + trend() + ring() + "</div>" + table() : empty);
    view.dataset.ready = "compare";
    if (!data.list.length) return;
    bindRing();
    get("find").oninput = (e) => {
      state.query = e.target.value;
      refreshTable();
    };
    const share = state.view === "share";
    const metric = { tokens: t("Token", "tokens"), cost: "USD", calls: t("请求数", "requests") }[state.metric];
    const unit = share ? t("占比", "Share") : state.metric === "cost" ? t("累计 USD", "Cum. USD")
      : (state.bucket === "day" ? "" : t("日均 ", "Avg. daily ")) + metric;
    const plot = results.querySelector(".plot");
    if (shown.some((r) => r.series.some(Number.isFinite))) {
      cleanupChart = drawTrend(plot, {
        bins: data.bins,
        lines: shown,
        focus: focus.id,
        unit,
        share,
        t,
        format: share ? pct : state.metric === "cost" ? (v) => format.cost(v, { axis: true }) : format.compact,
        exact: share ? pct : (v) => amount(v, true),
      });
    } else {
      plot.classList.add("empty");
      plot.textContent = t("这些项目在所选时段没有可用的统计值。", "No measured values for these items.");
    }
  }
  function toggle(cb) {
    const ids = shown.map((r) => r.id);
    if ((ids.length === 1 && !cb.checked) || (ids.length === 6 && cb.checked)) {
      cb.checked = !cb.checked;
      notify(
        ids.length === 1
          ? t("至少保留 1 个对比项。", "Keep at least one item.")
          : t("最多选择 6 项。", "Choose up to 6 items.")
      );
      return;
    }
    state.pins = cb.checked ? [...ids, cb.dataset.pin] : ids.filter((id) => id !== cb.dataset.pin);
    if (cb.checked) state.focus = cb.dataset.pin;
    const scroll = results.querySelector(".tablewrap").scrollLeft;
    render();
    results.querySelector(".tablewrap").scrollLeft = scroll;
    [...results.querySelectorAll("[data-pin]")]
      .find((el) => el.dataset.pin === cb.dataset.pin)
      ?.focus({ preventScroll: true });
  }
  function inspect(id, solo) {
    if (popup.open) popup.close();
    if (solo) state.pins = [id];
    else if (!shown.some((r) => r.id === id)) {
      state.pins = shown
        .slice(0, 5)
        .map((r) => r.id)
        .concat(id);
      if (shown.length === 6) notify(t("已替换第 6 条对比线。", "Sixth line replaced."));
    }
    state.focus = id;
    render();
    const panel = results.querySelector(".trend");
    if (solo || panel.getBoundingClientRect().top < 0) panel.scrollIntoView({ block: "start" });
  }
  results.addEventListener("change", (e) => {
    const el = e.target;
    if (el.dataset.pin) return toggle(el);
    switch (el.id) {
      case "compare-by":
        state.by = el.value;
        clearLines();
        break;
      case "compare-metric":
        state.metric = el.value;
        if (!state.pins) state.focus = null;
        break;
      case "compare-bucket":
        state.bucket = el.value;
        break;
      case "compare-window":
        state.window = el.value === "full" ? 0 : Number(el.value.slice(4));
        break;
      case "compare-focus":
        state.focus = el.value;
        break;
      default:
        return;
    }
    render();
    byId(el.id)?.focus({ preventScroll: true });
  });
  view.querySelector(".compare-body").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-do]");
    if (!btn || btn.disabled) return;
    const action = btn.dataset.do,
      v = btn.dataset.val;
    switch (action) {
      case "mode":
        if (state.mode === v) return;
        state.mode = v;
        updateFilters();
        break;
      case "view":
        state.view = v;
        break;
      case "full":
        state.window = 0;
        break;
      case "focus":
        return inspect(v, false);
      case "inspect":
        return inspect(v, true);
      case "choose":
        return choose(false);
      case "filter":
        return choose(true);
      case "clear":
        state.filters = emptyFilters();
        updateFilters();
        break;
      case "remove":
        state.filters[v] = [];
        updateFilters();
        break;
      case "close":
        popup.close();
        return;
      case "guide":
        return guide();
      case "others":
        return modal(t("其他", "Other ") + dimension(key()), mix.rest.map(mixRow).join(""));
      case "reset":
        state.pins = null;
        state.focus = null;
        break;
      case "sort":
        state.descending = state.sort === v ? !state.descending : v !== "name";
        state.sort = v;
        refreshTable();
        if (e.detail === 0)
          results.querySelector('[data-do="sort"][data-val="' + v + '"]').focus({ preventScroll: true });
        return;
      case "export":
        return download();
      case "unsearch":
        state.query = "";
        get("find").value = "";
        refreshTable();
        get("find").focus();
        return;
      default:
        return;
    }
    render();
    if (e.detail === 0)
      [...results.querySelectorAll("[data-do]")]
        .find((x) => x.dataset.do === action && x.dataset.val === v)
        ?.focus({ preventScroll: true });
  });
  function schedule() {
    clearTimeout(refreshTimer);
    if (active && report?.autoRefreshSeconds > 0)
      refreshTimer = setTimeout(() => {
        if (document.hidden || popup.open || results.contains(document.activeElement)) schedule();
        else load(true);
      }, report.autoRefreshSeconds * 1000);
  }
  async function load(background = false) {
    if (!active) return;
    clearTimeout(refreshTimer);
    pending?.abort();
    const controller = (pending = new AbortController());
    if (!background) {
      delete view.dataset.ready;
      get("loading").hidden = false;
      get("error").hidden = true;
      results.hidden = true;
      dates.reset();
    }
    try {
      const next = await api("/usage?format=compare&" + dates.params(), { signal: controller.signal });
      if (!active || controller.signal.aborted) return;
      if (!report || report.from !== next.from || report.to !== next.to) {
        state.bucket = "day";
        state.window = 0;
        if (!state.pins) state.focus = null;
      }
      report = next;
      if (lastSingle !== usageDevice.value) {
        lastSingle = usageDevice.value;
        state.filters.device = lastSingle ? [lastSingle] : [];
        clearLines();
      }
      get("error").hidden = true;
      results.hidden = false;
      dates.render(report);
      render();
    } catch (error) {
      if (controller.signal.aborted || !active || error.status === 401) return;
      get("error").hidden = false;
      if (!background) results.hidden = true;
    } finally {
      if (controller === pending && active) {
        get("loading").hidden = true;
        schedule();
      }
    }
  }
  dates.mount();
  get("retry").onclick = () => load();
  return {
    open() {
      active = true;
      return load();
    },
    translate() {
      if (popup.open) popup.close();
      if (active && report && !results.hidden) {
        dates.render(report);
        render();
      } else return load();
    },
    close() {
      active = false;
      pending?.abort();
      clearTimeout(refreshTimer);
      cleanupChart?.();
      dates.close();
      if (popup.open) popup.close();
    },
  };
}
