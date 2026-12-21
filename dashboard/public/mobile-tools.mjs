import { formatters } from "./session-format.mjs";
import { deviceChoices } from "./usage-math.mjs";

function bytes(value) {
  if (!Number.isFinite(value)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10));
  return (value / 1024 ** index).toFixed(index ? 1 : 0) + " " + units[index];
}

export function createMobileTools(root, { api, language, t, el, icon, state }) {
  let report, pending, query, lastLanguage;
  const filters = el("div", "mobile-tool-filters");
  const content = el("div", "mobile-tool-results");
  root.replaceChildren(filters, content);

  function picker(key, items, all, label) {
    const select = el("select");
    select.dataset.toolFilter = key;
    select.setAttribute("aria-label", label);
    select.add(new Option(all, ""));
    for (const { name, id } of deviceChoices(items, language())) select.add(new Option(name || id, id));
    // Keep a selected agent visible even if the new range has no matching calls.
    if (state[key] && !items.some(item => item.id === state[key])) select.add(new Option(state[key], state[key]));
    select.value = state[key];
    select.addEventListener("change", () => {
      state[key] = select.value;
      load(state.preset);
    });
    const arrow = icon("down");
    arrow.classList.add("session-icon");
    return el("label", "session-filter", select, arrow);
  }

  function totals(f) {
    const { summary, coverage } = report;
    const metric = (name, value) => el("div", "", el("span", "number-heading", el("i"), name), el("strong", "", value));
    const counts = el("div", "mobile-tool-totals",
      metric(t("工具调用", "Tool calls"), f.whole(summary.totalToolCalls)),
      metric(t("返回体积", "Output volume"), bytes(summary.totalBytes)));
    const { analyzedSessions, ledgerSessions, missingLogSessions, remoteSessionsWithoutToolLogs } = coverage;
    const text = t(`日志覆盖 ${f.whole(analyzedSessions)} / ${f.whole(ledgerSessions)} 个会话`,
      `Logs cover ${f.whole(analyzedSessions)} of ${f.whole(ledgerSessions)} sessions`);
    const gaps = [];
    if (missingLogSessions) gaps.push(t(`本机缺少 ${f.whole(missingLogSessions)} 个会话的工具记录。`,
      `Missing tool logs for ${f.whole(missingLogSessions)} local sessions.`));
    if (remoteSessionsWithoutToolLogs) gaps.push(t(`远端有 ${f.whole(remoteSessionsWithoutToolLogs)} 个会话未同步工具记录。`,
      `No tool logs synced for ${f.whole(remoteSessionsWithoutToolLogs)} remote sessions.`));
    const coverageNote = gaps.length ? el("details", "tool-coverage", el("summary", "", text, icon("down")), gaps.join(" "))
      : el("p", "tool-coverage", text);
    return el("div", "", counts, coverageNote);
  }

  function metrics(row, f, skill) {
    const values = skill ? [
      [t("明确调用", "Explicit calls"), f.whole(row.explicitCalls)],
      [t("推断调用", "Inferred calls"), f.whole(row.inferredCalls)],
      [t("关联请求", "Linked requests"), f.whole(row.assocRequests)],
      [t("关联 Token", "Linked tokens"), row.assocRequests > 0 ? f.whole(row.assocTokens) : "—"],
    ] : [
      [t("失败", "Errors"), f.whole(row.errors)],
      [t("重试", "Retries"), f.whole(row.retryCalls)],
      ["P90", bytes(row.p90Bytes)],
      [t("最大 5 次占比", "Top 5 share"), f.share(row.top5Share)],
    ];
    if (state.tab === "builtins") values.push([t("重复读", "Duplicate reads"), f.whole(row.dupReads)]);
    if (row.imageCount) values.push([t("图片", "Images"), f.whole(row.imageCount)]);
    if (row.schemaLoads) values.push([t("定义加载", "Schema loads"), f.whole(row.schemaLoads)]);
    return el("dl", "tool-metrics", ...values.map(([label, value]) =>
      el("div", "", el("dt", "", label), el("dd", "", value))));
  }

  function rankedRow(row, f, max, opened, parent = "") {
    const skill = state.tab === "skills";
    const name = parent && row.name.startsWith(parent + "/") ? row.name.slice(parent.length + 1) : row.name || row.server;
    const count = f.whole(skill ? row.totalCalls : row.calls);
    const sessions = f.whole(row.sessions);
    const caption = t(`${count} 次调用 · ${sessions} 个会话`,
      `${count} ${count === "1" ? "call" : "calls"} · ${sessions} ${sessions === "1" ? "session" : "sessions"}`);
    const value = skill ? (row.assocRequests > 0 ? row.assocTokens : null) : row.totalBytes;
    const main = el("span", "rank-main", el("strong", "", name), el("small", "", caption));
    if (!parent && max > 0 && value != null) {
      const bar = el("meter");
      bar.max = max;
      bar.value = value;
      bar.setAttribute("aria-hidden", "true");
      main.append(bar);
    }
    const amount = el("b", "rank-amount", skill ? f.compact(value) : bytes(value));
    const line = el("summary", "", main, amount, icon("down"));
    const entry = el("details", "tool-row", line);
    entry.dataset.toolName = row.name || row.server;
    // A large server can have hundreds of tools. Build its children only on demand.
    function expand() {
      if (!entry.open || entry.childElementCount > 1) return;
      entry.append(metrics(row, f, skill));
      if (row.tools?.length) entry.append(el("div", "tool-children",
        ...row.tools.map(tool => rankedRow(tool, f, 0, opened, row.server))));
    }
    entry.addEventListener("toggle", expand);
    if (opened?.has(entry.dataset.toolName)) {
      entry.open = true;
      expand();
    }
    return entry;
  }

  function rankings(f, opened) {
    const tabs = el("div", "segmented group-toggle");
    tabs.setAttribute("role", "group");
    tabs.setAttribute("aria-label", t("排行维度", "Breakdown"));
    const groups = { mcpServers: t("MCP 服务", "MCP"), skills: t("Skill", "Skills"), builtins: t("内置工具", "Built-in") };
    for (const [key, label] of Object.entries(groups)) {
      const button = el("button", "", label);
      button.type = "button";
      button.dataset.toolTab = key;
      button.setAttribute("aria-pressed", String(key === state.tab));
      button.addEventListener("click", () => {
        if (key === state.tab) return;
        state.tab = key;
        tabs.parentElement.replaceWith(rankings(f));
        content.querySelector('[data-tool-tab][aria-pressed="true"]').focus({ preventScroll: true });
      });
      tabs.append(button);
    }
    const rows = report.rankings[state.tab];
    const list = el("section", "tool-ranking", tabs);
    if (!rows.length) {
      list.append(el("p", "session-status", t("所选范围暂无记录。", "No records in this selection.")));
      return list;
    }
    const skill = state.tab === "skills";
    const max = skill ? rows[0].assocTokens : rows[0].totalBytes;
    list.append(el("div", "tool-count split", groups[state.tab] + " · " + f.whole(rows.length),
      el("span", "", skill ? t("关联 Token", "Linked tokens") : t("返回体积", "Output volume"))));
    if (skill) list.append(el("p", "tool-caption", t("同一请求可关联多个 Skill，Token 不可相加。",
      "One request can involve several skills. Linked tokens can overlap.")));
    list.append(...rows.map(row => rankedRow(row, f, max, opened)));
    return list;
  }

  function paint() {
    const active = root.ownerDocument.activeElement;
    const focusKey = active?.dataset.toolFilter;
    const focusedTool = active?.closest(".tool-row")?.dataset.toolName;
    const opened = new Set(Array.from(content.querySelectorAll(".tool-row[open]"), row => row.dataset.toolName));
    const coverageOpen = content.querySelector(".tool-coverage")?.open;
    const f = formatters(language());
    lastLanguage = language();
    filters.replaceChildren(
      picker("device", report.filters.devices, t("全部设备", "All devices"), t("筛选设备", "Filter devices")),
      picker("agent", report.filters.agents, t("全部 Agent", "All agents"), t("筛选 Agent", "Filter agents")));
    content.replaceChildren(totals(f), rankings(f, opened));
    if (coverageOpen) content.querySelector("details.tool-coverage")?.setAttribute("open", "");
    if (focusedTool) Array.from(content.querySelectorAll(".tool-row")).find(row =>
      row.dataset.toolName === focusedTool)?.querySelector("summary").focus({ preventScroll: true });
    if (focusKey) filters.querySelector(`[data-tool-filter="${focusKey}"]`)?.focus({ preventScroll: true });
    if (active?.dataset.toolTab) content.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
  }

  async function load(preset, { refresh = false } = {}) {
    const params = new URLSearchParams({ format: "mobile", preset });
    if (state.device) params.set("device", state.device);
    if (state.agent) params.set("agent", state.agent);
    const url = "/tools?" + params;
    if (query === url && (pending || !refresh)) {
      if (report && lastLanguage !== language()) paint();
      return;
    }
    pending?.abort();
    const controller = pending = new AbortController();
    if (query !== url || !report) {
      report = null;
      content.replaceChildren(el("p", "session-status", t("正在加载…", "Loading…")));
    }
    query = url;
    content.setAttribute("aria-busy", "true");
    try {
      const result = await api(url, { signal: controller.signal });
      if (controller.signal.aborted) return;
      report = result;
      paint();
      return true;
    } catch (error) {
      if (controller.signal.aborted) return;
      const stale = report && (!error.status || error.status >= 500);
      if (!stale) {
        query = report = null;
        content.replaceChildren();
        if (error.status === 401 || error.status === 403) filters.replaceChildren();
      }
      const button = el("button", "button", t("重试", "Retry"));
      button.addEventListener("click", () => load(state.preset, { refresh: true }));
      const message = stale ? t("刷新失败，仍显示上次结果。", "Refresh failed. Showing previous results.")
        : t("无法加载工具与技能。", "Couldn’t load tools and skills.");
      const warning = el("div", "session-status", el("span", "", message), button);
      warning.setAttribute("role", "alert");
      content.querySelector('[role="alert"]')?.remove();
      content.prepend(warning);
    } finally {
      if (pending === controller) {
        pending = null;
        content.removeAttribute("aria-busy");
      }
    }
  }

  return { load, destroy() { pending?.abort(); } };
}
