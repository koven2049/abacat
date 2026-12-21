"use strict";

const fs = require("node:fs");
const { setTimeout: settle } = require("node:timers/promises");
const { parseArgs } = require("node:util");
const { contextFor, project, withFixture } = require("../fixture.js");
const ceilings = require("./ceilings.json");

const usage = `Usage: node test/perf/bench/run.js [OPTIONS]

Measure mobile and desktop dashboard views with an isolated Chromium fixture.

Options:
  --baseline DIR  Compare against a frozen checkout with paired samples.
  --output FILE   Write the full JSON report to a file (default: stdout).
  --smoke         Run the functional browser smoke test only.
  -h, --help      Show this help.

Requires Playwright and Chromium. The candidate is checked against ceilings.json.`;

const modes = {
  login: { path: "/", ready: "login", authenticated: false },
  usage: { path: "/", ready: "dashboard", authenticated: true },
  sources: { path: "/#sources", ready: "sources", authenticated: true },
  viaUsage: { path: "/#usage", ready: "sources", authenticated: true },
  manage: { path: "/#settings", ready: "settings", authenticated: true },
  prices: { path: "/#prices", ready: "prices", authenticated: true },
  tools: { path: "/#tools", ready: "tools", authenticated: true },
  tasks: { path: "/#tasks", ready: "tasks", authenticated: true },
};
const mobileMode = { mobile: { path: "/#mobile", ready: "mobile", authenticated: true,
  viewport: { width: 390, height: 844 } } };
const fast4g = {
  offline: false,
  latency: 20,
  downloadThroughput: 4 * 1024 * 1024 / 8,
  uploadThroughput: 3 * 1024 * 1024 / 8,
};

async function measure(browser, endpoint, mode) {
  const { base } = endpoint;
  const context = await contextFor(browser, mode.authenticated ? endpoint : { base },
    { viewport: mode.viewport ?? { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", fast4g);
    await page.addInitScript((readyState) => {
      const check = () => {
        if (readyState === "sources" && location.hash === "#usage" &&
            document.querySelector("[data-ready=dashboard] #total-tokens")?.offsetHeight) {
          document.querySelector('#nav a[href="#sources"]').click();
        }
        const view = document.querySelector(`[data-ready="${readyState}"]`);
        const mobileReady = readyState !== "mobile" || (view?.querySelector("#total-tokens")?.offsetHeight &&
          view.querySelector("[data-action=periods]:enabled")?.offsetHeight && view.querySelector("[data-point]"));
        const sourcesReady = readyState !== "sources" || (view?.querySelector(".provider-card")?.offsetHeight &&
          view.querySelector(".toolbar .primary:enabled")?.offsetHeight && view.querySelector(".toolbar button:first-child:enabled")?.offsetHeight);
        if (view?.offsetHeight && mobileReady && sourcesReady) {
          performance.mark("aiusage-ready");
        } else {
          requestAnimationFrame(check);
        }
      };
      requestAnimationFrame(check);
    }, mode.ready);
    const response = await page.goto(base + mode.path, { waitUntil: "commit" });
    if (!response?.ok() || !(await response.headerValue("content-security-policy"))) {
      throw Error("Dashboard response missing the normal page or Content Security Policy.");
    }
    await page.waitForFunction(() => performance.getEntriesByName("aiusage-ready").length > 0, undefined, { polling: 50 });
    if (!mode.authenticated) {
      const password = page.locator("input[type=password]");
      await password.pressSequentially("Z");
      if (await password.inputValue() !== "Z") throw Error("The login password input is not usable.");
    }
    await settle(150);
    if (errors.length) throw Error(errors.join("\n"));
    return await page.evaluate(() => {
      const ready = performance.getEntriesByName("aiusage-ready")[0].startTime;
      const resources = performance.getEntriesByType("resource");
      const navigation = performance.getEntriesByType("navigation")[0];
      const transfers = [navigation, ...resources].map((entry) => {
        const url = new URL(entry.name);
        return {
          path: url.pathname.replace(/^\/assets\/[a-f0-9]+\//, "/assets/") + url.search,
          bytes: entry.transferSize,
          encodedBody: entry.encodedBodySize,
          decodedBody: entry.decodedBodySize,
        };
      });
      return {
        ready,
        requests: transfers.length,
        bytes_total: transfers.reduce((sum, entry) => sum + entry.bytes, 0),
        transfers,
      };
    });
  } finally {
    await context.close();
  }
}

function percentile(values, rank) {
  const sorted = values.toSorted((left, right) => left - right);
  const position = (sorted.length - 1) * rank;
  const index = Math.floor(position);
  const value = sorted[index] + ((sorted[index + 1] ?? sorted[index]) - sorted[index]) * (position - index);
  return Number(value.toFixed(1));
}

async function benchmark(browser, versions, views) {
  const results = Object.fromEntries(Object.keys(versions).map((label) => [label, {}]));
  for (const [label, mode] of Object.entries(views)) {
    for (const version of Object.values(results)) version[label] = { runs: [] };
    const pairing = Object.entries(versions);
    for (let run = 0; run < 10; run++) {
      for (const [version, endpoint] of run % 2 ? pairing.toReversed() : pairing) {
        results[version][label].runs.push(await measure(browser, endpoint, mode));
      }
    }
    for (const version of Object.values(results)) {
      const data = version[label];
      data.summary = Object.fromEntries(["ready", "requests", "bytes_total"].map((key) => {
        const values = data.runs.map((run) => run[key]);
        return [key, { p50: percentile(values, 0.5), p75: percentile(values, 0.75), p95: percentile(values, 0.95) }];
      }));
    }
  }
  return results;
}

async function main() {
  const { values: options } = parseArgs({ options: {
    baseline: { type: "string" },
    output: { type: "string" },
    smoke: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (options.help) return console.log(usage);
  if (options.smoke) {
    if (options.baseline || options.output) throw Error("--smoke takes no measurement options.");
    return require("../demo.js").runDemo();
  }
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  const time = Date.now();
  const results = {};
  try {
    for (const views of [modes, mobileMode]) {
      const fixtureOptions = { time, demo: views === mobileMode };
      const batch = await withFixture(project, fixtureOptions, (candidate) => options.baseline
        ? withFixture(options.baseline, fixtureOptions, (baseline) => benchmark(browser, { baseline, candidate }, views))
        : benchmark(browser, { candidate }, views));
      for (const [version, samples] of Object.entries(batch)) Object.assign(results[version] ??= {}, samples);
    }
  } finally {
    await browser.close();
  }
  const regressions = Object.entries(ceilings).flatMap(([key, ceiling]) => {
    const [mode, metric] = key.split("::");
    const actual = results.candidate[mode].summary[metric.slice(0, -4)].p75;
    return actual <= ceiling ? [] : [{ key, actual, ceiling }];
  });
  const report = { browser: browser.version(), profile: "Fast 4G", results, regressions };
  const json = JSON.stringify(report, null, 2) + "\n";
  if (options.output) fs.writeFileSync(options.output, json);
  else process.stdout.write(json);
  if (regressions.length) {
    for (const { key, actual, ceiling } of regressions) console.error(`${key}: ${actual} > ${ceiling}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
