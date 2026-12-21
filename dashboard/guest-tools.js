"use strict";

const { publicOrigin } = require("./auth.js");
const { readDeviceDirectory } = require("./data.js");
const { HttpError } = require("./http.js");
const { parseSelection } = require("./tools.js");

const unavailable = () => new HttpError(503, "暂时无法读取工具排行。", "GUEST_TOOLS_UNAVAILABLE");
const maxBytes = 2 * 1024 * 1024;

async function readJSON(response, limit) {
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) {
    await response.body?.cancel();
    throw unavailable();
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > limit) throw unavailable();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function metrics(row, fields) {
  return Object.fromEntries(fields.map(field => {
    const value = row[field];
    if (value !== null && !Number.isFinite(value)) throw unavailable();
    return [field, value];
  }));
}

const counters = ["calls", "errors", "retryStreaks", "retryCalls", "dupReads", "dupBytes", "totalBytes",
  "medianBytes", "p90Bytes", "top5Share", "imageCount", "schemaLoads", "assocRequests", "assocTokens", "sessions"];

function label(value) {
  if (typeof value !== "string" || !value || value.length > 256) throw unavailable();
  return value;
}

// Project only the compact fields, even if a future upstream adds private metadata.
function compact({ range, filters, coverage, summary, rankings }, selection, devices) {
  const ids = new Set(filters.devices.map(d => d.id));
  if (range.from !== selection.from || range.to !== selection.to ||
      ids.size !== devices.length || devices.some(d => !ids.has(d.id))) throw unavailable();
  const tool = row => ({ name: label(row.name), ...metrics(row, counters) });
  return {
    range: { preset: selection.preset, from: selection.from, to: selection.to,
      today: label(range.today), timezone: label(range.timezone) },
    filters: { devices, agents: filters.agents.map(a => ({ id: label(a.id), name: label(a.name) })) },
    coverage: metrics(coverage, ["ledgerSessions", "analyzedSessions", "missingLogSessions",
      "remoteSessionsWithoutToolLogs", "localToolSessions"]),
    summary: metrics(summary, ["totalToolCalls", "totalErrors", "totalBytes", "mcpServers", "skills", "totalTokens"]),
    rankings: {
      builtins: rankings.builtins.map(tool),
      skills: rankings.skills.map(row => ({ ...tool(row), sources: row.sources.map(label),
        ...metrics(row, ["explicitCalls", "inferredCalls", "totalCalls"]) })),
      mcpServers: rankings.mcpServers.map(row => {
        const server = label(row.server);
        return { ...tool(row), server, tools: row.tools.map(child => ({ ...tool(child), server })) };
      }),
    },
  };
}

function createGuestToolsSource(source, local, request = fetch) {
  const origin = publicOrigin(source)?.origin;
  if (!origin || origin === publicOrigin(local)?.origin) throw Error("Use a separate HTTPS dashboard for guest tools.");
  const cache = new Map();
  let login;
  let pending = 0;

  // The upstream gets a separate guest session, never a browser cookie or an API token.
  async function signIn() {
    const response = await request(origin + "/api/v1/login/anonymous", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { Origin: origin, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, body: "{}",
    });
    const session = await readJSON(response, 4096);
    const cookie = response.headers.getSetCookie().map(value => value.split(";")[0])
      .find(value => /^__Host-aiusage_session=[A-Za-z0-9_-]{43}$/.test(value));
    if (!session.authenticated || session.role !== "guest" || !cookie) throw unavailable();
    return cookie;
  }

  async function load(query) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = login ??= signIn().catch(error => { login = null; throw error; });
      const cookie = await current;
      const response = await request(origin + "/api/v1/tools?" + query, {
        redirect: "error", signal: AbortSignal.timeout(10000), headers: { Cookie: cookie },
      });
      if (response.status !== 401) return readJSON(response, maxBytes);
      if (login === current) login = null;
      await response.body?.cancel();
    }
    throw unavailable();
  }

  return async (params, options) => {
    const sel = parseSelection(params, Date.now(), true);
    const devices = readDeviceDirectory(options).sources.filter(d => !d.hidden).map(({ id, name }) => ({ id, name }));
    if (sel.device && !devices.some(d => d.id === sel.device)) throw new HttpError(400, "请选择有效的设备。");
    const query = new URLSearchParams({ from: sel.from, to: sel.to, format: "mobile" });
    if (sel.device) query.set("device", sel.device);
    if (sel.agent) query.set("agent", sel.agent);
    const key = query.toString();
    const now = Date.now();
    for (const [k, entry] of cache) if (entry.until <= now) cache.delete(k);
    let entry = cache.get(key);
    if (!entry) {
      if (pending >= 4) throw unavailable();
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      pending++;
      entry = { until: now + 30_000, report: load(key).finally(() => { pending--; }) };
      cache.set(key, entry);
    }
    try {
      return compact(await entry.report, sel, devices);
    } catch {
      if (cache.get(key) === entry) cache.delete(key);
      throw unavailable();
    }
  };
}

module.exports = { createGuestToolsSource };
