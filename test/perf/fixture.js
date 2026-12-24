"use strict";

const { fork } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const project = path.resolve(__dirname, "..", "..");
const host = "127.0.0.1";
const demoAgents = [
  ["codex", "GPT-5.4", 0.48, 0.47], ["claude", "Claude Opus 4.6", 0.28, 0.40],
  ["kimi", "Kimi K2.5", 0.14, 0.08], ["codex", "GPT-5.4 mini", 0.10, 0.05],
];
const demoPrices = Object.fromEntries(demoAgents.map(([, model, volume, price]) => [model, {
  input_cost_per_token: 8e-6 * price / volume,
  output_cost_per_token: 5e-6 * price / volume,
  cache_read_input_token_cost: 0.5e-6 * price / volume,
}]));

// Use the same synthetic facts for the screenshots, mobile API and desktop reports.
function demoUsage(now, share) {
  const { costFor, pricingTable } = require("../../lib/ledger-calc.js");
  const { aggregateFacts, hourMs, hourlyTotals } = require("../../lib/ledger-query.js");
  const facts = [];
  const hours = hourlyTotals(+now, true, true);
  const rates = pricingTable(demoPrices);
  for (let day = 0; day < 60; day++) {
    const tokens = [1286, 1086, 846, 1132, 616, 893, 645][day] ?? 400 + (day * 347 % 859);
    const cost = [46.28, 41.02, 30.13, 42.85, 25.32, 32.56, 23.81][day] ?? tokens / 27;
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day);
    const weights = [2, 3, 1, 0, 1, 2, 3, 6, 11, 14, 9, 17, 20, 13, 8, 12, 15, 11, 5, 6, 9, 8, 7, 5]
      .slice(0, day ? 24 : now.getUTCHours() + 1);
    const sum = weights.reduce((a, b) => a + b);
    const last = weights.findLastIndex(weight => weight > 0);
    for (const [index, [source, model, volume, price]] of demoAgents.entries()) {
      const dayTotal = Math.round(tokens * 10000 * share * volume);
      const entry = rates.get(model.toLowerCase());
      const { input_cost_per_token: inputRate, output_cost_per_token: outputRate,
        cache_read_input_token_cost: readRate } = entry.price;
      let remaining = dayTotal;
      weights.forEach((weight, hour) => {
        if (!weight) return;
        const time = midnight + hour * hourMs;
        const total = hour === last ? remaining : Math.floor(dayTotal * weight / sum);
        remaining -= total;
        const prompt = Math.floor(total * .82);
        const output = total - prompt;
        const estimate = cost * share * price * weight / sum;
        const baseline = prompt * inputRate + output * outputRate;
        const read = Math.max(0, Math.min(prompt, Math.round((baseline - estimate) / (inputRate - readRate))));
        const input = prompt - read;
        const usage = { input: source === "codex" ? prompt : input, output, cacheRead: read, cacheWrite: 0 };
        const counters = { input, output, read, write: 0 };
        const fact = { ...counters, source, model, time, total, kind: "request", requests: weight,
          session: `demo-${index}-${day}-${Math.floor(hour / 2)}`, cost: costFor({ source, time, usage }, entry, counters) };
        const cache = { input, read, write: 0, savedUSD: read * (inputRate - readRate), partial: false };
        facts.push({ fact, usage, cache });
        hours.add({ ...fact, cache });
      });
    }
  }
  return { facts, rows: aggregateFacts(facts.map(({ fact, cache }) => ({ ...fact, cache })), { cache: true }).rows,
    ...hours.rows() };
}

function demoPeer(now, share, device) {
  const { sessionId } = require("../../lib/session-report.js");
  const { splitHourlyCache } = require("../../lib/snapshot.js");
  const report = demoUsage(now, share);
  const days = new Map(report.rows.map(row => [row.date + ":" + row.source, row]));
  for (const { fact, cache } of report.facts) {
    const date = new Date(fact.time).toISOString().slice(0, 10);
    const row = days.get(date + ":" + fact.source);
    row.sessionUsage ??= [];
    const key = sessionId(device, fact.source, fact.session);
    row.sessionUsage.push({ key, model: fact.model, cache,
      ...(fact.source === "codex" && fact.model === "GPT-5.4 mini" ? { entryPoint: "orca" } : {}),
      lastActive: fact.time, totalTokens: fact.total, outputTokens: fact.output, requests: fact.requests,
      costUSD: fact.cost, costPartial: false });
    if (fact.source === "codex" && !row.sessionMetrics?.some(entry => entry.key === key)) {
      const dayStart = Date.parse(date);
      row.sessionMetrics ??= [];
      row.sessionMetrics.push({ key, dayStart, dayEnd: dayStart + 86_400_000,
        durationMs: 147000, phases: { wait: 25000, tool: 78000, other: 44000 },
        startMs: fact.time, endMs: fact.time + 147000,
        // A full day's volume can land in the first UTC hour. Context is per turn.
        context: { used: Math.min(220000, Math.round((fact.input + fact.read) * .3)), limit: 258400, at: fact.time } });
    }
  }
  return splitHourlyCache(report);
}

const demoProjects = [
  { cwd: "/Users/demo/workspace/ai-workspace", remote: "git@github.com:demo/monitor-bot.git" },
  { cwd: "/Users/demo/workspace/content-studio", remote: "git@github.com:demo/copy-kit.git" },
  { cwd: "/Users/demo/workspace/market-radar", remote: "git@github.com:demo/stock-signal.git" },
  { cwd: "/Users/demo/workspace/ops-box", remote: "git@github.com:demo/server-deploy.git" },
  { cwd: "/Users/demo/workspace/quant-notes", remote: "git@github.com:demo/value-calc.git" },
  { cwd: "/Users/demo/workspace/readbook", remote: "git@github.com:demo/essay-drafts.git" },
  { cwd: "/Users/demo/workspace/travel-map", remote: "git@github.com:demo/trip-planner.git" },
  { cwd: "/Users/demo/workspace/team-docs", remote: "git@github.com:demo/wiki-sync.git" },
  { cwd: "/Users/demo/workspace/data-pipeline", remote: "git@github.com:demo/etl-jobs.git" },
  { cwd: "/Users/demo/workspace/web-demo", remote: "git@github.com:demo/landing-page.git" },
  { cwd: "/Users/demo/notes/笔记整理", remote: null },
  { cwd: "/Users/demo/notes/素材归档", remote: null },
  { cwd: "/Users/demo/notes/播客草稿", remote: null },
  { cwd: "/Users/demo/notes/活动策划", remote: null },
];
const demoTitles = [
  "梳理周报模板并生成摘要", "排查本地构建缓存失效", "调研向量检索的开源方案", "整理财报季关键指标",
  "写一篇短篇科幻故事", "配置定时备份与告警", "重构导出模块的接口", "对比三款图表组件库",
  "分析行业估值变化", "整理播客口播稿", "排查登录状态过期问题", "搭建个人知识库索引",
  "编写数据清洗脚本", "设计活动签到流程", "修复表格导出乱码", "研究定价策略与竞品",
  "整理旅行路线清单", "优化首页加载速度", "编写接口自动化测试", "草拟项目立项说明",
  "分析用户留存数据", "修改部署脚本端口", "整理会议纪要要点", "写一段产品文案",
  "排查定时任务失败原因", "调研开源许可证差异", "整理客户反馈分类", "实现批量重命名工具",
  "整理读书笔记卡片", "优化数据库慢查询", "对比基金持仓变化", "起草游记开篇",
];

function demoTaskPlans(now, facts) {
  const cutoff = now - 31 * 86_400_000;
  const sessions = new Map();
  for (const { fact } of facts) {
    if (!fact.time || fact.time < cutoff) continue;
    const id = fact.source + "\0" + fact.session;
    let entry = sessions.get(id);
    if (!entry) sessions.set(id, entry = { source: fact.source, session: fact.session, times: [] });
    entry.times.push(fact.time);
  }
  const plans = [];
  for (const entry of sessions.values()) {
    let seed = 7;
    for (const ch of entry.session + entry.source) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    const title = demoTitles[seed % demoTitles.length];
    const project = demoProjects[(seed >>> 5) % demoProjects.length];
    const count = 1 + (seed % 6);
    const start = Math.min(...entry.times);
    const end = Math.max(...entry.times);
    const span = Math.max(end - start, 20 * 60_000);
    const turns = Array.from({ length: count }, (_, index) =>
      start + Math.round((span * index) / Math.max(1, count - 1)) + (index ? index * 1_000 : 0));
    plans.push({ ...entry, title, project, category: require("../../lib/task-category.js").classifyTask(title, ""), turns });
  }
  return plans;
}

function seedDemoTasks(db, checkout, now, facts) {
  const taskHistory = require(path.join(checkout, "lib/task-history.js"));
  taskHistory.schema(db);
  const insertSession = db.prepare(`INSERT OR REPLACE INTO task_sessions
    (file_id, source, session, cwd, git_url, title, parent, first_at, last_at, turns_known, category)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const insertTurn = db.prepare("INSERT OR REPLACE INTO task_turns (file_id, source, session, turn_id, time) VALUES (?,?,?,?,?)");
  for (const plan of demoTaskPlans(now, facts)) {
    const firstAt = Math.min(...plan.turns), lastAt = Math.max(...plan.turns);
    insertSession.run("demo-local", plan.source, plan.session, plan.project.cwd, plan.project.remote,
      plan.title, null, firstAt, lastAt, 1, plan.category);
    plan.turns.forEach((time, index) => insertTurn.run("demo-local", plan.source, plan.session, "t" + index, time));
  }
}

function demoPeerTasks(now, facts, device) {
  const taskHistory = require("../../lib/task-history.js");
  const { sessionId } = require("../../lib/session-report.js");
  return demoTaskPlans(now, facts).map((plan) => {
    const project = taskHistory.projectInfo(plan.project.cwd, plan.project.remote);
    const turns = {};
    for (const time of plan.turns) {
      const date = new Date(time).toISOString().slice(0, 10);
      turns[date] = (turns[date] ?? 0) + 1;
    }
    return {
      key: sessionId(device, plan.source, sessionId(device, plan.source, plan.session)),
      source: plan.source,
      project: project?.key ?? null,
      projectKind: project?.kind ?? null,
      category: plan.category,
      parent: null,
      firstAt: Math.min(...plan.turns),
      lastAt: Math.max(...plan.turns),
      turnsKnown: true,
      turns,
    };
  });
}

function seedLedger(checkout, now, demo) {
  const store = require(path.join(checkout, "lib/ledger-store.js"));
  const db = store.openLedger(true);
  const syncAt = now.toISOString();
  const sources = ["claude", "codex", "dsh"];
  const base = { total: 12500, input: 10000, output: 1000, read: 1500, write: 0,
    model: "sample-model", requests: 1, cost: 0.032, kind: "request" };
  const facts = db.prepare("INSERT INTO facts VALUES (?,?,1,NULL,?)");
  if (store.revision(db, "Benchmark fixture", demo ? demoPrices : {}, "fixture") !== 1)
    throw Error("Expected a new fixture ledger");
  const rows = [];
  db.exec("BEGIN");
  if (demo) {
    // Equal activity timestamps are ordered by session IDs derived from the ledger ID.
    db.exec("UPDATE identity SET ledger_id='3a85f2b2-ccdc-495a-9946-898b21c52b60'");
    const evidence = db.prepare("INSERT INTO evidence VALUES (?,?,?,?,?,1)");
    const demoFacts = demoUsage(now, 824 / 1286).facts;
    demoFacts.forEach(({ fact, usage }, i) => {
      const key = String(i);
      const id = i + 1;
      evidence.run(id, fact.source, key, key, JSON.stringify({ usage }));
      facts.run(fact.source, key, JSON.stringify({ ...fact, selectedEvidenceId: id }));
    });
    seedDemoTasks(db, checkout, now, demoFacts);
  }
  for (let day = 0; !demo && day < 180; day++) {
    const point = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day, 12));
    const date = point.toISOString().slice(0, 10);
    const records = 122;
    for (let i = 0; i < records; i++) {
      const source = sources[i % sources.length];
      facts.run(source, day + ":" + i, JSON.stringify({ ...base, source, time: Math.min(point.valueOf(), now.valueOf()) }));
    }
    for (const source of sources) rows.push({
      date, source, totalTokens: 125000, costUSD: 0.32, requests: 10,
      unknownPriceRequests: 0, models: [base.model],
    });
  }
  store.put(db, "last_sync", now.valueOf());
  db.exec("CREATE TABLE peer_reports (peer TEXT PRIMARY KEY, last_sync INTEGER NOT NULL, " +
    "received_at INTEGER NOT NULL, report TEXT NOT NULL)");
  const insertPeer = db.prepare("INSERT INTO peer_reports VALUES (?,?,?,?)");
  for (const [peer, id, volume] of [
    ["sample@air", "0d77d3c8-e2cb-461a-b6af-9c878498b1a5", 317],
    ["sample@laptop", "f0e2a51b-44c1-4c0c-97c3-96f97963cf49", 145],
  ]) {
    const peerUsage = demo ? demoUsage(now, volume / 1286) : null;
    const synthetic = demo ? demoPeer(now, volume / 1286, id) : { rows };
    insertPeer.run(peer, now.valueOf(), now.valueOf(), JSON.stringify({
      granularity: "daily", lastSync: syncAt, generatedAt: syncAt, revision: 1,
      ledger_id: id, tenant_id: id, since: null, rows: synthetic.rows,
      hourly: synthetic.hourly, earlierHourly: synthetic.earlierHourly,
      hourlyTools: synthetic.hourlyTools, hourlyModelCosts: synthetic.hourlyModelCosts, hourlyCache: synthetic.hourlyCache,
      ...(peerUsage ? { taskSessions: demoPeerTasks(now, peerUsage.facts, id) } : {}),
    }));
  }
  db.exec("COMMIT");
  db.close();
}

function seedDemo(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, "devices.json"), JSON.stringify({
    local: { name: "MacBook Air" },
    "0d77d3c8-e2cb-461a-b6af-9c878498b1a5": { name: "Mac mini" },
    "f0e2a51b-44c1-4c0c-97c3-96f97963cf49": { name: "Studio" },
  }));
}

async function serve(checkout, time, demo) {
  const dataDir = process.env.AIUSAGE_UI_DATA_DIR;
  const password = randomBytes(24).toString("base64url");
  const cache = process.env.AIUSAGE_PRICING_CACHE;
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.copyFileSync(path.join(checkout, "lib/pricing-cache.json"), cache);
  if (demo) {
    // Only the two example rows should need review in the guided edit flow.
    const { isFallback } = require("../../lib/pricing.js");
    const catalog = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(cache, "utf8")))
      .filter(([, entry]) => !isFallback(entry)));
    const { isPriceModel } = require("../../lib/update-price.js");
    for (const [model, price] of Object.entries(demoPrices)) {
      if (isPriceModel(model)) catalog[model] ??= price;
    }
    catalog["example/preview"] = null;
    catalog["example/custom"] = null;
    for (let index = 1; index <= 45; index++) {
      const name = `zzz-demo-model-${String(index).padStart(2, "0")}`;
      catalog[name] = {
        input_cost_per_token: 0.000002,
        output_cost_per_token: 0.00001,
        cache_read_input_token_cost: 0.0000002,
        cache_creation_input_token_cost: 0.0000025,
        cache_creation_input_token_cost_above_1hr: 0.000004,
      };
    }
    fs.writeFileSync(cache, JSON.stringify(catalog));
  }
  seedLedger(checkout, new Date(time), demo);
  if (demo) seedDemo(dataDir);
  const auth = require(path.join(checkout, "dashboard/auth.js"));
  const { createServer } = require(path.join(checkout, "dashboard/server.js"));
  await auth.setPassword(dataDir, password);
  const app = createServer({ dataDir, origin: demo ? "https://dashboard.example.test" : undefined });
  process.once("disconnect", () => {
    app.close();
    app.closeAllConnections();
  });
  await once(app.listen(0, host), "listening");
  const base = `http://${host}:${app.address().port}`;
  const response = await fetch(base + "/api/v1/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ password }),
  });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  await response.text();
  if (!response.ok || !cookie) {
    app.close();
    throw Error("Fixture login failed.");
  }
  process.send({ base, password, cookie });
}

async function withFixture(checkout, { time = Date.now(), demo = false } = {}, work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiusage-fixture-"));
  const home = path.join(dir, "home");
  const cache = path.join(home, ".cache");
  if (demo) {
    const dir = path.join(home, "demo-sessions");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "demo.jsonl"), JSON.stringify({
      type: "event_msg", timestamp: time,
      payload: { type: "token_count", info: { total_token_usage: { input_tokens: 8 } } },
    }) + "\n");
  }
  const child = fork(__filename, [path.resolve(checkout), String(time), String(demo)], {
    execArgv: ["--disable-warning=ExperimentalWarning"],
    env: {
      // Agent-specific overrides can point outside the fixture even after changing HOME.
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|LANG|LC_ALL)$/i.test(name))),
      HOME: home,
      USERPROFILE: home,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_STATE_HOME: path.join(dir, "state"),
      AIUSAGE_LEDGER_DB: path.join(dir, "ledger.sqlite3"),
      AIUSAGE_PRICING_CACHE: path.join(cache, "pricing-cache.json"),
      AIUSAGE_UI_DATA_DIR: path.join(dir, "dashboard"),
      TZ: "UTC",
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { diagnostics = (diagnostics + chunk).slice(-2048); });
  const exited = once(child, "exit");
  try {
    const endpoint = await Promise.race([
      once(child, "message").then(([value]) => value),
      exited.then(([code]) => { throw Error(`Fixture dashboard exited with status ${code}.\n${diagnostics.trim()}`); }),
    ]);
    return await work(endpoint);
  } finally {
    try {
      if (child.connected) child.disconnect();
      await exited;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function contextFor(browser, { base, cookie }, options = {}) {
  const context = await browser.newContext({ locale: "en-US", timezoneId: "UTC", ...options });
  if (cookie) {
    const separator = cookie.indexOf("=");
    await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: base }]);
  }
  return context;
}

if (require.main === module) {
  const [checkout, time, demo] = process.argv.slice(2);
  serve(checkout, Number(time), demo === "true").catch((error) => {
    console.error(error.message);
    if (process.connected) process.disconnect();
    process.exitCode = 1;
  });
}

module.exports = { project, withFixture, contextFor };
