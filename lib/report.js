#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const { sources, readProvider } = require("../providers");
const { configuredProviders, formatOf } = require("./source-config.js");
const { boxTable, dispWidth, expandRow, fmtTok, truncateDisp } = require("./table.js");
const { resolveSince } = require("./date-options.js");
const { handleCliOutput, terminalJson, terminalText } = require("./cli-io.js");

const usage = "Usage: node report.js [daily|monthly|session|days|hourly] [OPTIONS]";

async function codexReportPrices(evidence, offline) {
  const { cachedPrices } = require("./ledger-store.js");
  const prices = { ...cachedPrices() };
  if (offline) return prices;
  const { fetchPricingCatalog, findOpenAiPrice, isOpenAiModel } = require("./pricing.js");
  const { pricingTable, resolvePriceKey } = require("./ledger-calc.js");
  const table = pricingTable(prices);
  const missing = new Set();
  for (const { model, usage } of evidence) {
    if (isOpenAiModel(model) && !resolvePriceKey(table, model, usage.provider)) missing.add(model);
  }
  if (!missing.size) return prices;
  try {
    const catalog = await fetchPricingCatalog();
    for (const model of missing) {
      const match = findOpenAiPrice(catalog, model);
      if (match) prices[model] = match.entry;
    }
  } catch (error) {
    process.stderr.write(`[codex] Could not read online prices: ${terminalText(error.message)}\n`);
  }
  return prices;
}

function renderHourly(rows, sourceNames = sources, options = {}) {
  if (rows.length === 0) return "No usage found.";
  const headers = ["Hour", "Source", "Models", "Tokens", "API est."];
  const groups = new Map(); // 每小时一组，组间有分隔线
  for (const r of rows) {
    const physical = expandRow([
      r.hour, r.source,
      [...r.models].sort().map((m) => "- " + m),
      fmtTok(r.totalTokens), rowCharge(r),
    ]);
    let g = groups.get(r.hour);
    if (!g) groups.set(r.hour, (g = []));
    g.push(...physical);
  }
  const charges = totalCharges(rows, "rows");
  const footer = [
    "Total", charges.labels, "-",
    fmtTok(rows.reduce((a, r) => a + r.totalTokens, 0)),
    charges.amounts,
  ];
  const title = `Abacat — Hourly (${sourceNames.map(terminalText).join("+")})`;
  const banner = ["╭" + "─".repeat(dispWidth(title) + 2) + "╮", "│ " + title + " │", "╰" + "─".repeat(dispWidth(title) + 2) + "╯"];
  return [...banner, "", boxTable([...groups.values()], headers, footer, new Set([3, 4]), {
    color: options.color,
    columns: { 3: "32", 4: "33" },
  })].join("\n");
}

// 记录天数统计：每个来源"有用量记录"的日期数 + 七源合并去重的总天数
function renderDays({ rows, unionDays, first, last }) {
  if (rows.length === 0) return "No usage found.";
  const headers = ["Source", "Days", "First day", "Last day"];
  const body = rows.map((r) => [r.source, String(r.days), r.first, r.last]);
  const footer = ["合计（去重）", `${unionDays} 天`, first, last];
  const title = "Abacat — Recorded Days";
  const banner = ["╭" + "─".repeat(dispWidth(title) + 2) + "╮", "│ " + title + " │", "╰" + "─".repeat(dispWidth(title) + 2) + "╯"];
  return [...banner, "", boxTable([body], headers, footer, new Set([1]))].join("\n");
}

const fmtInt = (n) => Math.round(n ?? 0).toLocaleString("en-US");
const fmtCost = (n) => "$" + (n ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function dollarCharge(known, unknown, estimated) {
  const amount = (estimated ? "~" : "") + fmtCost(known);
  if (!unknown) return amount;
  return known ? amount + " + unknown USD" : "unknown USD";
}

function rowCharge(row) {
  const amounts = [];
  const usesCredits = ["qoder", "workbuddy"].includes(formatOf(row.source));
  if (!usesCredits || row.costUSD || row.unknownPriceRequests)
    amounts.push(dollarCharge(row.costUSD, row.unknownPriceRequests, row.costBasis === "model-price-estimate"));
  if (row.credits || usesCredits) amounts.push((row.credits || 0).toFixed(2) + " credits");
  return amounts.join(" / ");
}

function totalCharges(rows, countLabel) {
  let known = 0, unknown = 0;
  const credits = new Map();
  for (const r of rows) {
    known += r.costUSD ?? 0;
    unknown += r.unknownPriceRequests ?? 0;
    if (r.credits) credits.set(r.source, (credits.get(r.source) || 0) + r.credits);
  }
  const labels = [`${rows.length} ${countLabel}`];
  const amounts = [dollarCharge(known, unknown, rows.some((r) => r.costBasis === "model-price-estimate"))];
  for (const [source, value] of credits) {
    labels.push(source);
    amounts.push(value.toFixed(2) + " credits");
  }
  return { labels, amounts };
}

// token 紧凑格式：<1 万原样，往上 K/M/B，保证列宽有界
function renderTable(rows, granularity, sourceNames = sources, options = {}) {
  if (rows.length === 0) return "No usage found.";
  // Reqs = 请求数：qoder ≥1.1.86 降级行 token/credits 全空，请求数是唯一可见量
  const headers = ["Date", "Source", "Models", "Reqs", "API est.", "Tokens", "Input", "Output", "Cache"];
  const total = { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, cache: 0 };
  const groups = new Map(); // date(或月份) → 该天的物理行
  for (const r of rows) {
    total.requests += r.requests ?? 0;
    total.totalTokens += r.totalTokens; total.inputTokens += r.inputTokens;
    total.outputTokens += r.outputTokens;
    total.cache += r.cacheCreationTokens + r.cacheReadTokens;
    const physical = expandRow([
      r.date, r.source,
      [...r.models].sort().map((m) => "- " + m), // 完整模型名竖排，不折叠不截断
      r.requests == null ? "-" : fmtInt(r.requests),
      rowCharge(r), fmtTok(r.totalTokens), fmtTok(r.inputTokens),
      fmtTok(r.outputTokens), fmtTok(r.cacheCreationTokens + r.cacheReadTokens),
    ]);
    let g = groups.get(r.date);
    if (!g) groups.set(r.date, (g = []));
    g.push(...physical);
  }
  const charges = totalCharges(rows, "rows");
  const footer = [
    "Total", charges.labels, "-", fmtInt(total.requests),
    charges.amounts, fmtTok(total.totalTokens), fmtTok(total.inputTokens),
    fmtTok(total.outputTokens), fmtTok(total.cache),
  ];
  const title = `Abacat — ${granularity === "monthly" ? "Monthly" : "Daily"} (${sourceNames.map(terminalText).join("+")})`;
  const banner = ["╭" + "─".repeat(dispWidth(title) + 2) + "╮", "│ " + title + " │", "╰" + "─".repeat(dispWidth(title) + 2) + "╯"];
  return [...banner, "", boxTable([...groups.values()], headers, footer, new Set([3, 4, 5, 6, 7, 8]), {
    color: options.color,
    columns: { 4: "33", 5: "32" },
  })].join("\n");
}

function renderSessions(rows) {
  if (rows.length === 0) return "No usage found.";
  const headers = ["Date", "Source", "Title", "Directory", "Tokens", "API est."];
  const body = rows.map((s) => [
    s.date, s.source, truncateDisp(s.title, 30), truncateDisp(s.directory, 16),
    fmtTok(s.totalTokens), rowCharge(s),
  ]);
  const charges = totalCharges(rows, "sessions");
  const footer = [
    "Total", charges.labels, "-", "-",
    fmtTok(rows.reduce((a, s) => a + s.totalTokens, 0)),
    charges.amounts,
  ];
  return boxTable(body.map((r) => [r]), headers, footer, new Set([4, 5]));
}

function readPriceCatalogs() {
  const { dbPath, openLedger, latest, savedPrices } = require("./ledger-store.js");
  const { priceFile, readPricingFile } = require("./pricing.js");
  const disk = readPricingFile(priceFile(), null);
  const cache = disk ?? require("./pricing-cache.json");
  const cacheSource = disk ? "Cache" : "Seed";
  if (!fs.statSync(dbPath(), { throwIfNoEntry: false })?.size) return { cache, cacheSource };
  const db = openLedger(false);
  try {
    db.exec("BEGIN");
    const revision = latest(db);
    return { cache, cacheSource, revision: revision?.id, ledger: savedPrices(db) };
  } finally {
    db.close();
  }
}

const priceFields = ["input", "output", "read", "write", "write1h"];
const priceHeadings = ["Input/M", "Output/M", "Cache Rd/M", "Cache Wt/M", "1h Wt/M"];
const priceTierLabels = {
  standard: "Standard", priority: "Priority / Codex Fast", ultrafast: "Ultrafast",
  flex: "Flex", batch: "Batch",
};

function formatPriceRate(rate) {
  if (rate == null) return "—";
  const value = rate * 1e6;
  if (value !== 0 && Math.abs(value) < 0.0001) return `$${value.toExponential(3)}`;
  return "$" + value.toLocaleString("en-US", {
    minimumFractionDigits: 2, maximumFractionDigits: 6, useGrouping: false,
  });
}

function describePrice(entry) {
  if (!entry) return null;
  const { modelRates, serviceTierSuffixes } = require("./ledger-calc.js");
  const { price, thresholds } = entry;
  const cutoffs = [...thresholds].reverse();
  const contexts = [0, ...cutoffs.map((k) => k * 1000 + 1)];
  const contextLabel = (i) => {
    const lower = i === 0 ? "" : `>${cutoffs[i - 1]}K`;
    const upper = i === cutoffs.length ? "" : `≤${cutoffs[i]}K`;
    return [lower, upper].filter(Boolean).join(" to ") || "Any";
  };
  const ratesFor = (tier) => contexts.map((context, i) => ({
    tier: tier || "standard",
    context: contextLabel(i),
    ...modelRates(entry, context, tier),
  }));
  const standard = ratesFor("");
  const variants = [...serviceTierSuffixes.keys()].flatMap((tier) => {
    const rows = ratesFor(tier);
    return rows.some((row) => priceFields.some((field) => row[field] != null)) ? rows : [];
  });
  let provenance = terminalText(price.source ?? price.litellm_provider ?? "");
  if (price.manual_price === true) {
    const source = price.manual_price_reference_source ?? price.source ?? price.litellm_provider;
    const reference = typeof source === "string" && source.trim();
    provenance = reference ? `Manual override, reference ${terminalText(reference)}` : "Manual override";
  }
  return {
    fastMultiplier: standard[0].fastMultiplier,
    variants: cutoffs.length > 0 || variants.length > 0 ||
      standard.some((row) => row.write1h != null || row.fastMultiplier !== 1),
    estimatedModel: price.estimated_model,
    modelDisplayName: price.model_display_name,
    schedule: price.effective_rates?.length ? [
      { label: "Before " + terminalText(price.effective_rates[0].from), at: -Infinity },
      ...price.effective_rates.map(({ from }) => ({ label: "From " + terminalText(from), at: Date.parse(from) })),
    ].map(({ label, at }) => {
      const rates = modelRates(entry, 0, "", at);
      const cacheWrite = price.effective_rates.some((rate) => rate.cache_creation_input_token_cost != null)
        ? `, cache write ${formatPriceRate(rates.write)}` : "";
      return `${label} UTC: input ${formatPriceRate(rates.input)}, cache read ${formatPriceRate(rates.read)}, output ${formatPriceRate(rates.output)}${cacheWrite} per million.`;
    }) : [],
    provenance,
    rows: [...standard, ...variants],
  };
}

function renderPrice(models) {
  const { antigravityModel, pricingTable, resolvePriceKey } = require("./ledger-calc.js");
  const { cache, cacheSource, ledger = {}, revision } = readPriceCatalogs();
  const available = new Map();
  for (const name of [...Object.keys(cache), ...Object.keys(ledger)]) {
    const model = antigravityModel(name);
    available.set(model.toLowerCase(), model);
  }
  const names = models.length ? models : [...available.values()].sort();
  if (!names.length) return "No model prices found. Refresh model prices in the dashboard (abacat ui).";
  const ledgerTable = pricingTable(ledger), cacheTable = pricingTable(cache);
  const results = names.map((name) => {
    const key = name.toLowerCase();
    const slash = name.indexOf("/");
    const findPrice = (table) => {
      const qualified = models.length > 0 && slash > 0;
      let matched = resolvePriceKey(table, antigravityModel(key));
      if (qualified) {
        const provider = key.slice(0, slash);
        const model = key.slice(slash + 1);
        matched = resolvePriceKey(table, provider === "antigravity" ? antigravityModel(model) : model, provider);
      }
      else if (models.length && table.has("antigravity/" + key)) matched = "antigravity/" + key;
      if (!matched) return null;
      const detail = describePrice(table.get(matched));
      return detail.estimatedModel || matched === key ? detail : { ...detail, modelFallback: matched };
    };
    const saved = findPrice(ledgerTable);
    const cached = findPrice(cacheTable);
    const different = !!(saved && cached && JSON.stringify(saved) !== JSON.stringify(cached));
    return { name, saved, cached, different };
  });
  const estimate = "USD per million tokens. Recorded charges may differ from catalog estimates.";
  const scope = revision ? `Ledger r${revision} shows the global price snapshot. ` +
    "Scoped rebuilds can price matching historical entries separately." : "";
  if (!models.length) {
    const rows = results.map(({ name, saved, cached, different }) => {
      const price = saved ?? cached;
      const source = saved ? (different ? `Ledger ≠ ${cacheSource.toLowerCase()}` : "Ledger") :
        cached ? (revision ? `${cacheSource} only` : cacheSource) : "Unknown";
      return [name + (price?.variants ? " *" : ""),
        ...priceFields.slice(0, 4).map((field) => formatPriceRate(price?.rows[0][field])), source];
    });
    const footer = ["Total", ...Array(4).fill(""), `${rows.length} models`];
    return [boxTable([rows], ["Model", ...priceHeadings.slice(0, 4), "Source"],
      footer, new Set([1, 2, 3, 4])),
      results.some(({ saved, cached }) => (saved ?? cached)?.variants) ?
        "* Additional rates available. Run node report.js price MODEL to view them." : "",
      estimate, scope].filter(Boolean).join("\n");
  }
  function details(price, label) {
    const count = price.rows.some((row) => row.write1h != null) ? 5 : 4;
    const headings = ["Tier", "Context", ...priceHeadings.slice(0, count)];
    const rows = price.rows.map((row) => [priceTierLabels[row.tier], row.context,
      ...priceFields.slice(0, count).map((field) => formatPriceRate(row[field]))]);
    const mappedModel = price.estimatedModel || price.modelFallback;
    const heading = label + (mappedModel ? `, estimated using ${terminalText(mappedModel)}` : "") +
      (price.provenance ? ` (${price.provenance})` : "");
    const fast = price.fastMultiplier === 1 ? "" : `Fast mode applies a ${price.fastMultiplier}× multiplier.`;
    const condition = price.modelDisplayName ? `Applies when Antigravity reports ${terminalText(price.modelDisplayName)}.` : "";
    return [heading, condition, boxTable([rows], headings, null,
      new Set([2, 3, 4, 5, 6])), ...price.schedule, fast].filter(Boolean).join("\n");
  }

  const blocks = results.map(({ name, saved, cached, different }) => {
    if (!saved && !cached) return `${terminalText(name)}\nUnknown model. Refresh model prices in the dashboard (abacat ui).`;
    const savedDetails = saved ? details(saved, `Ledger r${revision}`) : "";
    const cacheLabel = revision ? `${cacheSource} only` : cacheSource;
    const cachedDetails = cached && (!saved || different) ?
      details(cached, different ? `${cacheSource} differs from ledger` : cacheLabel) : "";
    return [terminalText(name), savedDetails, cachedDetails].filter(Boolean).join("\n");
  });
  return [...blocks, [estimate, "Context counts input and cache tokens. — means the rate is unknown.",
    scope].filter(Boolean).join("\n")].join("\n\n");
}

function parseArgs(argv) {
  const opts = { cmd: "daily", since: "", offline: true, only: null, json: false, models: [], expand: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (opts.cmd === "price" && !a.startsWith("-")) opts.models.push(a);
    else if (a === "daily" || a === "monthly" || a === "session" || a === "days" || a === "hourly" || a === "price") opts.cmd = a;
    else if (a === "--expand") opts.expand = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--since") opts.since = argv[++i] ?? null;
    else if (a.startsWith("--since=")) opts.since = a.slice(8);
    else if (a === "--peer") {
      opts.peer = argv[++i];
      if (!opts.peer || opts.peer.startsWith("-")) throw Error("Select a peer ID from abacat peers.");
    }
    else if (a === "--no-offline") opts.offline = false;
    else if (a === "--only") opts.only = (argv[++i] ?? "").split(",").filter(Boolean);
    else if (a === "--version" || a === "-v") { console.log(require("./package.json").version); return null; }
    else throw new Error("Unknown option: " + a + "\n" + usage);
  }
  opts.since = opts.since === null ? null : resolveSince(opts.since);
  if (opts.since === null) throw new Error("Set a valid date with --since.\n" + usage);
  if (opts.only?.some((source) => !formatOf(source))) {
    throw new Error("Select a known source with --only.\n" + usage);
  }
  return opts;
}

function printDataTime(label, date) {
  const timestamp = date.toLocaleString("en-GB", { hour12: false, timeZoneName: "shortOffset" });
  console.log(label + ": " + timestamp);
}

// Legacy users can query raw logs until their first successful ledger import.
function ledgerReport(opts) {
  const store = require("./ledger-store.js");
  const file = store.dbPath();
  if (!fs.statSync(file, { throwIfNoEntry: false })?.size) {
    if (opts.peer) throw Error("No peer snapshots yet. Check abacat peers on this account.");
    return false;
  }
  const db = store.openLedger(false);
  try {
    const lastSync = store.get(db, "last_sync");
    if (!opts.peer && !lastSync) return false;
    const { query, sourceStatus } = require("./ledger-query.js");
    const result = opts.peer ? require("./ledger-peer.js").queryPeerReport(db, opts) : query(db, opts);
    const statuses = opts.peer ? [] : sourceStatus(db);
    const sourceNames = opts.only || (opts.peer
      ? [...new Set(result.rows.map((row) => row.source))]
      : statuses.map(({ id }) => id));
    if (opts.cmd === "daily" && !opts.peer) {
      result.requested = sourceNames;
      result.failed = result.rulesPending ? sourceNames : statuses
        .filter(({ id, status }) => sourceNames.includes(id) && ["partial", "skipped"].includes(status))
        .map(({ id }) => id);
    }
    const rows = result.rows;
    if (opts.json) {
      // Existing session/hourly JSON consumers expect an array.
      const payload = opts.cmd === "hourly" || opts.cmd === "session" ? rows : result;
      console.log(terminalJson(payload, 2));
    } else {
      if (opts.peer) console.log(`Peer ${terminalText(result.peer)}`);
      if (opts.cmd === "days") console.log(renderDays(result));
      else if (opts.cmd === "session") console.log(renderSessions(rows));
      else if (opts.cmd === "hourly") console.log(renderHourly(rows, sourceNames));
      else console.log(renderTable(rows, opts.cmd, sourceNames));
      if (opts.peer) {
        printDataTime("Peer data last synced", new Date(result.lastSync));
        printDataTime("Snapshot received", new Date(result.receivedAt));
      } else {
        printDataTime("Data last synced", new Date(Number(lastSync)));
        if (result.rulesPending) console.log("Updated rules require a ledger rebuild before totals can advance.");
      }
    }
    return true;
  } finally {
    db.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage + "\n" +
      "       node report.js price [MODEL ...]\n" +
      "Read the local usage ledger or pre-import client logs.\n\n" +
      "  --only SOURCES     Comma-separated source names\n" +
      "  --since DATE|Nd|all  Include entries from this local date\n" +
      "  --peer ID         Show a peer's daily usage from its latest snapshot\n" +
      "  --json             Print JSON\n" +
      "  --expand           Show individual sessions\n" +
      "  --no-offline       Allow online prices in a pre-import Codex report\n\n" +
      "Refresh prices in the dashboard (abacat ui). To import them immediately,\n" +
      "run abacat ledger sync.\n\n" +
      "Examples: node report.js daily --only workbuddy --json\n" +
      "          node report.js price claude-opus-4-8");
    return;
  }
  const opts = parseArgs(argv);
  if (!opts) return;
  if (opts.peer && opts.cmd !== "daily") throw Error("--peer selects the latest received daily report.");
  if (opts.cmd === "price") {
    console.log(renderPrice(opts.models));
    return;
  }
  if (ledgerReport(opts)) return;
  await liveReport(opts);
  if (!opts.json) printDataTime("Usage logs read", new Date());
}

async function liveReport(opts) {
  const { calculateSource } = require("./ledger-store.js");
  const { aggregateFacts } = require("./ledger-query.js");
  const providers = configuredProviders();
  const live = new Map(providers.filter((provider) => !provider.disabled && provider.capabilities.live)
    .map((provider) => [provider.id, provider]));
  const requested = opts.only ?? [...live.keys()];
  if (requested.every((source) => !live.has(source))) {
    const name = providers.find((provider) => provider.id === requested[0])?.label ?? requested[0];
    throw new Error("Import " + name + " usage with 'abacat ledger sync' first.");
  }
  const facts = [];
  const failed = [];
  for (const source of requested) {
    if (!live.has(source)) {
      failed.push(source);
      if (!opts.json) process.stderr.write("Import " + source + " with abacat ledger sync first.\n");
      continue;
    }
    try {
      const issues = [];
      const evidence = await Array.fromAsync(readProvider(live.get(source), { issue: (value) => issues.push(value) }));
      if (issues.length) {
        failed.push(source);
        if (!opts.json) process.stderr.write("Some " + source + " logs could not be read.\n");
      }
      const prices = await codexReportPrices(evidence, opts.offline || formatOf(source) !== "codex");
      for (const fact of calculateSource(source, evidence, prices)) facts.push(fact);
    } catch (error) {
      if (!failed.includes(source)) failed.push(source);
      process.stderr.write("[" + terminalText(source) + "] " + terminalText(error.message) + "\n");
    }
  }
  if (failed.length === requested.length && !facts.length) throw new Error("No usage sources could be read.");
  const result = aggregateFacts(facts, opts);
  const { cmd, json } = opts;
  if (cmd === "days") console.log(json ? terminalJson(result, 2) : renderDays(result));
  else if (cmd === "session") console.log(json ? terminalJson(result.rows, 2) : renderSessions(result.rows));
  else if (cmd === "hourly") console.log(json ? terminalJson(result.rows, 2) : renderHourly(result.rows, requested));
  else {
    console.log(json ? terminalJson({
      generatedAt: new Date().toISOString(), granularity: cmd, since: opts.since || null, rows: result.rows, failed, requested,
    }, 2) : renderTable(result.rows, cmd, requested));
  }
}

function runCli() {
  handleCliOutput();
  return main().catch((error) => {
    const suffix = "\n" + usage;
    const message = String(error.message);
    if (message.endsWith(suffix)) console.error(terminalText(message.slice(0, -suffix.length)) + suffix);
    else console.error(terminalText(message));
    process.exitCode = 1;
  });
}

if (require.main === module) runCli();
module.exports = { main, renderDays, renderHourly, renderTable, runCli };
