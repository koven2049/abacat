import { rangeDays, shiftDate } from "./usage-days.mjs";
import { hourLabels, idleHour, splitRankRows, withCumulative } from "./usage-math.mjs";

const modelGroups = [
  [/^(?:chat)?gpt(?:[-_ .\d]|$)|^codex(?:[-_ .]|$)/, "GPT", "OpenAI"],
  [/^o[1-9](?:[-_ .]|$)/, "o-series", "OpenAI"],
  [/^claude.*opus/, "Claude Opus", "Anthropic"],
  [/^claude.*sonnet/, "Claude Sonnet", "Anthropic"],
  [/^claude.*haiku/, "Claude Haiku", "Anthropic"],
  [/^claude(?:[-_ .]|$)/, "Claude", "Anthropic"],
  [/^glm(?:[-_ .\d]|$)/, "GLM", "Z.ai"],
  [/^gemini(?:[-_ .\d]|$)/, "Gemini", "Google"],
  [/^gemma(?:[-_ .\d]|$)/, "Gemma", "Google"],
  [/^deepseek(?:[-_ .\d]|$)/, "DeepSeek", "DeepSeek"],
  [/^kimi(?:[-_ .\d]|$)|^moonshot(?:[-_ .]|$)/, "Kimi", "Moonshot AI"],
  [/^qwen(?:[-_ .\d]|$)/, "Qwen", "Alibaba"],
  [/^doubao(?:[-_ .\d]|$)/, "Doubao", "ByteDance"],
  [/^minimax(?:[-_ .\d]|$)/, "MiniMax", "MiniMax"],
  [/^llama(?:[-_ .\d]|$)/, "Llama", "Meta"],
];

export function modelGroup(model, by) {
  if (by === "model") return model;
  const name = model.toLowerCase().split("/").at(-1);
  const match = modelGroups.find(([pattern]) => pattern.test(name));
  return match ? match[by === "family" ? 1 : 2] : model;
}

export const totalOf = (values) => {
  let total = null;
  for (const value of values) if (Number.isFinite(value)) total = (total ?? 0) + value;
  return total;
};
const fraction = (value, denominator) => (value == null || !(denominator > 0) ? null : value / denominator);
const dateLabel = (date) => date.slice(5).replace("-", "/");
export const dateSpan = (start, end) =>
  start === end
    ? dateLabel(start)
    : start.slice(0, 4) === end.slice(0, 4)
      ? dateLabel(start) + " – " + dateLabel(end)
      : (start + " – " + end).replaceAll("-", "/");

function buckets(dates, unit, locale) {
  const bins = [];
  for (let end = dates.length - 1; end >= 0;) {
    let start = end;
    if (unit === "week") start = Math.max(0, end - 6);
    if (unit === "month") {
      while (start > 0 && dates[start - 1].slice(0, 7) === dates[end].slice(0, 7)) start--;
    }
    const tick =
      unit === "month"
        ? new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "short" }).format(new Date(dates[end]))
        : dateLabel(dates[end]);
    bins.unshift({ start, end, label: dateSpan(dates[start], dates[end]), tick });
    end = start - 1;
  }
  return bins;
}

export function choices(report, locale) {
  const labels = { device: new Map(), agent: new Map(), model: new Map() };
  const counts = new Map();
  for (const device of report.sources) counts.set(device.name, (counts.get(device.name) ?? 0) + 1);
  for (const device of report.sources) {
    labels.device.set(device.id, counts.get(device.name) > 1 ? device.name + " · " + device.id.slice(-6) : device.name);
    for (const day of device.daily) {
      if (report.from === report.to && day.date !== report.from) continue;
      for (const tool of day.tools) {
        labels.agent.set(tool.id, tool.name);
        for (const model of Object.keys(tool.modelTokens)) if (model) labels.model.set(model, model);
      }
    }
  }
  const order = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  for (const key of Object.keys(labels)) {
    labels[key] = new Map([...labels[key]].sort((a, b) => order.compare(a[1], b[1])));
  }
  return labels;
}

function add(cell, amount, partial) {
  if (Number.isFinite(amount)) cell.value = (cell.value ?? 0) + amount;
  cell.partial ||= !!partial || amount == null;
}

export function comparison(report, state, labels, locale) {
  const { from, to } = report;
  const { mode, by, filters, metric, bucket } = state;
  const n = rangeDays(from, to);
  const long = n >= 14;
  const days = long ? 7 : n;
  const single = n === 1;
  const offset = single || long ? 0 : n;
  const start = shiftDate(from, -offset);
  const dates = Array.from({ length: n }, (_, i) => shiftDate(from, i));
  // Only daily reports have request counts. Never apportion them by token weights.
  const hourly = single && metric !== "calls" && !!report.hourStarts?.length;
  const bins = hourly
    ? hourLabels(report.hourStarts, report.timezone, { distinguishRepeated: true })
      .map((tick, i) => ({ start: i, end: i, hour: true, label: tick, tick }))
    : buckets(dates, bucket, locale);
  const rows = new Map();
  const selected = (dim, id) => !filters[dim].length || filters[dim].includes(id);
  const deviceTotals = mode === "device" && !filters.agent.length && !filters.model.length;
  const flags = { missingModels: false, missingHours: false, partial: false, waiting: false };
  const order = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });

  for (const device of report.sources) {
    if (!selected("device", device.id)) continue;
    flags.waiting ||= !device.lastSync;
    const coverage = hourly ? bins.map((_, i) => {
      const hour = device.hourly?.[i];
      return !!hour && (deviceTotals || !!hour.tools || idleHour(hour));
    }) : null;
    function collect(index, tools, isHour = false) {
      function record(id, name, amount, partial) {
        if (!rows.has(id)) rows.set(id, { id, name, cells: Array(n + offset), hours: [], coverage: new Set() });
        const row = rows.get(id);
        const cells = isHour ? row.hours : row.cells;
        const cell = (cells[index] ??= { value: null, partial: false });
        add(cell, amount, partial);
        if (hourly) row.coverage.add(coverage);
        flags.partial ||= cell.partial;
      }
      if (isHour && deviceTotals) {
        const hour = device.hourly[index];
        record(device.id, labels.device.get(device.id), metric === "tokens" ? hour.totalTokens : hour.costUSD,
          metric === "cost" && hour.costPartial);
        return;
      }
      for (const tool of tools) {
        if (!selected("agent", tool.id)) continue;
        const id = mode === "device" ? device.id : tool.id;
        if (mode !== "model" && !filters.model.length) {
          const value = metric === "tokens" ? tool.totalTokens : metric === "calls" ? tool.requests : tool.costUSD;
          record(id, labels[mode].get(id), value, metric === "cost" && tool.costPartial);
          continue;
        }
        // Model filters use reported amounts only. Request counts cannot be split by token weights.
        let assigned = 0;
        for (const [name, tokens] of Object.entries(tool.modelTokens)) {
          if (!name) continue;
          assigned += tokens;
          if (!selected("model", name)) continue;
          const model = modelGroup(name, by);
          const cost = Object.hasOwn(tool.modelCosts ?? {}, name) ? tool.modelCosts[name] : null;
          const amount = metric === "tokens" ? tokens : (cost?.costUSD ?? null);
          if (mode === "model") record("m:" + model, model, amount, metric === "cost" && cost?.costPartial);
          else record(id, labels[mode].get(id), amount, metric === "cost" && cost?.costPartial);
        }
        if (assigned !== tool.totalTokens || (!assigned && tool.costUSD && !Object.keys(tool.modelTokens).length)) {
          flags.missingModels = true;
          if (mode === "model" && !filters.model.length && metric === "tokens" && tool.totalTokens > assigned) {
            record(
              "unassigned",
              locale === "en" ? "Unspecified model" : "未标明模型",
              tool.totalTokens - assigned,
              false
            );
          }
        }
      }
    }
    for (const day of device.daily) {
      const i = rangeDays(start, day.date) - 1;
      if (i >= 0 && i < n + offset) collect(i, day.tools);
    }
    coverage?.forEach((known, i) => {
      if (known) collect(i, device.hourly[i].tools ?? [], true);
    });
  }

  const list = [];
  for (const row of rows.values()) {
    const values = Array.from(row.cells, (cell) => (cell ? cell.value : 0));
    const daily = values.slice(offset);
    const prior = values.slice(0, days);
    if (!daily.some(v => v !== 0) && !prior.some(v => v !== 0)) continue;
    // Absence of a record is idle. A reported row with no price must remain unknown even next to idle days.
    function sumRange(start, length) {
      const cells = row.cells.slice(start, start + length);
      return cells.some(Boolean) ? totalOf(Array.from(cells, (c) => c?.value)) : 0;
    }
    row.total = sumRange(offset, n);
    row.daily = daily;
    row.partial = row.cells.some((c) => c?.partial);
    const first = single ? null : sumRange(0, days);
    const last = sumRange(values.length - days, days);
    row.before = first === null ? null : first / days;
    row.after = last === null ? null : last / days;
    row.isNew = row.before === 0 && row.after > 0;
    row.rate = first > 0 && last !== null ? last / first - 1 : null;
    // The daily report owns the totals. Only the plotted series uses hourly coverage.
    const coverage = [...row.coverage];
    if (coverage.some(hours => hours.slice(0, report.elapsedHours).includes(false))) flags.missingHours = true;
    const periods = bins.map(({ start, end }) => {
      const cells = hourly ? [row.hours[start]] : row.cells.slice(offset + start, offset + end + 1);
      const active = cells.some(Boolean);
      const measured = !hourly || coverage.some(hours => hours[start]);
      const value = !measured ? null : active ? totalOf(cells.map(c => c?.value)) : 0;
      return { active, measured, value, partial: !measured || cells.some(c => c?.partial), size: end - start + 1 };
    });
    if (metric === "cost" && state.view !== "share") {
      const costs = periods.map(p => ({
        active: p.active, totalTokens: p.measured ? 0 : null, costUSD: p.value, costPartial: p.partial,
      }));
      row.curve = withCumulative(costs).map(p => p.cumulativeCost);
    } else {
      row.curve = periods.map(p => p.value == null ? null : p.value / p.size);
    }
    list.push(row);
    delete row.cells;
    delete row.hours;
    delete row.coverage;
  }
  list.sort((a, b) => rank(a.total, b.total, true) || order.compare(a.name, b.name));
  const total = totalOf(list.map((row) => row.total));
  const first = totalOf(list.map((row) => row.before));
  const last = totalOf(list.map((row) => row.after));
  const totals = bins.map((_, i) => totalOf(list.map((row) => row.curve[i])));
  for (const row of list) {
    row.share = fraction(row.total, total);
    row.fromShare = fraction(row.before, first);
    row.toShare = fraction(row.after, last);
    row.pp = row.fromShare === null || row.toShare === null ? null : row.toShare - row.fromShare;
    row.series = state.view === "share" ? row.curve.map((v, i) => fraction(v, totals[i])) : row.curve;
  }
  const note = single ? "" : dateSpan(start, shiftDate(start, days - 1)) + " → " + dateSpan(shiftDate(to, 1 - days), to);
  return { n, dates, long, hourly, bins, list, flags, total, note };
}

export function rank(a, b, descending) {
  if (a == null || b == null) return Number(a == null) - Number(b == null);
  return descending ? b - a : a - b;
}

export function distribution(list, days) {
  const items = list
    .map((row) => ({ ...row, amount: totalOf(row.daily.slice(-days)) }))
    .filter((item) => item.amount != null && item.amount !== 0)
    .sort((a, b) => b.amount - a.amount);
  const total = totalOf(items.map((item) => item.amount));
  const { leaders, tail } = splitRankRows(items);
  return {
    items: leaders,
    rest: tail,
    total,
    negative: items.some((item) => item.amount < 0),
  };
}

export function csvCell(value) {
  let text = String(value ?? "");
  if (typeof value === "string" && /^[\s\u0000-\u001f]*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}
