"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { contextFor, project, withFixture } = require("./fixture.js");

const usage = `Usage: node test/perf/demo.js [--output DIR] [--og FILE] [--readme DIR]

Test dashboard login, usage and pricing with a synthetic local ledger.
Provide --output to save the tested views as PNG screenshots.

Options:
  --output DIR   Save desktop and mobile screenshots.
  --readme DIR   Save reference PNG screenshots in English and Chinese.
  --og FILE      Save a 1200 × 630 PNG of the usage view for link previews.
  -h, --help     Show this help.`;

async function checkLayout(page, name) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  assert.ok(fits, name + " overflows the viewport");
}

async function checkCacheRing(page, cache) {
  const ring = cache.locator(".cache-view-ring svg");
  const tip = cache.locator(".cache-view-tip");
  const row = cache.locator(".cache-view-row").first();
  const name = await row.locator(".cache-view-name strong").textContent();
  const amount = await row.locator(".cache-view-volume strong").getAttribute("title");
  const share = await row.locator(".cache-view-volume small").textContent();
  const box = await ring.boundingBox();
  await ring.hover({ position: { x: box.width * .6, y: box.height * .115 } });
  await tip.waitFor();
  for (const value of [name, amount, share]) assert.ok((await tip.innerText()).includes(value));
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "hidden" });
  await page.mouse.move(1, 1);
  await row.focus();
  await tip.waitFor();
  assert.ok((await tip.innerText()).includes(amount));
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "hidden" });
}

async function checkBrand(page, dark = false) {
  // A wake-lock response can replace the mobile header. Read its styles in one turn.
  const mark = await page.evaluate(async () => {
    const visible = [...document.querySelectorAll(".brand")].filter(el => el.checkVisibility({ visibilityProperty: true }));
    if (visible.length !== 1) throw Error("Expected one visible dashboard brand");
    const [brand] = visible;
    const style = getComputedStyle(brand, "::before");
    const size = Math.min(parseFloat(style.width), parseFloat(style.height));
    const image = new Image();
    const url = style.backgroundImage.match(/^url\("(.+)"\)$/);
    if (!url) throw Error("Missing dashboard logo");
    image.src = url[1];
    await image.decode();
    return { file: new URL(image.src).pathname.split("/").at(-1), size };
  });
  assert.equal(mark.file, dark ? "favicon-dark.svg" : "favicon.svg");
  assert.ok(mark.size >= 28, "The cat logo must remain visible on narrow screens");
}

async function checkUsageCharts(page, minWidth) {
  await page.waitForFunction(({ minWidth }) => ["cost", "token"].every((name) => {
    const plot = document.getElementById(`${name}-chart`);
    const label = document.getElementById(`${name}-chart-value`);
    if (!plot || plot.getBoundingClientRect().width <= minWidth || !label?.textContent?.trim()) return false;
    if (plot.localName === "canvas") {
      const { width, height } = plot;
      if (width <= minWidth || height <= 0) return false;
      const pixels = plot.getContext("2d").getImageData(0, 0, width, height).data;
      for (let alpha = 3; alpha < pixels.length; alpha += 4) {
        if (pixels[alpha]) return true;
      }
      return false;
    }
    if (plot.localName !== "svg") return false;
    return Array.from(plot.querySelectorAll("[data-chart-series], .chart-token-bar, .chart-cost-line")).some((series) => {
      const { width, height } = series.getBBox();
      return width > 0 && height > 0 && series.getBoundingClientRect().width > 0 &&
        getComputedStyle(series).visibility === "visible";
    });
  }), { minWidth });
  for (const [id, title] of [["#token-chart", "Daily tokens"], ["#cost-chart", "Cumulative estimate"]]) {
    const chart = page.locator(id);
    assert.equal(await chart.getAttribute("tabindex"), "0");
    assert.equal(await page.getByRole("img", { name: title, exact: true }).count(), 1);
  }
}

async function checkUsageTypography(page) {
  const viewport = page.viewportSize();
  await page.locator('[data-preset="90d"]').click();
  await page.locator('[data-preset="90d"][aria-pressed="true"]').waitFor();
  await page.locator("#daily-details summary").click();
  for (const width of [320, 390, 1280, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    await checkLayout(page, "Usage " + width);
    if (width === 320) {
      const table = page.locator("#daily-details .table-scroll");
      if (await table.evaluate(el => el.scrollWidth > el.clientWidth)) {
        await table.press("ArrowRight");
        await page.waitForFunction(() => document.querySelector("#daily-details .table-scroll").scrollLeft > 0);
      }
    }
    const errors = await page.evaluate(() => {
      const errors = [];
      for (const plot of document.querySelectorAll(".plot-body")) {
        const bounds = plot.getBoundingClientRect();
        let right = bounds.left;
        for (const label of plot.querySelectorAll("text")) {
          const box = label.getBoundingClientRect();
          if (!box.width) continue;
          const matrix = label.getScreenCTM();
          if (Math.abs(matrix.a - matrix.d) > 0.01 || box.left < right - 1 ||
              box.right > bounds.right + 1 || box.bottom > bounds.bottom + 1) errors.push(label.textContent);
          right = box.right;
        }
        const ticks = plot.querySelectorAll(".chart-scale span");
        const grid = plot.querySelectorAll(".chart-grid");
        if (!ticks.length || ticks.length !== grid.length || right === bounds.left) errors.push("Missing axis");
        ticks.forEach((tick, index) => {
          const range = document.createRange();
          range.selectNodeContents(tick);
          const box = range.getBoundingClientRect();
          const line = grid[index].getBoundingClientRect();
          if (!box.width || box.left < bounds.left - 1 || box.right > line.left ||
              box.top < bounds.top - 1 || box.bottom > bounds.bottom ||
              Math.abs((box.top + box.bottom) / 2 - line.top) > 3) errors.push(tick.textContent);
        });
      }
      for (const cell of document.querySelectorAll(".source-table td.numeric, .daily-table td, .totals dd")) {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const lines = Array.from(range.getClientRects()).filter(box => box.width > 1 && box.height > 1);
        if (new Set(lines.map(line => Math.round(line.top))).size > 1 && !cell.children.length) {
          errors.push(cell.textContent);
        }
        if (cell.scrollHeight > cell.clientHeight + 1 && cell.matches(".totals dd")) errors.push(cell.id);
      }
      return errors;
    });
    assert.deepEqual(errors, [], "Clipped, stretched or split usage values at " + width);
  }
  await page.setViewportSize(viewport);
  await page.locator("#daily-details summary").click();
  await page.locator('#token-chart [data-chart-index="20"] rect').hover();
  for (const id of ["cost", "token"]) {
    assert.equal(await page.locator(`#${id}-chart .selected-point`).getAttribute("data-chart-index"), "20");
  }
  await page.locator('[data-preset="30d"]').click();
  await page.locator('[data-preset="30d"][aria-pressed="true"]').waitFor();
}

async function checkPriceTypography(page) {
  const viewport = page.viewportSize();
  for (const width of [390, 929, 1280, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    await checkLayout(page, "Prices " + width);
    const contained = await page.locator("#price-pagination .arrow").evaluateAll(buttons =>
      buttons.length === 2 && buttons.every(button => {
        const frame = button.getBoundingClientRect();
        const icon = button.querySelector("span").getBoundingClientRect();
        return icon.width > 0 && icon.left >= frame.left && icon.right <= frame.right &&
          icon.top >= frame.top && icon.bottom <= frame.bottom;
      }));
    assert.ok(contained, "Price arrows must fit their buttons at " + width);
    if (width >= 929) {
      const headers = page.locator(".prices-table thead th");
      assert.ok(await headers.evaluateAll(cells => cells.every(cell => cell.scrollWidth <= cell.clientWidth + 1)),
        "Rate headings overflow at " + width);
      assert.equal(await page.locator(".rate-cell").first().evaluate(cell => getComputedStyle(cell).textAlign), "right");
    }
  }
  await page.setViewportSize(viewport);
  await page.locator("#price-next").click();
  await page.locator("#price-range").filter({ hasText: /^41–/ }).waitFor();
  await page.locator("#price-previous").click();
  await page.locator("#price-range").filter({ hasText: /^1–40 / }).waitFor();
}

async function checkChartKeyboard(page) {
  const chart = page.locator("#token-chart");
  const label = page.locator("#token-chart-value");
  const latest = await label.textContent();
  await chart.press("ArrowLeft");
  await page.waitForFunction((last) => document.getElementById("token-chart-value").textContent !== last, latest);
  assert.match(await page.locator("#chart-announcement").textContent(), /\d{4}-\d{2}-\d{2}.*tokens/i);
  if (await chart.evaluate((element) => element.localName === "svg")) {
    assert.equal(await chart.locator(".selected-point").count(), 1);
  }
  await chart.press("End");
  await page.waitForFunction((last) => document.getElementById("token-chart-value").textContent === last, latest);
  await chart.blur();
}

async function checkHourlyCharts(page, output) {
  const viewport = page.viewportSize();
  const chart = page.locator("#token-chart");
  const active = preset => page.locator(`[data-preset="${preset}"][aria-pressed=true]`).waitFor();
  await page.locator('[data-preset="today"]').click();
  await active("today");
  const hour = (await page.locator("#usage-as-of time").getAttribute("datetime")).slice(11, 13);
  assert.equal(await page.locator("#token-chart-title").innerText(), "Hourly tokens");
  assert.equal(await chart.locator(".selected-point").getAttribute("data-hour"), hour + ":00");
  assert.equal(await chart.locator("[data-chart-index]").count(), 24);
  assert.equal(await page.locator("#cost-chart-value").innerText(),
    hour + ":00 · " + await page.locator("#total-cost").innerText());
  assert.equal(await page.locator("#chart-error").isVisible(), false);
  await capture(page, output, "usage-today");
  await page.locator("#date-previous").click();
  await active("yesterday");
  await page.locator("#daily-label").click();
  assert.equal(await page.locator("#daily-rows tr").count(), 24);
  assert.equal(await page.locator("#daily-rows th").last().innerText(), "23:00");
  const total = await page.locator("#daily-rows tr td:first-of-type").evaluateAll(cells =>
    cells.reduce((sum, cell) => sum + Number(cell.textContent.replaceAll(",", "")), 0));
  assert.equal(total, Number((await page.locator("#total-tokens").innerText()).replaceAll(",", "")));
  await page.locator("#daily-label").click();
  await chart.press("Home");
  await chart.press("ArrowRight");
  assert.match(await page.locator("#chart-announcement").textContent(), /\d{4}-\d{2}-\d{2} 01:00, cumulative/);
  await chart.locator('[data-chart-index="12"] rect').hover();
  for (const key of ["cost", "token"]) {
    assert.match(await page.locator(`#${key}-chart-value`).innerText(), /^12:00 · /);
    assert.equal(await page.locator(`#${key}-chart .selected-point`).count(), 1);
  }
  await chart.press("End");
  await chart.blur();
  for (const language of ["zh-CN", "en"]) {
    await page.locator("#appearance summary").click();
    await page.locator("#language").selectOption(language);
    await page.locator("#language").press("Escape");
    await page.getByRole("img", { name: language === "en" ? "Hourly tokens" : "每小时 Token" }).waitFor();
    for (const width of [320, 390, 929, 1280, 2560]) {
      await page.setViewportSize({ width, height: width === 2560 ? 1440 : 900 });
      await checkLayout(page, "Hourly usage " + width);
      for (const plot of [chart, page.locator("#cost-chart")]) {
        const ticks = await plot.locator("text:visible").evaluateAll(labels =>
          labels.map(label => ({ label: label.textContent, ...label.getBoundingClientRect().toJSON() })));
        assert.deepEqual([ticks[0].label, ticks.at(-1).label], ["00:00", "23:00"]);
        assert.ok(ticks.every((tick, i) => i === 0 || tick.left > ticks[i - 1].right), "Hourly labels at " + width);
      }
      await capture(page, output, `usage-yesterday-${language}-${width}`);
    }
  }
  await page.setViewportSize(viewport);
  await page.locator("#date-next").click();
  await active("today");
  await page.locator('[data-preset="yesterday"]').click();
  await active("yesterday");
  assert.equal(await page.locator("#daily-label").innerText(), "Hourly breakdown");
}

async function capture(page, output, name) {
  if (output) await page.screenshot({ path: path.join(output, name + ".png"), animations: "disabled" });
}

async function checkPriceReview(page, output) {
  const viewport = page.viewportSize();
  const filter = page.locator("#price-filter");
  assert.match(await filter.innerText(), /2/);
  for (const [width, height] of [[2560, 1440], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await checkLayout(page, "Price review " + width);
    await capture(page, output, "prices-" + width);
  }
  await filter.click();
  await page.locator("#price-filter[aria-pressed=true]").waitFor();
  assert.equal(await page.locator("#price-rows tr").count(), 2);
  await page.locator('[data-price-link="example/preview"]').click();
  const confirm = page.locator('#price-link-dialog button[name="confirm"]');
  const target = page.locator('input[name="aliasOf"][value="glm-5.3"]');
  await page.locator('#price-link-dialog input[type=radio]').first().waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await checkLayout(page, "Price link dialog");
  await capture(page, output, "link-narrow");
  await page.setViewportSize(viewport);
  await page.locator("#price-link-search").fill("glm-5.3");
  await target.check();
  await capture(page, output, "link-selected");
  await confirm.click();
  await page.locator('[data-price-link="example/preview"]').waitFor({ state: "detached" });
  await page.locator("#reprice").waitFor();
  await page.locator('[data-price-edit="example/custom"]').click();
  await page.locator("#price-dialog[open]").waitFor();
  assert.equal(await page.locator("#model-name").inputValue(), "example/custom");
  await page.locator("#price-input").fill("0");
  await page.locator("#price-output").fill("2.5");
  await page.locator('#price-form [type=submit]').click();
  await page.locator("#no-prices").waitFor();
  await filter.click();
  await page.locator('[data-price-link="example/preview"]').waitFor();
  assert.equal(await filter.isHidden(), true);
  const linked = page.locator("#price-rows tr").filter({ hasText: "example/preview" });
  assert.match(await linked.innerText(), /glm-5\.3/);
  await linked.locator("[data-price-edit]").click();
  await page.locator("#unlink-note").waitFor();
  await page.keyboard.press("Escape");
}

async function exercise(browser, endpoint, { output, og } = {}) {
  const { base, password } = endpoint;
  const desktop = await contextFor(browser, { base }, { viewport: { width: 1280, height: 900 } });
  const page = await desktop.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const response = await page.goto(base);
    assert.ok(response?.ok());
    assert.match(await response.headerValue("content-security-policy"), /script-src 'self'/);
    await page.locator('[data-ready="login"] #password').waitFor();
    await checkBrand(page);
    await capture(page, output, "login");
    await page.locator("#password").fill(password);
    await page.locator("#login-button").click();
    await page.locator('[data-ready="dashboard"] #total-tokens').waitFor();
    assert.ok(await page.locator("#phone-qr").isHidden(), "Loopback HTTP must not offer phone scanning");
    assert.match(await page.locator("#total-tokens").innerText(), /[1-9]/);
    assert.match(await page.locator("#total-cost").innerText(), /\$[0-9]/);
    await checkUsageCharts(page, 300);
    await checkChartKeyboard(page);
    await checkHourlyCharts(page, output);
    await page.locator('[data-preset="today"]').click();
    await page.locator('[data-preset="today"][aria-pressed="true"]').waitFor();
    await page.locator("#usage-cache-summary summary").click();
    await page.locator("#usage-cache-summary[open]").waitFor();
    const cache = page.locator("#usage-cache-analysis");
    const cacheRow = cache.locator('[data-cache-action="open"]').first();
    await cacheRow.waitFor();
    const savings = /net savings|cache savings|without caching|净省|无缓存估算/i;
    assert.doesNotMatch(await page.locator("#usage-cache-summary").innerText(), savings);
    assert.doesNotMatch(await cache.innerText(), savings);
    assert.doesNotMatch(await cache.innerText(), /Cache writes/);
    for (const width of [2560, 1280]) {
      await page.setViewportSize({ width, height: width === 1280 ? 900 : 1440 });
      await cache.evaluate(el => el.scrollIntoView({ block: "center" }));
      await checkLayout(page, "Desktop cache at " + width);
      await capture(page, output, "desktop-cache-" + width);
    }
    await checkCacheRing(page, cache);
    await cache.locator('[data-cache-action="dimension"][data-cache-key="agent"]').click();
    await checkCacheRing(page, cache);
    await cacheRow.click();
    await cache.locator('[data-cache-action="clear"]').waitFor();
    await cacheRow.click();
    const sessionView = page.locator("#sessions");
    await sessionView.locator(".session-row").first().click();
    await sessionView.locator('[data-session-metric="tokens"]').waitFor();
    const filters = sessionView.locator("#session-scope .session-filters");
    assert.equal(await filters.locator("#session-device").count(), 1);
    assert.ok(await filters.locator('[data-session-control="agent"]').inputValue());
    assert.ok(await filters.locator('[data-session-control="model"]').inputValue());
    const sort = sessionView.getByRole("radiogroup", { name: "Session sort" });
    const radios = sort.locator('input[type="radio"][data-session-control="sort"]');
    const checkedSort = () => sort.locator("input:checked").inputValue();
    assert.equal(await filters.locator(".session-sort").count(), 0);
    assert.deepEqual(await radios.evaluateAll(inputs => inputs.map(input => input.value)), ["latest", "cost", "tokens"]);
    assert.ok(await sort.getByRole("radio", { name: "Recent activity" }).isChecked());
    const totals = sessionView.locator(".session-list-summary");
    const filtered = await totals.innerText();
    assert.equal(await totals.locator("strong").count(), 5);
    assert.equal(parseInt(await totals.locator("strong").first().textContent()), await sessionView.locator(".session-row").count());
    await sort.locator("label").filter({ hasText: "Highest cost" }).click();
    assert.equal(await checkedSort(), "cost");
    await page.keyboard.press("ArrowRight");
    assert.equal(await checkedSort(), "tokens");
    assert.equal(await sort.locator("input:focus").inputValue(), "tokens");
    assert.equal(await totals.innerText(), filtered);
    await page.keyboard.press("ArrowLeft");
    assert.equal(await checkedSort(), "cost");
    assert.equal(await sort.locator("input:focus").inputValue(), "cost");
    const list = await sessionView.locator(".session-list").elementHandle();
    await sessionView.locator(".session-row").first().click();
    await sessionView.locator('[data-session-metric="tokens"]').waitFor();
    assert.equal(await list.evaluate(node => node.isConnected), true);
    assert.equal(await totals.innerText(), filtered);
    assert.doesNotMatch(await sessionView.innerText(), savings);
    assert.equal(await sessionView.locator("[data-session-tab]").count(), 0);
    assert.equal(await page.locator('#nav [aria-current="page"]').getAttribute("href"), "#sessions");
    assert.ok(await page.locator(".session-row").count() > 0);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('#sessions [data-session-preset="7d"]').click();
    await page.locator('#session-device').selectOption({ label: "Mac mini" });
    await sessionView.locator(".session-row").first().click();
    for (const kind of ["tokens", "timing", "context"]) {
      const metric = sessionView.locator('[data-session-metric="' + kind + '"]');
      const chart = metric.locator("svg.session-pie");
      await chart.waitFor();
      assert.ok(await chart.locator("path[data-slice]").count() >= 2, kind + " has proportionate slices");
      assert.equal(await chart.locator("text").count(), 0);
      assert.ok(await metric.locator(".session-parts button").first().isVisible());
      assert.ok(await metric.locator(".session-pie-tip").isHidden());
    }
    const contextMetric = sessionView.locator('[data-session-metric="context"]');
    const contextPie = contextMetric.locator("svg.session-pie");
    const contextTip = contextMetric.locator(".session-pie-tip");
    const pieBox = await contextPie.boundingBox();
    await page.locator("#session-device").focus();
    await contextPie.hover({ position: { x: pieBox.width * .75, y: pieBox.height * .5 } });
    await contextTip.waitFor();
    assert.match(await contextTip.innerText(), /^(Used|Remaining) · [\d,]+ tokens · [\d.]+%$/);
    await page.keyboard.press("Escape");
    await contextTip.waitFor({ state: "hidden" });
    // Both positions can be in the same slice. Re-enter it after Escape.
    await page.mouse.move(2, 2);
    await contextPie.hover({ position: { x: pieBox.width * .25, y: pieBox.height * .5 } });
    await contextTip.waitFor();
    const firstPart = sessionView.locator('[data-session-metric="tokens"] .session-part').first();
    await firstPart.focus();
    await page.mouse.move(2, 2);
    const tokenTip = sessionView.locator('[data-session-metric="tokens"] .session-pie-tip');
    assert.ok(await tokenTip.isVisible());
    assert.equal(await tokenTip.innerText(), await firstPart.getAttribute("aria-label"));
    await contextTip.waitFor({ state: "hidden" });
    const remaining = contextMetric.getByRole("button", { name: /^Remaining · / });
    await remaining.focus();
    await contextTip.waitFor();
    assert.equal(await contextTip.innerText(), await remaining.getAttribute("aria-label"));
    await page.keyboard.press("Escape");
    await contextTip.waitFor({ state: "hidden" });
    assert.ok(await contextPie.isVisible());
    for (const width of [1280, 2560]) {
      await page.setViewportSize({ width, height: width === 1280 ? 900 : 1440 });
      await sessionView.locator(".session-charts").scrollIntoViewIfNeeded();
      await checkLayout(page, "Desktop sessions at " + width);
      await capture(page, output, "sessions-" + width);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    const beforePreview = await totals.innerText();
    const nav = page.locator("#nav a");
    assert.deepEqual(await nav.evaluateAll(links => links.map(a => a.hash)),
      ["#usage", "#sessions", "#prices", "#sources", "#settings", "#mobile"]);
    const positions = () => nav.evaluateAll(links => links.map(a => Math.round(a.getBoundingClientRect().x)));
    const before = await positions();
    await page.locator('#nav [href="#mobile"]').click();
    await page.locator('#mobile-preview [data-ready="mobile"]').waitFor();
    assert.deepEqual(await positions(), before);
    await checkLayout(page, "Desktop mobile preview");
    await capture(page, output, "desktop-mobile-preview");
    await page.setViewportSize({ width: 2560, height: 1440 });
    await checkLayout(page, "Wide mobile preview");
    await capture(page, output, "desktop-mobile-preview-2560");
    await page.setViewportSize({ width: 1280, height: 900 });
    const preview = page.locator("#mobile-preview");
    await preview.getByRole("button", { name: "View sessions", exact: true }).click();
    await preview.locator(".session-phone .session-row").first().waitFor();
    const previewFilters = preview.locator(".session-filters");
    assert.equal(await preview.locator('[data-action="devices"]').count(), 1);
    assert.equal(await previewFilters.locator('[data-session-control="agent"]').count(), 1);
    assert.equal(await previewFilters.locator('[data-session-control="model"]').count(), 1);
    const previewTotals = preview.locator(".session-list-summary");
    const previewTotal = await previewTotals.innerText();
    await preview.locator(".session-sort label").filter({ hasText: "Most tokens" }).click();
    assert.equal(await preview.locator(".session-sort input:checked").inputValue(), "tokens");
    assert.equal(await previewTotals.innerText(), previewTotal);
    await previewFilters.locator('[data-action="devices"]').click();
    await preview.locator('dialog[open] [data-action="device"]').filter({ hasText: "Mac mini" }).waitFor();
    assert.deepEqual(await positions(), before);
    await page.locator('#nav [href="#sessions"]').click();
    await sessionView.locator(".session-row").first().waitFor();
    assert.equal(await page.locator("#session-device option:checked").textContent(), "Mac mini");
    assert.equal(await totals.innerText(), beforePreview);
    assert.equal(await checkedSort(), "cost");
    assert.equal(await page.locator('#sessions [data-session-preset="7d"]').getAttribute("aria-pressed"), "true");
    await page.locator('#nav [href="#usage"]').click();
    await cacheRow.waitFor();
    assert.equal(await page.locator('[data-preset="today"]').getAttribute("aria-pressed"), "true");
    await page.locator('[data-preset="30d"]').click();
    await page.locator('[data-ready="dashboard"] [data-preset="30d"][aria-pressed="true"]').waitFor();
    await checkUsageCharts(page, 300);
    await checkChartKeyboard(page);
    await checkUsageTypography(page);
    await checkLayout(page, "Desktop usage");
    await checkBrand(page);
    await capture(page, output, "usage");
    if (og) {
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 1200, height: 630 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.screenshot({ path: og, animations: "disabled" });
      await page.setViewportSize(viewport);
    }
    await page.locator('#nav a[href="#prices"]').click();
    await page.locator('[data-ready="prices"] #price-rows tr').first().waitFor();
    assert.equal(await page.title(), "账房猫");
    await checkPriceTypography(page);
    let priceReads = 0;
    function countPrices(request) {
      if (new URL(request.url()).pathname === "/api/v1/prices") priceReads++;
    }
    page.on("request", countPrices);
    await page.locator("#appearance summary").click();
    for (const language of ["zh-CN", "en", "zh-CN"]) {
      await page.locator("#language").selectOption(language);
      await page.locator('[data-ready="prices"] #price-rows tr').first().waitFor();
      assert.equal(await page.title(), "账房猫");
    }
    await page.locator("#language").press("Escape");
    page.off("request", countPrices);
    assert.equal(priceReads, 0, "A language change must reuse the displayed prices");
    await checkLayout(page, "Desktop prices");
    await capture(page, output, "prices");
    await page.locator("#add-price").click();
    await page.locator("dialog#price-dialog[open]").waitFor();
    await capture(page, output, "price-dialog");
    await page.keyboard.press("Escape");
    await page.locator("dialog#price-dialog").waitFor({ state: "hidden" });
    await checkPriceReview(page, output);
    await page.locator("#appearance summary").click();
    await page.locator("#language").selectOption("en");
    await page.locator("#language").press("Escape");

    await page.locator('#nav a[href="#usage"]').click();
    await page.locator('[data-ready="dashboard"] #total-tokens').waitFor();
    page.setDefaultTimeout(7000);
    await require("./management.js").checkManagement(page, (name) => capture(page, output, name), checkLayout);

    await require("./mobile.js").checkMobile(browser, endpoint,
      (page, name) => capture(page, output, name), checkLayout, checkBrand);
    await require("./phone.js").checkPhone(browser, endpoint,
      (page, name) => capture(page, output, name), checkLayout);
    assert.deepEqual(errors, [], "dashboard emitted JavaScript errors");
  } finally {
    await desktop.close();
  }
}

async function readmeScreens(browser, endpoint, output) {
  fs.mkdirSync(output, { recursive: true });
  for (const locale of ["en-US", "zh-CN"]) {
    const file = name => name + (locale === "zh-CN" ? ".zh" : "");
    const desktop = await contextFor(browser, endpoint, { locale, viewport: { width: 1280, height: 1054 } });
    const phone = await contextFor(browser, endpoint, { locale, viewport: { width: 390, height: 844 },
      isMobile: true, hasTouch: true, deviceScaleFactor: 2, permissions: ["screen-wake-lock"] });
    try {
      const page = await desktop.newPage();
      await page.goto(endpoint.base);
      await page.locator('#usage-cache-analysis [data-cache-action="open"]').first().waitFor();
      // Preserve the published image dimensions while including the cache chart.
      await page.evaluate(() => { document.documentElement.style.zoom = "0.865"; });
      await capture(page, output, file("usage"));
      const mobile = await phone.newPage();
      await mobile.goto(endpoint.base);
      await mobile.locator('[data-ready="mobile"]').waitFor();
      await capture(mobile, output, file("usage-mobile"));
      await mobile.locator('[data-action="sessions"]').tap();
      await mobile.locator(".session-row").filter({ hasText: "Mac mini" }).filter({ hasText: "Codex" }).first().tap();
      await mobile.locator('[data-session-metric="context"]').waitFor();
      await mobile.locator('[data-session-metric="timing"]').waitFor();
      await mobile.locator(".session-detail .cache-summary summary").tap();
      await capture(mobile, output, file("usage-details"));
      await mobile.locator('[data-session-command="back"]').tap();
      await mobile.locator('[data-action="period"][data-value="7d"]').tap();
      await mobile.locator('[data-action="ambient"]').tap();
      await mobile.setViewportSize({ width: 844, height: 390 });
      await mobile.locator(".trend-chart-line").waitFor();
      await capture(mobile, output, file("usage-display"));
    } finally {
      await Promise.all([desktop.close(), phone.close()]);
    }
  }
}

async function runDemo({ output, og, readme } = {}) {
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  try {
    if (output) fs.mkdirSync(output, { recursive: true });
    if (og) fs.mkdirSync(path.dirname(path.resolve(og)), { recursive: true });
    await withFixture(project, { demo: true }, async endpoint => {
      if (readme) await readmeScreens(browser, endpoint, readme);
      await exercise(browser, endpoint, { output, og });
    });
    console.log("Dashboard smoke passed: login, usage, prices, source scans, API tokens, mobile usage, always-on display, offline launch and reconnect.");
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  (async () => {
    const { values } = parseArgs({ options: {
      output: { type: "string" }, readme: { type: "string" }, og: { type: "string" }, help: { type: "boolean", short: "h" },
    } });
    if (values.help) return console.log(usage);
    await runDemo(values);
  })().catch((error) => {
    console.error(error.message);
    if (error.code?.startsWith("ERR_PARSE_ARGS_")) console.error(usage);
    process.exitCode = 1;
  });
}

module.exports = { runDemo };
