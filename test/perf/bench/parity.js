"use strict";

const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { project, contextFor, withFixture } = require("../fixture.js");

const views = [
  ["login", ""], ["dashboard", "#usage"], ["sessions", "#sessions"], ["prices", "#prices"], ["settings", "#settings"],
  ["sources", "#sources"],
];

async function capture(browser, endpoint, width, view, hash) {
  const context = await contextFor(browser, view === "login" ? { base: endpoint.base } : endpoint, {
    viewport: { width, height: view === "mobile" ? 844 : Math.round(width * 0.75) }, reducedMotion: "reduce",
  });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const response = await page.goto(endpoint.base + "/" + hash);
    assert.ok(response.ok() && await response.headerValue("content-security-policy"));
    // Cache groups and the selected session arrive after the page shell.
    const ready = view === "dashboard" ? "#usage-cache-analysis [data-cache-action=open]:enabled"
      : view === "sessions" ? "#sessions [data-session-metric=tokens]" : '[data-ready="' + view + '"]';
    await page.locator(ready).first().waitFor({ timeout: 5000 });
    await page.evaluate(() => document.fonts.ready);
    const text = await page.locator("body").innerText();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const screenshot = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
    assert.deepEqual(errors, []);
    return { text, screenshot };
  } finally {
    await context.close();
  }
}

// Rounded panel edges can differ by a few antialiased pixels between
// browser contexts. Count actual pixel differences, not compressed bytes.
async function changedPixels(browser, left, right) {
  if (left.equals(right)) return 0;
  const page = await browser.newPage();
  try {
    return await page.evaluate(async (sources) => {
      const images = await Promise.all(sources.map(async (source) => {
        const image = new Image();
        image.src = source;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return { width: image.width, pixels: new Uint32Array(ctx.getImageData(0, 0, image.width, image.height).data.buffer) };
      }));
      const [a, b] = images;
      if (a.width !== b.width || a.pixels.length !== b.pixels.length) return 1;
      let count = 0;
      for (let i = 0; i < a.pixels.length; i++) if (a.pixels[i] !== b.pixels[i]) count++;
      return count / a.pixels.length;
    }, [left, right].map((png) => "data:image/png;base64," + png.toString("base64")));
  } finally {
    await page.close();
  }
}

async function main(baseline) {
  const usage = "Usage: node test/perf/bench/parity.js BASELINE";
  if (baseline === "-h" || baseline === "--help") return console.log(usage);
  if (!baseline) throw Error(usage);
  const browser = await chromium.launch();
  const options = { demo: true, time: Date.now() };
  try {
    await withFixture(baseline, options, (a) => withFixture(project, options, async (b) => {
      for (const width of [375, 430, 1280, 2560]) {
        for (const [view, hash] of width < 768 ? [["mobile", "#mobile"]] : views) {
          const left = await capture(browser, a, width, view, hash);
          const right = await capture(browser, b, width, view, hash);
          assert.equal(left.text, right.text, view + " text at " + width);
          const difference = await changedPixels(browser, left.screenshot, right.screenshot);
          assert.ok(difference <= 0.00001, view + " visual drift at " + width + ": " + difference);
          console.log(view, width, "identical text, changed pixel ratio", difference);
        }
      }
    }));
  } finally {
    await browser.close();
  }
}

main(process.argv[2]).catch((error) => { console.error(error.message); process.exitCode = 1; });
