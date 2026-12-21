"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { dailyUsage, deviceChoices, hourlyUsage, rangeDays, splitUsageRanks, sumUsage } = require("./public/usage-math.mjs");
const { platformNames, renderCacheSummary } = require("./public/session-format.mjs");

const template = fs.readFileSync(path.join(__dirname, "public", "usage.html"), "utf8");
const chartWidth = 540;
const chartHeight = 140;
const dash = "—";
const escapeHTML = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]
));
const fmtDate = (date, full = false) => (full ? date : date.slice(5)).replaceAll("-", "/");
const periodLabel = (row, full = false) => row.hour ?? fmtDate(row.date, full);

function hourlyRows(scope, starts, date, timeZone) {
  const clock = { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const time = new Intl.DateTimeFormat("en-GB", clock);
  const labels = starts.map(start => time.format(Date.parse(start)));
  const offset = new Intl.DateTimeFormat("en-GB", { ...clock, timeZoneName: "shortOffset" });
  return hourlyUsage(scope, starts).map((row, i) => {
    const label = labels[i];
    const repeated = labels[i - 1] === label || labels[i + 1] === label;
    return { ...row, date, hour: repeated ? offset.format(Date.parse(row.start)) : label };
  });
}

function localizeTemplate(language) {
  if (language !== "en") return template.replace(/ data-en(?:-aria-label)?="[^"]*"/g, "");
  return template
    .replace(/aria-label="[^"]*" data-en-aria-label="([^"]*)"/g, 'aria-label="$1"')
    .replace(/ data-en="([^"]*)"([^>]*)>[^<]*/g, "$2>$1");
}

const templates = new Map(["en", "zh-CN"].map((locale) => [locale, localizeTemplate(locale)]));

function renderTemplate(markup, changes) {
  for (const [id, { attrs, content, replacement }] of Object.entries(changes)) {
    const element = `<([a-z][a-z0-9-]*)\\b[^<>]*\\sid="${id}"[^<>]*>`;
    const closed = content !== undefined || replacement !== undefined;
    const match = new RegExp(element + (closed ? "[\\s\\S]*?</\\1>" : ""));
    markup = markup.replace(match, (found, type) => {
      if (replacement !== undefined) return replacement;
      let tag = closed ? found.slice(0, found.indexOf(">") + 1) : found;
      for (const [key, value] of Object.entries(attrs ?? {})) {
        tag = tag.replace(new RegExp(` ${key}(?:="[^"]*")?(?=[\\s>])`), "");
        if (value !== false && value != null) {
          tag = tag.slice(0, -1) + ` ${key}${value === true ? "" : `="${escapeHTML(value)}"`}>`;
        }
      }
      return closed ? tag + content + `</${type}>` : tag;
    });
  }
  return markup;
}

function formatting(language, timezone) {
  const t = (zh, en) => language === "zh-CN" ? zh : en;
  const exact = new Intl.NumberFormat(language, { maximumFractionDigits: 6 });
  const compact = new Intl.NumberFormat(language, { notation: "compact", maximumFractionDigits: 1 });
  const million = new Intl.NumberFormat(language, { maximumFractionDigits: 1 });
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short", timeZone: timezone });
  const currency = [2, 4, 6].map((digits) => new Intl.NumberFormat(language, {
    style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  }));
  function cost(value) {
    if (value == null) return dash;
    const magnitude = Math.abs(value);
    if (magnitude > 0 && magnitude < 0.000001) return value > 0 ? "<$0.000001" : ">−$0.000001";
    return currency[magnitude >= 0.01 || value === 0 ? 0 : magnitude >= 0.0001 ? 1 : 2].format(value);
  }
  function time(value) {
    const date = new Date(value);
    if (!value || !Number.isFinite(date.getTime())) return "";
    return `<time datetime="${escapeHTML(date.toISOString())}" title="${escapeHTML(value)}">${escapeHTML(dates.format(date))}</time>`;
  }
  const known = t("已知部分", "Known costs only");
  const partialHint = t("部分用量无美元价格", "Some usage has no USD estimate");
  const withCost = (value, partial) => escapeHTML(cost(value)) + (value != null && partial
    ? `<span class="partial" title="${partialHint}">${known}</span>` : "");
  return {
    t, cost, time, withCost, partialHint,
    compact: (value) => value == null ? dash : compact.format(value),
    exact: (value) => value == null ? dash : exact.format(value),
    millions: (value) => `${million.format(value / 1_000_000)} M`,
    costLabel: (value) => value == null ? t("费用未知", "Unknown cost") : null,
  };
}

function chartTicks(min, max, tokens) {
  const target = max / 3 - min / 3;
  const floor = tokens ? 1 : 0.000001;
  const precision = Math.max(floor, target);
  const power = 10 ** Math.floor(Math.log10(precision));
  const multiple = [1, 2, 2.5, 5, 10].find((n) => power * n >= precision);
  const scale = target > 0 ? Math.min(Number.MAX_VALUE, power * multiple) : 0.5;
  const step = Math.max(floor, tokens ? Math.ceil(scale) : scale);
  const low = Math.floor(min / step);
  const high = min < 0 ? Math.ceil(max / step) : Math.max(3, Math.ceil(max / step));
  return { low, high, step };
}

function usageGraph(rows, field, format, selected) {
  const tokens = field === "totalTokens";
  const key = tokens ? "token" : "cost";
  const values = rows.map((row) => row[field]);
  const numbers = values.filter(Number.isFinite);
  const label = `id="${key}-chart" class="usage-chart" role="img" aria-labelledby="${key}-chart-title" aria-describedby="daily-chart-help" tabindex="0"`;
  if (!numbers.length) return { empty: true, markup: `<svg ${label} hidden></svg>` };
  const { low, high, step } = chartTicks(Math.min(0, ...numbers), Math.max(0, ...numbers), tokens);
  const y = (value) => Math.round((high - value / step) * chartHeight / (high - low));
  const cell = chartWidth / rows.length;
  const x = (i) => Math.round((i + 0.5) * cell);
  const zero = y(0);
  const ticks = [];
  const grid = Array.from({ length: high - low + 1 }, (_, i) => {
    const value = (high - i) * step;
    const label = tokens ? format.compact(value)
      : `${value < 0 ? "−" : ""}$${Math.abs(value) >= 1000 ? format.compact(Math.abs(value)) : Number(Math.abs(value).toPrecision(3))}`;
    ticks.push(`<span>${escapeHTML(label)}</span>`);
    return `<path class="chart-grid" d="M0 ${y(value)}H${chartWidth}"/>`;
  }).join("");
  const markers = [];
  const costSegments = [];
  let segment = [];
  for (const [i, row] of rows.entries()) {
    const value = row[field];
    const present = Number.isFinite(value);
    const coordinates = present ? [x(i), y(value)] : null;
    let mark = "";
    if (coordinates && tokens) {
      const width = Math.min(34, Math.round(cell * 0.66));
      mark = `<rect class="chart-token-bar" x="${x(i) - Math.floor(width / 2)}" y="${Math.min(zero, y(value))}" width="${width}" height="${Math.max(1, Math.abs(zero - y(value)))}" rx="2"/>`;
    } else if (coordinates) {
      segment.push(coordinates);
      mark = `<circle class="chart-cost-point" cx="${coordinates[0]}" cy="${coordinates[1]}" r="3"/>`;
    } else if (segment.length) {
      costSegments.push(segment);
      segment = [];
    }
    const hour = row.hour ? ` data-hour="${escapeHTML(row.hour)}"` : "";
    markers.push(`<g data-chart-index="${i}"${hour} data-date="${escapeHTML(row.date)}" data-cost="${escapeHTML(format.cost(row.cumulativeCost))}" data-tokens="${escapeHTML(format.exact(row.totalTokens))}"${row.cumulativeCost != null && row.cumulativePartial ? ' data-partial="true"' : ""}${i === selected ? ' class="selected-point"' : ""}>${mark}</g>`);
  }
  if (segment.length) costSegments.push(segment);
  const pricePaths = costSegments.map((points) => {
    const [firstX] = points[0];
    const [lastX] = points.at(-1);
    const line = points.map((point, index) => `${index ? "L" : "M"}${point.join(" ")}`).join("");
    return points.length === 1 ? `<circle class="chart-cost-line" cx="${firstX}" cy="${points[0][1]}" r="2.5"/>`
      : `<path class="chart-cost-area" d="${line}L${lastX} ${zero}H${firstX}Z"/><path class="chart-cost-line" d="${line}"/>`;
  }).join("");
  const last = rows.length - 1;
  const count = Math.min(rows.length, 7);
  const ticksX = rows[0].hour
    ? rows.map((_, i) => i).filter(i => !i || i === last || /^(04|08|12|16|20):/.test(rows[i].hour))
    : Array.from({ length: count }, (_, i) => count === 1 ? 0 : Math.round(i * last / (count - 1)));
  const dates = ticksX.map((index, i) => {
    const edge = rows.length > 10 && (index === 0 || index === last);
    const anchor = edge ? (index ? "end" : "start") : "middle";
    const extra = i && i < ticksX.length - 1 && i !== Math.floor(ticksX.length / 2);
    const position = rows[index].hour && edge ? (index ? 100 : 0) : (100 * x(index) / chartWidth).toFixed(2);
    return `<text${extra ? ' class="extra-date"' : ""} x="${position}%" y="100%" dy="1.6em" text-anchor="${anchor}">${escapeHTML(periodLabel(rows[index]))}</text>`;
  }).join("");
  // Only the data layer stretches. Both axes use the surrounding page's font metrics.
  const scale = `<div class="chart-scale" aria-hidden="true">${ticks.join("")}</div>`;
  const guide = `<line class="chart-guide" x1="${x(selected)}" x2="${x(selected)}" y1="0" y2="${chartHeight}"/>`;
  const series = `<svg viewBox="0 0 ${chartWidth} ${chartHeight}" preserveAspectRatio="none">${grid}${pricePaths}${markers.join("")}${guide}</svg>`;
  return { empty: false, markup: `${scale}<svg ${label}>${series}${dates}</svg>` };
}

function copyCommand(command, t) {
  return `<div class="command"><code>${command}</code><button class="button quiet" type="button" data-copy-command="${command}">${t("复制", "Copy")}</button></div>`;
}

function deviceButton(action, source, text, aria) {
  return `<button class="button quiet" type="button" data-device-action="${action}" data-device-id="${escapeHTML(source.id)}" aria-label="${escapeHTML(aria)}">${text}</button>`;
}

function sessionAttributes(kind, id, label, t, tokens) {
  const title = t(`查看 ${label} 的会话`, `View sessions for ${label}`);
  return `data-session-entry="${kind}" data-session-id="${escapeHTML(id)}" data-session-label="${escapeHTML(label)}" ` +
    `aria-controls="sessions" aria-label="${escapeHTML(title)}"` +
    (tokens ? ` aria-description="${escapeHTML(tokens)}"` : "");
}

function toolTable(source, format) {
  const { t, exact, cost, costLabel, partialHint } = format;
  const columns = [[t("工具", "Tool"), ""], ["Token", "numeric"]];
  const showCredits = source.tools.some((tool) => tool.credits != null);
  const showRequests = source.tools.some((tool) => tool.requests != null || tool.tokenPlanRequests != null);
  if (showCredits) columns.push(["Credits", "numeric"]);
  if (showRequests) columns.push([t("请求", "Requests"), "numeric"]);
  columns.push([t("估算 USD", "Est. USD"), "numeric"]);
  function toolRow(label, tool, modelKey) {
    const models = modelKey ? Object.entries(tool.modelTokens ?? {}).sort((a, b) => b[1] - a[1]) : [];
    const listing = models.length ? `<details class="tool-models" data-model-key="${escapeHTML(modelKey)}"><summary>${escapeHTML(label)}</summary><dl>${models.map(([model, count]) =>
      `<div><dt>${escapeHTML(model)}</dt><dd>${escapeHTML(exact(count))} Token</dd></div>`).join("")}</dl></details>` : escapeHTML(label);
    const requests = showRequests ? `<td class="numeric">${escapeHTML(exact(tool.requests ?? tool.tokenPlanRequests))}${tool.tokenPlanRequests != null
      ? `<div class="plan-requests">${tool.requests == null ? "" : escapeHTML(exact(tool.tokenPlanRequests)) + " "}Token Plan</div>` : ""}</td>` : "";
    const usdLabel = costLabel(tool.costUSD);
    const usdAttrs = usdLabel ? ` aria-label="${usdLabel}"` :
      tool.costPartial ? ` aria-description="${partialHint}"` : "";
    return `<tr><th scope="row">${listing}</th><td class="numeric">${escapeHTML(exact(tool.totalTokens))}</td>${showCredits ? `<td class="numeric">${escapeHTML(exact(tool.credits))}</td>` : ""}${requests}<td class="numeric"${usdAttrs}>${escapeHTML(cost(tool.costUSD))}</td></tr>`;
  }
  let footer = "";
  if (source.tools.length > 1) {
    const credited = source.tools.filter((tool) => tool.credits != null);
    const totals = { ...source, credits: credited.length === 1 ? credited[0].credits : null };
    for (const field of ["requests", "tokenPlanRequests"]) {
      const measured = source.tools.filter((tool) => tool[field] != null);
      totals[field] = measured.length ? measured.reduce((sum, tool) => sum + tool[field], 0) : null;
    }
    footer = `<tfoot>${toolRow(t("设备合计", "Device total"), totals)}</tfoot>`;
  }
  return `<div class="table-scroll" role="group" tabindex="0" aria-label="${escapeHTML(source.name)}"><table class="source-table" aria-label="${escapeHTML(source.name)} ${t("工具用量", "tool usage")}"><thead><tr>${columns.map(([text, css]) =>
    `<th scope="col"${css ? ' class="numeric"' : ""}>${text}</th>`).join("")}</tr></thead><tbody>${source.tools.map((tool) =>
    toolRow(tool.name, tool, `${source.id}/${tool.id}`)).join("")}</tbody>${footer}</table></div>`;
}

function deviceCard(source, from, to, format, readonly = false) {
  const { t, time } = format;
  const media = { local: t("本机", "Local"), peer: "SSH", https: "HTTPS" }[source.kind];
  const meta = [];
  if (media && media !== source.name) meta.push(`<span class="medium">${media}</span>`);
  if (source.stale) meta.push(`<span class="source-status">${t("离线", "Offline")}</span>`);
  const synchronized = time(source.lastSync);
  if (synchronized) meta.push(t("最后同步", "Last synced") + " " + synchronized);
  const label = from === to ? t("当天暂无用量", "No usage that day") : t("所选日期暂无用量", "No usage for these dates");
  const waiting = source.state === "waiting";
  const state = waiting ? t("等待首次同步", "Waiting for first sync") : source.stale
    ? t("离线期间的用量尚未同步。", "Usage while offline has not been synced.") : label;
  const empty = `<div class="source-empty"><p>${state}</p>${waiting && !readonly ? copyCommand(source.kind === "local" ? "abacat ledger sync" : "abacat peers setup", t) : ""}</div>`;
  const details = meta.length ? `<div class="source-meta">${meta.join('<span class="separator">·</span>')}</div>` : "";
  const rename = readonly ? "" : deviceButton("rename", source, t("重命名", "Rename"), t(`重命名 ${source.name}`, `Rename ${source.name}`));
  const hide = readonly ? "" : deviceButton("hide", source, t("隐藏", "Hide"), t(`隐藏 ${source.name}`, `Hide ${source.name}`));
  const sessions = `<button class="button quiet" type="button" ${sessionAttributes("device", source.id, source.name, t)}>${t("会话", "Sessions")}</button>`;
  const content = source.state === "ready" && source.tools.length ? toolTable(source, format) : empty;
  return `<section class="source" aria-label="${escapeHTML(source.name)}"><header class="source-header">` +
    `<div class="source-title"><h2>${escapeHTML(source.name)}</h2>${details}</div>` +
    `<div class="source-actions">${sessions}${rename}${hide}</div></header>${content}</section>`;
}

function tokenRank(items, format, kind, maximum) {
  return items.map(({ id, name: label, totalTokens }) => {
    const count = escapeHTML(format.exact(totalTokens));
    const short = escapeHTML(kind === "device" && Math.abs(totalTokens) > 1_000_000_000
      ? format.millions(totalTokens) : format.compact(totalTokens));
    return `<li><button class="rank-item" type="button" ${sessionAttributes(kind, id, label, format.t,
      totalTokens == null ? format.t("Token 用量未知", "Token count unknown") : `${format.exact(totalTokens)} Token`)}>` +
      `<span>${escapeHTML(label)}</span><span class="rank-value" title="${count}" aria-label="${count}">${short}</span>` +
      `<span class="usage-chevron" aria-hidden="true"></span></button>` +
      `<meter class="rank-bar" max="${maximum}" value="${Math.abs(totalTokens ?? 0)}"${totalTokens < 0 ? " data-negative" : ""} aria-hidden="true"></meter></li>`;
  }).join("");
}

function platformGroups(platforms, { t, exact }, language) {
  const byName = (a, b) => a.name.localeCompare(b.name, language, { numeric: true, sensitivity: "base" });
  return [...platforms.values()].sort(byName).map(platform => {
    const agents = [...platform.agents.values()].filter(agent => agent.totalTokens !== 0)
      .sort((a, b) => b.totalTokens - a.totalTokens || byName(a, b));
    if (!agents.length) return "";
    function button(id, name, count) {
      const label = id ? platform.name + " · " + name : platform.name;
      const tokens = exact(count) + " Token";
      return `<button class="rank-item" type="button" data-session-platform="${escapeHTML(platform.id)}" ` +
        `${sessionAttributes("platform", id, label, t, tokens)}>` +
        `<span>${escapeHTML(name)}</span><span class="rank-value">${escapeHTML(tokens)}</span>` +
        '<span class="usage-chevron" aria-hidden="true"></span></button>';
    }
    const heading = agents.length === 1 ? escapeHTML(platform.name)
      : button("", platform.name, agents.reduce((sum, agent) => sum + agent.totalTokens, 0));
    const rows = agents.map(agent => `<li>${button(agent.id, agent.name, agent.totalTokens)}</li>`).join("");
    return `<div class="platform-group"><h3>${heading}</h3><ul class="rank-list">${rows}</ul></div>`;
  }).join("");
}

function rankPanel(id, items, format, kind, tokens) {
  const { leaders: first, tail: remainder } = splitUsageRanks(items, tokens);
  const known = remainder.filter(({ totalTokens }) => totalTokens != null);
  const total = known.length ? known.reduce((sum, item) => sum + item.totalTokens, 0) : null;
  const maximum = items.reduce((max, item) => Math.max(max, Math.abs(item.totalTokens ?? 0)), 1);
  const label = format.t("其他", "Other") + " (" + format.exact(remainder.length) + ")";
  return {
    [id]: { attrs: { hidden: !items.length }, content: tokenRank(first, format, kind, maximum) },
    [id + "-more"]: { attrs: { hidden: !remainder.length } },
    [id + "-summary"]: { content: `<span>${escapeHTML(label)}</span>` +
      `<span class="rank-value" title="${escapeHTML(format.exact(total))}">${escapeHTML(format.compact(total))}</span>` +
      '<span class="usage-chevron" aria-hidden="true"></span>' },
    [id + "-rest"]: { content: tokenRank(remainder, format, kind, maximum) },
  };
}

function renderUsagePanel(result, { language = "en", device = "", preset = "", readonly = false } = {}) {
  if (!templates.has(language)) language = "en";
  const { sources, from = result.date, to = result.date, today = to, autoRefreshSeconds = 0 } = result;
  const { timezone, lastSync } = result;
  const format = formatting(language, timezone);
  const { t, exact, cost, compact, time, withCost, costLabel } = format;
  const visible = sources.filter((source) => !source.hidden);
  const hidden = sources.filter((source) => source.hidden);
  const activeDevice = visible.some((source) => source.id === device) ? device : "";
  const scope = activeDevice ? visible.filter((source) => source.id === activeDevice) : visible;
  const measured = scope.map((source) => ({
    ...source,
    ...(source.stale && source.state === "no_usage" ? { state: "waiting", costUSD: null } : {}),
    daily: source.daily ?? (source.state === "ready" ? [{ ...source, date: from }] : []),
  }));
  const { totalTokens, costUSD, costPartial, cache } = sumUsage(measured);
  const days = rangeDays(from, to);
  const { hourStarts } = result;
  const rows = hourStarts ? hourlyRows(measured, hourStarts, from, timezone) : dailyUsage(measured, { from, to });
  const latest = rows.findLastIndex(row => row.totalTokens != null);
  const selected = hourStarts ? latest : rows.length - 1;
  const totals = escapeHTML(exact(totalTokens));
  const big = totals.length > 10;
  const abbreviated = big ? escapeHTML(format.millions(totalTokens)) : "";
  const huge = Math.abs(totalTokens) > 1_000_000_000;
  const tokenTotal = !big ? totals
    : `<span class="${huge ? "visually-hidden" : "exact-token-total"}">${totals}</span><span${huge ? "" : ' class="compact-token-total"'}${abbreviated.length > 9 ? " data-wide" : ""} aria-hidden="true" title="${totals}">${abbreviated}</span>`;
  const devicesByTokens = scope.length < 3 || measured.every(({ state }) => state === "waiting") ? []
    : measured.map((source) => ({ ...source, totalTokens: source.state === "waiting" ? null : source.totalTokens }))
      .sort((a, b) => (b.totalTokens ?? -Infinity) - (a.totalTokens ?? -Infinity));
  const tools = new Map();
  const models = new Map();
  const platforms = new Map();
  let incompleteModels = false;
  for (const source of measured) for (const tool of source.tools) {
    const previous = tools.get(tool.id);
    tools.set(tool.id, { ...tool, totalTokens: (previous?.totalTokens ?? 0) + tool.totalTokens });
    for (const [id, count] of Object.entries(tool.platformTokens ?? {})) {
      const name = platformNames.get(id);
      if (!name || !count) continue;
      if (!platforms.has(id)) platforms.set(id, { id, name, agents: new Map() });
      const { agents } = platforms.get(id);
      const totalTokens = (agents.get(tool.id)?.totalTokens ?? 0) + count;
      agents.set(tool.id, { id: tool.id, name: tool.name, totalTokens });
    }
    let modeledTokens = 0;
    for (const [id, count] of Object.entries(tool.modelTokens ?? {})) {
      modeledTokens += count;
      if (count) models.set(id, (models.get(id) ?? 0) + count);
    }
    incompleteModels ||= modeledTokens !== tool.totalTokens;
  }
  const toolsByTokens = Array.from(tools.values()).filter((tool) => tool.totalTokens !== 0)
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const groups = platformGroups(platforms, format, language);
  const modelsByTokens = Array.from(models, ([id, totalTokens]) => ({ id, name: id, totalTokens }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.name.localeCompare(b.name, language));
  const modelNotice = incompleteModels ? (modelsByTokens.length
    ? t("部分 Token 缺少模型明细。", "Some tokens lack model details.")
    : t("暂无模型 Token 明细。", "No model token details available.")) : "";
  const costGraph = usageGraph(rows, "cumulativeCost", format, selected);
  const tokenGraph = usageGraph(rows, "totalTokens", format, selected);
  const recent = rows[selected];
  const synchronized = time(lastSync);
  const single = from === to;
  const dailyCost = (value, partial) => `<td${value == null ? ` aria-label="${costLabel(value)}"` : ""}>${withCost(value, partial)}</td>`;
  const changes = {
    "usage-dashboard": { attrs: { "data-timezone": timezone } },
    "usage-as-of": { attrs: { hidden: !synchronized }, content: synchronized ? t("数据截至", "Data as of") + " " + synchronized : "" },
    "date-previous": { attrs: { disabled: from <= "0001-01-01", title: single ? t("前一天", "Previous day") : t("上一时段", "Previous period"),
      "aria-label": single ? t("前一天", "Previous day") : t("上一时段", "Previous period") } },
    "date-next": { attrs: { disabled: to >= today, title: single ? t("后一天", "Next day") : t("下一时段", "Next period"),
      "aria-label": single ? t("后一天", "Next day") : t("下一时段", "Next period") } },
    "usage-period": { content: single ? fmtDate(from, true) : `${fmtDate(from, true)} – ${fmtDate(to, from.slice(0, 4) !== to.slice(0, 4))}` },
    "date-custom": { attrs: { disabled: false, "data-selected": !preset } },
    "usage-device": { attrs: { disabled: visible.length < 2 && !activeDevice }, content: `<option value="">${t("全部设备", "All devices")}</option>` +
      deviceChoices(visible, language).map((source) =>
        `<option value="${escapeHTML(source.id)}"${source.id === activeDevice ? " selected" : ""}>${escapeHTML(source.name)}</option>`).join("") },
    "usage-timezone": { attrs: { hidden: !timezone }, content: timezone ? t("日期时区", "Date timezone") + " " + escapeHTML(timezone) : "" },
    "collect-now": { attrs: { hidden: readonly } },
    "add-device": { attrs: { hidden: readonly } },
    "usage-date": { attrs: { value: from, max: today } },
    "usage-date-end": { attrs: { value: to, max: today } },
    "usage-data": { attrs: { hidden: false } },
    "total-tokens": { content: tokenTotal },
    "total-cost": { attrs: { "aria-label": costLabel(costUSD) }, content: withCost(costUSD, costPartial) },
    "usage-averages": { attrs: { hidden: days < 2 } },
    "average-tokens": { content: escapeHTML(totalTokens == null ? dash : compact(totalTokens / days)) },
    "average-cost": { attrs: { title: costPartial && costUSD != null ? t("已知费用的日均值", "Daily average of known costs") : null },
      content: escapeHTML(costUSD == null ? dash : cost(costUSD / days)) },
    "usage-cache": { content: renderCacheSummary(cache, {
      locale: language, id: "usage-cache-summary", showUnavailable: true,
    }) },
    "cost-chart": { replacement: costGraph.markup },
    "token-chart": { replacement: tokenGraph.markup },
    ...(hourStarts ? {
      "token-chart-title": { content: t("每小时 Token", "Hourly tokens") },
      "daily-label": { content: t("每小时明细", "Hourly breakdown") },
      "breakdown-period": { content: t("小时", "Hour") },
      "daily-chart-help": { content: t("用左右方向键查看不同小时，或展开每小时明细。",
        "Use the arrow keys to browse hours, or open the hourly breakdown.") },
      "chart-error": { attrs: { hidden: latest < 0 || !rows.slice(0, result.elapsedHours).some(row => row.incomplete) },
        content: t("部分设备缺少小时明细。", "Some devices lack hourly breakdowns.") },
    } : {}),
    "cost-chart-empty": { attrs: { hidden: !costGraph.empty } },
    "token-chart-empty": { attrs: { hidden: !tokenGraph.empty },
      content: hourStarts ? t("暂无小时数据", "Hourly data unavailable") : undefined },
    "cost-chart-value": { attrs: { hidden: costGraph.empty }, content: costGraph.empty ? "" : `${periodLabel(recent)} · ${withCost(recent.cumulativeCost, recent.cumulativePartial)}` },
    "token-chart-value": { attrs: { hidden: tokenGraph.empty }, content: tokenGraph.empty ? "" : `${periodLabel(recent)} · ${escapeHTML(exact(recent.totalTokens))}` },
    "daily-details": { attrs: { hidden: latest < 0 } },
    "daily-rows": { content: latest < 0 ? "" : rows.map((row) =>
      `<tr><th scope="row">${periodLabel(row, true)}</th><td>${escapeHTML(exact(row.totalTokens))}</td>` +
      `${dailyCost(row.costUSD, row.costPartial)}${dailyCost(row.cumulativeCost, row.cumulativePartial)}</tr>`).join("") },
    "usage-breakdown": { attrs: { hidden: !devicesByTokens.length && !toolsByTokens.length && !modelsByTokens.length && !modelNotice && !groups } },
    "device-comparison": { attrs: { hidden: !devicesByTokens.length } },
    ...rankPanel("device-rank", devicesByTokens, format, "device", totalTokens),
    "tool-comparison": { attrs: { hidden: !toolsByTokens.length } },
    ...rankPanel("tool-rank", toolsByTokens, format, "agent", totalTokens),
    "platform-comparison": { attrs: { hidden: !groups } },
    "platform-groups": { content: groups },
    "model-comparison": { attrs: { hidden: !modelsByTokens.length && !modelNotice } },
    ...rankPanel("model-rank", modelsByTokens, format, "model", totalTokens),
    "model-coverage": { attrs: { hidden: !modelNotice }, content: modelNotice },
    "source-list-title": { attrs: { hidden: !scope.length } },
    "source-list": { content: scope.map((source) => deviceCard(source, from, to, format, readonly)).join("") },
    "no-sources": { attrs: { hidden: Boolean(visible.length) } },
    "usage-empty-message": { content: !readonly && hidden.length ? t("所有设备已隐藏。", "All devices are hidden.") : t("暂无设备用量。", "No device usage yet.") },
    "empty-commands": { content: readonly || visible.length || hidden.length ? "" : ["abacat ledger sync", "abacat peers setup"].map((command) => copyCommand(command, t)).join("") },
    "hidden-devices": { attrs: { hidden: readonly || !hidden.length } },
    "hidden-count": { content: escapeHTML(exact(readonly ? 0 : hidden.length)) },
    "hidden-list": { content: readonly ? "" : hidden.map((source) => `<li><span>${escapeHTML(source.name)}</span>${deviceButton("restore", source, t("恢复显示", "Show device"),
      t(`恢复显示 ${source.name}`, `Show ${source.name}`))}</li>`).join("") },
  };
  const markup = renderTemplate(templates.get(language)
    .replace(/(data-preset="([^"]+)") aria-pressed="(?:true|false)"/g, (_, attr, candidate) => `${attr} aria-pressed="${candidate === preset}"`), changes);
  return { from, to, today, timezone, autoRefreshSeconds, activeDevice,
    devices: (readonly ? visible : sources).map(({ id, name, stale, hidden }) => ({ id, name, stale, hidden })), markup };
}

module.exports = { renderUsagePanel };
