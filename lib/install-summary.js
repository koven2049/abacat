"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { providers } = require("../providers");
const { schedulePlist, scheduleStatus } = require("./ledger-schedule.js");
const { dbPath } = require("./ledger-store.js");
const { priceFile } = require("./pricing.js");
const { configPath, configuredProviders } = require("./source-config.js");
const { buildProvider, probe } = require("./source-registry.js");
const { dispWidth, supportsColor, truncateDisp } = require("./table.js");

const MAX_DETAIL_WIDTH = 58;
const COMPACT_THRESHOLD = 62;
const DASHBOARD_LABEL = "org.aiusage.dashboard";

function tildePath(filePath, home = os.homedir()) {
  if (!filePath) return "";
  if (filePath === home) return "~";
  if (filePath.startsWith(home + path.sep)) return "~/" + filePath.slice(home.length + 1).split(path.sep).join("/");
  return filePath;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, "")} ${units[idx]}`;
}

function safeStat(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function safeLstat(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function samePath(a, b) {
  if (!a || !b) return false;
  return path.resolve(a) === path.resolve(b);
}

function resolveTilde(value, home = os.homedir()) {
  return value.startsWith("~/") ? path.resolve(home, value.slice(2)) : path.resolve(value);
}

function formatAgentLocation(paths, home) {
  const existing = paths.filter((p) => safeLstat(resolveTilde(p, home)));
  const list = existing.length ? existing : paths;
  if (!list.length) return "—";
  return list.length > 1 ? `${list[0]} (+${list.length - 1})` : list[0];
}

function agentStatus(provider, result) {
  if (provider.disabled) return { text: "○ Disabled", tone: "dim", rank: 4 };
  switch (result.code) {
    case "ok":
      return { text: "✓ Detected", tone: "ok", rank: 0 };
    case "empty":
      return { text: "◐ Empty", tone: "warn", rank: 1 };
    case "missing":
      return { text: "○ Not found", tone: "dim", rank: 3 };
    case "permission-denied":
      return { text: "! Permission", tone: "warn", rank: 2 };
    case "invalid-format":
      return { text: "! Invalid format", tone: "warn", rank: 2 };
    case "invalid-path":
      return { text: "! Invalid path", tone: "warn", rank: 2 };
    case "read-failed":
      return { text: "! Read failed", tone: "warn", rank: 2 };
    case "timeout":
      return { text: "! Timeout", tone: "warn", rank: 2 };
    case "runtime-unavailable":
      return { text: "! Runtime", tone: "warn", rank: 2 };
    default:
      return { text: `! ${result.code}`, tone: "warn", rank: 2 };
  }
}

function loadSourcesState() {
  const file = configPath();
  const exists = Boolean(safeLstat(file));
  try {
    const list = configuredProviders();
    const customCount = list.filter((p) => p.custom).length;
    const overriddenCount = list.filter((p) => p.overridden).length;
    return { list, exists, valid: true, file, customCount, overriddenCount };
  } catch {
    const list = providers.map(({ id }) => ({
      ...buildProvider({ id, format: id }),
      custom: false,
      overridden: false,
      disabled: false,
    }));
    return { list, exists, valid: false, file, customCount: 0, overriddenCount: 0 };
  }
}

function collectSchedule(home, { pathStatus, wrapper }) {
  const file = schedulePlist(home);
  const cli = pathStatus === "ready" || !wrapper ? "abacat" : "'" + wrapper.replaceAll("'", "'\\''") + "'";
  const command = cli + " ledger install-schedule";
  if (!safeLstat(file)) return {
    name: "Schedule",
    status: { text: "○ Not installed", tone: "dim" },
    detail: `Optional: ${command}`,
    active: false,
  };

  const state = scheduleStatus(file);
  const labels = {
    loaded: "✓ LaunchAgent",
    unloaded: "! Not loaded",
    mismatch: "! Path mismatch",
    unknown: "! Check failed",
  };
  return {
    name: "Schedule",
    status: { text: labels[state], tone: state === "loaded" ? "ok" : "warn" },
    detail: tildePath(file, home),
    active: state === "loaded",
    hint: state === "unloaded" ? `Run: ${command}` : undefined,
  };
}

function collectInstallations(options) {
  const home = os.homedir();
  const mode = options.mode === "global" ? "global" : "user";
  const rows = [];

  const cliLabel = mode === "global" ? "CLI (global)" : "CLI (user)";
  const cliStatus = options.pathStatus === "ready"
    ? { text: "✓ Ready", tone: "ok" }
    : options.pathStatus === "unchanged"
      ? { text: "✓ Unchanged", tone: "ok" }
      : options.pathStatus === "shadowed"
        ? { text: "! Shadowed", tone: "warn" }
        : { text: "! Not on PATH", tone: "warn" };
  rows.push({
    name: cliLabel,
    status: cliStatus,
    detail: tildePath(options.wrapper, home),
    active: true,
  });

  const otherDir = mode === "global" ? path.join(home, ".local", "bin") : "/usr/local/bin";
  const otherPrimary = path.join(otherDir, "abacat");
  if (safeLstat(otherPrimary) && !samePath(otherPrimary, options.wrapper)) {
    rows.push({
      name: mode === "global" ? "CLI (user)" : "CLI (global)",
      status: { text: "✓ Present", tone: "ok" },
      detail: tildePath(otherPrimary, home),
      active: true,
    });
  }

  rows.push({
    name: "Release",
    status: { text: mode === "global" ? "✓ Shared copy" : "✓ Checkout", tone: "ok" },
    detail: tildePath(options.release, home),
    active: true,
  });

  rows.push({
    name: "Runtime",
    status: { text: "✓ Ready", tone: "ok" },
    detail: `Node.js ${process.version} (${tildePath(process.execPath, home)})`,
    active: true,
  });

  const ledgerFile = dbPath();
  const ledgerStat = safeStat(ledgerFile);
  rows.push(ledgerStat?.isFile()
    ? {
        name: "Ledger",
        status: { text: "✓ Present", tone: "ok" },
        detail: `${tildePath(ledgerFile, home)} (${formatBytes(ledgerStat.size)})`,
        active: true,
      }
    : {
        name: "Ledger",
        status: { text: "○ Not initialized", tone: "dim" },
        detail: "Run: abacat ledger sync",
        active: false,
      });

  if (process.platform === "darwin") rows.push(collectSchedule(home, options));

  const pricingPath = priceFile();
  rows.push(safeStat(pricingPath)?.isFile()
    ? {
        name: "Pricing",
        status: { text: "✓ Cached", tone: "ok" },
        detail: tildePath(pricingPath, home),
        active: true,
      }
    : {
        name: "Pricing",
        status: { text: "○ Built-in", tone: "dim" },
        detail: "Using bundled price table",
        active: false,
      });

  const sourcesState = options.sourcesState;
  if (!sourcesState.exists) {
    rows.push({
      name: "Sources",
      status: { text: "○ Default", tone: "dim" },
      detail: "Built-in provider paths",
      active: false,
    });
  } else if (!sourcesState.valid) {
    rows.push({
      name: "Sources",
      status: { text: "! Invalid", tone: "warn" },
      detail: `${tildePath(sourcesState.file, home)} (using defaults)`,
      active: true,
    });
  } else {
    const parts = [];
    if (sourcesState.customCount) parts.push(`${sourcesState.customCount} custom`);
    if (sourcesState.overriddenCount) parts.push(`${sourcesState.overriddenCount} overridden`);
    const suffix = parts.length ? ` (${parts.join(", ")})` : "";
    rows.push({
      name: "Sources",
      status: { text: "✓ Configured", tone: "ok" },
      detail: tildePath(sourcesState.file, home) + suffix,
      active: true,
    });
  }

  const dashboardRoot = process.env.AIUSAGE_DASHBOARD_ROOT
    || path.join(home, ".local", "share", "aiusage-dashboard");
  const uiDataDir = process.env.AIUSAGE_UI_DATA_DIR || path.join(home, ".ai", "aiusage", "ui");
  const uiAuth = path.join(uiDataDir, "auth.sqlite3");
  const daemonPlist = `/Library/LaunchDaemons/${DASHBOARD_LABEL}.plist`;
  const agentPlist = path.join(home, "Library", "LaunchAgents", `${DASHBOARD_LABEL}.plist`);
  if (process.platform === "darwin" && safeLstat(daemonPlist)) {
    rows.push({
      name: "Dashboard",
      status: { text: "✓ LaunchDaemon", tone: "ok" },
      detail: tildePath(dashboardRoot, home),
      active: true,
    });
  } else if (process.platform === "darwin" && safeLstat(agentPlist)) {
    rows.push({
      name: "Dashboard",
      status: { text: "✓ LaunchAgent", tone: "ok" },
      detail: tildePath(dashboardRoot, home),
      active: true,
    });
  } else if (safeStat(dashboardRoot)?.isDirectory()) {
    rows.push({
      name: "Dashboard",
      status: { text: "✓ Staged", tone: "ok" },
      detail: tildePath(dashboardRoot, home),
      active: true,
    });
  } else if (safeStat(uiAuth)?.isFile()) {
    rows.push({
      name: "Dashboard",
      status: { text: "✓ Configured", tone: "ok" },
      detail: tildePath(uiDataDir, home),
      active: true,
    });
  } else {
    rows.push({
      name: "Dashboard",
      status: { text: "○ Not installed", tone: "dim" },
      detail: "Optional: ./manage.sh init",
      active: false,
    });
  }

  return rows;
}

async function collectAgents(providerList) {
  const home = os.homedir();
  const entries = await Promise.all(providerList.map(async (provider, index) => {
    const result = provider.disabled ? { ok: false, code: "disabled" } : await probe(provider);
    const status = agentStatus(provider, result);
    const label = provider.custom ? `${provider.label} (custom)` : provider.label;
    return {
      index,
      id: provider.id,
      name: label,
      status,
      detail: formatAgentLocation(provider.paths, home),
      active: result.ok,
      code: result.code,
    };
  }));
  entries.sort((a, b) => a.status.rank - b.status.rank || a.index - b.index);
  return entries;
}

function terminalColumns(options) {
  if (Number.isFinite(options.columns) && options.columns > 0) return Math.floor(options.columns);
  if (process.stdout.isTTY && Number.isFinite(process.stdout.columns) && process.stdout.columns > 0) {
    return process.stdout.columns;
  }
  const envCols = Number(process.env.COLUMNS);
  if (Number.isFinite(envCols) && envCols > 0) return Math.floor(envCols);
  return 100;
}

function renderTable(headers, rows, widths, paint) {
  const indent = "  ";
  const bar = paint("2", "│");
  const sep = (l, m, r) => indent + paint("2", l + widths.map((w) => "─".repeat(w + 2)).join(m) + r);
  const padCell = (text, width, code) => {
    const clipped = truncateDisp(text, width);
    const pad = " ".repeat(Math.max(0, width - dispWidth(clipped)));
    return (clipped.trim() ? paint(code, clipped) : clipped) + pad;
  };
  const headerLine = `${indent}${bar} ` +
    headers.map((h, i) => padCell(h, widths[i], "2")).join(` ${bar} `) + ` ${bar}`;
  const bodyLines = rows.map((row) => {
    const nameCode = row.active ? "1" : "2";
    const statusCode = row.status.tone === "ok" ? "32" : row.status.tone === "warn" ? "33" : "2";
    const detailCode = row.active || row.status.tone === "warn" ? "" : "2";
    const cells = [
      padCell(row.name, widths[0], nameCode),
      padCell(row.status.text, widths[1], statusCode),
      padCell(row.detail, widths[2], detailCode),
    ];
    return `${indent}${bar} ${cells.join(` ${bar} `)} ${bar}`;
  });
  return [sep("┌", "┬", "┐"), headerLine, sep("├", "┼", "┤"), ...bodyLines, sep("└", "┴", "┘")].join("\n");
}

function renderCompactList(rows, columns, paint) {
  const maxDetail = Math.max(16, columns - 4);
  return rows.map((row) => {
    const nameCode = row.active ? "1" : "2";
    const statusCode = row.status.tone === "ok" ? "32" : row.status.tone === "warn" ? "33" : "2";
    const detailCode = row.active || row.status.tone === "warn" ? "" : "2";
    const head = `  ${paint(statusCode, row.status.text)}  ${paint(nameCode, row.name)}`;
    const detail = `    ${paint(detailCode, truncateDisp(row.detail, maxDetail))}`;
    return `${head}\n${detail}`;
  }).join("\n");
}

function agentSummaryBadge(agents, paint) {
  const total = agents.length;
  const detected = agents.filter((a) => a.code === "ok").length;
  const empty = agents.filter((a) => a.code === "empty").length;
  const issues = agents.filter((a) => a.status.rank === 2).length;
  const parts = [`${detected}/${total} detected`];
  if (empty) parts.push(`${empty} empty`);
  if (issues) parts.push(`${issues} issue${issues > 1 ? "s" : ""}`);
  const color = detected > 0 ? "32" : "2";
  return paint(color, `(${parts.join(" · ")})`);
}

async function formatInstallSummary(options = {}) {
  const useColor = options.color ?? supportsColor();
  const paint = (code, text) => (useColor && code && text) ? `\x1b[${code}m${text}\x1b[0m` : text;
  const version = require("../package.json").version;
  const columns = terminalColumns(options);
  const sourcesState = loadSourcesState();
  const installations = collectInstallations({ ...options, sourcesState });
  const installationHints = installations.filter((row) => row.hint).map((row) => `  ${row.hint}`);
  const agents = await collectAgents(sourcesState.list);

  const title = `  ${paint("1;36", "Abacat")} ${paint("2", `v${version} · Installation Summary`)}`;
  const installHeading = `  ${paint("1", "Installations")}`;
  const agentHeading = `  ${paint("1", "Agents")} ${agentSummaryBadge(agents, paint)}`;

  if (columns < COMPACT_THRESHOLD) {
    return [
      "",
      title,
      "",
      installHeading,
      renderCompactList(installations, columns, paint),
      ...installationHints,
      "",
      agentHeading,
      renderCompactList(agents, columns, paint),
      "",
    ].join("\n");
  }

  const installHeaders = ["Component", "Status", "Location / Details"];
  const agentHeaders = ["Agent", "Status", "Location"];
  const allRows = [...installations, ...agents];
  const w0 = Math.max(dispWidth(installHeaders[0]), dispWidth(agentHeaders[0]), ...allRows.map((r) => dispWidth(r.name)));
  const w1 = Math.max(dispWidth(installHeaders[1]), dispWidth(agentHeaders[1]), ...allRows.map((r) => dispWidth(r.status.text)));
  const detailCap = Math.min(MAX_DETAIL_WIDTH, Math.max(18, columns - 12 - w0 - w1));
  const w2 = Math.min(
    detailCap,
    Math.max(dispWidth(installHeaders[2]), dispWidth(agentHeaders[2]), ...allRows.map((r) => dispWidth(r.detail))),
  );
  const widths = [w0, w1, w2];

  return [
    "",
    title,
    "",
    installHeading,
    renderTable(installHeaders, installations, widths, paint),
    ...installationHints,
    "",
    agentHeading,
    renderTable(agentHeaders, agents, widths, paint),
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode") options.mode = argv[++i];
    else if (arg === "--wrapper") options.wrapper = argv[++i];
    else if (arg === "--launch") options.launch = argv[++i];
    else if (arg === "--release") options.release = argv[++i];
    else if (arg === "--path-status") options.pathStatus = argv[++i];
    else if (arg === "--resolved") options.resolved = argv[++i];
    else if (arg === "--columns") options.columns = Number(argv[++i]);
  }
  return options;
}

if (require.main === module) {
  formatInstallSummary(parseArgs(process.argv.slice(2)))
    .then((output) => { process.stdout.write(output + "\n"); })
    .catch((error) => {
      process.stderr.write(`[WARN] Could not render installation summary: ${error.message}\n`);
    });
}

module.exports = { collectAgents, collectInstallations, formatInstallSummary };
