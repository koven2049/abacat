"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const { once } = require("node:events");
const { encode } = require("../../dashboard/vendor/uqr.cjs");

const origin = "https://dashboard.example.test";

// Model TLS termination in an isolated browser. All traffic stays on loopback.
async function proxy(base, route) {
  const request = route.request();
  const url = new URL(request.url());
  assert.equal(url.origin, origin);
  const headers = await request.allHeaders();
  const bodyBytes = request.postDataBuffer();
  const req = http.request(base + url.pathname + url.search, {
    method: request.method(), headers: {
      host: url.host, "x-forwarded-proto": "https",
      "content-length": bodyBytes?.length ?? 0,
      ...Object.fromEntries(["origin", "cookie", "content-type", "authorization"].filter(k => headers[k]).map(k => [k, headers[k]])),
    },
  });
  const pending = once(req, "response");
  req.end(bodyBytes);
  const [res] = await pending;
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const responseHeaders = Object.fromEntries(Object.entries(res.headers)
    .filter(([k]) => !["connection", "keep-alive", "transfer-encoding", "content-length"].includes(k))
    .map(([k, value]) => [k, [].concat(value).join("\n")]));
  await route.fulfill({ status: res.statusCode, headers: responseHeaders, body });
}

async function checkPhone(browser, { base, password }, capture, checkLayout) {
  const context = await browser.newContext({ serviceWorkers: "block", locale: "en-US",
    viewport: { width: 1280, height: 900 }, timezoneId: "UTC" });
  const page = await context.newPage();
  const errors = [], requests = [];
  const gate = Promise.withResolvers();
  let hold = true;
  page.setDefaultTimeout(7000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  // Keep the proxy on the same page as the one-shot pairing routes. Removing
  // a page handler must not forward a pending poll to the context a second time.
  await page.route("**/*", async route => {
    if (hold && route.request().url().includes("/usage?format=panel&lang=en")) {
      hold = false;
      await gate.promise;
    }
    await proxy(base, route);
  });
  try {
    await page.goto(origin);
    assert.equal(await page.locator("#phone-qr").count(), 0);
    assert.equal(await page.title(), "账房猫");
    assert.equal(await page.locator("#brand-name").textContent(), "Abacat");
    await page.locator("#password").fill(password);
    await page.locator("#login-button").click();
    await page.locator("#phone-qr").waitFor();
    await page.locator("#appearance summary").click();
    const choose = async (id, value) => page.locator("#" + id).selectOption(value);
    await choose("theme", "dark");
    await choose("language", "zh-CN");
    assert.equal(await page.locator("html").getAttribute("lang"), "zh-CN");
    assert.equal(await page.locator("#brand-name").textContent(), "账房猫");
    assert.equal(await page.locator("a.brand").getAttribute("aria-label"), "账房猫用量");
    assert.equal(await page.locator("#appearance summary").getAttribute("aria-label"), "外观与语言");
    assert.equal(await page.locator("#appearance summary span").textContent(), "外观");
    assert.equal(await page.locator("#appearance summary svg").count(), 1);
    assert.equal(await page.title(), "账房猫");
    assert.equal(await page.evaluate(() => localStorage.getItem("aiusage.language")), "zh-CN");
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    await page.locator('[data-ready="dashboard"] #total-tokens').waitFor();
    gate.resolve();
    assert.equal(await page.locator("#usage-title").textContent(), "用量");
    assert.ok(!requests.some(url => url.endsWith("/usage-app.js")));
    await choose("theme", "light");
    await choose("language", "en");
    await page.locator("#usage-title").filter({ hasText: "Usage" }).waitFor();
    assert.equal(await page.locator("#brand-name").textContent(), "Abacat");
    assert.equal(await page.locator("a.brand").getAttribute("aria-label"), "Abacat usage");
    assert.equal(await page.locator("#appearance summary").getAttribute("aria-label"), "Appearance and language");
    assert.equal(await page.locator("#appearance summary span").textContent(), "Appearance");
    assert.equal(await page.locator("#appearance summary svg").count(), 1);
    assert.equal(await page.title(), "账房猫");
    for (const width of [1280, 2560]) {
      await page.setViewportSize({ width, height: width * 0.625 });
      await checkLayout(page, "Appearance " + width);
      await capture(page, "appearance-" + width);
    }
    await page.locator("#theme").press("Escape");
    assert.equal(await page.locator("#appearance[open]").count(), 0);
    await page.locator("#appearance summary").click();
    await page.mouse.click(4, 120);
    assert.equal(await page.locator("#appearance[open]").count(), 0);
    const pairing = "/api/v1/widget/pairing";
    const checks = () => requests.filter(path => path === pairing).length;
    const count = () => requests.filter(path => path === "/api/v1/mobile-link").length;
    const button = name => page.getByRole("button", { name, exact: true });
    for (const width of [768, 840, 960, 1024]) {
      await page.setViewportSize({ width, height: 720 });
      await checkLayout(page, "Desktop toolbar " + width);
    }
    assert.equal(count(), 0);
    const scanStyles = () => requests.filter(path => path.endsWith("/mobile-link.css")).length;
    assert.equal(scanStyles(), 0);
    const dialog = page.getByRole("dialog", { name: "Scan on phone" });
    assert.equal(await dialog.count(), 0);
    // Advancing through pairing expiry must not cross the fixture's UTC day boundary.
    const noon = new Date();
    noon.setUTCHours(12, 0, 0, 0);
    await page.clock.install({ time: noon });
    await page.locator("#phone-qr").click();
    const canvases = dialog.locator("canvas");
    const help = button("Connection guide");
    const guide = page.getByRole("dialog", { name: "Connection guide" });
    const waitForQRs = () => Promise.all([canvases.nth(0).waitFor(), canvases.nth(1).waitFor()]);
    await waitForQRs();
    const hint = dialog.locator(".mobile-link-hint");
    const inlineHelp = hint.getByRole("button", { name: "View connection guide" });
    assert.ok(await hint.isVisible());
    assert.match(await hint.innerText(), /No public domain\?.*Tailscale.*tailscale serve --bg 8400.*HTTPS/s);
    assert.ok(await hint.evaluate(el => getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)"));
    assert.equal(await inlineHelp.getAttribute("aria-expanded"), "false");
    await inlineHelp.click();
    await guide.waitFor();
    assert.equal(await button("Back to QR codes").getAttribute("aria-expanded"), "true");
    await button("Back to QR codes").click();
    await waitForQRs();
    assert.ok(await inlineHelp.evaluate(el => document.activeElement === el));
    assert.equal(scanStyles(), 1);
    assert.equal(count(), 1);
    assert.equal(checks(), 0);
    assert.equal(await dialog.getByRole("img", { name: "View usage · Mobile dashboard" }).count(), 1);
    assert.equal(await dialog.getByRole("img", { name: "Install widget · Scriptable" }).count(), 1);

    // Show safe example matrices in screenshots after checking the two issued codes differ.
    assert.ok(await canvases.evaluateAll(([usage, widget]) => usage.toDataURL() !== widget.toDataURL()));
    const examples = ["/mobile", "/widget"].map(path => encode("https://example.invalid" + path, { ecc: "M", border: 4 }).data);
    await canvases.evaluateAll((nodes, matrices) => {
      for (const [index, canvas] of nodes.entries()) {
        const matrix = matrices[index], cell = 10;
        canvas.width = canvas.height = matrix.length * cell;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "#0b1b17";
        matrix.forEach((row, y) => row.forEach((on, x) => {
          if (on) ctx.fillRect(x * cell, y * cell, cell, cell);
        }));
      }
    }, examples);
    for (const [width, height] of [[1280, 800], [2560, 1600], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await checkLayout(page, "Phone QR " + width);
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
      const [first, second] = await dialog.locator("section").evaluateAll(panels =>
        panels.map(panel => panel.getBoundingClientRect().toJSON()));
      if (width === 390) assert.ok(second.top >= first.bottom);
      else {
        assert.ok(first.top === second.top && second.left >= first.right && first.bottom === second.bottom);
        const [left, right] = await canvases.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
        assert.equal(left, right);
      }
      await capture(page, "phone-qr-" + width);
      await help.click();
      await guide.waitFor();
      assert.equal(await guide.getByRole("heading", { level: 3 }).count(), 3);
      assert.match(await guide.innerText(), /public domain.*Tailscale Serve.*local network.*same day/is);
      assert.equal(await guide.getByRole("img").count(), 0);
      assert.equal(await button("Get pairing code").count(), 0);
      assert.ok(await guide.evaluate(el => el.scrollWidth <= el.clientWidth));
      await capture(page, "phone-guide-" + width);
      await button("Back to QR codes").click();
      await waitForQRs();
      assert.equal(count(), 1);
      assert.equal(checks(), 0);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await help.press("Enter");
    await guide.waitFor();
    await page.clock.fastForward(301000);
    await page.keyboard.press("Escape");
    await dialog.waitFor();
    assert.ok(await help.evaluate(el => el === document.activeElement));
    await canvases.nth(0).waitFor({ state: "hidden" });
    await canvases.nth(1).waitFor({ state: "hidden" });
    assert.equal(count(), 1);
    await button("Generate QR codes again").click();
    await waitForQRs();
    assert.equal(count(), 2);
    assert.equal(checks(), 0);

    // Keep the PWA tests' real pairing requests within the server's issuance limit.
    let attempts = 0;
    const desktopPair = async route => {
      const request = route.request();
      const value = request.postDataJSON();
      assert.equal(request.method(), "POST");
      assert.ok(/^\d{8}$/.test(value.code) && value.leaders === true);
      if (++attempts === 1) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { paired: false } });
    };
    await page.route(origin + pairing, desktopPair);
    const desktopCode = dialog.locator(".pairing-code");
    await button("Get pairing code").click();
    await dialog.getByText("Couldn’t generate a pairing code. Try again.").waitFor();
    await button("Get pairing code").click();
    await desktopCode.waitFor();
    assert.ok(/^\d{4} \d{4}$/.test(await desktopCode.textContent()));
    await page.clock.fastForward(301000);
    await desktopCode.waitFor({ state: "hidden" });
    assert.equal(await desktopCode.textContent(), "");
    await dialog.getByText("Code expired. Get a new one.", { exact: true }).waitFor();
    assert.equal(checks(), 2);
    await button("Get pairing code").click();
    await desktopCode.waitFor();
    const displayed = await desktopCode.elementHandle();
    await button("Close").click();
    await page.locator(".mobile-link").waitFor({ state: "detached" });
    assert.ok(await displayed.evaluate(el => !el.textContent));
    await displayed.dispose();
    assert.equal(await page.locator("#phone-qr").evaluate(el => el === document.activeElement), true);
    assert.equal(checks(), 3);
    await page.unroute(origin + pairing, desktopPair);
    await page.locator("#appearance summary").click();
    await choose("language", "zh-CN");
    await page.locator("#language").press("Escape");
    await page.locator("#phone-qr").click();
    await page.locator(".mobile-link canvas").first().waitFor();
    const zhHint = page.locator(".mobile-link-hint");
    assert.match(await zhHint.innerText(), /无公网域名？.*Tailscale.*tailscale serve --bg 8400.*HTTPS/s);
    await button("查看连接说明").click();
    const chinese = page.getByRole("dialog", { name: "连接说明" });
    assert.match(await chinese.innerText(), /公网域名.*Tailscale Serve.*局域网.*当天/s);
    await capture(page, "phone-guide-zh");
    await button("返回二维码").click();
    await page.locator(".mobile-link canvas").last().waitFor();
    await page.mouse.click(8, 8);
    await page.locator(".mobile-link").waitFor({ state: "detached" });
    assert.equal(count(), 3);
    assert.equal(scanStyles(), 1);
    assert.equal(checks(), 3);
    await page.route(origin + "/api/v1/mobile-link", route => route.fulfill({ status: 403 }), { times: 1 });
    await page.locator("#phone-qr").click();
    await page.locator(".mobile-link-hint.needs-https").waitFor();
    await button("查看连接说明").click();
    await chinese.waitFor();
    await button("关闭").click();
    await page.locator(".mobile-link").waitFor({ state: "detached" });
    assert.equal(await page.locator("#phone-qr").evaluate(el => document.activeElement === el), true);
    await page.locator("#appearance summary").click();
    await choose("language", "en");
    await page.locator("#language").press("Escape");
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(text) { window.copied = text; },
      } });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + "/#mobile");
    await page.locator('[data-ready="mobile"] #total-tokens').waitFor();
    assert.equal(await page.locator(".mobile-screen h1").textContent(), "Abacat");
    assert.equal(await page.title(), "账房猫");
    const action = key => page.locator('[data-action="' + key + '"]');
    const open = async () => {
      await action("menu").click();
      assert.equal(await action("notifications").count(), 0);
      await action("widget").click();
      await page.locator(".widget-setup .widget-sample").waitFor();
    };
    const close = async () => {
      await page.mouse.click(8, 8);
      // The dialog's close event clears the code and removes the sheet on the next frame.
      await page.locator(".widget-setup").waitFor({ state: "detached" });
    };
    const code = page.locator(".pairing-code");
    assert.equal(checks(), 3);
    await open();
    const sample = page.locator(".widget-sample");
    assert.deepEqual(await sample.locator("strong, span, b").allTextContents(),
      ["Today 12.86M", "Codex", "7.5M", "GPT-5.4", "6.2M"]);
    assert.doesNotMatch(await sample.textContent(), /\$|Est\.|Partial/);
    for (const [width, height] of [[320, 568], [390, 844], [1280, 800], [2560, 1600]]) {
      await page.setViewportSize({ width, height });
      await checkLayout(page, "Lock Screen widget " + width);
      assert.ok(await page.locator(".mobile-sheet").evaluate(sheet => sheet.scrollWidth <= sheet.clientWidth));
      assert.ok(await sample.locator("strong, b").evaluateAll(cells =>
        cells.every(cell => cell.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(cell).lineHeight)))));
      assert.ok(await button("Get pairing code").evaluate(el => el.clientHeight >= 42));
      await capture(page, "widget-" + width);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("a[download]").click()]);
    assert.equal(download.suggestedFilename(), "Abacat.scriptable");
    const file = JSON.parse(await fs.readFile(await download.path(), "utf8"));
    assert.equal(file.name, "Abacat");
    assert.ok(file.script.includes(origin) && !file.script.includes("__AIUSAGE_ORIGIN__"));
    assert.doesNotMatch(file.script, /aiw_[a-f0-9]{64}/);
    await button("Copy script").click();
    assert.equal(await page.evaluate(() => window.copied), file.script);
    await button("Get pairing code").click();
    await code.waitFor();
    assert.ok(/^\d{4} \d{4}$/.test(await code.textContent()));
    await page.clock.fastForward(301000);
    await code.waitFor({ state: "hidden" });
    assert.equal(await code.textContent(), "");
    await page.getByText("Code expired. Get a new one.", { exact: true }).waitFor();
    await button("Get pairing code").click();
    await code.waitFor();
    await button("Copy code").click();
    const digits = await page.evaluate(() => window.copied);
    assert.ok(/^\d{8}$/.test(digits) && digits === (await code.textContent()).replace(" ", ""));
    assert.ok(!JSON.stringify(file).includes(digits));
    assert.equal(await page.getByRole("link", { name: "Run Abacat" }).getAttribute("href"), "scriptable:///run/Abacat");
    const token = "aiw_" + randomBytes(32).toString("hex");
    const asPhone = (path, body) => page.evaluate(async ({ path, body, token }) => {
      const response = await fetch("/api/v1/widget/" + path, {
        credentials: "omit", method: body ? "POST" : "GET",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
      return response.status;
    }, { path, body, token });
    assert.equal(await asPhone("claim", { code: digits }), 200);
    const today = () => page.evaluate(async token => {
      const response = await fetch("/api/v1/widget/today", {
        credentials: "omit", headers: { Authorization: "Bearer " + token },
      });
      if (!response.ok) throw Error("Could not read widget summary");
      return response.json();
    }, token);
    const ranked = await today();
    assert.deepEqual(ranked.topAgent, { name: "Codex", totalTokens: 7458800 });
    assert.deepEqual(ranked.topModel, { name: "GPT-5.4", totalTokens: 6172800 });
    await page.clock.fastForward(4100);
    await button("Unpair").waitFor();
    assert.equal(await code.textContent(), "");
    await capture(page, "widget-paired");
    await button("Hide rankings").click();
    await button("Show rankings").waitFor();
    assert.doesNotMatch(await sample.innerText(), /Codex|GPT-5/);
    const limited = await today();
    assert.ok(!("topAgent" in limited) && !("topModel" in limited));
    await close();
    await open();
    // Upgrading a totals-only installation reuses the existing credential and script name.
    await button("Show rankings").click();
    await button("Hide rankings").waitFor();
    assert.match(await sample.innerText(), /GPT-5.4/);
    assert.deepEqual((await today()).topModel, ranked.topModel);
    await button("Copy script").click();
    assert.equal(await page.evaluate(() => window.copied), file.script);
    assert.match(await page.locator(".widget-setup [role=status]").innerText(), /existing script/);
    assert.ok(await button("Get pairing code").isHidden());
    await button("Unpair").click();
    await button("Get pairing code").waitFor();
    assert.equal(await asPhone("today"), 401);

    const visibility = hidden => page.evaluate(value => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    const generate = async () => {
      await button("Get pairing code").click();
      await code.waitFor();
      return (await code.textContent()).replace(" ", "");
    };

    // Scriptable redeems the code before expiry, but the dashboard stays in the background.
    const backgroundCode = await generate();
    await visibility(true);
    assert.equal(await asPhone("claim", { code: backgroundCode }), 200);
    const beforeResume = checks();
    await page.clock.fastForward(301000);
    assert.equal(await code.textContent(), "");
    assert.equal(checks(), beforeResume);
    await page.route(origin + pairing, route => route.abort(), { times: 1 });
    await visibility(false);
    await page.getByText("Couldn’t complete the action. Try again.", { exact: true }).waitFor();
    await page.clock.fastForward(4100);
    await button("Unpair").waitFor();
    assert.equal(checks(), beforeResume + 2);
    await button("Unpair").click();

    // A negative poll started before redemption can finish after the deadline.
    const lastCode = await generate();
    const beforeExpiry = checks();
    const release = Promise.withResolvers();
    await page.route(origin + pairing, async route => {
      await release.promise;
      await route.fulfill({ json: { paired: false } });
    }, { times: 1 });
    const pending = page.waitForRequest(origin + pairing);
    await page.clock.fastForward(297000);
    await pending;
    assert.equal(await asPhone("claim", { code: lastCode }), 200);
    await page.clock.fastForward(4000);
    assert.equal(await code.textContent(), "");
    await visibility(false);
    assert.equal(checks(), beforeExpiry + 1);
    release.resolve();
    await button("Unpair").waitFor();
    assert.equal(checks(), beforeExpiry + 2);
    await button("Unpair").click();
    await button("Get pairing code").waitFor();
    await close();
    await page.addInitScript(() => {
      Object.defineProperties(navigator, {
        canShare: { value: ({ files }) => files.length === 1 },
        share: { value: async ({ files }) => { window.shared = files[0].name; } },
      });
    });
    await page.evaluate(() => localStorage.setItem("aiusage.language", "zh-CN"));
    await page.reload();
    await page.locator('[data-ready="mobile"] #total-tokens').waitFor();
    await open();
    assert.equal(await page.locator(".mobile-screen h1").textContent(), "账房猫");
    assert.equal(await page.title(), "账房猫");
    assert.match(await page.locator(".widget-setup").innerText(), /导入 Abacat 脚本/);
    assert.equal(await sample.locator("strong").textContent(), "今日 12.86M");
    await button("分享给 Scriptable").click();
    assert.equal(await page.evaluate(() => window.shared), "Abacat.scriptable");
    await capture(page, "widget-zh");
    await button("生成配对码").click();
    await code.waitFor();
    assert.equal(await page.getByRole("link", { name: "运行 Abacat" }).getAttribute("href"), "scriptable:///run/Abacat");
    const oldCode = await code.elementHandle();
    await close();
    assert.ok(await oldCode.evaluate(el => !el.textContent));
    await oldCode.dispose();
    assert.ok(!requests.some(path => path.startsWith("/api/v1/push")));
    assert.deepEqual(errors, []);
  } finally {
    gate.resolve();
    await context.close();
  }
}

module.exports = { checkPhone };
