const MAX_LEADERS = 5;
const MIN_SHARE = 0.05;
const OTHER_COLOR = MAX_LEADERS + 1;
const METRICS = ["read", "hit"];
const COUNTERS = ["read", "input", "write"];

const escape = value => String(value).replace(/[&<>"']/g, character =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);

function formatters(language) {
  const integer = new Intl.NumberFormat(language);
  const compact = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
  const percent = new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 1 });
  return {
    integer: value => value == null ? "—" : integer.format(value),
    compact: value => value == null ? "—" : compact.format(value),
    percent: value => value == null ? "—" : percent.format(value),
  };
}

function emptyCache() {
  return { read: 0, input: 0, write: 0 };
}

function addCache(target, cache) {
  for (const key of COUNTERS) target[key] += cache[key];
  return target;
}

function hitRate({ read, input, write }) {
  const total = read + input + write;
  return total > 0 && read >= 0 && read <= total ? read / total : null;
}

function hasActivity({ read, input, write }) {
  return Boolean(read || input || write);
}

function normalize(row) {
  if (typeof row?.agent !== "string" || !row.agent || !row.cache) throw new Error("Invalid cache group");
  const model = typeof row.model === "string" && !/^(?:unknown|<synthetic>)?$/i.test(row.model.trim())
    ? row.model : null;
  const cache = emptyCache();
  for (const key of COUNTERS) cache[key] = Number.isSafeInteger(row.cache[key]) ? row.cache[key] : 0;
  const agentName = typeof row.agentName === "string" && row.agentName.trim() ? row.agentName : row.agent;
  return { model, agent: row.agent, agentName, cache };
}

function distribution(rows, dimension, filter, compare, unknown) {
  const byId = new Map();
  for (const row of rows) {
    if (filter && row[filter.dimension] !== filter.id) continue;
    const id = row[dimension];
    if (!byId.has(id)) {
      const label = dimension === "model" ? id ?? unknown : row.agentName;
      byId.set(id, { id, label, cache: emptyCache() });
    }
    addCache(byId.get(id).cache, row.cache);
  }
  const groups = [...byId.values()].filter(group => hasActivity(group.cache));
  groups.sort((a, b) => b.cache.read - a.cache.read || compare(a.label, b.label));
  const total = groups.reduce((sum, group) => addCache(sum, group.cache), emptyCache());
  const corrected = groups.some(group => group.cache.read < 0);
  const hasShares = total.read > 0 && !corrected;
  const leaders = [];
  const tail = [];
  for (const group of groups) {
    const isLeader = !leaders.length || !hasShares || group.cache.read / total.read >= MIN_SHARE;
    if (isLeader && leaders.length < MAX_LEADERS) {
      leaders.push({ ...group, color: leaders.length + 1 });
    } else {
      tail.push({ ...group, color: OTHER_COLOR });
    }
  }
  const other = tail.length ? {
    color: OTHER_COLOR,
    count: tail.length,
    cache: tail.reduce((sum, group) => addCache(sum, group.cache), emptyCache()),
  } : null;
  return { leaders, tail, other, total, corrected, hasShares };
}

function partKey({ count, id }) {
  if (count) return "other";
  return id == null ? "unknown" : `group:${JSON.stringify(id).slice(1, -1)}`;
}

function groupName({ count, label }, t, f) {
  return count
    ? t(`其他 · ${f.integer(count)} 项`, `Other · ${f.integer(count)} ${count === 1 ? "item" : "items"}`)
    : label;
}

function ring(groups, total, parts, prefix, t, f) {
  const arcs = [];
  const positive = groups.filter(group => parts.has(partKey(group)));
  let offset = 0;
  for (const group of positive) {
    const key = partKey(group);
    const { name, values } = parts.get(key);
    const size = 100 * group.cache.read / total;
    const gap = positive.length > 1 ? Math.min(0.55, size / 3) : 0;
    const span = size - gap;
    arcs.push(`<circle class="cache-view-slice" data-color="${group.color}" data-cache-part="${escape(key)}"
      data-cache-focus="${escape(`slice:${key}`)}" cx="100" cy="100" r="80" tabindex="0" role="button"
      aria-label="${escape(`${name} · ${values}`)}" aria-controls="${prefix}-tip" aria-expanded="false"
      pathLength="100" stroke-dasharray="${span} ${100 - span}" stroke-dashoffset="${-offset - gap / 2}"/>`);
    offset += size;
  }
  const amount = f.integer(total);
  const reads = t("缓存读取", "Cache reads");
  return `<div class="cache-view-chart">
    <div class="cache-view-ring">
      <svg viewBox="0 0 200 200" ${arcs.length ? `role="group" aria-label="${reads}"` : 'aria-hidden="true"'}>
        <circle class="cache-view-track" cx="100" cy="100" r="80" aria-hidden="true"/>
        <g transform="rotate(-90 100 100)">${arcs.join("")}</g>
      </svg>
      <div class="cache-view-center">
        <span>${reads}</span>
        <strong title="${amount}" aria-hidden="true">${f.compact(total)}</strong>
        <span class="visually-hidden">${amount} Token</span><span aria-hidden="true">Token</span>
      </div>
    </div>
    ${arcs.length ? `<div id="${prefix}-tip" class="cache-view-tip" role="tooltip" hidden>
      <strong class="cache-view-tip-name"></strong>
      <span class="cache-view-tip-values"></span>
    </div>` : ""}
  </div>`;
}

function rank(groups, sort, ascending) {
  const metric = sort === "hit" ? hitRate : cache => cache.read;
  return [...groups].sort((a, b) => {
    const left = metric(a.cache);
    const right = metric(b.cache);
    if (left == null) return right == null ? 0 : 1;
    if (right == null) return -1;
    return ascending ? left - right : right - left;
  });
}

function rowMarkup(group, index, { dimension, filter, hasShares, total, parts, f, t }) {
  const { cache, color, count, id } = group;
  const name = groupName(group, t, f);
  const key = partKey(group);
  const part = parts.has(key) ? ` data-cache-part="${escape(key)}"` : "";
  const arrow = count ? "↓" : "›";
  const canOpen = count || id != null;
  const action = count ? "expand-other" : "open";
  const relation = filter ? t("查看相关会话", "View related sessions")
    : dimension === "model" ? t("查看 Agent 分布", "View Agent breakdown") : t("查看模型分布", "View model breakdown");
  const description = count ? t("展开全部", "Show all") : relation;
  const share = f.percent(hasShares ? cache.read / total.read : null);
  const content = `<span class="cache-view-name" title="${escape(name)}">
      <i class="cache-view-dot" data-color="${color}" aria-hidden="true"></i>
      <strong>${escape(name)}</strong>
    </span>
    <span class="cache-view-volume">
      <span class="visually-hidden">${t("读取量与占比", "Reads and share")}</span>
      <strong title="${f.integer(cache.read)}" aria-hidden="true">${f.compact(cache.read)}</strong>
      <span class="visually-hidden">${f.integer(cache.read)} Token</span>
      <small>${share}</small>
    </span>
    <span class="cache-view-hit"><span class="visually-hidden">${t("命中率", "Hit rate")}</span> ${f.percent(hitRate(cache))}</span>
    ${canOpen ? `<span class="cache-view-arrow" aria-hidden="true">${arrow}</span>
      <span class="visually-hidden">${description}</span>` : ""}`;
  if (!canOpen) return `<li><div class="cache-view-row"${part}${part ? ' tabindex="0" data-cache-focus="row:unknown"' : ""}>${content}</div></li>`;
  const focus = count ? "other" : `row:${dimension}:${id}`;
  return `<li><button type="button" class="cache-view-row" data-cache-action="${action}"
    data-cache-row="${index}" data-cache-focus="${escape(focus)}"${part}${count ? ' aria-expanded="false"' : ""}>${content}</button></li>`;
}

function sortControls(dimension, sort, ascending, t) {
  const labels = {
    read: t("读取量 / 占比", "Reads / share"),
    hit: t("命中率", "Hit rate"),
  };
  const direction = ascending ? "↑" : "↓";
  const directionLabel = ascending ? t("升序", "Ascending") : t("降序", "Descending");
  const dimensionLabel = dimension === "model" ? t("模型", "Model") : "Agent";
  return `<div class="cache-view-columns">
    <span>${dimensionLabel}</span>
    ${METRICS.map(key => `<button type="button" data-cache-action="sort" data-cache-key="${key}"
      data-cache-focus="sort:${key}" aria-pressed="${sort === key}">${labels[key]}${sort === key
        ? ` <span aria-hidden="true">${direction}</span><span class="visually-hidden"> ${directionLabel}</span>` : ""}</button>`).join("")}
  </div>`;
}

function cacheQuery({ from, to, device, rolling }) {
  const params = new URLSearchParams({ from, to, device: device ?? "" });
  if (rolling) params.set("rolling", "1");
  return params.toString();
}

let viewCount = 0;

export function createCacheView(root, { locale, mode = "desktop", fetcher, onSessions }) {
  const phone = mode === "mobile";
  const owner = root.ownerDocument;
  const prefix = `cache-view-${++viewCount}`;
  let dimension = "model", sort = "read", ascending = false, expanded = false;
  let filter, query, payload, pending, failed, language, destroyed;
  let displayed = [];
  const parts = new Map();
  let tip, hovered, focused, pinned, highlighted;

  root.classList.add("cache-view", phone ? "cache-view-mobile" : "cache-view-desktop");

  function clearSort() {
    sort = "read";
    ascending = expanded = false;
  }

  function partTarget(node) {
    const target = node?.closest?.("[data-cache-part]");
    return parts.has(target?.dataset.cachePart) && root.contains(target) ? target : null;
  }

  function updateTip() {
    if (!tip) return;
    const target = hovered ?? focused ?? pinned;
    const part = parts.get(target?.dataset.cachePart);
    if (part === highlighted) return;
    const highlight = (item, active) => {
      if (!item) return;
      const slice = item.slice ?? (item.inOther ? parts.get("other")?.slice : null);
      slice?.toggleAttribute("data-active", active);
      item.row?.toggleAttribute("data-active", active);
      item.slice?.setAttribute("aria-expanded", String(active));
    };
    highlight(highlighted, false);
    highlighted = part;
    tip.hidden = !part;
    if (part) {
      tip.querySelector(".cache-view-tip-name").textContent = part.name;
      tip.querySelector(".cache-view-tip-values").textContent = part.values;
      highlight(part, true);
    }
  }

  function dismissTip() {
    hovered = focused = pinned = null;
    updateTip();
  }

  function trackPart(event) {
    const target = partTarget(event.target);
    if (!target) return;
    if (event.type === "focusin") {
      focused = target;
      hovered = null;
    } else if (event.type === "focusout") {
      if (focused === target) focused = null;
      if (pinned === target) pinned = null;
    } else {
      if (event.pointerType === "touch" || target.contains(event.relatedTarget)) return;
      hovered = event.type === "pointerover" ? target : null;
    }
    updateTip();
  }

  function toggleTip(target) {
    if (pinned === target) return dismissTip();
    hovered = focused = null;
    pinned = target;
    updateTip();
  }

  function dismissOutside(event) {
    if (pinned && !pinned.contains(event.target)) dismissTip();
  }

  function dismissOnEscape(event) {
    if (event.key !== "Escape" || !highlighted || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    dismissTip();
  }

  function paint(focus) {
    const active = owner.activeElement;
    const previous = root.contains(active) ? active.dataset.cacheFocus : null;
    dismissTip();
    parts.clear();
    language = locale();
    const t = (zh, en) => language === "zh-CN" ? zh : en;
    const f = formatters(language);
    const title = t("缓存分析", "Cache analysis");
    const byModel = t("按模型", "By model");
    const byAgent = t("按 Agent", "By Agent");
    const controls = filter
      ? `<button type="button" class="cache-view-scope" data-cache-action="clear" data-cache-focus="clear"
          aria-label="${t("清除筛选", "Clear filter")} · ${escape(filter.label)}">${escape(filter.label)} <span aria-hidden="true">×</span></button>`
      : `<div class="cache-view-switch" role="group" aria-label="${t("分组方式", "Group by")}">
        ${[["model", byModel], ["agent", byAgent]].map(([key, label]) => `<button type="button"
          data-cache-action="dimension" data-cache-key="${key}" data-cache-focus="dimension:${key}"
          aria-pressed="${key === dimension}">${label}</button>`).join("")}
      </div>`;
    root.innerHTML = `<section aria-labelledby="${prefix}-heading">
      <header class="cache-view-header">
        <h2 id="${prefix}-heading" tabindex="-1" data-cache-focus="heading">${title}</h2>
        ${controls}
      </header>
      ${content(t, f)}
    </section>`;
    tip = root.querySelector(".cache-view-tip");
    for (const element of root.querySelectorAll("[data-cache-part]")) {
      const part = parts.get(element.dataset.cachePart);
      if (element.classList.contains("cache-view-slice")) part.slice = element;
      else part.row = element;
    }
    const requested = focus ?? previous;
    if (requested) {
      const targets = Array.from(root.querySelectorAll("[data-cache-focus]"));
      const match = targets.find(element => element.dataset.cacheFocus === requested);
      (match ?? targets[0])?.focus({ preventScroll: true });
    }
  }

  function content(t, f) {
    const error = failed ? `<div class="cache-view-status">
      <span role="status">${payload ? t("缓存数据刷新失败。", "Couldn’t refresh cache data.")
        : t("无法加载缓存数据。", "Couldn’t load cache data.")}</span>
      <button type="button" class="cache-view-link" data-cache-action="retry" data-cache-focus="retry">${t("重试", "Retry")}</button>
    </div>` : "";
    if (!payload) return error || `<p class="cache-view-status" role="status">${t("正在加载缓存数据…", "Loading cache data…")}</p>`;

    const unknown = t("未知模型", "Unknown model");
    const compare = new Intl.Collator(language, { sensitivity: "base", numeric: true }).compare;
    const { total, leaders, tail, other, corrected, hasShares } = distribution(payload.rows, dimension, filter, compare, unknown);
    const warning = payload.partial ? `<p class="cache-view-note">${t("部分缓存计数缺报，指标按已上报数据计算。",
      "Some cache counts are missing. Metrics use reported counts.")}</p>` : "";
    const correction = corrected ? `<p class="cache-view-note">${t("读取量含负数修正，无法计算分布占比。",
      "Negative read adjustments prevent a percentage breakdown.")}</p>` : "";
    if (!leaders.length && !other) return `${error}<p class="cache-view-status" role="status">${payload.partial
      ? t("所选范围暂无已上报的缓存数据。", "No cache data has been reported for this selection.")
      : t("所选范围暂无缓存用量。", "No cache usage in this selection.")}</p>`;

    displayed = rank(expanded ? [...leaders, ...tail] : leaders, sort, ascending);
    const rows = other && !expanded ? [...displayed, other] : displayed;
    const chart = other ? [...leaders, other] : leaders;
    if (hasShares) {
      // Expanded rows replace the aggregate, but the ring keeps its "Other" segment.
      for (const group of other && expanded ? [...rows, other] : rows) {
        if (group.cache.read <= 0) continue;
        const share = f.percent(group.cache.read / total.read);
        parts.set(partKey(group), {
          name: groupName(group, t, f),
          values: `${f.integer(group.cache.read)} Token · ${share}`,
          inOther: group.color === OTHER_COLOR && !group.count,
        });
      }
    }
    const kpis = `<dl class="cache-view-kpis">
      <div><dt>${t("命中率", "Hit rate")}</dt><dd>${f.percent(hitRate(total))}</dd></div>
    </dl>`;
    return `${error}${warning}${kpis}
      <div class="cache-view-layout">
        ${ring(chart, total.read, parts, prefix, t, f)}
        <div class="cache-view-ranking" tabindex="-1" data-cache-focus="ranking"
          role="group" aria-label="${dimension === "model" ? t("模型分布", "Model breakdown") : t("Agent 分布", "Agent breakdown")}">
          ${sortControls(dimension, sort, ascending, t)}
          <ul class="cache-view-rows">
            ${rows.map((group, index) => rowMarkup(group, index, { dimension, filter, hasShares, total, parts, t, f })).join("")}
          </ul>
        </div>
      </div>${correction}
      ${other || filter ? `<div class="cache-view-footer">
        ${filter ? `<button type="button" class="cache-view-link" data-cache-action="sessions" data-cache-focus="sessions">
          ${t("查看相关会话", "View related sessions")} <span aria-hidden="true">›</span></button>` : ""}
        ${other ? `<button type="button" class="cache-view-link" data-cache-action="expand"
          data-cache-focus="expand" aria-expanded="${expanded}">
          ${expanded ? t("收起次要项", "Show fewer") : t(`展开全部 ${f.integer(leaders.length + tail.length)} 项`,
            `Show all ${f.integer(leaders.length + tail.length)} items`)} <span aria-hidden="true">${expanded ? "↑" : "↓"}</span></button>` : ""}
      </div>` : ""}`;
  }

  function request() {
    const controller = new AbortController();
    const retryFocused = owner.activeElement?.dataset.cacheFocus === "retry";
    pending?.controller.abort();
    const attempt = pending = { controller, task: null };
    const needsPaint = !payload || failed || language !== locale();
    failed = false;
    if (needsPaint) paint(retryFocused ? "heading" : undefined);
    attempt.task = (async () => {
      try {
        const result = await fetcher("/usage/cache?" + query + "&cache=counts", { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!Array.isArray(result?.rows)) throw new Error("Invalid cache breakdown");
        payload = { rows: result.rows.map(normalize).filter(row => hasActivity(row.cache)), partial: result.partial === true };
        if (filter && !payload.rows.some(row => row[filter.dimension] === filter.id)) {
          dimension = filter.dimension;
          filter = null;
          clearSort();
        }
      } catch {
        if (controller.signal.aborted) return;
        failed = true;
      } finally {
        if (!controller.signal.aborted) {
          pending = null;
          paint();
        }
      }
    })();
    return attempt.task;
  }

  function load(filters, { refresh = false } = {}) {
    if (destroyed) return;
    const next = cacheQuery(filters);
    if (next === query) {
      if (refresh) return request();
      if (locale() !== language) paint();
      return pending?.task;
    }
    if (filter) dimension = filter.dimension;
    filter = payload = null;
    clearSort();
    query = next;
    return request();
  }

  function open(group) {
    if (!group || group.id == null) return;
    if (filter) return onSessions?.({ [filter.dimension]: filter.id, [dimension]: group.id });
    filter = { dimension, id: group.id, label: group.label, sort, ascending, expanded };
    dimension = dimension === "model" ? "agent" : "model";
    clearSort();
    paint("ranking");
  }

  function clear() {
    const { id } = filter;
    ({ dimension, sort, ascending, expanded } = filter);
    filter = null;
    paint(`row:${dimension}:${id}`);
  }

  function click(event) {
    const part = partTarget(event.target);
    if (part?.classList.contains("cache-view-slice")) return toggleTip(part);
    const target = event.target.closest("[data-cache-action]");
    if (!target || !root.contains(target)) return;
    const { cacheAction: action, cacheKey: key, cacheRow: row, cacheFocus: focus } = target.dataset;
    switch (action) {
      case "retry": return request();
      case "open": return open(displayed[Number(row)]);
      case "sessions": return filter && onSessions?.({ [filter.dimension]: filter.id });
      case "clear": return clear();
      case "dimension":
        if (dimension === key) return;
        dimension = key;
        clearSort();
        return paint(focus);
      case "sort":
        if (!METRICS.includes(key)) return;
        ascending = sort === key && !ascending;
        sort = key;
        return paint(focus);
      case "expand-other":
      case "expand":
        expanded = !expanded;
        return paint("expand");
    }
  }

  function keydown(event) {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      if (highlighted) return dismissOnEscape(event);
      if (filter) {
        event.preventDefault();
        clear();
      }
    } else if (event.key === "Enter" || event.key === " ") {
      const part = partTarget(event.target);
      if (part?.classList.contains("cache-view-slice")) {
        event.preventDefault();
        if (!event.repeat) toggleTip(part);
      }
    }
  }

  root.addEventListener("click", click);
  root.addEventListener("keydown", keydown);
  const partEvents = ["pointerover", "pointerout", "focusin", "focusout"];
  for (const type of partEvents) root.addEventListener(type, trackPart);
  owner.addEventListener?.("pointerdown", dismissOutside);
  owner.addEventListener?.("keydown", dismissOnEscape, true);
  return {
    load,
    destroy() {
      destroyed = true;
      pending?.controller.abort();
      root.removeEventListener("click", click);
      root.removeEventListener("keydown", keydown);
      for (const type of partEvents) root.removeEventListener(type, trackPart);
      owner.removeEventListener?.("pointerdown", dismissOutside);
      owner.removeEventListener?.("keydown", dismissOnEscape, true);
      dismissTip();
      tip = null;
      parts.clear();
      root.classList.remove("cache-view", "cache-view-mobile", "cache-view-desktop");
      root.replaceChildren();
    },
  };
}
