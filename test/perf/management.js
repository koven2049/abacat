"use strict";

const assert = require("node:assert/strict");

async function checkManagement(page, capture, checkLayout) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  async function switchLanguages(view) {
    await page.locator("#appearance summary").click();
    for (const language of ["en", "zh-CN"]) {
      await page.locator("#language").selectOption(language);
      await page.locator('[data-ready="' + view + '"] .provider-card').first().waitFor();
      assert.equal(await page.locator("html").getAttribute("lang"), language);
      assert.equal(await page.title(), "账房猫");
    }
    await page.locator("#language").press("Escape");
  }
  async function checkSizes(view) {
    for (const [width, height] of [[390, 844], [2560, 1540], [1280, 900]]) {
      await page.setViewportSize({ width, height });
      await checkLayout(page, view + " at " + width);
      await capture(view + "-" + width);
    }
  }

  // Changing language from the lightweight initial view must also update the shell.
  await page.reload();
  await page.locator('[data-ready="dashboard"]').waitFor();
  await page.locator('#nav a[href="#sources"]').click();
  await page.locator('[data-ready="sources"] .toolbar .primary').click();
  await page.locator("dialog.source-editor select").waitFor();
  const formats = page.locator('dialog.source-editor select[name="format"]');
  assert.deepEqual(await formats.locator("option").allTextContents(),
    ["Select a compatible format", "Antigravity", "Claude Code", "Codex", "DSH", "Kimi Work", "OpenCode",
      "pi", "Qoder", "WorkBuddy", "ZCode"]);
  assert.equal(await formats.inputValue(), "");
  for (const [label, id] of [["OpenCode", "opencode"], ["ZCode", "zcode"]]) {
    await formats.selectOption({ label });
    assert.equal(await formats.inputValue(), id);
    assert.match(await page.locator("dialog.source-editor textarea").getAttribute("placeholder"), /sqlite/);
    assert.equal(await page.locator("#source-path-hint").textContent(),
      "One database file under the dashboard user's home (~/).");
  }
  await page.keyboard.press("Escape");
  await button("Edit OpenCode").click();
  assert.equal(await page.locator("#source-path-hint").textContent(),
    "One database file under the dashboard user's home (~/).");
  await page.keyboard.press("Escape");
  await page.locator('#nav a[href="#usage"]').click();
  await page.locator('[data-ready="dashboard"] #total-tokens').waitFor();
  await page.reload();
  await page.locator('[data-ready="dashboard"]').waitFor();
  await page.locator("#appearance summary").click();
  await page.locator("#language").selectOption("zh-CN");
  await page.locator('#nav a[href="#settings"]').filter({ hasText: "管理" }).click();
  const panel = page.locator(".device-sync");
  await panel.locator(".provider-card").first().waitFor();
  assert.equal(await panel.locator(".provider-card").count(), 3);
  const reads = [];
  function trackReads(request) {
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && ["/api/v1/device-sync", "/api/v1/tokens"].includes(path)) reads.push(path);
  }
  page.on("request", trackReads);
  await page.reload();
  await page.locator('[data-ready="settings"]').waitFor();
  await switchLanguages("settings");
  assert.deepEqual(reads.sort(), ["/api/v1/device-sync", "/api/v1/tokens"]);
  let checks = 0;
  let pushes = 0;
  await page.route("**/api/v1/device-sync", async (route) => {
    const { devices } = await (await route.fetch()).json();
    Object.assign(devices[1], { canPush: true, address: "sender@" + "a".repeat(55) + ".example.test:2222",
      lastPush: new Date().toISOString() });
    await route.fulfill({ json: { devices } });
  });
  await page.route("**/api/v1/device-sync/*", async (route) => {
    assert.deepEqual(Object.keys(route.request().postDataJSON()), ["id"]);
    if (route.request().url().endsWith("/test")) {
      if (++checks === 1) return route.fulfill({ status: 502, json: { code: "DEVICE_TEST_FAILED" } });
    } else pushes++;
    await route.fulfill({ json: { ok: true } });
  });
  await button("刷新设备").click();
  const check = panel.getByRole("button", { name: /测试连接/ });
  await check.waitFor();
  page.off("request", trackReads);
  assert.deepEqual(reads, ["/api/v1/device-sync", "/api/v1/tokens", "/api/v1/device-sync"]);
  await check.press("Enter");
  await panel.locator(".connection-result.failed").waitFor();
  await check.click();
  await panel.locator(".connection-result.passed").waitFor();
  await checkSizes("devices");
  await panel.getByRole("button", { name: /立即推送/ }).click();
  await panel.locator(".provider-grid:not([aria-busy])").waitFor();
  assert.equal(checks, 2);
  assert.equal(pushes, 1);
  await page.locator(".api-guide summary").click();
  await page.locator(".api-endpoints section").first().waitFor();
  assert.equal(await page.locator(".api-endpoints section").count(), 3);
  await page.locator('.api-switch[aria-checked="false"]').click();
  await page.locator(".token-create").waitFor();
  await checkSizes("manage");
  await page.locator(".token-create").click();
  await page.locator("#token-name").fill("Fixture");
  await page.locator('input[value="usage:read"]').check();
  await button("创建").click();
  await page.locator("dialog .command code").waitFor();
  await button("完成").click();
  await button("撤销 Fixture").click();
  await page.locator(".settings-list").getByText("已撤销", { exact: false }).waitFor();
  assert.equal(await page.locator("dialog .command code").count(), 0);
  await page.locator(".api-switch").click();
  await page.locator('.api-switch[aria-checked="false"]').waitFor();

  const scans = [];
  page.on("request", (req) => { if (req.url().endsWith("/sources/scan")) scans.push(req.postDataJSON()); });
  const codex = button("刷新 Codex");
  const claude = button("刷新 Claude Code");
  const all = button("全部刷新");
  const timestamp = (control) => control.evaluate((el) =>
    document.getElementById(el.getAttribute("aria-describedby")).querySelector("time")?.dateTime);
  async function revisitDuring(control, action, respond) {
    const url = "**/api/v1/sources/" + action;
    const gate = Promise.withResolvers();
    await page.route(url, async (route) => {
      await gate.promise;
      await respond(route);
    }, { times: 1 });
    try {
      await Promise.all([page.waitForRequest(url), control.click()]);
      await page.evaluate(() => { location.hash = "usage"; });
      await page.locator("#sources").waitFor({ state: "hidden" });
      await page.locator('#nav a[href="#sources"]').click();
      await page.locator("#sources .management-content > .muted").waitFor();
    } finally {
      gate.resolve();
    }
    await all.waitFor();
  }
  async function light(control, state) {
    const status = await control.evaluate((el) => {
      const dot = getComputedStyle(el, "::before");
      const label = document.getElementById(el.getAttribute("aria-describedby"));
      return [el.dataset.state, dot.backgroundColor, parseFloat(dot.width) > 0 && dot.width === dot.height,
        dot.content !== "none", label?.querySelector("strong")?.textContent];
    });
    const passed = state === "passed";
    const color = await page.locator(`#sources .source-check.${state} strong`).first().evaluate((el) => getComputedStyle(el).color);
    assert.deepEqual(status, [state, color, true, true, passed ? "本机测试通过" : "本机测试失败"]);
  }
  await page.locator('#nav a[href="#sources"]').click();
  await all.waitFor();
  assert.equal(await page.locator('#sources .source-refresh[data-state="idle"]').count(), 10);
  await all.click();
  await page.locator("#sources .provider-card .source-check.failed").first().waitFor();
  await light(codex, "failed");
  await switchLanguages("sources");
  assert.deepEqual(scans, [{}], "A language change must not rescan the dashboard host");
  assert.equal(await page.locator("#sources .provider-card").count(), 10);
  await button("编辑 Codex").click();
  await page.locator("dialog textarea").fill("~/demo-sessions");
  await button("测试").click();
  await page.locator("dialog .source-check.passed").waitFor();
  await revisitDuring(button("保存"), "config", (route) => route.continue());
  await page.locator("#sources .provider-card .source-check.passed").waitFor();
  await light(codex, "passed");
  assert.equal(scans.length, 1);
  await checkSizes("sources");
  const stamp = page.locator("#sources .provider-card .passed time");
  const initial = await stamp.getAttribute("datetime");
  await all.click();
  await page.waitForFunction((time) =>
    document.querySelector("#sources .provider-card .passed time")?.dateTime > time, initial);
  assert.equal(scans.length, 2);
  await light(codex, "passed");
  await light(claude, "failed");
  const otherTime = await timestamp(claude);
  const before = await timestamp(codex);
  await codex.click();
  await page.locator('#sources .provider-grid:not([aria-busy])').waitFor();
  assert.deepEqual(scans, [{}, {}, { id: "codex" }]);
  const after = await timestamp(codex);
  assert.ok(after > before);
  assert.equal(await timestamp(claude), otherTime);
  await page.reload();
  await codex.waitFor();
  await light(codex, "passed");
  await light(claude, "failed");
  assert.equal(await timestamp(codex), after);
  assert.equal(await timestamp(claude), otherTime);
  assert.equal(scans.length, 3);
  await revisitDuring(codex, "scan", (route) => route.fulfill({ status: 429, json: {} }));
  await light(codex, "passed");
  assert.equal(await timestamp(codex), after);
  assert.equal(await timestamp(claude), otherTime);
  await page.locator("#app-feedback[data-error]").waitFor();
  await button("恢复默认 Codex").click();
  await page.locator("#sources .provider-card .source-check.passed").waitFor({ state: "hidden" });
  await button("添加 Agent").click();
  assert.deepEqual(await formats.locator("option").evaluateAll(options => options.map(opt => opt.value)),
    ["", "antigravity", "claude", "codex", "dsh", "kimi", "opencode", "pi", "qoder", "workbuddy", "zcode"]);
  await page.locator('dialog.source-editor input[name="name"]').fill("Extra");
  await formats.selectOption("opencode");
  assert.equal(await page.locator("#source-path-hint").textContent(), "填写一个数据库文件，限看板用户主目录（~/）内。");
  await page.locator("dialog textarea").fill("~/one.sqlite\n~/two.sqlite");
  await button("测试").click();
  await page.locator("dialog .field-error").filter({ hasText: "每个 Agent 只能读取一个数据库。" }).waitFor();
  await formats.selectOption("codex");
  await page.locator("dialog textarea").fill("~/missing");
  await button("测试").click();
  await page.locator("dialog .source-check.failed").waitFor();
  await page.locator("dialog textarea").fill("~/demo-sessions");
  await button("保存").click();
  const card = page.locator("#sources .provider-card").filter({ has: page.getByRole("heading", { name: "Extra" }) });
  await card.locator(".source-check.passed").waitFor();
  await button("停用 Extra").click();
  await button("启用 Extra").waitFor();
  assert.equal(await card.locator(".source-refresh").count(), 0);
  await all.click();
  await page.locator('#sources .provider-grid:not([aria-busy])').waitFor();
  assert.equal(await card.locator(".source-check time").count(), 0);
  await button("启用 Extra").click();
  await card.locator(".source-check.passed").waitFor();
  await page.reload();
  await card.locator(".source-check.passed").waitFor();
  assert.equal(scans.length, 5);
}

module.exports = { checkManagement };
