"use strict";

const assert = require("node:assert/strict");
const { contextFor } = require("./fixture.js");

// These transitions reload the same URL. Check the title on the new document.
async function checkReload(page, action, view) {
  await Promise.all([page.waitForEvent("domcontentloaded"), action()]);
  await page.locator(`[data-ready="${view}"]`).waitFor();
  assert.equal(await page.title(), "账房猫");
}

async function checkMobile(browser, endpoint, capture, checkLayout, checkBrand) {
  await checkMobileAnalysis(browser, endpoint, capture);
  await checkAndroid(browser, endpoint, checkLayout);
  await checkMidnight(browser, endpoint, checkLayout);
  await checkRecovery(browser, endpoint);
  await checkAgentModelData(browser, endpoint, checkLayout);
  const portrait = { width: 390, height: 844 };
  const landscape = { width: 844, height: 390 };
  const context = await contextFor(browser, endpoint, {
    viewport: portrait, hasTouch: true, isMobile: true, permissions: ["screen-wake-lock"],
  });
  const errors = [];
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => {
    if (/Content Security Policy/i.test(message.text())) errors.push(message.text());
  });
  const writes = [];
  page.on("request", req => { if (req.method() !== "GET") writes.push(new URL(req.url()).pathname); });
  const action = (key, value) => page.locator(`[data-action="${key}"]` +
    (value === undefined ? "" : `[data-value="${value}"]`)).filter({ visible: true }).first();
  const tap = (key, value) => action(key, value).tap();
  const tokens = () => page.locator("#total-tokens").textContent();
  const ready = () => page.locator('[data-ready="mobile"] #total-tokens').waitFor();
  const point = i => page.locator(`[data-point="${i}"]`);
  const points = () => page.locator("[data-point]").count();
  const choose = async (key, value) => {
    await tap(key === "rank" ? "ranking" : "periods");
    const dialog = page.locator("dialog[open]");
    assert.equal(await dialog.locator('[data-action="done"], .icon-button').count(), 0);
    await dialog.locator(`[data-action="${key}"][data-value="${value}"]`).tap();
    await dialog.waitFor({ state: "detached" });
  };
  try {
    const usage = page.waitForResponse(response => response.url().includes("/usage?format=mobile"));
    const response = await page.goto(endpoint.base);
    assert.equal(response.headers()["cache-control"], "private, no-store");
    assert.equal((await usage).headers()["content-encoding"], "br");
    await ready();
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    async function checkInstallName(name) {
      const cdp = await context.newCDPSession(page);
      const manifest = await cdp.send("Page.getAppManifest");
      assert.deepEqual(manifest.errors, []);
      const app = JSON.parse(manifest.data);
      assert.equal(app.name, name);
      assert.equal(app.short_name, name);
      assert.equal(await page.locator('meta[name="apple-mobile-web-app-title"]').getAttribute("content"), name);
      assert.equal(app.display, "standalone");
      const launch = new URL(app.start_url, manifest.url);
      assert.equal(launch.href, endpoint.base + "/");
      assert.deepEqual((await cdp.send("Page.getInstallabilityErrors")).installabilityErrors, []);
      await cdp.detach();
      return launch;
    }
    const launch = await checkInstallName("Abacat");
    assert.equal(await tokens(), "12.86M");
    assert.equal(await page.locator("#total-cost").textContent(), "$46.28");
    const todayHours = await points();
    assert.ok(todayHours >= 1 && todayHours <= 24);
    assert.equal(await page.locator(".rank-row").count(), 3);
    await checkLayout(page, "Mobile overview");
    await checkBrand(page);
    await capture(page, "usage-mobile");
    await page.locator("#mobile-cache-summary summary").tap();
    await page.locator("#mobile-cache-summary[open]").waitFor();
    const savings = /net savings|cache savings|without caching|净省|无缓存估算/i;
    assert.doesNotMatch(await page.locator("#mobile-cache-summary").innerText(), savings);
    assert.deepEqual(await page.evaluate(() => performance.getEntriesByType("resource")
      .filter(item => /\/(cache|session)-view\.mjs$/.test(item.name)).map(item => item.name)), []);
    await tap("detail-section", "cache");
    const cache = page.locator(".cache-view-mobile");
    const firstCache = cache.locator('[data-cache-action="open"]').first();
    await firstCache.waitFor();
    assert.doesNotMatch(await cache.innerText(), savings);
    await checkLayout(page, "Mobile cache analysis");
    await capture(page, "mobile-cache");
    const ring = cache.locator(".cache-view-ring svg");
    const cacheTip = cache.locator(".cache-view-tip");
    const ringBox = await ring.boundingBox();
    await ring.tap({ position: { x: ringBox.width * .6, y: ringBox.height * .115 } });
    await cacheTip.waitFor();
    assert.ok((await cacheTip.innerText()).includes(await firstCache.locator(".cache-view-name strong").textContent()));
    assert.match(await cacheTip.innerText(), /[\d.]+%/);
    await cache.locator("h2").tap();
    await cacheTip.waitFor({ state: "hidden" });
    await firstCache.tap();
    await cache.locator('[data-cache-action="clear"]').waitFor();
    await firstCache.tap();
    await page.locator(".session-phone .session-row").first().waitFor();
    assert.ok(await page.locator('.session-phone [data-session-control="agent"]').inputValue());
    assert.ok(await page.locator('.session-phone [data-session-control="model"]').inputValue());
    await tap("overview");
    await tap("sessions");
    const sessionRows = page.locator(".session-phone .session-row");
    await sessionRows.first().waitFor();
    const summary = page.locator(".session-phone .session-list-summary");
    const total = await summary.innerText();
    assert.equal(await summary.locator("strong").count(), 5);
    assert.equal(parseInt(await summary.locator("strong").first().textContent()), await sessionRows.count());
    await sessionRows.filter({ hasText: "Mac mini" }).filter({ hasText: "Codex" }).first().tap();
    const contextMetric = page.locator('.session-phone [data-session-metric="context"]');
    const contextPie = contextMetric.locator("svg.session-pie");
    const contextTip = contextMetric.locator(".session-pie-tip");
    await contextPie.waitFor();
    assert.equal(await page.locator(".session-phone svg.session-pie").count(), 3);
    assert.ok(await contextTip.isHidden());
    const pieBox = await contextPie.boundingBox();
    await contextPie.tap({ position: { x: pieBox.width * .75, y: pieBox.height * .5 } });
    await contextTip.waitFor();
    assert.match(await contextTip.innerText(), /^(Used|Remaining) · [\d,]+ tokens · [\d.]+%$/);
    await contextMetric.locator("h3").tap();
    await contextTip.waitFor({ state: "hidden" });
    const used = contextMetric.getByRole("button", { name: /^Used · / });
    await used.tap();
    await contextTip.waitFor();
    assert.equal(await contextTip.innerText(), await used.getAttribute("aria-label"));
    await page.locator(".session-phone .session-title").tap();
    await contextTip.waitFor({ state: "hidden" });
    assert.doesNotMatch(await page.locator(".session-phone .session-detail").innerText(), savings);
    await capture(page, "mobile-session");
    assert.equal(await page.locator("[data-session-tab]").count(), 0);
    await checkLayout(page, "Mobile session detail");
    await page.locator('[data-session-command="back"]').tap();
    await sessionRows.first().waitFor();
    assert.equal(await summary.innerText(), total);
    await tap("period", "7d");
    const distantSession = sessionRows.nth(30);
    await distantSession.scrollIntoViewIfNeeded();
    const distantId = await distantSession.getAttribute("data-session-id");
    const sessionScroll = () => page.locator(".mobile-scroll").evaluate(element => element.scrollTop);
    const listOffset = await sessionScroll();
    assert.ok(listOffset > 0, "The session was below the mobile fold");
    await distantSession.tap();
    await page.locator(".session-phone .session-parts").first().waitFor();
    assert.equal(await sessionScroll(), 0, "Session detail opens at the top");
    await page.locator('[data-session-command="back"]').tap();
    assert.ok(Math.abs(await sessionScroll() - listOffset) <= 2, "Returning restores the session list position");
    assert.equal(await page.locator(".session-row:focus").getAttribute("data-session-id"), distantId);
    await tap("period", "today");
    await tap("details");
    await tap("detail-section", "tokens");
    await tap("group", "model");
    await tap("overview");
    await tap("period", "7d");
    assert.equal(await points(), 7);
    await point(2).tap();
    assert.match(await page.locator(".trend-chart-tip:visible").innerText(), /tokens.*\$/i);
    await point(2).press("ArrowRight");
    assert.equal(await point(3).getAttribute("tabindex"), "0");
    await tap("period", "today");
    await tap("metric", "costUSD");
    await tap("agent", "codex");
    assert.equal(await page.locator(".mobile-sheet [data-action=model]").count(), 2);
    await tap("model", "GPT-5.4");
    assert.equal(await page.locator(".donut-label span").innerText(), "GPT-5.4");
    assert.equal(await page.locator(".detail-row[aria-pressed=true] .model-token").innerText(), "6,172,800");
    const modelOrder = ["GPT-5.4", "Claude Opus 4.6", "Kimi K2.5", "GPT-5.4 mini"];
    const columns = page.locator(".model-column");
    assert.deepEqual(await columns.locator(".detail-row b").allTextContents(), modelOrder);
    assert.deepEqual(await columns.locator(".model-estimate").allTextContents(), ["$21.75", "$18.51", "$3.70", "$2.31"]);
    const modelHeadings = page.locator(".model-column .detail-head:visible span");
    const modelLabels = ["Models / Share", "Tokens / Est. USD"];
    assert.deepEqual(await modelHeadings.allTextContents(), modelLabels);
    async function modelPositions() {
      const [ring, first, second] = await Promise.all([
        page.locator(".donut").boundingBox(), columns.first().boundingBox(), columns.last().boundingBox(),
      ]);
      assert.ok(first.y >= ring.y + ring.height, "The model ranking follows the chart");
      return { first, second };
    }
    const narrow = await modelPositions();
    assert.equal(narrow.first.x, narrow.second.x);
    assert.ok(narrow.second.y >= narrow.first.y + narrow.first.height);
    for (const width of [1280, 2560]) {
      await page.setViewportSize({ width, height: width === 1280 ? 900 : 1440 });
      const { first, second } = await modelPositions();
      assert.equal(first.y, second.y);
      assert.ok(second.x >= first.x + first.width);
      assert.ok(Math.abs(first.width - second.width) < 1);
      assert.deepEqual(await modelHeadings.allTextContents(), [...modelLabels, ...modelLabels]);
      await checkLayout(page, "Model breakdown at " + width + "px");
      await capture(page, "models-" + width);
    }
    await page.setViewportSize(portrait);
    const modelArc = page.locator('.donut circle[data-value="GPT-5.4"]');
    await modelArc.press("Enter");
    assert.equal(await page.locator(".detail-row[aria-pressed=true]").count(), 0);
    await modelArc.press("Enter");
    assert.equal(await page.locator(".detail-row[aria-pressed=true] b").textContent(), "GPT-5.4");
    await tap("group", "device");
    assert.equal(await page.locator(".detail-row").count(), 3);
    assert.equal(await page.locator(".detail-head span").last().textContent(), "Est. USD");
    await tap("group", "agent");
    const agentModels = page.locator("#agent-model-details");
    const codexRow = page.locator('.detail-row[data-value="codex"]');
    const claudeArc = page.locator('.donut circle[data-value="claude"]');
    await codexRow.tap();
    assert.equal(await codexRow.getAttribute("aria-expanded"), "true");
    assert.equal(await agentModels.locator("h2").textContent(), "Codex · Model usage");
    assert.deepEqual(await agentModels.locator("tbody th").allTextContents(), ["GPT-5.4", "GPT-5.4 mini"]);
    assert.deepEqual(await agentModels.locator(".model-token").allTextContents(), ["6,172,800", "1,286,000"]);
    await claudeArc.press("Enter");
    assert.equal(await codexRow.getAttribute("aria-expanded"), "false");
    assert.equal(await claudeArc.getAttribute("aria-expanded"), "true");
    assert.equal(await agentModels.locator("h2").textContent(), "Claude Code · Model usage");
    await claudeArc.press("Enter");
    assert.equal(await agentModels.count(), 0);
    await codexRow.tap();
    for (const viewport of [portrait, { width: 1280, height: 900 }, { width: 2560, height: 1440 }]) {
      await page.setViewportSize(viewport);
      const [ring, list, models, details] = await Promise.all([
        page.locator(".donut").boundingBox(), page.locator(".breakdown").boundingBox(),
        agentModels.boundingBox(), page.locator(".details").boundingBox(),
      ]);
      assert.ok(models.y >= Math.max(ring.y + ring.height, list.y + list.height));
      assert.equal(models.x, details.x);
      assert.equal(models.width, details.width);
      if (viewport.width > portrait.width) assert.ok(list.x >= ring.x + ring.width);
      assert.deepEqual(await agentModels.locator("thead th:visible").allInnerTexts(), ["Model", "Tokens", "Est. USD"]);
      assert.deepEqual(await agentModels.locator("tbody .agent-model-cost:visible").allTextContents(),
        ["$21.75", "$2.31"]);
      await checkLayout(page, "Agent model breakdown at " + viewport.width + "px");
      if (viewport.width > portrait.width) await capture(page, "agent-models-" + viewport.width);
    }
    await page.setViewportSize(portrait);
    await capture(page, "usage-details");
    await codexRow.tap();
    assert.equal(await agentModels.count(), 0);
    await codexRow.tap();
    await tap("group", "model");
    assert.equal(await agentModels.count(), 0);
    await tap("overview");
    await tap("period", "7d");
    assert.equal(await tokens(), "65.04M");
    const weeklyCost = await page.locator("#total-cost").innerText();
    await choose("period", "30d");
    assert.equal(await points(), 30);
    const monthly = await tokens();
    assert.notEqual(monthly, "65.04M");
    assert.notEqual(await page.locator("#total-cost").innerText(), weeklyCost);
    assert.equal(await page.locator(".plot .adjust").innerText(), "30-day trend");
    await point(14).tap();
    assert.match(await page.locator(".trend-chart-tip:visible").innerText(), /tokens.*\$/i);
    await page.reload();
    await ready();
    assert.equal(await points(), 30);
    assert.equal(await tokens(), monthly);
    await tap("details");
    assert.equal(await page.locator(".donut-label b").innerText(), monthly);
    await tap("period", "7d");
    assert.equal(await page.locator(".donut-label b").innerText(), "65.04M");
    await tap("overview");
    assert.equal(await points(), 7);
    await tap("period", "30d");
    await choose("rank", "model");
    assert.equal(await points(), 30);
    await choose("period", "24h");
    assert.equal(await points(), 24);
    const rolling = await tokens();
    assert.notEqual(rolling, monthly);
    assert.equal(await page.locator(".change").count(), 0);
    await tap("ranks");
    assert.equal(await page.locator(".donut-label b").innerText(), rolling);
    assert.ok(await page.locator(".detail-row").count() > 0);
    await tap("overview");
    await page.reload();
    await ready();
    assert.equal(await points(), 24);
    assert.equal(await page.locator(".rank-row").first().getAttribute("data-action"), "model");
    await choose("rank", "agent");
    assert.equal(await points(), 24);
    assert.equal(await tokens(), rolling);
    await tap("period", "7d");
    await tap("devices");
    assert.equal(await page.locator("dialog .icon-button").count(), 0);
    const menuNames = await page.locator("dialog .device-option span").evaluateAll(rows => rows.map(row => row.firstChild.textContent));
    assert.deepEqual(menuNames, ["All devices", "Mac mini", "MacBook Air", "Studio"]);
    await page.touchscreen.tap(12, 12);
    assert.equal(await page.locator("dialog[open]").count(), 0);
    await tap("devices");
    await page.getByRole("button", { name: /MacBook Air/ }).tap();
    const filtered = await tokens();
    await tap("ambient");
    assert.equal(await tokens(), filtered);
    assert.deepEqual(await page.locator(".display-devices button span").allTextContents(), menuNames.slice(1));
    assert.match(await page.locator(".tokens .number-heading").innerText(), /7 days/);
    assert.equal(await page.locator(".display-devices [aria-pressed=true] b").innerText(), filtered);
    await checkLayout(page, "Portrait display");
    await checkBrand(page, true);
    await tap("displayMetric", "costUSD");
    await choose("period", "30d");
    assert.equal(await points(), 30);
    assert.notEqual(await tokens(), filtered);
    assert.match(await page.locator(".tokens .number-heading").innerText(), /30 days/);
    assert.match(await page.locator(".cost .number-heading").innerText(), /prior 30d/);
    assert.equal(await page.locator(".display-devices [aria-pressed=true] b").innerText(),
      await page.locator("#total-cost").innerText());
    await page.setViewportSize(landscape);
    await checkLayout(page, "30-day landscape display");
    await choose("period", "today");
    assert.equal(await tokens(), "8.24M");
    assert.equal(await points(), todayHours);
    await choose("period", "24h");
    assert.equal(await points(), 24);
    assert.equal(await page.locator(".change").count(), 0);
    await page.locator(".display-devices [aria-pressed=true]").tap();
    assert.equal(await tokens(), rolling);
    await choose("period", "7d");
    assert.equal(await points(), 7);
    assert.equal(await tokens(), "65.04M");
    assert.equal(await page.locator("#total-cost").innerText(), weeklyCost);
    await tap("displayMetric", "totalTokens");
    assert.equal(await page.locator(".is-ambient").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(11, 27, 23)");
    await checkLayout(page, "Landscape display");
    await capture(page, "usage-display");
    await point(1).tap();
    assert.match(await page.locator(".trend-chart-tip:visible").innerText(), /tokens.*\$/i);
    await tap("exit");
    assert.equal(await tokens(), "65.04M");
    assert.notEqual(filtered, await tokens());
    assert.equal(await points(), 7);
    await page.setViewportSize({ width: 320, height: 568 });
    // Even a momentary focus before the title takes over can open an iOS picker.
    await page.evaluate(() => {
      window.menuSelectFocus = [];
      document.addEventListener("focusin", event => {
        if (event.target.matches(".mobile-sheet select")) window.menuSelectFocus.push(event.target.id);
      });
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await tap("menu");
      assert.deepEqual(await page.evaluate(() => window.menuSelectFocus), []);
      assert.equal(await page.evaluate(() => document.activeElement.id), "sheet-title");
      if (!attempt) {
        await page.touchscreen.tap(8, 8);
        await page.locator("dialog[open]").waitFor({ state: "hidden" });
      }
    }
    assert.equal(await page.locator("dialog .icon-button").count(), 0);
    assert.ok(await page.locator("#language").evaluate(el => el.getBoundingClientRect().bottom < innerHeight));
    await page.locator("#theme").selectOption("dark");
    await page.locator("#language").selectOption("zh-CN");
    await page.locator("html[lang=zh-CN][data-theme=dark] .mobile-nav").waitFor();
    await checkInstallName("账房猫");
    await choose("period", "30d");
    assert.equal(await page.locator(".plot .adjust").innerText(), "近 30 天趋势");
    await checkLayout(page, "Narrow dark Chinese overview");
    await checkBrand(page, true);
    await tap("ambient");
    await context.setOffline(true);
    await page.locator(".display-foot .sync-failed").waitFor();
    assert.ok(await page.locator(".sync-failed").evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    await context.setOffline(false);
    await page.locator(".sync-failed").waitFor({ state: "detached" });
    await tap("exit");
    await page.setViewportSize(portrait);
    await tap("refresh");
    await page.getByText("用量已刷新").waitFor();
    assert.deepEqual(writes, []);

    const cached = await page.evaluate(async () => {
      const names = await caches.keys();
      return Promise.all(names.map(async key => (await (await caches.open(key)).keys()).map(req => new URL(req.url).pathname)));
    });
    assert.equal(cached.length, 1);
    assert.deepEqual(cached[0].map(url => url.split("/").at(-1)).sort(),
      ["favicon-dark.svg", "favicon.svg", "offline.css", "offline.html", "offline.js"]);
    const time = await page.locator(".sync-time").innerText();
    await context.setOffline(true);
    await page.getByText("数据刷新失败", { exact: true }).waitFor();
    assert.equal(await page.locator(".sync-time").innerText(), time);
    assert.equal(await points(), 30);
    assert.equal(await tokens(), monthly);
    await tap("details");
    assert.equal(await page.locator(".sync-failed").innerText(), "数据刷新失败");
    assert.ok(await page.locator(".detail-row").count() > 0);
    await tap("overview");
    await context.setOffline(false);
    await page.locator(".sync-failed").waitFor({ state: "detached" });
    await context.setOffline(true);
    await page.locator(".sync-failed").waitFor();
    // A fresh navigation has no access to the original page's in-memory report.
    const cold = await context.newPage();
    cold.setDefaultTimeout(7000);
    await cold.goto(launch.href);
    await cold.locator("#offline-retry").waitFor();
    await checkBrand(cold, true);
    assert.equal(await cold.title(), "账房猫");
    assert.equal(await cold.locator(".brand").innerText(), "账房猫");
    assert.doesNotMatch(await cold.locator("body").innerText(), /MacBook|65\.04M|Codex/);
    await cold.close();
    await page.reload();
    await page.locator("#offline-retry").waitFor();
    assert.equal(await page.locator("#total-tokens").count(), 0);
    assert.doesNotMatch(await page.locator("body").innerText(), /MacBook|65\.04M|Codex/);
    await checkReload(page, () => context.setOffline(false), "mobile");
    await ready();
    await checkInstallName("账房猫");
    await tap("menu");
    await page.locator('dialog a[href="#usage"]').click();
    await page.locator('[data-ready="dashboard"]').waitFor();
    await page.locator('#nav a[href="#mobile"]').click();
    await ready();
    await tap("menu");
    await checkReload(page, () => page.locator("#logout").click(), "login");
    assert.deepEqual(writes, ["/api/v1/logout"]);
    await context.setOffline(true);
    await page.reload();
    await page.locator("#offline-title").waitFor();
    assert.equal(await page.title(), "账房猫");
    assert.doesNotMatch(await page.locator("body").innerText(), /MacBook|65\.04M|Codex/);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function checkMobileAnalysis(browser, endpoint, capture) {
  const context = await contextFor(browser, endpoint, {
    viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, locale: "zh-CN",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const screen = page.locator(".mobile-screen");
  const nav = screen.locator(".mobile-nav");
  const tools = screen.locator(".details-tools");
  const tap = (key, value) => screen.locator(`[data-action="${key}"]` +
    (value ? `[data-value="${value}"]` : "")).tap();
  const fits = async () => assert.ok(await screen.locator(".mobile-scroll, .mobile-header, .mobile-nav")
    .evaluateAll(items => items.length === 3 && items.every(el => el.scrollWidth <= el.clientWidth + 1)));
  const queries = [];
  let fail = false;
  try {
    const row = { calls: 4, errors: 1, retryCalls: 1, totalBytes: 4096, p90Bytes: 512, sessions: 2, top5Share: 1 };
    await page.route("**/api/v1/tools?*", async route => {
      queries.push(Object.fromEntries(new URL(route.request().url()).searchParams));
      if (fail) return route.fulfill({ status: 503, json: {} });
      const response = await route.fetch();
      const report = await response.json();
      assert.ok(response.ok() && !("recommendations" in report) && !("impacts" in report));
      report.rankings = {
        mcpServers: [{ ...row, server: "playwright", tools: [{ ...row, name: "playwright/browser_snapshot" }] }],
        skills: [{ name: "webapp-testing", totalCalls: 2, explicitCalls: 1, inferredCalls: 1,
          sessions: 2, assocTokens: 14200, assocRequests: 3 },
        { name: "pdf", totalCalls: 1, inferredCalls: 1, explicitCalls: 0, sessions: 1, assocTokens: null, assocRequests: null }],
        builtins: [{ ...row, name: "Read", dupReads: 2 }],
      };
      await route.fulfill({ json: report });
    });
    await page.goto(endpoint.base);
    await nav.waitFor();
    assert.deepEqual(await nav.locator("button").allTextContents(), ["概览", "明细", "会话", "工具", "看板"]);
    await tap("details");
    assert.deepEqual(await screen.locator(".detail-toggle button").allTextContents(), ["Token 用量", "缓存"]);
    await tap("session-list");
    await screen.locator(".session-row").first().waitFor();
    const range = page.waitForRequest(r => r.url().includes("/usage/sessions?"));
    await tap("period", "90d");
    const params = new URL((await range).url()).searchParams;
    assert.equal(Date.parse(params.get("to")) - Date.parse(params.get("from")), 89 * 86_400_000);
    const rows = screen.locator(".session-row");
    const more = screen.locator('[data-session-command="more"]');
    await more.waitFor();
    const shown = await rows.count();
    const summary = await screen.locator(".session-list-summary").innerText();
    assert.ok(Number(summary.match(/[\d,]+/)[0].replaceAll(",", "")) > shown);
    await fits();
    await tap("devices");
    assert.equal(await page.locator("dialog[open] .device-option small").count(), 0);
    await page.keyboard.press("Escape");
    await more.scrollIntoViewIfNeeded();
    await rows.nth(shown).waitFor();
    assert.equal(await screen.locator(".session-list-summary").innerText(), summary);
    await rows.nth(shown).tap();
    await screen.locator('[data-session-command="back"]').tap();
    assert.equal(await rows.nth(shown).getAttribute("data-session-id"),
      await screen.locator(".session-row:focus").getAttribute("data-session-id"));
    await tap("overview");
    assert.equal(await screen.locator('.date-tabs [aria-pressed="true"]').getAttribute("data-value"), "today");
    assert.deepEqual(queries, []);
    await tap("tools");
    await tools.locator(".tool-row summary").first().tap();
    await tools.getByText("browser_snapshot", { exact: true }).tap();
    await tools.locator(".tool-children dl").waitFor();
    assert.deepEqual(queries, [{ format: "mobile", preset: "30d" }]);
    assert.doesNotMatch(await screen.innerText(), /诊断|优化建议|已尝试/);
    await fits();
    fail = true;
    await tap("tool-refresh");
    await tools.getByRole("alert").waitFor();
    assert.equal(await tools.locator(".tool-row[open]").count(), 2);
    fail = false;
    await tools.getByRole("button", { name: "重试" }).tap();
    await tools.getByRole("alert").waitFor({ state: "detached" });
    assert.equal(await tools.locator(".tool-row[open]").count(), 2);
    await tools.locator('[data-tool-tab="skills"]').tap();
    assert.equal(await tools.locator(".rank-amount").last().innerText(), "—");
    await tools.getByText("webapp-testing").tap();
    assert.match(await tools.locator("dl").innerText(), /14,200/);
    await capture(page, "mobile-skills");
    await tap("tool-period", "90d");
    await tools.locator(".tool-ranking").waitFor();
    assert.equal(queries.at(-1).preset, "90d");
    for (const key of ["agent", "device"]) {
      const value = await tools.locator(`[data-tool-filter="${key}"] option`).nth(1).getAttribute("value");
      await tools.locator(`[data-tool-filter="${key}"]`).selectOption(value);
      await tools.locator(".tool-ranking").waitFor();
      assert.equal(queries.at(-1)[key], value);
    }
    await page.setViewportSize({ width: 844, height: 390 });
    await tools.locator('[data-tool-tab="builtins"]').tap();
    await tools.getByText("Read", { exact: true }).tap();
    await tools.getByText("重复读", { exact: true }).waitFor();
    await fits();
    assert.ok(queries.every(q => q.format === "mobile" && !("diagnose" in q)));
  } finally {
    await context.close();
  }
}

async function checkAgentModelData(browser, endpoint, checkLayout) {
  const context = await contextFor(browser, endpoint, { locale: "zh-CN", viewport: { width: 320, height: 640 } });
  try {
    const page = await context.newPage();
    const today = "2026-11-01";
    const lastSync = today + "T12:00:00Z";
    await page.clock.install({ time: new Date(lastSync) });
    const longName = "vendor/" + "model-with-a-long-name".repeat(4);
    const large = 8_123_456_789_012_345;
    const counts = { [longName]: large, alpha: 50, beta: 40, gamma: 30, delta: 20, epsilon: 10 };
    const tool = (id, name, totalTokens, modelTokens, modelCosts) => ({
      id, name, totalTokens, modelTokens, modelCosts,
      costUSD: Object.values(modelCosts ?? {}).reduce((sum, cost) => sum + (cost.costUSD ?? 0), 0),
    });
    const day = (date, ...tools) => ({
      date, tools, totalTokens: tools.reduce((sum, row) => sum + row.totalTokens, 0),
      costUSD: tools.reduce((sum, row) => sum + row.costUSD, 0),
    });
    await page.route("**/api/v1/usage?format=mobile*", route => route.fulfill({ json: {
      today, timezone: "UTC", autoRefreshSeconds: 0,
      sources: [{ id: "one", name: "Desk", lastSync, daily: [day(today,
        tool("opencode", "OpenCode", large + 160, counts, {
          [longName]: { costUSD: 42.25, costPartial: true },
          alpha: { costUSD: 0, costPartial: false }, beta: { costUSD: null, costPartial: true },
        }),
        tool("custom-opencode", "OpenCode", 10),
        tool("idle", "Idle", 0),
      )] }, { id: "two", name: "Laptop", lastSync, daily: [
        day(today, tool("opencode", "OpenCode", 600, { "local-model": 600 },
          { "local-model": { costUSD: 1.75, costPartial: false } })),
        day("2026-10-31", tool("opencode", "OpenCode", 100, { "prior-model": 100 },
          { "prior-model": { costUSD: 2.25, costPartial: true } })),
      ] }],
    } }));
    const click = (action, value) => page.locator(`[data-action="${action}"]` +
      (value == null ? "" : `[data-value="${value}"]`)).click();
    await page.goto(endpoint.base + "/#mobile");
    await click("details");
    const longRow = page.locator(".detail-row").first();
    const scroll = page.locator(".mobile-scroll");
    const knownCostsNote = page.getByText("* 仅含已知费用", { exact: true });
    const assertStacked = async (top, bottom) => {
      const [a, b] = await Promise.all([top.boundingBox(), bottom.boundingBox()]);
      assert.ok(b.y >= a.y + a.height, "The estimate belongs below the Token count");
      assert.ok(Math.abs(b.x + b.width - a.x - a.width) < 1, "The numbers share a right edge");
    };
    const lines = locator => locator.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getClientRects().length;
    });
    assert.deepEqual(await page.locator(".model-column .detail-head:visible span").allTextContents(),
      ["模型 / 占比", "Token / 估算 USD"]);
    assert.equal(await longRow.locator("b").textContent(), longName);
    assert.ok(await lines(longRow.locator("b")) > 1);
    assert.equal(await longRow.locator(".model-token").textContent(), "8,123,456,789,012,345");
    assert.equal(await longRow.locator(".model-estimate").textContent(), "$42.25*");
    await assertStacked(longRow.locator(".model-token"), longRow.locator(".model-estimate"));
    assert.deepEqual(await page.locator(".model-column .model-estimate").allTextContents(),
      ["$42.25*", "$1.75", "$0.00", "—", "—"]);
    await page.locator('.detail-row[data-action="tail"]').click();
    assert.deepEqual(await page.locator(".model-column .model-estimate").allTextContents(),
      ["$42.25*", "$1.75", "$0.00", "—", "—", "—", "—"]);
    assert.equal(await knownCostsNote.count(), 1);
    assert.ok(await scroll.evaluate(el => el.scrollWidth <= el.clientWidth));
    await checkLayout(page, "Long model name and token count");
    await click("group", "agent");
    const agentModels = page.locator("#agent-model-details");
    const select = id => page.locator(`.detail-row[data-value="${id}"]`).click();
    const agentTokens = () => agentModels.locator(".model-token").allTextContents();
    const agentCosts = () => agentModels.locator("tbody :is(.agent-model-cost, .agent-model-cost-stacked):visible").allTextContents();
    assert.equal(await knownCostsNote.count(), 0);
    await select("opencode");
    assert.equal(await agentModels.locator("h2").textContent(), "OpenCode · 模型用量");
    assert.equal(await agentModels.locator(".model-notice").textContent(), "部分 Token 缺少模型明细。");
    assert.deepEqual(await agentModels.locator("thead th:visible").allInnerTexts(), ["模型", "Token\n估算 USD"]);
    assert.ok(await lines(agentModels.locator("tbody th").first()) > 1);
    assert.deepEqual(await agentModels.locator("tbody th").allTextContents(),
      [longName, "local-model", "alpha", "beta", "gamma", "delta", "epsilon"]);
    assert.deepEqual(await agentTokens(), ["8,123,456,789,012,345", "600", "50", "40", "30", "20", "10"]);
    assert.deepEqual(await agentCosts(), ["$42.25*", "$1.75", "$0.00", "—", "—", "—", "—"]);
    await assertStacked(agentModels.locator(".model-token").first(),
      agentModels.locator("tbody .agent-model-cost-stacked").first());
    assert.equal(await knownCostsNote.count(), 1);
    assert.ok(await scroll.evaluate(el => el.scrollWidth <= el.clientWidth));
    await checkLayout(page, "Long Agent model name and token count");
    assert.equal(await page.locator('.detail-row[data-action="tail"]').count(), 0);
    await select("custom-opencode");
    assert.equal(await agentModels.locator(".model-notice").textContent(), "部分 Token 缺少模型明细。");
    assert.equal(await agentModels.locator("table, .empty-message").count(), 0);
    assert.equal(await knownCostsNote.count(), 0);
    await select("idle");
    assert.equal(await agentModels.locator(".empty-message").textContent(), "所选时段暂无用量。");
    await click("devices");
    await click("device", "two");
    assert.equal(await agentModels.count(), 0);
    await select("opencode");
    assert.deepEqual(await agentModels.locator("tbody th").allTextContents(), ["local-model"]);
    assert.deepEqual(await agentTokens(), ["600"]);
    assert.deepEqual(await agentCosts(), ["$1.75"]);
    assert.equal(await agentModels.locator(".model-notice").count(), 0);
    await click("period", "7d");
    assert.equal(await agentModels.count(), 0);
    await select("opencode");
    assert.deepEqual(await agentModels.locator("tbody th").allTextContents(), ["local-model", "prior-model"]);
    assert.deepEqual(await agentTokens(), ["600", "100"]);
    assert.deepEqual(await agentCosts(), ["$1.75", "$2.25*"]);
    assert.equal(await knownCostsNote.count(), 1);
    await click("group", "model");
    assert.deepEqual(await page.locator(".model-column .detail-row b").allTextContents(), ["local-model", "prior-model"]);
    assert.deepEqual(await page.locator(".model-column .model-token").allTextContents(), ["600", "100"]);
    assert.deepEqual(await page.locator(".model-column .model-estimate").allTextContents(), ["$1.75", "$2.25*"]);
  } finally {
    await context.close();
  }
}

function setHidden(page, hidden) {
  return page.evaluate(value => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

async function checkMidnight(browser, endpoint, checkLayout) {
  const context = await contextFor(browser, endpoint, {
    viewport: { width: 320, height: 568 }, permissions: ["screen-wake-lock"],
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    // New York's 25-hour day ends while the browser's UTC date stays unchanged.
    const midnight = Date.parse("2026-11-02T05:00:00Z");
    await page.clock.install({ time: midnight - 60000 });
    await page.clock.pauseAt(midnight - 5000);
    let requests = 0;
    let fail = false;
    let fresh = false;
    await page.route("**/api/v1/usage?format=mobile*", route => {
      requests++;
      if (fail) return route.fulfill({ status: 503, json: {} });
      const today = fresh ? "2026-11-02" : "2026-11-01";
      const day = { totalTokens: fresh ? 99 : 48, costUSD: 1, tools: [] };
      const hourly = Array.from({ length: 24 }, (_, i) => ({
        ...day, totalTokens: 2, start: new Date(midnight + (i - (fresh ? 23 : 24)) * 3600000).toISOString(),
      }));
      return route.fulfill({ json: { today, timezone: "America/New_York", autoRefreshSeconds: 0,
        sources: [{ id: "one", name: "Test", lastSync: new Date(midnight - 10000).toISOString(),
          daily: [{ ...day, date: today }, { ...day, date: "2026-10-31" }], hourly }] } });
    });
    const click = action => page.locator(`[data-action="${action}"]:visible`).first().click();
    const period = value => page.locator(`[data-action="period"][data-value="${value}"]:visible`).click();
    const warning = page.locator(".sync-failed");
    await page.goto(endpoint.base);
    await click("ambient");
    const calendar = page.locator(".calendar:visible");
    const date = await calendar.innerText();
    assert.match(date, /Nov 1$/);
    assert.equal(await page.locator("[data-point]").count(), 25);
    await context.setOffline(true);
    await warning.waitFor();
    await page.clock.fastForward(75000);
    assert.equal(await page.locator(".display-time").textContent(), "00:01");
    assert.equal(await calendar.innerText(), date);
    assert.equal(await page.locator("#total-tokens").innerText(), "48");
    assert.doesNotMatch(await page.locator(".display").innerText(), /today|yesterday/i);
    await click("periods");
    await period("24h");
    assert.equal(await calendar.innerText(), date);
    assert.equal(await page.locator("[data-point]").count(), 24);
    await click("exit");
    assert.match(await page.locator(".plot .adjust").innerText(), /11\/01/);
    await click("details");
    assert.match(await page.locator(".mobile-header").innerText(), /11\/01/);
    await checkLayout(page, "Stale mobile breakdown");
    await click("overview");
    for (const value of ["7d", "30d"]) {
      await period(value);
      assert.equal(await page.locator("[data-point] text").last().textContent(), "11/01");
      assert.doesNotMatch(await page.locator(".mobile-screen").innerText(), /today/i);
    }
    await period("today");
    assert.match(await page.locator(".plot .adjust").innerText(), /11\/01/);
    await click("refresh");
    assert.equal(requests, 1, "The offline page must not request usage");
    fail = true;
    const failedRefresh = async action => {
      await Promise.all([page.waitForResponse(response => response.status() === 503), action()]);
      await page.locator(".mobile-screen:not([aria-busy]) .sync-failed").waitFor();
    };
    await failedRefresh(() => context.setOffline(false));
    await page.clock.fastForward(15000);
    assert.equal(requests, 2, "A failed rollover should back off");
    await setHidden(page, true);
    await page.clock.fastForward(60000);
    assert.equal(requests, 2, "The hidden page must pause retries");
    await failedRefresh(() => setHidden(page, false));
    assert.equal(await page.locator("#total-tokens").innerText(), "48");
    await page.clock.fastForward(30000);
    assert.equal(requests, 3, "Repeated failures should increase the retry interval");
    fail = false;
    fresh = true;
    await page.clock.fastForward(60000);
    await warning.waitFor({ state: "detached" });
    assert.equal(requests, 4, "Rollover must retry even with auto-refresh disabled");
    assert.equal(await page.locator("#total-tokens").innerText(), "99");
    assert.equal(await page.locator(".plot .adjust").innerText(), "Today’s trend");
    await page.clock.fastForward(300000);
    assert.equal(requests, 4, "Successful rollover must stop retries");
  } finally {
    await context.close();
  }
}

// Use an isolated tab to exercise system events that headless Chromium cannot deliver on demand.
async function checkRecovery(browser, endpoint) {
  const context = await contextFor(browser, endpoint, { viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    await page.addInitScript(() => {
      const wake = { requests: 0, releases: 0, deny: true };
      window.wake = wake;
      Object.defineProperty(navigator, "wakeLock", { value: { async request(mode) {
        if (mode !== "screen" || wake.deny) throw new DOMException("Denied", "NotAllowedError");
        wake.requests++;
        const lock = new EventTarget();
        lock.release = async () => {
          if (lock.released) return;
          lock.released = true;
          wake.releases++;
          lock.dispatchEvent(new Event("release"));
        };
        return lock;
      } } });
    });
    const refresh = page.locator('[data-action="refresh"]');
    await page.goto(endpoint.base);
    await page.route("**/widget-setup.mjs", route => route.fulfill({ status: 404 }), { times: 1 });
    await page.locator('[data-action="menu"]').click();
    await page.locator('[data-action="widget"]').click();
    await checkReload(page, () => page.getByRole("button", { name: "Reopen dashboard" }).click(), "mobile");
    await page.locator('[data-action="ambient"]').click();
    await page.locator('[data-action="retry-wake"]').waitFor();
    await page.evaluate(() => { window.wake.deny = false; });
    await page.locator('[data-action="retry-wake"]').click();
    await page.waitForFunction(() => window.wake.requests === 1);
    await setHidden(page, true);
    await page.waitForFunction(() => window.wake.releases === 1);
    await setHidden(page, false);
    await page.waitForFunction(() => window.wake.requests === 2 && !document.querySelector("[aria-busy=true]"));
    const route = "**/api/v1/usage?format=mobile*";
    const warning = page.locator(".sync-failed");
    const initialPoints = await page.locator("[data-point]").count();
    for (const failure of [{ status: 503, json: {} }, { status: 204 }, { json: {} }]) {
      await page.route(route, intercept => intercept.fulfill(failure), { times: 1 });
      await refresh.click();
      await warning.waitFor();
      assert.equal(await warning.innerText(), "Refresh failed");
      assert.equal(await page.locator("#total-tokens").innerText(), "12.86M");
      assert.equal(await page.locator("[data-point]").count(), initialPoints);
      assert.ok(await page.locator(".display-foot .sync").evaluate(el => {
        const time = el.querySelector(".sync-time");
        const note = el.querySelector(".sync-failed");
        return note.getBoundingClientRect().top >= time.getBoundingClientRect().bottom &&
          parseFloat(getComputedStyle(note).fontSize) < parseFloat(getComputedStyle(time).fontSize);
      }));
      await refresh.click();
      await warning.waitFor({ state: "detached" });
    }
    await page.locator('[data-action="exit"]').click();
    await page.waitForFunction(() => window.wake.releases === 2);

    await page.route(route, async interception => {
      const data = await (await interception.fetch()).json();
      data.sources[0].hourly = null;
      data.sources[0].name = '<img src=x onerror="bad()">';
      await interception.fulfill({ json: data });
    }, { times: 1 });
    await refresh.click();
    await page.locator(".mobile-screen:not([aria-busy])").waitFor();
    await page.getByText("Usage updated", { exact: true }).waitFor();
    await page.locator(".plot .adjust").click();
    await page.locator('dialog [data-value="24h"]').click();
    await page.getByRole("button", { name: "Show 7 days" }).click();
    assert.equal(await page.locator("[data-point]").count(), 7);
    await page.locator('[data-action="devices"]').click();
    assert.equal(await page.locator("dialog img").count(), 0);
    assert.match(await page.locator("dialog").innerText(), /<img src=x/);
    await page.keyboard.press("Escape");
    await page.route(route, intercept => intercept.fulfill({ status: 302, headers: { Location: "/sign-in" } }),
      { times: 1 });
    await refresh.click();
    await warning.waitFor();
    assert.equal(await page.locator("#total-tokens").innerText(), "65.04M");
    await refresh.click();
    await warning.waitFor({ state: "detached" });
    await page.route(route, async intercept => {
      await context.clearCookies();
      await intercept.fulfill({ status: 401, json: {} });
    }, { times: 1 });
    await checkReload(page, () => refresh.click(), "login");
    assert.equal(await page.locator("#total-tokens").count(), 0);
    await page.getByText(/session expired/i).waitFor();
  } finally {
    await context.close();
  }
}

async function checkAndroid(browser, endpoint, checkLayout) {
  const pixel = require("playwright").devices["Pixel 7"];
  const context = await contextFor(browser, endpoint, pixel);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(endpoint.base);
    await page.locator('[data-ready="mobile"] #total-tokens').waitFor();
    assert.match(await page.evaluate(() => navigator.userAgent), /Android/);
    assert.equal(await page.locator("#total-tokens").innerText(), "12.86M");
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    const session = await context.newCDPSession(page);
    const manifest = await session.send("Page.getAppManifest");
    assert.deepEqual(manifest.errors, []);
    assert.equal(JSON.parse(manifest.data).display, "standalone");
    assert.deepEqual((await session.send("Page.getInstallabilityErrors")).installabilityErrors, []);
    await session.detach();
    await checkLayout(page, "Android overview");
    await page.locator('[data-action="period"][data-value="7d"]:visible').first().tap();
    await page.locator("[data-point]").nth(6).waitFor();
    assert.equal(await page.locator("[data-point]").count(), 7);
    await page.locator('[data-action="menu"]:visible').first().tap();
    await page.locator("dialog[open]").waitFor();
    await checkLayout(page, "Android settings");
  } finally {
    await context.close();
  }
}

module.exports = { checkMobile };
