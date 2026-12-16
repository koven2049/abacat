"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createTrendChart } = require("../dashboard/public/mobile-chart.mjs");

// Exercise the module's DOM contract without a browser or a runtime dependency.
class Element extends EventTarget {
  children = [];
  attrs = {};
  dataset = {};
  constructor(tag) { super(); this.tag = tag; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  focus() { document.activeElement = this; }
  findAll(tag) {
    return [this, ...this.children.flatMap((child) => child.findAll(tag))].filter((child) => child.tag === tag);
  }
  key(key) { this.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key })); }
}

function render(values, { ambient = false, locale = "en", metric = "costUSD" } = {}) {
  const series = values.map((value, i) => ({
    label: String(i).padStart(2, "0"), title: `<day ${i}>`, totalTokens: 100 + i,
    costUSD: value, costPartial: i === 0,
  }));
  const chart = createTrendChart({ series, metric, ambient, locale });
  const points = chart.findAll("g").filter((node) => node.attrs["data-point"] != null);
  assert.deepEqual(points.map((point) => point.attrs["data-point"]), series.map((_, i) => String(i)));
  assert.doesNotMatch(JSON.stringify(chart), /NaN|Infinity|"style":/);
  return { chart, points, tip: chart.children.at(-1) };
}

test.before(() => {
  global.document = {
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
  };
});
test.after(() => { delete global.document; });

test("mobile trend shows both metrics, marks partial estimates and supports keyboard navigation", () => {
  const { chart, points, tip } = render([0.0042, null, 0, 4, 2, 1, 8], { locale: "zh-CN" });
  assert.equal(tip.hidden, true);
  assert.equal(chart.findAll("text").length, 7);
  assert.equal(points[6].attrs.tabindex, "0");
  assert.equal(points[1].findAll("rect")[0].attrs.class, "trend-chart-gap");
  assert.equal(points[2].findAll("circle")[0].attrs.class, "trend-chart-bar");
  points[0].dispatchEvent(new Event("click"));
  assert.equal(tip.hidden, false);
  assert.equal(tip.findAll("span")[0].textContent, "<day 0>");
  assert.match(tip.findAll("strong")[0].textContent, /100 Token.*\$0\.0042\*/);
  points[0].key("ArrowRight");
  assert.equal(document.activeElement, points[1]);
  assert.match(tip.findAll("strong")[0].textContent, /101 Token.*—/);
  points[1].key("ArrowRight");
  assert.match(tip.findAll("strong")[0].textContent, /102 Token.*\$0\.00/);
  points[2].key("End");
  assert.equal(document.activeElement, points[6]);
  points[6].key("Escape");
  assert.equal(tip.hidden, true);
  points[6].key("Enter");
  assert.equal(tip.hidden, false);
});

test("ambient trend splits missing hours, preserves isolated values and limits tick labels", () => {
  const values = [1, 2, null, 3, null, 4, 5, ...Array(17).fill(null)];
  const { chart, points } = render(values, { ambient: true });
  assert.deepEqual(chart.findAll("text").map((item) => item.textContent), ["00", "06", "12", "18", "23"]);
  const lines = chart.findAll("path").filter((path) => path.attrs.class === "trend-chart-line");
  assert.equal(lines.length, 2);
  assert.ok(lines.every((path) => (path.attrs.d.match(/C/g) ?? []).length === 1));
  assert.equal(points[2].findAll("circle").length, 0);
  assert.ok(points[3].findAll("circle").length > 0);
  assert.match(points[0].attrs["aria-label"], /100.*\$1\.00\*/);
});

test("30-day bars and ambient lines limit tick labels but keep every day selectable", () => {
  const values = Array.from({ length: 30 }, (_, i) => i + 1);
  for (const ambient of [false, true]) {
    const { chart, points, tip } = render(values, { ambient });
    const labels = chart.findAll("text").map(item => item.textContent);
    assert.ok(labels.length >= 4 && labels.length <= 6);
    assert.equal(labels[0], "00");
    assert.equal(labels.at(-1), "29");
    points.forEach((point, i) => {
      point.dispatchEvent(new Event("click"));
      assert.equal(tip.hidden, false);
      assert.equal(tip.findAll("span")[0].textContent, `<day ${i}>`);
      assert.ok(tip.findAll("strong")[0].textContent.includes(`$${values[i]}.00`));
    });
  }
});

test("today centers its first hour and keeps both endpoints visible as the day progresses", () => {
  for (const ambient of [false, true]) {
    for (let hours = 1; hours <= 25; hours++) {
      const { chart, points } = render(Array(hours).fill(1), { ambient });
      const labels = chart.findAll("text");
      assert.equal(labels[0].textContent, "00");
      assert.equal(labels.at(-1).textContent, String(hours - 1).padStart(2, "0"));
      if (hours === 1) assert.equal(labels[0].attrs.x, "50%");
      if (hours > 7) assert.equal(labels.length, 5);
      assert.equal(points.length, hours);
    }
  }
});

test("tiny, signed, flat and very large trend values have finite coordinates", () => {
  for (const ambient of [false, true]) {
    for (const values of [Array(7).fill(0), Array(7).fill(null), Array(7).fill(Number.MIN_VALUE),
      [Number.MAX_VALUE, 0, -1, null, -Number.MAX_VALUE, 1e-8, 1.2]]) {
      render(values, { ambient });
    }
  }
});

test("token mode keeps unpriced usage visible without fabricating a cost", () => {
  const { chart, points } = render([0.01, null, 2, 3, 4, 5, 6], { metric: "totalTokens" });
  assert.equal(chart.dataset.metric, "totalTokens");
  assert.equal(points[1].findAll("rect")[0].attrs.class, "trend-chart-bar");
  assert.match(points[1].attrs["aria-label"], /101 tokens · Est. —/);
  assert.match(points[0].attrs["aria-label"], /100 tokens · Est. \$0\.01\*/);
});
