import { idleHour, shiftDate, sumHours, sumUsage, syncedBeforeDay } from "./usage-math.mjs";

function byTokens(a, b) {
  return (b.totalTokens ?? -Infinity) - (a.totalTokens ?? -Infinity) || a.name.localeCompare(b.name);
}

function byWidgetTokens(a, b) {
  if (a.totalTokens !== b.totalTokens) return a.totalTokens > b.totalTokens ? -1 : 1;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

function devicePeriod(source, from, to) {
  const daily = source.daily.filter(row => row.date >= from && row.date <= to);
  const pending = source.waitingDate ? from === to && from === source.waitingDate : source.state === "waiting";
  const waiting = pending || (!daily.length && source.stale);
  const amount = daily.length ? sumUsage(daily) : {
    totalTokens: waiting ? null : 0, costUSD: waiting ? null : 0, costPartial: waiting,
  };
  if (amount.cache && source.waitingDate >= from && source.waitingDate <= to) amount.cache.partial = true;
  return { id: source.id, name: source.name, ...amount, daily,
    state: waiting ? "waiting" : daily.length ? "ready" : "no_usage" };
}

function reportedHours(source) {
  return (source.hourly ?? []).filter(row => row.totalTokens != null);
}

function deviceHours(source) {
  const hourly = reportedHours(source);
  const hourlyIncomplete = hourly.length !== 24;
  const amount = sumHours(hourly);
  if (hourlyIncomplete && amount.cache) amount.cache.partial = true;
  return { id: source.id, name: source.name, ...amount, hourly: source.hourly, hourlyIncomplete,
    costPartial: hourlyIncomplete || amount.costPartial,
    state: !hourly.length ? "waiting" : hourly.every(idleHour) ? "no_usage" : "ready" };
}

function groupByAgent(tools) {
  const groups = new Map();
  for (const tool of tools) {
    if (!groups.has(tool.id)) groups.set(tool.id, []);
    groups.get(tool.id).push(tool);
  }
  return groups;
}

function modelRanking(tools, lockScreen = false) {
  const models = new Map();
  const zero = lockScreen ? 0n : 0;
  let incomplete = false;
  for (const tool of tools) {
    let assigned = zero;
    const counts = tool.modelTokens;
    const entries = counts && typeof counts === "object" && !Array.isArray(counts) ? Object.entries(counts) : [];
    for (const [name, count] of entries) {
      if (lockScreen && (!Number.isSafeInteger(count) ||
          (count !== 0 && /^(?:unknown|<synthetic>)?$/i.test(name.trim())))) {
        incomplete = true;
        continue;
      }
      const tokens = lockScreen ? BigInt(count) : count;
      let model = models.get(name);
      if (!model) {
        model = { id: name, name, totalTokens: zero, costUSD: null, costPartial: false };
        models.set(name, model);
      }
      model.totalTokens += tokens;
      if (!lockScreen) {
        const cost = Object.hasOwn(tool.modelCosts ?? {}, name) ? tool.modelCosts[name] : null;
        if (Number.isFinite(cost?.costUSD)) model.costUSD = (model.costUSD ?? 0) + cost.costUSD;
        model.costPartial ||= !Number.isFinite(cost?.costUSD) || cost.costPartial === true;
      }
      assigned += tokens;
    }
    incomplete ||= assigned !== (lockScreen ? BigInt(tool.totalTokens) : tool.totalTokens);
  }
  // A provider can report a dollar charge with no measured tokens.
  const rows = [...models.values()].filter(row => row.totalTokens !== zero || (row.costUSD ?? 0) !== 0);
  return { models: rows.sort(lockScreen ? byWidgetTokens : byTokens), incomplete };
}

// Custom IDs and their labels are private to the dashboard.
const widgetAgentNames = new Map([
  ["antigravity", "Antigravity"], ["claude", "Claude Code"], ["codex", "Codex"], ["dsh", "DSH"],
  ["kimi", "Kimi Work"], ["opencode", "OpenCode"], ["pi", "pi"], ["qoder", "Qoder"],
  ["workbuddy", "WorkBuddy"], ["zcode", "ZCode"],
]);

// A bare identifier can still contain a private name, so accept only public model families and variants.
const gptVariants = new Set(["", "mini", "nano", "pro", "turbo", "sol", "luna", "astra", "terra",
  "codex", "codex-max", "codex-mini", "codex-spark"]);
const otherWidgetModels = [
  /^gemini-\d{1,2}(?:\.\d{1,2})?-(?:flash(?:-lite)?|pro|neon|argon(?:-trial)?|hydrogen|carbon)(?:-preview|-n)?$/,
  /^gemini-(?:pro-orchestrator-(?:g1-pro|neon)|flash-worker-agy)$/,
  /^(?:gemini-3\.1-pro-preview-customtools|3\.1-flash-lite-05-2026)$/,
  /^deepseek-(?:chat|coder|reasoner|flash|r\d{1,2}|v\d{1,2}(?:\.\d{1,2})?(?:-pro|-flash)?)$/,
  /^(?:zai\/)?glm-\d{1,2}(?:\.\d{1,2})?(?:-flash|-plus|-max|-coder|-code|-turbo|-airx?|-x)?$/,
  /^(?:dashscope\/)?qwen\d{1,2}(?:\.\d{1,2})?(?:-flash|-plus|-max|-coder)?$/,
  /^dashscope\/qwen(?:-coder|-turbo|-max|3-next-80b-a3b-(?:instruct|thinking))$/,
  /^(?:kimi-(?:for-coding|k\d{1,2}(?:\.\d{1,2})?(?:-thinking|-(?:code|pro)(?:-highspeed)?)?)|daimon-kimi-code)$/,
  /^k\d{1,2}(?:d\d{1,2})?-(?:agent(?:-swarm)?|preview)$/,
  /^(?:k3|k3\.1-pro|kimi-code\/k3\.1-pro|auto|codex-auto-review|(?:stealth\/)?ox-alpha)$/,
  /^minimax-m\d{1,2}(?:\.\d{1,2})?(?:-lightning|-flash)?$/,
  /^mistral\/(?:codestral-(?:2508|latest)|devstral-(?:(?:small|medium)-)?latest)$/,
  /^mistral\/mistral-(?:large-4|medium-3|small-latest|5-(?:flash|nano))$/,
  /^xai\/grok-(?:4\.\d{1,2}|build-(?:0\.1|latest))$/,
  /^o[1-9](?:-mini|-pro)?$/,
];

function widgetModelName(name) {
  if (name !== name.trim() || !/^[a-z0-9][a-z0-9 .\/-]{0,47}$/i.test(name)) return null;
  const id = name.toLowerCase().replace(/^openai\/(?=gpt-)|^anthropic\/(?=claude-)/, "")
    .replace(/^antigravity\/(?=claude-|gemini-)|^google\/(?=gemini-)|^(?:kimi-code|moonshot)\/(?=kimi-)/, "");
  const gpt = /^gpt-(\d{1,2}(?:\.\d{1,2}){0,2}o?)(?:[- ]([a-z-]+))?(-20\d{2}-\d{2}-\d{2})?$/.exec(id);
  if (gpt) {
    const [, version, variant = "", release = ""] = gpt;
    if (!gptVariants.has(variant)) return null;
    const suffix = /^(mini|nano|pro)$/.test(variant) ? ` ${variant}` : variant ? `-${variant}` : "";
    return `GPT-${version}${suffix}${release}`;
  }
  const claude = /^claude[- ](haiku|sonnet|opus|fable|mythos)[- ](\d{1,2})(?:[.-](\d{1,2}))?(-(high|low|thinking|20\d{6}))?$/.exec(id);
  if (claude) {
    const [, tier, major, minor, suffix = ""] = claude;
    return `Claude ${tier[0].toUpperCase()}${tier.slice(1)} ${major}${minor ? `.${minor}` : ""}${suffix}`;
  }
  return otherWidgetModels.some(pattern => pattern.test(id)) ? id : null;
}

function widgetLeader(name, tokens) {
  const totalTokens = Number(tokens);
  return name && Number.isSafeInteger(totalTokens) && totalTokens > 0 ? { name, totalTokens } : null;
}

export function widgetLeaders(tools) {
  const empty = { topAgent: null, topModel: null };
  if (tools.some(tool => !Number.isSafeInteger(tool?.totalTokens) ||
      typeof tool.id !== "string" || !tool.id.trim())) return empty;
  const agents = groupByAgent(tools);
  // Use exact sums across devices so signed ledger corrections cannot change the winner by input order.
  const [winner] = Array.from(agents, ([id, rows]) => ({ id, rows,
    totalTokens: rows.reduce((sum, row) => sum + BigInt(row.totalTokens), 0n),
  })).sort(byWidgetTokens);
  if (!winner) return empty;
  const name = widgetAgentNames.get(winner.id);
  if (!name || winner.rows.some(row => row.totalTokens !== 0 && row.name !== name)) return empty;
  const topAgent = widgetLeader(name, winner.totalTokens);
  if (!topAgent) return empty;
  const { models: [model], incomplete } = modelRanking(winner.rows, true);
  const topModel = !incomplete && model ? widgetLeader(widgetModelName(model.name), model.totalTokens) : null;
  return { topAgent, topModel };
}

export function mobileUsage(report, days, selected = "") {
  const { today } = report;
  const hourly = days === "24h";
  // The snapshot may be only minutes old, yet still cover yesterday alone.
  const visible = report.sources.filter(source => !source.hidden).map(source => {
    if (hourly || source.daily.some(row => row.date === today) ||
        !syncedBeforeDay(source.lastSync, today, report.timezone)) return source;
    return { ...source, waitingDate: today, state: days === 1 ? "waiting" : source.state };
  });
  const device = visible.some(source => source.id === selected) ? selected : "";
  const applies = source => !device || device === source.id;
  const scope = visible.filter(applies);
  const from = hourly ? null : shiftDate(today, 1 - days);
  const devices = hourly ? visible.map(deviceHours) : visible.map(source => devicePeriod(source, from, today));
  const measured = devices.filter(applies);
  let prior = null;
  if (!hourly) {
    const previousFrom = shiftDate(from, -days);
    const previousTo = shiftDate(from, -1);
    prior = sumUsage(scope.map(source => devicePeriod(source, previousFrom, previousTo)));
  }
  const hourlyIncomplete = hourly && measured.some(source => source.hourlyIncomplete);
  const rows = hourly ? measured.flatMap(reportedHours) : measured.flatMap(source => source.daily);
  // Older snapshots report amounts without a breakdown. Mixing them into a ranking distorts shares.
  const breakdownUnavailable = hourly && rows.some(row =>
    !row.tools?.length && (row.totalTokens !== 0 || (row.costUSD ?? 0) !== 0));
  const tools = breakdownUnavailable ? [] : rows.flatMap(row => row.tools ?? []);
  const byAgent = groupByAgent(tools);
  const totalForAgent = hourly ? sumHours : sumUsage;
  const agent = Array.from(byAgent, ([id, rows]) => ({
    id, name: rows[0].name, ...totalForAgent(rows), ...modelRanking(rows),
  })).sort(byTokens);
  const { models, incomplete } = modelRanking(tools);
  const comparable = !hourly && scope.every(source => !source.stale && source.state !== "waiting");
  return { total: sumUsage(measured), prior, comparable, devices, device, scope, incompleteModels: incomplete,
    hourlyIncomplete, breakdownUnavailable, groups: { agent, model: models, device: measured.sort(byTokens) } };
}

export function delta(current, prior, metric) {
  if (current[metric] == null || !(prior?.[metric] > 0) ||
      (metric === "costUSD" && (current.costPartial || prior.costPartial))) return null;
  return (current[metric] / prior[metric] - 1) * 100;
}

export function dailyTrend(scope, today, locale, days = 7) {
  const from = shiftDate(today, 1 - days);
  return Array.from({ length: days }, (_, i) => {
    const date = shiftDate(from, i);
    const amount = sumUsage(scope.map(source => devicePeriod(source, date, date)));
    const label = date === today ? locale === "zh-CN" ? "今天" : "Today" : date.slice(5).replace("-", "/");
    return { ...amount, title: date, label };
  });
}

function hourlySeries(scope, timeZone, locale, today) {
  // A combined line must cover the same devices as the totals, even during an upgrade.
  if (!scope.length || scope.some(source => source.hourly?.length !== 24)) return [];
  const label = new Intl.DateTimeFormat(locale, { hour: "2-digit", hourCycle: "h23", timeZone });
  const title = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset", timeZone });
  const hours = scope[0].hourly;
  const date = today && new Intl.DateTimeFormat("sv-SE", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  const points = [];
  // On a 25-hour fall-back day the 24-hour window can omit midnight. Keep that hour as a gap.
  for (let i = today ? -1 : 0; i < hours.length; i++) {
    const instant = i < 0 ? new Date(Date.parse(hours[0].start) - 3_600_000) : new Date(hours[i].start);
    if (today && date.format(instant) !== today) continue;
    const values = scope.map(source => source.hourly[i]);
    const missing = i < 0 || values.some(row => row.start !== hours[i].start || row.totalTokens == null);
    const amount = missing ? { totalTokens: null, costUSD: null, costPartial: true } : sumHours(values);
    points.push({ ...amount, title: title.format(instant),
      label: label.formatToParts(instant).find(part => part.type === "hour").value });
  }
  return points;
}

export function hourlyTrend(scope, timeZone, locale) {
  return hourlySeries(scope, timeZone, locale);
}

export function todayTrend(scope, timeZone, locale, today) {
  return hourlySeries(scope, timeZone, locale, today);
}
