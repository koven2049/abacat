import { escape, local, positive, validDate, icon, formatters, cacheHitRate, cacheMisses, cacheDetails, platformNames } from "./session-format.mjs";

const partLabels = {
  tool: ["工具调用", "Tool calls"], tools: ["工具定义", "Tool definitions"],
  skills: ["技能注入", "Skills"], reasoning: ["模型推理", "Reasoning"],
  system: ["系统提示词", "System prompt"], injection: ["其他注入", "Injections"],
  reply: ["模型回复", "Model replies"], user: ["用户消息", "User messages"], other: ["其他", "Other"],
};
const meteredLabels = {
  read: ["缓存读取", "Cache reads"], missed: ["未命中输入", "Cache misses"],
  input: ["输入", "Input"], output: ["输出", "Output"],
};
const phaseLabels = {
  tool: ["工具耗时", "Tool time"], reasoning: ["模型推理", "Reasoning"],
  wait: ["等待首字", "Time to first token"], arguments: ["工具参数", "Tool arguments"],
  reply: ["模型回复", "Model replies"], other: ["其他", "Other"],
};
const contextLabels = {
  tool: ["工具结果", "Tool results"], history: ["历史消息", "Message history"],
  tools: partLabels.tools, skills: partLabels.skills, injection: partLabels.injection,
  system: partLabels.system, other: partLabels.other,
};

function partRows(values, labels) {
  return Object.entries(labels).map(([key, label], index) => ({ key, label, index, value: values?.[key] }))
    .filter(({ value }) => Number.isFinite(value) && value > 0).sort((a, b) => b.value - a.value);
}

function sumParts(parts) {
  return parts.reduce((sum, { value }) => sum + value, 0);
}

function timeline(sequence, f, t) {
  const names = Object.keys(phaseLabels);
  const total = sequence.reduce((sum, row) => sum + row[1], 0);
  let left = 0;
  const rects = sequence.map(([key, value]) => {
    const width = value / total * 1000;
    const rect = `<rect class="session-color-${names.indexOf(key)}" x="${left}" width="${width}" height="10"/>`;
    left += width;
    return rect;
  }).join("");
  const label = t("执行时间轴", "Execution timeline") + " · " + f.duration(total);
  return `<svg class="session-timeline" viewBox="0 0 1000 10" preserveAspectRatio="none"
    role="img" aria-label="${escape(label)}">${rects}</svg>
    <div class="session-axis" aria-hidden="true"><span>${f.duration(0)}</span><span>${f.duration(total)}</span></div>`;
}

function pie(parts, kind, title) {
  const total = sumParts(parts);
  const point = fraction => {
    const angle = Math.PI * 2 * fraction;
    return `${50 + 49 * Math.sin(angle)} ${50 - 49 * Math.cos(angle)}`;
  };
  let offset = 0;
  const slices = parts.map(({ index, key, value }) => {
    const attrs = `class="session-color-${index}" data-slice="${kind}-${key}"`;
    if (parts.length === 1) return `<circle ${attrs} cx="50" cy="50" r="49"/>`;
    const start = point(offset / total);
    offset += value;
    return `<path ${attrs} d="M50 50 L${start} A49 49 0 ${value > total / 2 ? 1 : 0} 1 ${point(offset / total)} Z"/>`;
  }).join("");
  return `<div class="session-pie-frame">
    <svg class="session-pie" viewBox="0 0 100 100" role="img" aria-label="${escape(title)}">${slices}</svg>
    <span class="session-pie-tip" role="tooltip" hidden></span></div>`;
}

function partList(parts, format, f, t, kind) {
  const total = sumParts(parts);
  const rows = parts.map(({ label, index, value, key }) => {
    const name = t(...label);
    const amount = format(value);
    const share = f.share(value / total);
    const content = `<span><i class="session-color-${index}" aria-hidden="true"></i>${name}</span>
      <strong>${amount}</strong><span class="session-share">${share}</span>`;
    if (!kind) return `<li class="session-part">${content}</li>`;
    const unit = kind === "timing" ? "" : t(" Token", " tokens");
    return `<li><button type="button" class="session-part" data-session-slice="${kind}-${key}"
      aria-label="${escape(name + " · " + amount + unit + " · " + share)}">${content}</button></li>`;
  }).join("");
  return `<ul class="session-parts">${rows}</ul>`;
}

function metric({ kind, title, parts, format, summary = "", notes = "" }, f, t) {
  return `<section class="session-metric" data-session-metric="${kind}">
    <h3>${title}</h3>
    ${parts.length ? pie(parts, kind, title) : ""}
    <div class="session-metric-body">${summary}
      ${parts.length ? partList(parts, format, f, t, kind) : ""}${notes}
    </div></section>`;
}

function tokenBreakdown(detail, f, t) {
  const estimate = partRows(detail.parts, partLabels);
  const read = detail.cache?.read;
  const missed = cacheMisses(detail.cache);
  const parts = estimate.length ? estimate : partRows({
    read, output: detail.outputTokens, ...(detail.cache
      ? { missed: Number.isFinite(missed) ? missed : detail.inputTokens - (read ?? 0) }
      : { input: detail.inputTokens }),
  }, meteredLabels);
  if (!parts.length) return;
  return {
    kind: "tokens", title: t("Token 构成", "Token breakdown"), parts, format: f.whole,
    summary: `<p class="session-note">${estimate.length ? t("分类估算", "Estimated breakdown") : t("按计量分类", "Metered breakdown")}</p>`,
    notes: !estimate.length && detail.reasoningTokens > 0 ? `<p class="session-note">
      ${t("输出中的推理 Token", "Reasoning tokens in output")} · ${f.whole(detail.reasoningTokens)}
    </p>` : "",
  };
}

function recordedTime(detail, f, t) {
  const { durationMs, waitMs, speed } = detail;
  const parts = partRows(detail.phases, phaseLabels);
  const sequence = (Array.isArray(detail.timeline) ? detail.timeline : []).filter(row =>
    Array.isArray(row) && Object.hasOwn(phaseLabels, row[0]) && positive(row[1]));
  if (!positive(durationMs) && !positive(waitMs) && !positive(speed) && !parts.length && !sequence.length) return;
  return {
    kind: "timing", title: detail.timingPartial ? t("已记录耗时（部分）", "Recorded time (partial)") :
      t("已记录耗时", "Recorded time"), parts, format: f.duration,
    summary: positive(durationMs) ? `<p class="session-note">${f.duration(durationMs)}</p>` : "",
    notes: `${sequence.length ? timeline(sequence, f, t) : ""}
      ${positive(speed) ? `<div class="session-line"><span>${t("输出速度", "Output speed")}</span>
        <strong>${f.decimal(speed)} tok/s</strong></div>` : ""}
      ${positive(waitMs) && !parts.some(part => part.key === "wait") ? `<div class="session-line">
        <span>${t("等待首字累计", "Time to first token (total)")}</span><strong>${f.duration(waitMs)}</strong>
      </div>` : ""}
      ${detail.phases?.tool > 0 ? `<p class="session-note">${t("工具耗时可能包含排队和审批等待。",
        "Tool time may include queuing and approval waits.")}</p>` : ""}`,
  };
}

function contextUsage(detail, f, t) {
  const { used, limit, at, parts } = detail.context ?? {};
  if (!Number.isFinite(used) || used < 0) return;
  const hasLimit = positive(limit);
  const stamp = f.date(at);
  const composition = partRows(parts, contextLabels);
  // Context contents and available capacity have different denominators.
  const capacity = hasLimit && used <= limit ? [
    { key: "used", index: 0, value: used, label: ["已用", "Used"] },
    { key: "free", index: 1, value: limit - used, label: ["剩余", "Remaining"] },
  ].filter(part => part.value > 0) : [];
  const breakdown = !hasLimit && composition.length > 0;
  return {
    kind: "context", title: breakdown ? t("上下文构成（估算）", "Context breakdown (estimated)") :
      t("上下文占用", "Context usage"), parts: breakdown ? composition : capacity, format: f.whole,
    summary: `<p class="session-note">${f.whole(used)}${hasLimit ? ` / ${f.whole(limit)}` : ""} Token${hasLimit &&
      (used === 0 || used > limit) ? " · " + f.share(used / limit) : ""}</p>`,
    notes: `${!hasLimit ? `<p class="session-note">${t("未提供窗口上限", "Window limit unavailable")}</p>` : ""}
      ${stamp ? `<p class="session-note">${t("最近一次请求", "Latest request")} ${stamp}</p>` : ""}
      ${!breakdown && composition.length ? `<div class="session-line session-context-parts">
        <strong>${t("上下文构成", "Context breakdown")}</strong><span class="session-note">${t("估算", "Estimated")}</span>
      </div>${partList(composition, f.whole, f, t)}` : ""}`,
  };
}

function sessionMetrics(detail, f, t) {
  const metrics = [tokenBreakdown(detail, f, t), recordedTime(detail, f, t), contextUsage(detail, f, t)].filter(Boolean);
  const charts = metrics.filter(item => item.parts.length);
  const render = item => metric(item, f, t);
  return (charts.length ? `<div class="session-charts">${charts.map(render).join("")}</div>` : "") +
    metrics.filter(item => !item.parts.length).map(render).join("");
}

function sessionMeta(row, f) {
  return [f.date(row.lastActive), row.agentName || row.agentId, row.deviceName || row.deviceId]
    .filter(Boolean).join(" · ");
}

function sessionDetail(detail, { t, f, cacheOpen, showPlatform }) {
  const stat = (label, shown, value = shown) => `<div><dt>${label}</dt><dd title="${escape(value)}">${shown}</dd></div>`;
  const model = detail.model || detail.models?.[0];
  const others = Array.isArray(detail.models) ? detail.models.filter(id => id !== model).join(" · ") : "";
  return `<h2 class="session-title">${escape(model || t("会话", "Session"))}</h2>
    <p class="session-note">${showPlatform ? platformBadge(detail) : ""}${escape(sessionMeta(detail, f))}</p>
    ${others ? `<p class="session-note">${t("其他模型", "Other models")} · ${escape(others)}</p>` : ""}
    <dl class="session-totals">
      ${stat(t("累计 Token", "Total tokens"), f.compact(detail.totalTokens), f.whole(detail.totalTokens))}
      ${stat(t("费用估算 · USD", "Est. cost · USD"), f.money(detail.costUSD) + (detail.costPartial && detail.costUSD != null ? "*" : ""))}
    </dl>
    ${detail.costPartial && detail.costUSD != null ? `<p class="session-note">${t("* 仅含已知费用", "* Known costs only")}</p>` : ""}
    ${cacheDetails(detail.cache, { f, t, open: cacheOpen, showUnavailable: detail.totalTokens > 0 })}
    ${sessionMetrics(detail, f, t)}
  `;
}

function queryFor({ from, to, device, rolling }) {
  const query = new URLSearchParams({ from, to });
  if (device) query.set("device", device);
  if (rolling) query.set("rolling", "1");
  return query.toString();
}

const sorts = {
  latest: ["最近活动", "Recent activity"], cost: ["费用最高", "Highest cost"],
  tokens: ["Token 最多", "Most tokens"],
};
const sortFields = { latest: "lastActive", cost: "costUSD", tokens: "totalTokens" };
let sortGroupId = 0;
const rowModels = row => [row.model, ...(Array.isArray(row.models) ? row.models : [])].filter(Boolean);
const agentMatches = (row, id) => !id || row.agentId === id;
const modelMatches = (row, id) => !id || rowModels(row).includes(id);
const platformMatches = (row, id) => !id || row.entryPoint === id;

function platformBadge(row) {
  const name = platformNames.get(row.entryPoint);
  return name ? `<span class="session-entry-badge">${escape(name)}</span> ` : "";
}

function sortRows(a, b, sort) {
  const field = sortFields[sort];
  const value = row => Number.isFinite(row[field]) ? row[field] : -Infinity;
  return value(b) - value(a) || (b.lastActive ?? 0) - (a.lastActive ?? 0);
}

function selectControl(key, label, options, value) {
  const selected = options.find(([id]) => id === value);
  return `<label class="session-filter"><select data-session-control="${key}" aria-label="${label}"
    title="${escape(selected?.[1])}">${options.map(([id, name]) =>
    `<option value="${escape(id)}"${id === value ? " selected" : ""}>${escape(name)}</option>`).join("")}</select>
    <span class="session-filter-value" aria-hidden="true">${escape(selected?.[1])}</span>${icon("down")}</label>`;
}

function sortControls(name, sort, t) {
  return `<div class="session-sort" role="radiogroup" aria-label="${t("会话排序", "Session sort")}">
    ${icon("sort")}${Object.entries(sorts).map(([value, label]) =>
      `<label><input type="radio" name="${name}" data-session-control="sort" value="${value}"${value === sort ? " checked" : ""}>
        <span>${t(...label)}</span></label>`).join("")}
  </div>`;
}

function sessionRow(row, { f, t, selected, byDay, model, showPlatform }) {
  const stamp = byDay ? f.clock(row.lastActive) : f.date(row.lastActive);
  const agent = row.agentName || row.agentId;
  const device = row.deviceName || row.deviceId;
  const metadata = [!model && (row.model || row.models?.[0]),
    `${t("命中", "Hit rate")} ${f.share(cacheHitRate(row.cache))}`,
    positive(row.durationMs) && f.duration(row.durationMs) +
      (row.timingPartial ? t("（部分）", " (partial)") : "")].filter(Boolean).join(" · ");
  return `<li><button type="button" class="session-row" data-session-id="${escape(row.id)}"${row.id === selected ? ' aria-current="true"' : ""}>
    <span class="session-row-name"><strong>${showPlatform ? platformBadge(row) : ""}${[stamp && `<time datetime="${new Date(row.lastActive).toISOString()}">${stamp}</time>`,
      escape(agent), escape(device)].filter(Boolean).join(" · ") || t("会话", "Session")}</strong>
      <small>${escape(metadata)}</small></span>
    <span class="session-row-values"><strong>${f.money(row.costUSD)}${row.costPartial && row.costUSD != null ? "*" : ""}</strong>
      <small title="${f.whole(row.totalTokens)} Token">${f.compact(row.totalTokens)} Token</small></span>${icon("next")}
  </button></li>`;
}

function sessionRows(rows, options) {
  const groups = new Map();
  for (const row of rows) {
    const day = options.byDay ? options.f.day(row.lastActive) : "";
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(sessionRow(row, options));
  }
  return [...groups].map(([day, items]) => `${day && day !== options.previousDay ? `<h3 class="session-day">${day}</h3>` : ""}
    <ul class="session-rows">${items.join("")}</ul>`).join("");
}

function sessionTotals(rows) {
  let totalTokens = 0, costUSD = null, costPartial = false;
  let cache = { input: 0, read: 0, write: 0 };
  for (const row of rows) {
    totalTokens = totalTokens != null && Number.isFinite(row.totalTokens) ? totalTokens + row.totalTokens : null;
    const priced = Number.isFinite(row.costUSD);
    if (priced) costUSD = (costUSD ?? 0) + row.costUSD;
    costPartial ||= !priced || row.costPartial === true;
    const { input, read, write } = row.cache ?? {};
    if (cache && Number.isFinite(input) && Number.isFinite(read) && Number.isFinite(write) &&
        (!Number.isFinite(row.inputTokens) || input + read + write === row.inputTokens)) {
      cache.input += input;
      cache.read += read;
      cache.write += write;
    } else {
      cache = null;
    }
  }
  return { totalTokens, costUSD, costPartial, cache };
}

function sessionSummary(rows, f, t) {
  if (!rows) return "";
  const count = t(`${f.whole(rows.length)} 个会话`,
    `${f.whole(rows.length)} ${rows.length === 1 ? "session" : "sessions"}`);
  const metric = (label, value, title) => `<span>${label} <strong${title ? ` title="${escape(title)}"` : ""}>${value}</strong></span>`;
  const summary = `<span>${t("合计", "Total")} <strong>${count}</strong></span>`;
  if (!rows.length) return summary;
  const { totalTokens, costUSD, costPartial, cache } = sessionTotals(rows);
  const amount = f.money(costUSD);
  const incomplete = costPartial && costUSD != null;
  return summary + metric("Token", f.compact(totalTokens), f.whole(totalTokens)) +
    metric(t("费用估算", "Est. cost"), amount + (incomplete ? "*" : ""),
      incomplete ? t("部分会话费用未知", "Some session costs are unavailable") : "") +
    metric(t("缓存读取", "Cache reads"), f.compact(cache?.read), f.whole(cache?.read)) +
    metric(t("命中率", "Hit rate"), f.share(cacheHitRate(cache)));
}

export function createSessionView(root, {
  locale = () => "zh-CN", timezone = () => undefined, mode = "desktop",
  onBack, onDetailChange, onClearFilter, filterHost, sessionKeys,
  fetcher = (path, opts) => globalThis.fetch("/api/v1" + path, opts),
} = {}) {
  const phone = mode === "mobile";
  const owner = root.ownerDocument;
  const sortName = "session-sort-" + ++sortGroupId;
  const evidence = sessionKeys ? new Set(sessionKeys) : null;
  let highlighted;
  root.classList.add("session-view", phone ? "session-phone" : "session-desktop");
  let query, selectFirst, listRequest, detailRequest, scopedRows, rows, partial;
  let selected, detail, listFailed, detailFailed, destroyed = false;
  let prefill = {}, agent = "", model = "", entryPoint = "", sort = "latest";
  let listScroll = 0, lastLanguage, lastTimezone;
  const pageSize = phone ? 160 : Infinity;
  let visibleRows = pageSize, moreObserver;

  const wideDesktop = () => !phone && !owner.defaultView?.matchMedia?.("(max-width: 52rem)")?.matches;

  function hideSlice() {
    if (!highlighted) return;
    const { tip, slice, button } = highlighted;
    tip.hidden = true;
    slice.removeAttribute("data-active");
    button.removeAttribute("data-active");
    highlighted = null;
  }

  function showSlice(event) {
    if (event.type === "pointerover" && event.pointerType === "touch") return;
    const target = event.target.closest("[data-slice], [data-session-slice]");
    const id = target?.dataset.slice || target?.dataset.sessionSlice;
    if (!id) return;
    const section = target.closest(".session-metric");
    const button = section.querySelector(`[data-session-slice="${id}"]`);
    const slice = section.querySelector(`[data-slice="${id}"]`);
    const tip = section.querySelector(".session-pie-tip");
    hideSlice();
    slice.setAttribute("data-active", "");
    button.setAttribute("data-active", "");
    tip.textContent = button.getAttribute("aria-label");
    tip.hidden = false;
    highlighted = { tip, slice, button, target };
  }

  function leaveSlice(event) {
    if (!highlighted || event.pointerType === "touch") return;
    const target = event.target.closest("[data-slice], [data-session-slice]");
    if (target === highlighted.target && !target.contains(event.relatedTarget)) hideSlice();
  }

  function dismissSlice(event) {
    if (!highlighted || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    hideSlice();
  }

  async function json(path, controller) {
    const value = await fetcher("/usage/sessions?" + path + "&cache=counts", { signal: controller.signal });
    if (typeof value?.json !== "function") return value;
    if (!value.ok) throw new Error("Unable to load session usage");
    return value.json();
  }

  function choices(f, t) {
    const agents = new Map(), models = new Map(), platforms = new Map();
    for (const row of scopedRows ?? []) {
      const options = rowModels(row);
      const matchesAgent = agentMatches(row, agent);
      const matchesModel = !model || options.includes(model);
      const matchesPlatform = platformMatches(row, entryPoint);
      if (row.agentId && ((matchesModel && matchesPlatform) || row.agentId === agent)) {
        agents.set(row.agentId, row.agentName || row.agentId);
      }
      for (const id of options) {
        if ((matchesAgent && matchesPlatform) || id === model) models.set(id, id);
      }
      if (!phone && matchesAgent && matchesModel) {
        const name = platformNames.get(row.entryPoint);
        if (name) platforms.set(row.entryPoint, name);
      }
    }
    if (agent && !agents.has(agent)) agents.set(agent, agent === prefill.agent ? prefill.label || agent : agent);
    if (model && !models.has(model)) models.set(model, model === prefill.model ? prefill.label || model : model);
    const ordered = options => [...options].sort((a, b) => f.compare(a[1], b[1]));
    const selectedPlatform = platformNames.get(entryPoint);
    if (selectedPlatform) platforms.set(entryPoint, selectedPlatform);
    const platformControl = platforms.size
      ? selectControl("entryPoint", t("跨平台 Agent", "Cross-platform agent"),
        [["", t("不限平台", "All platforms")], ...ordered(platforms)], entryPoint)
      : "";
    return `${selectControl("agent", t("会话 Agent", "Session agent"),
      [["", t("全部 Agent", "All agents")], ...ordered(agents)], agent)}
      ${selectControl("model", t("会话模型", "Session model"),
      [["", t("全部模型", "All models")], ...ordered(models)], model)}${platformControl}`;
  }

  function toolbar(f, t) {
    const filters = choices(f, t);
    if (filterHost) filterHost.innerHTML = filters;
    return `<div class="session-toolbar">
      ${filterHost ? "" : `<div class="session-filters" role="group" aria-label="${t("筛选会话", "Filter sessions")}">
        ${icon("filter")}
        ${prefill.deviceName ? `<button class="session-filter" type="button" data-action="devices" data-session-control="device"
          aria-label="${escape(prefill.deviceName + t("，切换设备", ", switch device"))}">
          <span class="session-filter-value">${escape(prefill.deviceName)}</span>${icon("down")}</button>` : ""}
        ${filters}</div>`}
      ${sortControls(sortName, sort, t)}
      <p class="session-list-summary" role="status">${sessionSummary(rows, f, t)}</p>
    </div>`;
  }

  function listContent(f, t) {
    if (listFailed) return retry("list", t("无法加载会话。", "Couldn’t load sessions."), t);
    if (!rows) return `<p class="session-status" role="status">${t("正在加载会话…", "Loading sessions…")}</p>`;
    return `${partial ? `<p class="session-list-note">${t("部分设备或来源缺少会话数据。", "Some devices or sources lack session data.")}</p>` : ""}
    ${rows.length ? `${sessionRows(phone ? rows.slice(0, visibleRows) : rows, {
      f, t, selected, model, byDay: sort === "latest", showPlatform: !phone,
    })}
    ${rows.length > visibleRows ? `<button type="button" class="session-clear" data-session-command="more">${t("更多会话", "More sessions")}</button>` : ""}
    ${rows.some(row => row.costPartial && row.costUSD != null) ? `<p class="session-list-note">${t("* 仅含已知费用", "* Known costs only")}</p>` : ""}`
      : `<p class="session-status" role="status">${agent || model || entryPoint || evidence ? t("没有匹配的会话。", "No matching sessions.")
        : t("所选范围暂无会话。", "No sessions in this selection.")}</p>`}`;
  }

  // Filter, sort and total the entire range, but only build phone rows as they approach the viewport.
  function showMore(button) {
    if (destroyed || selected || !root.contains(button)) return;
    const start = visibleRows;
    const f = formatters(locale(), timezone());
    const byDay = sort === "latest";
    visibleRows += pageSize;
    button.insertAdjacentHTML("beforebegin", sessionRows(rows.slice(start, visibleRows), {
      f, t: local(locale()), selected, model, byDay, previousDay: byDay ? f.day(rows[start - 1].lastActive) : "",
    }));
    if (button === owner.activeElement) focus("sessionId", rows[start].id);
    if (rows.length <= visibleRows) {
      moreObserver?.disconnect();
      button.remove();
    }
  }

  function retry(kind, message, t) {
    return `<div class="session-status"><span role="status">${message}</span><button type="button"
      class="session-clear" data-session-command="retry-${kind}">${t("重试", "Retry")}</button></div>`;
  }

  function keyFor(element) {
    if (!element || !(root.contains(element) || filterHost?.contains(element))) return null;
    if (element.matches(".cache-summary > summary")) return ["cacheSummary", ""];
    for (const key of ["sessionId", "sessionCommand", "sessionControl", "sessionList", "sessionDetail", "sessionSlice"]) {
      if (element.dataset[key] != null) return [key, element.dataset[key]];
    }
    return null;
  }

  function focus(key, value) {
    const selectors = { sessionId: "[data-session-id]", sessionCommand: "[data-session-command]",
      sessionSlice: "[data-session-slice]",
      sessionControl: "[data-session-control]", sessionList: "[data-session-list]", sessionDetail: "[data-session-detail]" };
    const facet = key === "sessionControl" && ["agent", "model", "entryPoint"].includes(value);
    const area = filterHost && facet ? filterHost : root;
    let target = key === "cacheSummary" ? root.querySelector(".cache-summary > summary")
      : Array.from(area.querySelectorAll(selectors[key])).find(element =>
        element.dataset[key] === value && (element.type !== "radio" || element.checked));
    if (!target && key === "sessionId") target = root.querySelector("[data-session-list]");
    if (!target && facet && value === "entryPoint") target = area.querySelector('[data-session-control="agent"]');
    if (!target && (key === "cacheSummary" || key === "sessionSlice")) target = root.querySelector("[data-session-detail]");
    if (value === "back" && !target?.getClientRects().length) target = root.querySelector("[data-session-detail]");
    target?.focus({ preventScroll: true });
    return target;
  }

  function paint(target, detailOnly = false) {
    hideSlice();
    const active = target ?? keyFor(owner.activeElement);
    const language = locale();
    const t = local(language);
    lastLanguage = language;
    lastTimezone = timezone();
    const f = formatters(language, lastTimezone);
    const list = root.querySelector(".session-list");
    const previousScroll = rows ? list?.scrollTop ?? 0 : 0;
    const cacheOpen = root.querySelector(".session-detail .cache-summary")?.open;
    root.classList.toggle("session-detail-open", Boolean(selected));
    const panel = selected ? `<section class="session-detail" data-session-detail="" tabindex="-1"
        aria-label="${t("会话分析", "Session analysis")}">
        <div class="session-detail-head"><button type="button" data-session-command="back" class="session-clear">
          ${icon("back")}${t("会话列表", "Sessions")}</button>
          ${phone ? `<strong>${t("会话分析", "Session analysis")}</strong>` : ""}
        </div>
        <div class="session-detail-body">${detailFailed ? retry("detail", t("无法加载此会话。", "Couldn’t load this session."), t)
          : detail ? sessionDetail(detail, { t, f, cacheOpen, showPlatform: !phone })
          : `<p class="session-status" role="status">${t("正在加载分析…", "Loading session analysis…")}</p>`}</div>
      </section>` : "";
    // Selecting a row or receiving its diagnostics leaves filters and list DOM intact.
    if (detailOnly && list) {
      const current = list.querySelector('[aria-current="true"]');
      if (current?.dataset.sessionId !== selected) {
        current?.removeAttribute("aria-current");
        if (selected) list.querySelector(`[data-session-id="${CSS.escape(selected)}"]`)?.setAttribute("aria-current", "true");
      }
      const oldPanel = root.querySelector(".session-detail");
      const scroll = oldPanel?.scrollTop ?? 0;
      oldPanel?.remove();
      if (panel) {
        list.insertAdjacentHTML("afterend", panel);
        if (scroll && current?.dataset.sessionId === selected) root.querySelector(".session-detail").scrollTop = scroll;
      }
      if (active && (target || !root.contains(owner.activeElement))) return focus(...active);
      return;
    }
    moreObserver?.disconnect();
    root.innerHTML = `${toolbar(f, t)}<section class="session-list" data-session-list="" tabindex="-1"
      aria-label="${t("会话列表", "Sessions")}">${listContent(f, t)}</section>${panel}`;
    const newList = root.querySelector(".session-list");
    if (newList) newList.scrollTop = previousScroll;
    const more = newList?.querySelector('[data-session-command="more"]');
    if (more && typeof IntersectionObserver !== "undefined") {
      moreObserver = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) showMore(more);
      }, { root: mobileScroll(), rootMargin: "400px 0px" });
      moreObserver.observe(more);
    }
    if (active) return focus(...active);
  }

  const mobileScroll = () => phone ? root.parentElement?.closest(".mobile-scroll") : null;

  async function open(id, { focusBack = true, refresh = false, newList = false } = {}) {
    const row = rows?.find(row => row.id === id);
    if (!row) return;
    const previous = selected;
    const focused = keyFor(owner.activeElement);
    detailRequest?.abort();
    const controller = detailRequest = new AbortController();
    selected = id;
    const scroller = mobileScroll();
    if (!previous) listScroll = scroller?.scrollTop ?? 0;
    detailFailed = false;
    if (!previous) onDetailChange?.(true);
    if (!refresh) {
      // The list already contains the exact token breakdown and price.
      detail = row;
      paint(focusBack ? ["sessionCommand", "back"] : undefined, !newList);
      if (scroller) scroller.scrollTop = 0;
    }
    try {
      const params = new URLSearchParams(query);
      if (agent) params.set("agent", agent);
      if (model) params.set("model", model);
      params.set("id", id);
      const payload = await json(params, controller);
      if (controller.signal.aborted) return;
      if (payload?.session?.id !== id) throw new Error("Invalid session detail");
      detail = payload.session;
    } catch {
      if (controller.signal.aborted) return;
      detailFailed = !refresh || !detail;
    }
    paint(focused?.[1] === "retry-detail" ? ["sessionCommand", "back"] : undefined, !refresh);
  }

  function back({ notify = true, repaint = true, restoreRow = true } = {}) {
    if (!selected) return;
    const previous = selected;
    detailRequest?.abort();
    selected = detail = null;
    detailFailed = false;
    onDetailChange?.(false);
    if (repaint) {
      const target = paint(restoreRow ? ["sessionId", previous] : undefined, notify);
      const scroller = mobileScroll();
      if (scroller) scroller.scrollTop = listScroll;
      else if (restoreRow) target?.scrollIntoView({ block: "nearest" });
    }
    if (notify) onBack?.();
  }

  function applyFilters({ autoSelect = false, refresh = false } = {}) {
    if (!refresh) visibleRows = pageSize;
    rows = scopedRows?.filter(row =>
      agentMatches(row, agent) && modelMatches(row, model) && platformMatches(row, entryPoint))
      .sort((a, b) => sortRows(a, b, sort));
    const first = autoSelect && selectFirst && rows?.[0]?.id;
    if (selected && !rows?.some(row => row.id === selected)) {
      if (!first) return back({ notify: false, restoreRow: !autoSelect });
      back({ notify: false, repaint: false });
    }
    if (!selected && first) return open(first, { focusBack: false, newList: true });
    if (refresh && selected) return open(selected, { refresh: true, focusBack: false });
    paint();
  }

  async function requestList({ refresh = false, initialList } = {}) {
    listRequest?.abort();
    const controller = listRequest = new AbortController();
    const retryFocused = keyFor(owner.activeElement)?.[1] === "retry-list";
    listFailed = false;
    const initial = !scopedRows;
    if (initial && !initialList) paint(retryFocused ? ["sessionList", ""] : undefined);
    try {
      const payload = initialList ?? await json(query, controller);
      if (controller.signal.aborted) return;
      if (!Array.isArray(payload?.sessions) || payload.sessions.some(row =>
        typeof row?.id !== "string" || !row.id)) throw new Error("Invalid session list");
      scopedRows = evidence ? payload.sessions.filter(({ id }) => evidence.has(id)) : payload.sessions;
      partial = payload.partial === true;
    } catch {
      if (controller.signal.aborted) return;
      listFailed = initial;
      return paint();
    }
    return applyFilters({ autoSelect: initial, refresh });
  }

  function load(filters, { selectFirst: first = wideDesktop(), refresh = false, resetFilters = false, initialList } = {}) {
    if (destroyed) return;
    if (!query && Object.hasOwn(sorts, filters.sort)) sort = filters.sort;
    const next = queryFor(filters);
    const wordingChanged = prefill.label !== filters.label || prefill.deviceName !== filters.deviceName ||
      lastLanguage !== locale() || lastTimezone !== timezone();
    const nextAgent = filters.agent || "", nextModel = filters.model || "";
    const seeded = resetFilters || prefill.agent !== nextAgent || prefill.model !== nextModel;
    const nextEntryPoint = !phone && platformNames.has(filters.entryPoint)
      ? filters.entryPoint : "";
    const entrySeeded = resetFilters || prefill.entryPoint !== nextEntryPoint;
    if (entrySeeded) entryPoint = nextEntryPoint;
    prefill = {
      agent: nextAgent, model: nextModel, entryPoint: nextEntryPoint, label: filters.label, deviceName: filters.deviceName,
    };
    if (seeded) {
      agent = nextAgent;
      model = nextModel;
    }
    selectFirst = Boolean(evidence) || first;
    if (query === next) {
      const applied = seeded || entrySeeded ? applyFilters({ autoSelect: true }) : wordingChanged ? paint() : undefined;
      return refresh ? requestList({ refresh: true }) : applied;
    }
    back({ notify: false, repaint: false });
    query = next;
    scopedRows = rows = partial = null;
    return requestList({ initialList });
  }

  function change(event) {
    const { value, dataset: { sessionControl } } = event.target;
    switch (sessionControl) {
      case "sort":
        if (!Object.hasOwn(sorts, value)) return;
        sort = value;
        break;
      case "agent": agent = value; break;
      case "model": model = value; break;
      case "entryPoint":
        if (phone || (value && !platformNames.has(value))) return;
        entryPoint = value;
        break;
      default: return;
    }
    const list = root.querySelector(".session-list");
    if (list) list.scrollTop = 0;
    if (sessionControl === "sort") return applyFilters();
    const applied = applyFilters({ autoSelect: true });
    if (sessionControl !== "entryPoint" && !agent && !model && (prefill.agent || prefill.model)) onClearFilter?.();
    return applied;
  }

  function click(event) {
    const item = event.target.closest("[data-slice], [data-session-slice]");
    if (item?.dataset.slice || item?.dataset.sessionSlice) return showSlice(event);
    const button = event.target.closest("button");
    if (!button || !root.contains(button)) return;
    const { sessionId, sessionCommand } = button.dataset;
    if (sessionId) return open(sessionId);
    switch (sessionCommand) {
      case "more": return showMore(button);
      case "back": return back();
      case "retry-list": return requestList();
      case "retry-detail": return open(selected);
    }
  }

  function keydown(event) {
    if (event.key === "Escape" && selected && !event.defaultPrevented && !event.target.matches("select")) {
      event.preventDefault();
      return back();
    }
  }

  root.addEventListener("click", click);
  root.addEventListener("change", change);
  filterHost?.addEventListener("change", change);
  root.addEventListener("keydown", keydown);
  root.addEventListener("pointerover", showSlice);
  root.addEventListener("pointerout", leaveSlice);
  root.addEventListener("focusin", showSlice);
  root.addEventListener("focusout", leaveSlice);
  owner.addEventListener?.("pointerdown", hideSlice);
  owner.addEventListener?.("keydown", dismissSlice, true);
  return {
    load,
    selection: () => ({ agent, model, sort, ...(phone ? {} : { entryPoint }) }),
    close: () => back(),
    destroy() {
      destroyed = true;
      moreObserver?.disconnect();
      listRequest?.abort();
      detailRequest?.abort();
      back({ notify: false, repaint: false });
      root.removeEventListener("click", click);
      root.removeEventListener("change", change);
      filterHost?.removeEventListener("change", change);
      root.removeEventListener("keydown", keydown);
      root.removeEventListener("pointerover", showSlice);
      root.removeEventListener("pointerout", leaveSlice);
      root.removeEventListener("focusin", showSlice);
      root.removeEventListener("focusout", leaveSlice);
      owner.removeEventListener?.("pointerdown", hideSlice);
      owner.removeEventListener?.("keydown", dismissSlice, true);
      root.replaceChildren();
    },
  };
}
