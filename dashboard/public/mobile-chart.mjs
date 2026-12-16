let gradientId = 0;

function svg(tag, attrs) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

function compact(value, digits = 3) {
  const magnitude = Math.abs(value);
  if (magnitude >= 1e15 || (magnitude > 0 && magnitude < 0.001)) {
    return value.toExponential(digits - 1).replace(/\.?0+e/, "e").replace("e+", "e");
  }
  const unit = [1e12, 1e9, 1e6, 1e3, 1].find((n) => magnitude >= n) ?? 1;
  return Number((value / unit).toPrecision(digits)) + ({ 1e12: "T", 1e9: "B", 1e6: "M", 1e3: "K" }[unit] ?? "");
}

function estimate({ costUSD: value, costPartial }) {
  if (!Number.isFinite(value)) return "—";
  const n = Math.abs(value);
  const amount = n >= 1e9 ? compact(n, 5) : n.toFixed(n === 0 || n >= 0.01 ? 2 : n >= 0.0001 ? 4 : 6);
  const price = n > 0 && n < 0.000001 ? (value < 0 ? ">−$0.000001" : "<$0.000001")
    : (value < 0 ? "−$" : "$") + amount;
  return price + (costPartial ? "*" : "");
}

function barScale(numbers, cost) {
  const min = Math.min(0, ...numbers);
  const max = Math.max(0, ...numbers);
  const mixed = min < 0 && max > 0;
  const intervals = mixed ? 2 : 3;
  const peak = Math.max(-min, max) || (cost ? 0.03 : 3);
  const unit = 10 ** Math.floor(Math.log10(peak / intervals)) || Number.MIN_VALUE;
  const step = Math.max(cost ? Number.MIN_VALUE : 1, Math.ceil(peak / unit / intervals) * unit);
  const low = mixed ? Math.floor(min / step) : min < 0 ? -intervals : 0;
  const high = mixed ? Math.ceil(max / step) : min < 0 ? 0 : intervals;
  const ticks = Array.from({ length: high - low + 1 }, (_, i) => {
    const tick = high - i;
    const value = Math.min(Number.MAX_VALUE, Math.abs(tick) * step);
    return (tick < 0 ? "−" : "") + (cost ? "$" : "") + compact(value);
  });
  return { ticks, y: (value) => 100 * (high - value / step) / (high - low) };
}

function lineScale(numbers) {
  if (!numbers.length) return () => null;
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  // Normalize before subtracting to handle a range spanning both signs.
  const unit = Math.max(Math.abs(min), Math.abs(max)) || 1;
  const range = max / unit - min / unit;
  return (value) => range ? 88 * (max / unit - value / unit) / range : value === 0 ? 88 : 44;
}

function addCurve(plot, points) {
  const id = "trend-fill-" + ++gradientId;
  const gradient = svg("linearGradient", { id, x2: 0, y2: 1 });
  gradient.append(svg("stop", { "stop-opacity": 0.27 }), svg("stop", { offset: 1, "stop-opacity": 0.015 }));
  // Only the paths stretch. Markers, hit targets and text stay in CSS pixels.
  const layer = svg("svg", { viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": true });
  layer.append(gradient);
  let first;
  let path = "";
  points.forEach(({ x, y }, i) => {
    if (y == null) return;
    const previous = points[i - 1];
    if (previous?.y == null) {
      first = x;
      path = `M${x} ${y}`;
    } else {
      const offset = (x - previous.x) * 0.39;
      path += `C${previous.x + offset} ${previous.y} ${x - offset} ${y} ${x} ${y}`;
    }
    if (points[i + 1]?.y == null && x !== first) {
      layer.append(svg("path", { d: path + `V100H${first}Z`, fill: `url(#${id})` }),
        svg("path", { d: path, class: "trend-chart-line" }));
    }
  });
  plot.append(layer);
}

function bindPoints(root, groups, series, summaries) {
  const tip = document.createElement("div");
  tip.className = "trend-chart-tip";
  tip.hidden = true;
  tip.setAttribute("role", "status");
  const title = document.createElement("span");
  const value = document.createElement("strong");
  tip.append(title, value);
  root.append(tip);

  const last = groups.length - 1;
  let selected = last;
  function select(i, open) {
    groups[selected].setAttribute("tabindex", "-1");
    selected = i;
    groups[i].setAttribute("tabindex", "0");
    tip.hidden = !open;
    if (!open) return;
    tip.dataset.align = i < last / 3 ? "left" : i > last * 2 / 3 ? "right" : "center";
    title.textContent = series[i].title;
    value.textContent = summaries[i];
    groups[i].focus({ preventScroll: true });
  }
  groups.forEach((group, i) => {
    const toggle = () => select(i, tip.hidden || selected !== i);
    group.addEventListener("click", toggle);
    group.addEventListener("keydown", (event) => {
      const { key } = event;
      if (key === "ArrowLeft") select(Math.max(0, i - 1), true);
      else if (key === "ArrowRight") select(Math.min(last, i + 1), true);
      else if (key === "Home") select(0, true);
      else if (key === "End") select(last, true);
      else if (key === "Escape" && !tip.hidden) select(i, false);
      else if (key === "Enter" || key === " ") toggle();
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
  });
  root.addEventListener("focusout", (event) => {
    if (!root.contains(event.relatedTarget)) select(last, false);
  });
}

export function createTrendChart({ series, metric, ambient, locale }) {
  const cost = metric === "costUSD";
  const dense = series.length > 7;
  const last = series.length - 1;
  const ticks = series.length === 24 ? [0, 6, 12, 18, 23]
    : Array.from({ length: 5 }, (_, i) => Math.round(last * i / 4));
  const zh = locale === "zh-CN";
  const root = document.createElement("div");
  root.className = "trend-chart";
  root.dataset.mode = ambient ? "ambient" : "bars";
  root.dataset.metric = metric;
  const numbers = series.map((item) => item[metric]).filter(Number.isFinite);
  const scale = ambient ? { y: lineScale(numbers) } : barScale(numbers, cost);
  const plot = svg("svg", { role: "group", class: "trend-chart-plot",
    "aria-label": zh ? (cost ? "费用估算趋势" : "Token 用量趋势") : (cost ? "Estimated cost trend" : "Token trend") });
  if (!ambient) {
    const axis = document.createElement("div");
    axis.className = "trend-chart-scale";
    axis.setAttribute("aria-hidden", "true");
    for (const tick of scale.ticks) {
      const label = document.createElement("span");
      label.textContent = tick;
      axis.append(label);
    }
    root.append(axis);
  }
  root.append(plot);
  const grid = ambient ? [10, 50, 90] : scale.ticks.map((_, i) => 100 * i / (scale.ticks.length - 1));
  for (const y of grid) {
    plot.append(svg("line", { class: "trend-chart-grid", x1: 0, x2: "100%", y1: y + "%", y2: y + "%" }));
  }
  const spread = ambient && last > 0;
  const cell = 100 / (spread ? last : series.length);
  const points = series.map((item, i) => ({
    x: cell * (spread ? i : i + 0.5),
    y: Number.isFinite(item[metric]) ? scale.y(item[metric]) : null,
  }));
  if (ambient) addCurve(plot, points);
  const summaries = series.map((item) => {
    const tokens = Number.isFinite(item.totalTokens) ? compact(item.totalTokens, 4) : "—";
    return `${tokens} ${zh ? "Token · 估算" : "tokens · Est."} ${estimate(item)}`;
  });
  const groups = points.map(({ x, y }, i) => {
    const item = series[i];
    const group = svg("g", { role: "button", "data-point": i, tabindex: i === last ? 0 : -1,
      "aria-label": item.title + (zh ? "，" : ", ") + summaries[i] });
    if (y == null) {
      group.append(svg("rect", { class: "trend-chart-gap", x: x + "%", y: "96%",
        transform: "translate(-3 0)", width: 6, height: 1.5 }));
    } else if (ambient) {
      const position = { cx: x + "%", cy: y + "%" };
      const hidden = dense && (points[i - 1]?.y != null || points[i + 1]?.y != null);
      group.append(svg("circle", { ...position, class: "trend-chart-halo", r: 10 }),
        svg("circle", { ...position, class: hidden ? "trend-chart-dot dense" : "trend-chart-dot", r: 2.6 }));
    } else if (item[metric] === 0) {
      group.append(svg("circle", { class: "trend-chart-bar", cx: x + "%", cy: y + "%", r: 2 }));
    } else {
      const width = Math.min(12, cell * (dense ? 0.67 : 0.56));
      const zero = scale.y(0);
      group.append(svg("rect", { class: "trend-chart-bar", x: (x - width / 2) + "%",
        y: Math.min(zero, y) + "%", width: width + "%", height: Math.abs(zero - y) + "%", rx: dense ? 2 : 4 }));
    }
    if (!dense || ticks.includes(i)) {
      const edge = (dense || spread) && (i === 0 || i === last);
      const label = svg("text", { x: (edge ? (i ? 100 : 0) : x) + "%", y: "100%", dy: "1.95em",
        dx: edge && ambient ? (i ? "1em" : "-1em") : 0, "text-anchor": edge ? (i ? "end" : "start") : "middle" });
      label.textContent = item.label;
      group.append(label);
    }
    // The two endpoints sit on the edge of the ambient plot. Include its padding in their tap targets.
    if (spread && (i === 0 || i === last)) {
      group.append(svg("rect", { x: i ? "100%" : "-1em", width: "1em", height: "100%", fill: "transparent" }));
    }
    const left = Math.max(0, x - cell / 2);
    group.append(svg("rect", { class: "trend-chart-hit", x: left + "%", y: 0,
      width: Math.min(100 - left, x + cell / 2 - left) + "%", height: "100%" }));
    plot.append(group);
    return group;
  });
  bindPoints(root, groups, series, summaries);
  return root;
}
