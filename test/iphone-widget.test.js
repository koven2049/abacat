"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const template = fs.readFileSync(path.join(__dirname, "../dashboard/widgets/iphone/iphone-widget.txt"), "utf8");
const origin = "https://dashboard.example:8443";
const code = "01234567";
const now = Date.parse("2026-03-05T07:30:00Z");
const summary = {
  date: "2026-03-05", timezone: "Asia/Shanghai", totalTokens: 1234567, costUSD: 12.34,
  costPartial: false, lastSync: "2026-03-04T16:20:00.000Z", incomplete: false,
};
const ranking = {
  topAgent: { name: "Codex", totalTokens: 38202000 },
  topModel: { name: "GPT-5.4", totalTokens: 26103000 },
};
const ranked = {
  ...ranking, totalTokens: 51520000, lastSync: "2026-03-05T07:24:00.000Z",
};
const trends = {
  ...ranked,
  hourly: [422, 160, 80, 10, 0, 0, 190, 480, 570, 580, 590, 500, 140, 540, 620, 270]
    .map((n, i) => ({ hour: String(i).padStart(2, "0"), totalTokens: n * 10000 })),
  daily: [22500000, 49700000, 18300000, 32100000, 57800000, 43200000, ranked.totalTokens],
};
const cacheKey = "aiusage.widget.today." + origin;
const paired = { status: 200, body: { paired: true } };
const today = (changes) => ({ status: 200, body: { ...summary, ...changes } });

function phone() {
  const keys = new Map();
  let serial = 0;
  async function run({ site = origin, app = false, language = "zh-Hans", time = now,
    family = "accessoryRectangular", input = code, actions = [0], replies = [], pad = false, os = 26 } = {}) {
    const requests = [], alerts = [], events = [];
    let widget, preview, completed = false;
    class Request {
      constructor(url) { this.url = url; }
      async loadString() {
        requests.push(this);
        const reply = replies.shift();
        if (!reply) throw Error("offline " + this.headers.Authorization);
        this.response = { statusCode: reply.status, url: this.url };
        if (reply.duringRequest) await reply.duringRequest();
        if (reply.throw) throw Error("private detail");
        return reply.raw ?? JSON.stringify(reply.body);
      }
    }
    class Alert {
      addSecureTextField(label, value) {
        this.secure = { label, value };
        return { setNumberPadKeyboard() {} };
      }
      choices = [];
      addAction(title) { this.choices.push(title); }
      async presentSheet() { return this.presentAlert(); }
      addCancelAction() {}
      async presentAlert() { alerts.push(this); return actions.shift() ?? -1; }
      textFieldValue() { return input; }
    }
    class Stack {
      children = [];
      setPadding(...padding) { this.padding = padding; }
      addText(text) {
        const line = { text, rightAlignText() { this.align = "right"; } };
        this.children.push(line);
        return line;
      }
      addSpacer(length) { this.children.push({ spacer: true, length }); }
      addStack() { const stack = new Stack(); this.children.push(stack); return stack; }
      layoutHorizontally() { this.layout = "horizontal"; }
      layoutVertically() { this.layout = "vertical"; }
      centerAlignContent() { this.align = "center"; }
      bottomAlignContent() { this.align = "bottom"; }
    }
    class ListWidget extends Stack {
      async presentAccessoryRectangular() { this.presentedAs = "accessoryRectangular"; preview = this; }
      async presentSmall() { this.presentedAs = "small"; preview = this; }
      async presentMedium() { this.presentedAs = "medium"; preview = this; }
      async presentLarge() { this.presentedAs = "large"; preview = this; }
      async presentExtraLarge() { this.presentedAs = "extraLarge"; preview = this; }
      async presentExtraLargePortrait() { this.presentedAs = "extraLargePortrait"; preview = this; }
    }
    class Color {
      constructor(hex, alpha = 1) { this.hex = hex; this.alpha = alpha; }
      static white() { return new Color("#ffffff"); }
      static clear() { return new Color("#00000000"); }
    }
    const flatten = node => node.children ? node.children.flatMap(flatten) : node.text === undefined ? [] : [node];
    class Clock extends Date {
      constructor(...args) { super(...(args.length ? args : [time])); }
      static now() { return time; }
    }
    await vm.runInNewContext(`(async () => {\n${template.replace("__AIUSAGE_ORIGIN__", site)}\n})()`, {
      config: { runsInApp: app, runsInWidget: !app, widgetFamily: app ? null : family },
      Request, Alert, ListWidget, Color, Date: Clock,
      Device: { language: () => language, isPad: () => pad, systemVersion: () => String(os) },
      LinearGradient: class {},
      Point: class { constructor(x, y) { this.x = x; this.y = y; } },
      Size: class { constructor(width, height) { this.width = width; this.height = height; } },
      Font: {
        semiboldSystemFont: size => ({ size, weight: "semibold" }),
        systemFont: size => ({ size, weight: "regular" }),
        semiboldMonospacedSystemFont: size => ({ size, weight: "semibold", mono: true }),
        mediumMonospacedSystemFont: size => ({ size, weight: "medium", mono: true }),
      },
      UUID: { string: () => "ABCDEF00-0000-4000-8000-" + String(++serial).padStart(12, "0") },
      Keychain: {
        contains: key => keys.has(key), get: key => keys.get(key),
        set: (key, value) => keys.set(key, value), remove: key => keys.delete(key),
      },
      Script: { setWidget(value) { widget = value; }, complete() { completed = true; } },
      console: { log: (...args) => events.push(args), error: (...args) => events.push(args) },
    });
    assert.equal(completed, true);
    assert.deepEqual(events, []);
    assert.doesNotMatch(JSON.stringify({ widget, alerts, preview }), /aiw_|0123 ?4567|private detail/);
    assert.doesNotMatch(JSON.stringify(requests.map(r => r.url)), /aiw_|0123 ?4567/);
    assert.doesNotMatch(JSON.stringify([...keys]), /01234567|private detail/);
    const layout = widget || preview;
    const rows = layout?.children.map(row => flatten(row).map(cell => cell.text)) || [];
    const lines = rows.map(row => row.join(" "));
    return { requests, alerts, widget, preview, cells: layout ? flatten(layout) : [], rows, lines, text: lines.join("\n") };
  }
  return { run, keys, pair: (changes) => run({ app: true, replies: [paired, today(changes)] }) };
}

test("Scriptable pairs only in-app over HTTPS and sends a fresh Keychain bearer to the same origin", async () => {
  assert.equal(template.match(/__AIUSAGE_ORIGIN__/g).length, 1);
  assert.doesNotMatch(template, /Pasteboard|clipboard|0123 ?4567|console\./i);
  assert.ok(template.includes('const origin = "__AIUSAGE_ORIGIN__";'));
  const { run, pair, keys } = phone();
  for (const site of ["http://dashboard.example", "https://a.example@b.example", origin + "/path", origin + "?query"]) {
    const invalid = await run({ site, app: true });
    assert.equal(invalid.requests.length, 0);
    assert.equal(invalid.alerts.length, 0);
    assert.equal(invalid.preview.url, undefined);
  }
  const initial = await run();
  assert.equal(initial.alerts.length + initial.requests.length, 0);
  assert.match(initial.text, /Scriptable/);
  const { requests, alerts, preview, lines } = await pair({ extra: "private detail" });
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].secure && !alerts[0].secure.value);
  assert.equal(preview.url, origin + "/#mobile");
  assert.deepEqual(lines, ["今日 1.23M 00:20", "在看板开启排名"]);
  assert.deepEqual(requests.map(r => [r.method, r.url]), [
    ["POST", origin + "/api/v1/widget/claim"], ["GET", origin + "/api/v1/widget/today"],
  ]);
  const [claim, get] = requests;
  assert.deepEqual(JSON.parse(claim.body), { code });
  assert.equal(claim.headers["Content-Type"], "application/json");
  assert.equal(get.body, undefined);
  assert.equal(claim.headers.Authorization, get.headers.Authorization);
  assert.match(get.headers.Authorization, /^Bearer aiw_[a-f0-9]{64}$/);
  assert.ok([...keys.values()].includes(get.headers.Authorization.slice(7)));
  for (const r of requests) {
    assert.equal(r.onRedirect({ url: "https://other.example" }), null);
    assert.equal(r.allowInsecureRequest, false);
    assert.equal(r.headers.Cookie, undefined);
  }
  const reload = await run({ replies: [today()] });
  assert.equal(reload.requests[0].headers.Authorization, get.headers.Authorization);
  assert.equal(reload.widget.refreshAfterDate.getTime(), now + 15 * 60 * 1000);
  assert.equal(reload.widget.url, origin + "/#mobile");
  assert.equal((await run({ site: "https://other.example" })).requests.length, 0);
});

test("localized widget labels reuse the existing pairing and same-day cache", async () => {
  const { run, keys } = phone();
  for (const [language, name, title] of [["zh-Hans", "账房猫", "配对账房猫"], ["en", "Abacat", "Pair Abacat"]]) {
    assert.equal((await run({ language })).lines[0], name);
    const prompt = await run({ language, app: true, actions: [-1] });
    assert.equal(prompt.alerts[0].title, title);
  }
  const token = "aiw_" + "a".repeat(64);
  keys.set("aiusage.widget.token." + origin, token);
  keys.set(cacheKey, JSON.stringify(summary));
  for (const [language, name] of [["zh-Hans", "账房猫"], ["en", "Abacat"]]) {
    const cached = await run({ language, app: true });
    assert.equal(cached.alerts[0].title, name);
    assert.equal(cached.requests[0].headers.Authorization, "Bearer " + token);
    assert.match(cached.text, /1\.23M/);
    assert.doesNotMatch(cached.text, /\$|12\.34/);
  }
  const { costUSD, costPartial, ...base } = summary;
  assert.deepEqual(JSON.parse(keys.get(cacheKey)), base);
  assert.equal(keys.size, 2);
});

test("pasting the grouped code from the dashboard preserves leading zeros", async () => {
  const { run } = phone();
  const result = await run({ app: true, input: " 0123 4567\n", replies: [paired, today()] });
  assert.deepEqual(JSON.parse(result.requests[0].body), { code });
  assert.equal(result.lines.length, 2);
});

test("cancelled, malformed and rejected codes never persist, failed replacements preserve the old pairing", async () => {
  const { run, keys, pair } = phone();
  const cancelled = await run({ app: true, actions: [-1] });
  assert.equal(cancelled.requests.length, 0);
  assert.equal(cancelled.preview, undefined);
  for (const opts of [{ input: "1234567" }, { input: "1234567x" }, { input: "012 34567" }, { input: "0123-4567" }]) {
    assert.equal((await run({ app: true, ...opts })).requests.length, 0);
  }
  for (const reply of [{ status: 200, body: { paired: false } }, { status: 403, raw: "private detail" },
    { status: 302, body: { paired: true } }]) {
    const result = await run({ app: true, replies: [reply] });
    assert.equal(result.requests.length, 1);
    assert.equal(keys.size, 0);
    assert.match(result.text, /失败/);
  }
  const first = await pair();
  const before = [...keys];
  await run({ app: true, actions: [4, 0], replies: [{ status: 401, raw: "private detail" }] });
  assert.deepEqual([...keys], before);
  const next = await run({ app: true, actions: [4, 0], replies: [paired, today()] });
  assert.notEqual(next.requests[0].headers.Authorization, first.requests[0].headers.Authorization);
});

test("the Lock Screen shows exactly three ranked rows with a shared right-aligned detail column", async () => {
  const { run, pair } = phone();
  await pair(ranked);
  const result = await run({ replies: [today(ranked)] });
  assert.deepEqual(result.rows, [["今日", "51.52M", "15:24"], ["Codex", "38.2M"], ["GPT-5.4", "26.1M"]]);
  const [header, ...ranks] = result.widget.children;
  const [, total, headerSpacer, stamp] = header.children;
  assert.deepEqual(headerSpacer, { spacer: true, length: null });
  assert.equal(total.font.mono, true);
  assert.equal(stamp.align, "right");
  assert.ok(stamp.textOpacity < 1);
  for (const row of ranks) {
    assert.equal(row.layout, "horizontal");
    const [label, spacer, value] = row.children;
    assert.deepEqual(spacer, { spacer: true, length: null });
    assert.equal(value.align, "right");
    assert.equal(value.font.mono, true);
    assert.ok(value.font.size < total.font.size);
    for (const cell of [label, value]) {
      assert.equal(cell.lineLimit, 1);
      assert.ok(cell.minimumScaleFactor < 1);
    }
  }
  assert.deepEqual(result.widget.padding, [0, 0, 0, 0]);
  const home = await run({ family: "small", language: "en", replies: [today(ranked)] });
  assert.deepEqual(home.widget.padding, [12, 12, 12, 12]);
  assert.deepEqual(home.lines, ["Today 51.52M 15:24", "Codex 38.2M", "GPT-5.4 26.1M"]);
});

test("Home Screen text stays readable across the mint gradient, Lock Screen widgets stay transparent", async () => {
  const { run, pair } = phone();
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../dashboard/public/manifest.webmanifest"), "utf8"));
  const rgb = color => color.hex.slice(1).match(/../g).map(c => parseInt(c, 16) / 255);
  const luminance = channels => channels.reduce((sum, c, i) => sum +
    [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4), 0);
  const checkHome = ({ widget, cells }) => {
    const { colors, locations } = widget.backgroundGradient;
    assert.ok(new Set(colors.map(c => c.hex)).size >= 3);
    assert.equal(colors.length, locations.length);
    assert.equal(locations[0], 0);
    assert.equal(locations.at(-1), 1);
    assert.ok(cells.length > 0);
    for (const stop of colors) {
      const bg = rgb(stop);
      assert.ok(luminance(bg) > 0.6);
      for (const cell of cells) {
        const fg = rgb(cell.textColor).map((c, i) => bg[i] + (c - bg[i]) * (cell.textOpacity ?? 1));
        assert.ok((luminance(bg) + 0.05) / (luminance(fg) + 0.05) >= 4.5, cell.text);
      }
    }
  };
  checkHome(await run({ family: "medium" }));
  const { preview } = await pair(ranked);
  assert.equal(preview.backgroundColor.hex, "#00000000");
  assert.equal(preview.backgroundGradient, undefined);
  for (const family of ["small", "medium", "large", "extraLarge", "extraLargePortrait"]) {
    const home = await run({ family, replies: [today(trends)] });
    checkHome(home);
    assert.equal(home.cells[1].textColor.hex, manifest.theme_color);
    assert.match(home.text, /今日 51\.52M 15:24/);
    assert.match(home.text, /Codex.*38\.2M/);
    assert.match(home.text, /GPT-5\.4.*26\.1M/);
    assert.doesNotMatch(home.text, /费用|USD|12\.34|\$/);
  }
  for (const family of ["accessoryRectangular", "accessoryInline", "accessoryCircular"]) {
    const { widget, cells } = await run({ family, replies: [today(ranked)] });
    assert.equal(widget.addAccessoryWidgetBackground, false);
    assert.equal(widget.backgroundColor.hex, "#00000000");
    assert.equal(widget.backgroundGradient, undefined);
    for (const cell of cells) assert.equal(cell.textColor, undefined);
  }
});

test("ranked names shorten without consuming the numeric column", async () => {
  const { run, pair } = phone();
  await pair();
  const result = await run({ replies: [today({
    ...ranked, topAgent: { name: "Very long coding agent", totalTokens: 38202000 },
    topModel: { name: "综合语言模型版本 GPT", totalTokens: 26103000 },
  })] });
  assert.deepEqual(result.rows[1], ["Very long co…", "38.2M"]);
  assert.deepEqual(result.rows[2], ["综合语言模型…", "26.1M"]);
});

test("only exceptional sync states are labeled, and absent usage differs from zero", async () => {
  const { run, pair } = phone();
  await pair(ranked);
  const delayed = await run({ replies: [today({ ...ranked, incomplete: true, costPartial: true })] });
  assert.deepEqual(delayed.lines, ["今日 51.52M 最后更新: 15:24", "Codex 38.2M", "GPT-5.4 26.1M"]);
  for (const family of ["small", "medium", "large", "extraLarge", "extraLargePortrait", "accessoryInline"]) {
    const data = { ...trends, incomplete: true, lastSync: "2026-03-05T08:46:00Z" };
    const time = Date.parse("2026-03-05T09:05:00Z");
    const result = await run({ family, time, replies: [today(data)] });
    assert.match(result.text, /最后更新: 16:46/);
    assert.doesNotMatch(result.text, /延迟|17:05/);
    const en = await run({ family, time, language: "en", replies: [today(data)] });
    assert.match(en.text, /Last updated: 16:46/);
  }
  const waiting = await run({ replies: [today({
    totalTokens: null, lastSync: null, incomplete: true, topAgent: null, topModel: null,
  })] });
  assert.deepEqual(waiting.lines, ["今日 — 待同步", "Agent —", "模型 —"]);
  const inline = await run({ family: "accessoryInline", language: "en",
    replies: [today({ ...ranked, totalTokens: 0, costUSD: 0 })] });
  assert.deepEqual(inline.lines, ["Today 0 · 15:24"]);
  const crossDay = await run({ replies: [today({
    ...ranked, incomplete: true, lastSync: "2026-03-04T15:59:00Z",
  })] });
  assert.deepEqual(crossDay.lines, ["今日 51.52M 待同步", "Codex 38.2M", "GPT-5.4 26.1M"]);
  const small = await run({ replies: [today({ totalTokens: -1500 })] });
  assert.deepEqual(small.lines, ["今日 -1.50K 00:20", "在看板开启排名"]);
  const circular = await run({ family: "accessoryCircular", replies: [today(ranked)] });
  assert.deepEqual(circular.lines, ["51.52M"]);
});

test("the same-day cache whitelists display fields, including only authorized rank fields", async () => {
  const { run, pair, keys } = phone();
  await pair();
  const live = await run({ replies: [today({
    ...ranked, costUSD: "discard cost marker", costPartial: "discard partial marker", extra: "private detail",
    topAgent: { ...ranked.topAgent, another: "private detail", costUSD: 7.03 },
  })] });
  assert.deepEqual(live.lines, ["今日 51.52M 15:24", "Codex 38.2M", "GPT-5.4 26.1M"]);
  assert.deepEqual(JSON.parse(keys.get(cacheKey)), {
    date: summary.date, timezone: summary.timezone, totalTokens: ranked.totalTokens, incomplete: false,
    lastSync: new Date(ranked.lastSync).toISOString(), ...ranking,
  });
  const offline = await run({ language: "en" });
  assert.deepEqual(offline.lines, ["Today 51.52M Stale 15:24", "Codex 38.2M", "GPT-5.4 26.1M"]);
  const disabled = await run({ replies: [today()] });
  assert.deepEqual(disabled.lines, ["今日 1.23M 00:20", "在看板开启排名"]);
  assert.doesNotMatch(keys.get(cacheKey), /GPT-5\.4|Codex|topAgent|topModel|costUSD|costPartial/);
  assert.deepEqual((await run()).lines, ["今日 1.23M 离线 00:20", "在看板开启排名"]);
  assert.deepEqual((await run({ family: "accessoryInline" })).lines, ["今日 1.23M · 离线"]);
});

test("invalid or incomplete rank data keeps a valid total, and an omitted pair signals disabled ranking", async () => {
  const { run, pair, keys } = phone();
  await pair(ranked);
  const invalid = await run({ replies: [today({
    ...ranked, topAgent: { name: "private detail", totalTokens: 1.5 },
    topModel: { name: "private detail", totalTokens: -1 },
  })] });
  assert.deepEqual(invalid.lines, ["今日 51.52M 15:24", "Agent —", "模型 —"]);
  assert.doesNotMatch(keys.get(cacheKey), /private detail|GPT-5\.4|Codex/);
  const incomplete = await run({ replies: [today({ topModel: ranked.topModel })] });
  assert.deepEqual(incomplete.lines, ["今日 1.23M 00:20", "在看板开启排名"]);
  assert.doesNotMatch(keys.get(cacheKey), /GPT-5\.4/);
});

test("only validated same-day figures survive a failed refresh, never stale figures after midnight", async () => {
  const { run, pair, keys } = phone();
  await pair();
  for (const replies of [[], [{ status: 500, raw: "private detail" }], [{ status: 200, raw: "<html>" }],
    [today({ date: "2026-03-04" })],
    [today({ timezone: "invalid/zone" })], [today({ totalTokens: 1.5 })]]) {
    const failed = await run({ replies });
    assert.match(failed.text, /1\.23M/);
    assert.match(failed.text, /离线/);
  }
  const next = await run({ time: Date.parse("2026-03-05T16:00:00Z") });
  assert.doesNotMatch(next.text, /1\.23M|12\.34|\$0/);
  assert.match(next.text, /失败/);
  assert.equal(keys.size, 1);
});

test("a broken local cache is discarded without losing a valid pairing", async () => {
  const { run, pair, keys } = phone();
  await pair();
  keys.set(cacheKey, "{");
  const failure = await run();
  assert.match(failure.text, /刷新失败/);
  assert.equal(keys.has(cacheKey), false);
  assert.match((await run({ replies: [today()] })).text, /1\.23M/);
});

test("authorization failures erase both keys even with non-JSON errors and never prompt on the Lock Screen", async () => {
  for (const status of [401, 403]) {
    const { run, pair, keys } = phone();
    await pair(ranked);
    const revoked = await run({ replies: [{ status, raw: "private detail", throw: status === 403 }] });
    assert.equal(keys.size, 0);
    assert.equal(revoked.alerts.length, 0);
    assert.match(revoked.text, /配对/);
    assert.doesNotMatch(revoked.text, /51\.52M|Codex|GPT-5\.4/);
    assert.equal((await run()).requests.length, 0);
  }
});

test("a late response cannot erase a new pairing or expose the previous snapshot", async () => {
  for (const response of [{ status: 401 }, today(ranked)]) {
    const { run, pair } = phone();
    await pair(ranked);
    const late = await run({ replies: [{ ...response, duringRequest: () =>
      run({ app: true, actions: [4, 0], replies: [paired, today({ totalTokens: 123 })] }) }] });
    assert.doesNotMatch(late.text, /51\.52M|Codex|GPT-5\.4/);
    const cached = await run();
    assert.match(cached.text, /今日 123 离线/);
    assert.doesNotMatch(cached.text, /51\.52M|Codex|GPT-5\.4/);
  }
});

test("larger widget families add shares, hourly peaks, daily trends and separate detail layouts", async () => {
  const { run, pair } = phone();
  await pair();
  for (const family of ["small", "medium", "large", "extraLarge", "extraLargePortrait"]) {
    const expanded = !["small", "medium"].includes(family);
    const result = await run({ family, replies: [today(trends)] });
    assert.equal(result.requests[0].headers["X-Abacat-Widget"], expanded ? "trends" : "tokens");
    if (family === "small") assert.doesNotMatch(result.text, /%/);
    else {
      assert.match(result.text, /占今日 74%/);
      assert.match(result.text, /占该 Agent 68%/);
    }
    if (!expanded) {
      assert.doesNotMatch(result.text, /峰值|近 7 天/);
      continue;
    }
    assert.match(result.text, /峰值 14:00 · 6\.2M/);
    assert.match(result.text, /近 7 天/);
    assert.match(result.text, /2\/27/);
    if (family === "large") assert.doesNotMatch(result.text, /昨日全天/);
    else {
      assert.match(result.text, /昨日全天.*43\.2M/);
      assert.match(result.text, /3\/3.*57\.8M/);
      assert.match(result.text, /15:00.*2\.7M/);
      const sideBySide = result.widget.children.some(row => row.layout === "horizontal" &&
        row.children.filter(c => c.layout === "vertical").length === 2);
      assert.equal(sideBySide, family === "extraLarge");
    }
  }
});

test("Scriptable previews match each supported family and keep pairing separate", async () => {
  const { run, pair } = phone();
  await pair(ranked);
  for (const [i, family] of ["accessoryRectangular", "small", "medium", "large", "extraLarge", "extraLargePortrait"].entries()) {
    const p = await run({ app: true, pad: true, os: 27, actions: [i], replies: [today(trends)] });
    assert.equal(p.preview.presentedAs, family);
    assert.equal(p.requests.length, 1);
    assert.equal(p.requests[0].method, "GET");
    const live = await run({ family, replies: [today(trends)] });
    assert.deepEqual(p.lines, live.lines);
  }
  const phoneMenu = await run({ app: true, language: "en", actions: [-1] });
  assert.equal(phoneMenu.alerts[0].choices.length, 5);
  assert.equal(phoneMenu.alerts[0].choices.at(-1), "Pair again");
  assert.equal(phoneMenu.requests.length, 0);
});

test("trends keep unknown samples distinct from zero and never cache arbitrary fields or prices", async () => {
  const { run, pair, keys } = phone();
  await pair();
  const family = "extraLargePortrait";
  const input = {
    hourly: [{ hour: "00", totalTokens: 0, name: "private detail", costUSD: 42 }, { hour: "01", totalTokens: null }],
    daily: [null, 0, null, null, null, null, 0], totalTokens: 0,
  };
  const result = await run({ family, replies: [today(input)] });
  assert.doesNotMatch(result.text, /NaN|%|USD|Codex|GPT|峰值 00:00/);
  assert.match(result.text, /开启排名/);
  const snapshot = JSON.parse(keys.get(cacheKey));
  assert.deepEqual(snapshot.hourly, [{ hour: "00", totalTokens: 0 }, { hour: "01", totalTokens: null }]);
  assert.deepEqual(snapshot.daily, input.daily);
  assert.doesNotMatch(JSON.stringify(snapshot), /cost|USD|private/);
  const stale = await run({ family });
  assert.match(stale.text, /离线/);
  assert.match(stale.text, /近 7 天/);
  const bad = await run({ family, replies: [today({ ...ranked, hourly: [{ hour: "private detail", totalTokens: 9 }],
    daily: Array(8).fill(50) })] });
  assert.doesNotMatch(bad.text, /峰值|NaN|USD/);
  assert.match(bad.text, /51\.52M/);
  assert.match(bad.text, /Codex/);
  const cleaned = JSON.parse(keys.get(cacheKey));
  assert.ok(!cleaned.daily && !cleaned.hourly);
  const legacy = await run({ family, language: "en", replies: [today(ranked)] });
  assert.doesNotMatch(legacy.text, /NaN|USD|\$/);
  assert.match(legacy.text, /Codex/);
});
