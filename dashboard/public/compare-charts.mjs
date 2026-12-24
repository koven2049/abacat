import { trendTickIndices } from "./usage-math.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const TICK_STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
let gradientId = 0;

function svg(doc, tag, attributes = {}) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function html(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function extent(series, count) {
  let min = 0;
  let max = 0;
  for (const values of series) {
    for (let i = 0; i < count; i++) {
      const value = values[i];
      if (Number.isFinite(value)) {
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
  }
  return { min, max };
}

function trendScale({ min, max }, steps, share, top, bottom) {
  // Work without units so even a range spanning both signs stays finite.
  const magnitude = Math.max(-min, max) || 1;
  const unit = 10 ** Math.floor(Math.log10(magnitude)) || magnitude;
  const low = min / unit;
  const high = max / unit || (min === 0 ? 1 : 0);
  const interval = (high - low) / steps;
  const power = 10 ** Math.floor(Math.log10(interval));
  const step = (TICK_STEPS.find((factor) => factor >= interval / power - 1e-10) ?? 10) * power;
  const first = min < 0 ? (max > 0 ? Math.floor(low / step + 1e-10) : -steps) : 0;
  const last = max > 0 && min < 0 ? Math.ceil(high / step - 1e-10) : min < 0 ? 0 : steps;
  const ticks = Array.from({ length: last - first + 1 }, (_, index) => {
    const normalized = (first + index) * step;
    const limit = share && min >= -1 && max <= 1 ? 1 / unit : Number.MAX_VALUE / unit;
    return Math.max(-limit, Math.min(limit, normalized));
  });
  const from = ticks[0];
  const to = ticks.at(-1);
  const y = (value) => bottom - (bottom - top) * (value - from) / (to - from);
  return {
    ticks: [...new Set(ticks)].map((tick) => ({ value: tick * unit, y: y(tick) })),
    y: (value) => y(value / unit)
  };
}

function segments(values, count, x, y) {
  const runs = [];
  let run = null;
  for (let i = 0; i < count; i++) {
    if (!Number.isFinite(values[i])) {
      run = null;
      continue;
    }
    if (!run) {
      run = [];
      runs.push(run);
    }
    run.push({ x: x(i), y: y(values[i]), index: i });
  }
  return runs;
}

function linePath(run) {
  return run.map(({ x, y }, index) => `${index ? "L" : "M"}${x.toFixed(2)} ${y.toFixed(2)}`).join("");
}

function areaPath(run, baseline) {
  return `${linePath(run)}V${baseline.toFixed(2)}H${run[0].x.toFixed(2)}Z`;
}

function plotLine(doc, layer, line, chart) {
  const { count, latest, x, y, rem, filled, selected } = chart;
  const runs = segments(line.series, count, x, y);
  if (filled && runs.some((run) => run.length > 1)) {
    const id = `compare-trend-fill-${++gradientId}`;
    const gradient = svg(doc, "linearGradient", {
      id, x1: 0, y1: 0, x2: 0, y2: 1
    });
    gradient.append(
      svg(doc, "stop", { "stop-color": line.color, "stop-opacity": .19 }),
      svg(doc, "stop", { offset: 1, "stop-color": line.color, "stop-opacity": .035 })
    );
    const defs = svg(doc, "defs");
    defs.append(gradient);
    layer.append(defs);
    for (const run of runs) {
      if (run.length > 1) layer.append(svg(doc, "path", { d: areaPath(run, y(0)), fill: `url(#${id})` }));
    }
  }
  if (runs.some((run) => run.length > 1)) {
    layer.append(svg(doc, "path", {
      d: runs.map(linePath).join(""), fill: "none", stroke: line.color,
      "stroke-width": rem * (selected ? .167 : .132), "stroke-linecap": "round", "stroke-linejoin": "round"
    }));
  }
  for (const run of runs) {
    run.forEach((point, i) => {
      if (count > 18 && i !== 0 && i !== run.length - 1) return;
      const last = point.index === latest;
      layer.append(svg(doc, "circle", {
        cx: point.x, cy: point.y, r: rem * (last ? .256 : selected ? .197 : .169),
        fill: last ? line.color : "var(--surface)", stroke: last ? "var(--surface)" : line.color,
        "stroke-width": rem * .113
      }));
    });
  }
}

function dot(doc, color) {
  const marker = svg(doc, "svg", { class: "dot tip-dot", viewBox: "0 0 10 10", width: "10", height: "10" });
  marker.append(svg(doc, "circle", { cx: 5, cy: 5, r: 5, fill: color }));
  return marker;
}

export function drawTrend(el, { bins, lines, focus, unit, share, format, exact, t }) {
  const doc = el.ownerDocument;
  const view = doc.defaultView;
  const count = bins.length;
  const latest = bins.findLastIndex((_, index) => lines.some((line) => Number.isFinite(line.series[index])));
  const hours = bins[0]?.hour ? bins.map((bin) => bin.tick) : undefined;
  const grouped = !hours && bins.some((bin) => bin.start !== bin.end);
  const bounds = extent(lines.map((line) => line.series), count);
  const ordered = [...lines].sort((a, b) => Number(a.id === focus) - Number(b.id === focus));
  const chart = svg(doc, "svg", { "aria-hidden": "true" });
  const layer = svg(doc, "g");
  const guide = svg(doc, "g", { class: "guideLine" });
  const position = svg(doc, "foreignObject", { visibility: "hidden", overflow: "visible", "pointer-events": "none" });
  const tip = html(doc, "div", "tip");
  position.append(tip);
  chart.append(layer, guide, position);
  const status = html(doc, "span", "compare-chart-status");
  status.setAttribute("role", "status");
  const accessibility = {
    tabindex: latest >= 0 ? "0" : null,
    role: "group",
    "aria-label": unit + (latest >= 0
      ? t("趋势，按方向键查看各时段", " trend. Use arrow keys to inspect each period.")
      : t("趋势", " trend"))
  };
  const original = Object.keys(accessibility).map((name) => [name, el.getAttribute(name)]);
  for (const [name, value] of Object.entries(accessibility)) {
    if (value === null) el.removeAttribute(name);
    else el.setAttribute(name, value);
  }
  el.replaceChildren(chart, status);

  let dimensions;
  let active = -1;
  let announced = false;

  function show(index, announce = false, reposition = false) {
    if (!dimensions || !count || (index === active && announce === announced && !reposition)) return;
    active = index;
    announced = announce;
    guide.replaceChildren();
    position.setAttribute("visibility", "hidden");
    if (index < 0) {
      status.textContent = "";
      return;
    }
    const { w, h, rem, top, bottom, x, y, narrow } = dimensions;
    const px = x(index);
    const values = lines.map((line) => ({ ...line, value: line.series[index] }))
      .sort((a, b) => {
        const aKnown = Number.isFinite(a.value);
        const bKnown = Number.isFinite(b.value);
        if (aKnown && bKnown) return b.value - a.value;
        return Number(bKnown) - Number(aKnown);
      });
    guide.append(svg(doc, "path", {
      d: `M${px} ${top}V${bottom}`, fill: "none", stroke: "var(--chart-guide)", "stroke-dasharray": "4 3"
    }));
    const label = bins[index].label;
    const header = html(doc, "div", "spread");
    header.append(html(doc, "b", "", label), html(doc, "span", "muted", unit));
    tip.replaceChildren(header);
    const summary = [label, unit];
    for (const { name, color, value } of values) {
      const known = Number.isFinite(value);
      const amount = known ? exact(value) : "—";
      const row = html(doc, "div", "spread");
      const item = html(doc, "span", "row");
      item.append(dot(doc, color), html(doc, "span", "tip-name", name));
      row.append(item, html(doc, "b", "tip-value", amount));
      tip.append(row);
      summary.push(`${name} ${amount}`);
      if (known) {
        guide.append(svg(doc, "circle", {
          cx: px, cy: y(value), r: .256 * rem, fill: color, stroke: "var(--surface)", "stroke-width": 1.5
        }));
      }
    }
    if (!reposition) status.textContent = announce ? summary.join(t("。", ". ")) : "";
    position.setAttribute("width", w);
    position.setAttribute("height", h);
    const tw = tip.offsetWidth;
    const left = px + tw + rem > w ? px - tw - .87 * rem : px + .87 * rem;
    position.setAttribute("x", Math.max(0, Math.min(w - tw, left)));
    position.setAttribute("y", narrow ? 0 : rem);
    position.setAttribute("visibility", "visible");
  }

  function draw() {
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (!w || !h) return;
    const rem = parseFloat(view.getComputedStyle(doc.documentElement).fontSize) || 16;
    const narrow = w < rem * 30;
    const steps = narrow ? 4 : 5;
    const left = Math.min((narrow ? 3.15 : 3.9) * rem, w * .4);
    const right = w - Math.min(.71 * rem, w * .1);
    const top = Math.min(1.86 * rem, h * .3);
    const bottom = h - Math.min(1.65 * rem, h * .3);
    const x = (index) => count <= 1 ? (left + right) / 2 : left + (right - left) * index / (count - 1);
    const { ticks, y } = trendScale(bounds, steps, share, top, bottom);
    dimensions = { w, h, rem, narrow, left, right, top, bottom, x, y };
    chart.setAttribute("viewBox", `0 0 ${w} ${h}`);
    layer.replaceChildren();
    const text = (value, attributes) => {
      const node = svg(doc, "text", attributes);
      node.textContent = value;
      layer.append(node);
    };
    text(unit, { x: 0, y: rem * .78 });
    for (const tick of ticks) {
      layer.append(svg(doc, "path", {
        d: `M${left} ${tick.y}H${right}`, fill: "none", stroke: "var(--chart-grid)",
        "stroke-width": tick.value === 0 ? 1.3 : 1
      }));
      text(format(tick.value), { x: left - .72 * rem, y: tick.y + .24 * rem, "text-anchor": "end" });
    }
    const capacity = Math.max(2, Math.floor((right - left) / (rem * 4.85)) + 1);
    let limit = narrow ? Math.min(7, capacity) : 7;
    if (grouped) {
      limit = Math.min(8, capacity);
      if (count > limit && count <= 18) {
        const stride = Math.ceil((count - 1) / (limit - 1));
        limit = Math.max(2, Math.floor((count - 1) / stride) + 1);
      }
    }
    for (const index of trendTickIndices(count, { hours, limit })) {
      const anchor = count === 1 ? "middle" : index === 0 ? "start" : index === count - 1 ? "end" : "middle";
      text(bins[index].tick, { x: x(index), y: h - .21 * rem, "text-anchor": anchor });
    }
    for (const line of ordered) {
      plotLine(doc, layer, line, { count, latest, x, y, rem, filled: lines.length === 1, selected: line.id === focus });
    }
    if (active >= 0) show(active, announced, true);
  }

  function point(event) {
    if (!dimensions) return;
    const { left, right, w } = dimensions;
    const rect = el.getBoundingClientRect();
    if (!rect.width) return;
    const px = (event.clientX - rect.left) * w / rect.width;
    const index = Math.round((px - left) / (right - left) * (count - 1));
    const selected = Math.max(0, Math.min(count - 1, index));
    show(selected > latest ? -1 : selected);
  }

  function keydown(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const index = active < 0 ? latest : active;
    switch (event.key) {
      case "ArrowLeft": show(Math.max(0, index - 1), true); break;
      case "ArrowRight": show(Math.min(latest, index + 1), true); break;
      case "Home": show(0, true); break;
      case "End": show(latest, true); break;
      case "Escape": show(-1); break;
      default: return;
    }
    event.preventDefault();
  }

  const events = new AbortController();
  const bind = (name, listener) => el.addEventListener(name, listener, { signal: events.signal });
  if (latest >= 0) {
    bind("pointermove", point);
    bind("pointerdown", point);
    bind("pointerleave", (event) => { if (!announced && event.pointerType !== "touch") show(-1); });
    bind("pointercancel", () => show(-1));
    bind("focus", () => { if (active < 0) show(latest, true); });
    bind("blur", () => show(-1));
    bind("keydown", keydown);
  }
  draw();
  const observer = view.ResizeObserver ? new view.ResizeObserver(draw) : null;
  observer?.observe(el);
  return () => {
    events.abort();
    observer?.disconnect();
    if (chart.parentNode !== el) return;
    chart.remove();
    status.remove();
    for (const [name, value] of original) {
      if (value === null) el.removeAttribute(name);
      else el.setAttribute(name, value);
    }
  };
}

export function spark(values, color) {
  const { min, max } = extent([values], values.length);
  const unit = Math.max(-min, max) || 1;
  const range = max / unit - min / unit || 1;
  const x = (index) => values.length === 1 ? 55 : 2 + 106 * index / (values.length - 1);
  const y = (value) => 28 - 25 * (value / unit - min / unit) / range;
  const baseline = min < 0 ? y(0) : 30;
  const paint = color.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  const paths = segments(values, values.length, x, y).map((run) => {
    if (run.length === 1) return `<circle cx="${run[0].x}" cy="${run[0].y}" r="1.6" fill="${paint}"/>`;
    return `<path d="${areaPath(run, baseline)}" fill="${paint}" opacity=".095"/>`
      + `<path d="${linePath(run)}" stroke="${paint}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`;
  });
  return `<svg class="spark" aria-hidden="true" viewBox="0 0 110 31" preserveAspectRatio="none">${paths.join("")}</svg>`;
}
