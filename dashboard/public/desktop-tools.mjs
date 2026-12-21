import { compactNumber, exactNumber, taskText } from "./tasks-public.mjs";
import { createReportDates, reportHeading } from "./desktop-dates.mjs";

const markup = (guest) => `
  ${reportHeading("tools",
    '<h1 id="tools-title" tabindex="-1" data-en="Tools & skills">工具与技能</h1>',
    guest ? "" : '<button id="tools-diagnose" class="button quiet" type="button" aria-pressed="false" data-en="Run diagnostics">用量诊断</button>')}
  <div id="tools-agents" class="tasks-agents" role="group" aria-label="按 Agent 筛选" data-en-aria-label="Filter by agent"></div>
  <section id="tools-summary" class="tasks-kpi tools-kpi" aria-label="当前范围概览" data-en-aria-label="Range summary"></section>
  <p id="tools-coverage" class="muted tools-note" hidden></p>
  <p id="tools-loading" class="muted" role="status" hidden data-en="Loading…">正在加载…</p>
  <div id="tools-error" class="callout" hidden>
    <p role="alert" data-en="Couldn't load tool diagnostics.">无法加载工具与技能诊断。</p>
    <button id="tools-retry" class="button" type="button" data-en="Retry">重试</button>
  </div>
  <section id="tools-recs" class="tools-section" hidden></section>
  <section id="tools-rankings" class="tools-section" hidden></section>
  <section id="tools-impacts" class="tools-section" hidden></section>
`;

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatPct(value) {
  if (!Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

function formatUsd(value) {
  if (!Number.isFinite(value)) return "—";
  return `$${value < 0.01 && value > 0 ? value.toFixed(4) : value.toFixed(2)}`;
}

function formatDate(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function createDesktopTools(deps) {
  const { api, byId, language, mountMarkup, notify, openSessions } = deps;
  const section = byId("tools");
  const dates = createReportDates("tools", deps, load);
  let device = "";
  let agent = "";
  let rankTab = "mcp";
  let diagnose = false;
  let data = null;
  let displayedDates;
  let appliedFilters;
  let sessionOrigin;
  let pending;
  let version = 0;
  let opened = false;
  const expandedServers = new Set();
  const expandedGroups = new Set();

  const locale = () => language() ?? "zh-CN";
  const tx = (zh, en) => taskText(locale(), zh, en);
  const pick = (obj) => obj?.[locale() === "en" ? "en" : "zh"] ?? obj?.zh ?? "";

  function mount() {
    if (byId("tools-title")) return;
    mountMarkup("tools", markup(deps.isGuest()));
    dates.mount();
  }

  function query() {
    const params = dates.params();
    if (device) params.set("device", device);
    if (agent) params.set("agent", agent);
    if (diagnose) params.set("diagnose", "1");
    return params;
  }

  async function load() {
    if (!opened) return;
    mount();
    pending?.abort();
    const controller = pending = new AbortController();
    const current = ++version;
    byId("tools-loading").hidden = false;
    byId("tools-error").hidden = true;
    try {
      const params = query();
      const result = await api(`/tools?${params}`, { signal: controller.signal });
      if (current !== version || !opened) return;
      data = result;
      displayedDates = deps.dateFilter.value;
      appliedFilters = Object.fromEntries(params);
      render();
      section.dataset.ready = "tools";
    } catch (error) {
      if (controller.signal.aborted || current !== version) return;
      byId("tools-error").hidden = false;
      byId("tools-recs").hidden = true;
      byId("tools-rankings").hidden = true;
      byId("tools-impacts").hidden = true;
      section.dataset.ready = "tools";
    } finally {
      if (current === version) byId("tools-loading").hidden = true;
    }
  }

  async function updateAction(item, status) {
    try {
      await api("/tools/actions", {
        method: "PUT",
        body: {
          key: item.actionKey,
          ruleId: item.ruleId,
          status,
          projectKey: item.projectKey ?? null,
          agent: item.agent ?? null,
          targetName: item.targetName ?? null,
          deviceId: item.deviceId ?? null,
          category: item.category ?? null,
          targetKind: item.targetKind ?? null,
          cohort: item.cohort ?? null,
        },
      });
      notify(
        status === "optimized" ? tx("已标记为已尝试，后续将自动对比效果。", "Marked as tried. Future tasks will be compared.")
          : status === "dismissed" ? tx("已忽略，可在底部「已忽略」恢复。", "Dismissed. Restore anytime from Dismissed below.")
            : tx("已恢复显示。", "Restored."),
      );
      await load();
    } catch {
      notify(tx("操作失败，请重试。", "Action failed. Try again."), true);
    }
  }

  function renderFilters() {
    dates.render(data.range);
    byId("tools-title").textContent = tx("工具与技能", "Tools & skills");
    const diagBtn = byId("tools-diagnose");
    if (diagBtn) {
      diagBtn.setAttribute("aria-pressed", String(diagnose));
      diagBtn.textContent = diagnose ? tx("收起诊断", "Hide diagnostics") : tx("用量诊断", "Run diagnostics");
    }

    const deviceSelect = byId("tools-device");
    const devices = data?.filters?.devices ?? [];
    deviceSelect.closest(".device-filter").hidden = false;
    deviceSelect.replaceChildren();
    const allDev = document.createElement("option");
    allDev.value = "";
    allDev.textContent = tx("全部设备", "All devices");
    deviceSelect.append(allDev);
    for (const d of devices) {
      const opt = document.createElement("option");
      opt.value = d.id;
      opt.textContent = d.name || d.id;
      deviceSelect.append(opt);
    }
    deviceSelect.value = device;

    const agentsEl = byId("tools-agents");
    const agents = (data?.filters?.agents ?? [])
      .map((item) => typeof item === "string" ? { id: item, name: item } : { id: item?.id ?? "", name: item?.name || item?.id || "" })
      .filter((item) => item.id);
    agentsEl.hidden = agents.length === 0;
    agentsEl.innerHTML = [
      `<button class="tasks-agent" type="button" data-tool-agent="" aria-pressed="${!agent}">${tx("全部 Agent", "All agents")}</button>`,
      ...agents.map((item) =>
        `<button class="tasks-agent" type="button" data-tool-agent="${escapeHtml(item.id)}" aria-pressed="${agent === item.id}">${escapeHtml(item.name)}</button>`),
    ].join("");
  }

  function renderSummary() {
    byId("tools-summary").hidden = false;
    const s = data?.summary;
    const c = data?.coverage;
    if (!s || !c) return;
    byId("tools-summary").innerHTML = `
      <div><span>${tx("工具调用", "Tool calls")}</span><b title="${exactNumber(s.totalToolCalls, locale())}">${compactNumber(s.totalToolCalls, locale())}</b></div>
      <div><span>${tx("返回体积", "Output volume")}</span><b>${formatBytes(s.totalBytes)}</b></div>
      <div><span>${tx("MCP 服务", "MCP servers")}</span><b>${s.mcpServers}</b></div>
      <div><span>${tx("已识别 Skill", "Skills")}</span><b>${s.skills}</b></div>
    `;
    const notes = [tx(`工具日志覆盖 ${c.analyzedSessions} / ${c.ledgerSessions} 个账本会话。`,
      `Tool logs cover ${c.analyzedSessions} of ${c.ledgerSessions} ledger sessions.`)];
    if (c.missingLogSessions > 0) {
      notes.push(tx(`本机有 ${c.missingLogSessions} 个会话缺少可用工具记录。`,
        `${c.missingLogSessions} local sessions have no usable tool records.`));
    }
    if (c.remoteSessionsWithoutToolLogs > 0) {
      notes.push(tx(`远端设备有 ${c.remoteSessionsWithoutToolLogs} 个会话暂未同步工具明细。`,
        `${c.remoteSessionsWithoutToolLogs} remote sessions do not include tool logs yet.`));
    }
    const coverageEl = byId("tools-coverage");
    coverageEl.textContent = notes.join(" ");
    coverageEl.hidden = notes.length === 0;
  }

  const diagGroups = [
    { id: "mcp", zh: "MCP 工具效率", en: "MCP efficiency" },
    { id: "context", zh: "缓存与上下文", en: "Cache & context" },
    { id: "skills", zh: "沉淀为技能", en: "Extract to Skills" },
    { id: "cost", zh: "模型分档", en: "Model tiering" },
  ];
  const ruleGroupFallback = {
    "large-tool-output": "mcp",
    "duplicate-reads": "mcp",
    "failure-retries": "mcp",
    "low-use-mcp": "mcp",
    "cache-rebuild": "context",
    "trim-startup": "context",
    "long-context-sessions": "context",
    "extract-skill": "skills",
    "model-tiering": "cost",
  };
  const priorityOrder = { P0: 0, P1: 1, P2: 2 };

  function levelBadge(priority) {
    const p = priority === "P0" || priority === "P1" || priority === "P2" ? priority : "P2";
    const label = p === "P0" ? tx("高", "High") : p === "P1" ? tx("中", "Medium") : tx("低", "Low");
    return `<span class="tools-level tools-level-${p.toLowerCase()}">${label}</span>`;
  }

  function recCard(item, isDismissed = false) {
    const key = escapeHtml(item.actionKey);
    const actions = isDismissed
      ? `<button class="button quiet" type="button" data-rec-action="active" data-rec-key="${key}">${tx("恢复显示", "Restore")}</button>`
      : `
        ${item.sessionKeys?.length ? `<button class="button quiet" type="button" data-rec-session="${key}">${tx("查看会话", "View sessions")}</button>` : ""}
        <button class="button" type="button" data-rec-action="optimized" data-rec-key="${key}">${tx("已尝试", "Mark tried")}</button>
        <button class="button quiet" type="button" data-rec-action="dismissed" data-rec-key="${key}">${tx("忽略", "Dismiss")}</button>
      `;
    return `
      <article class="tools-card">
        <div class="tools-card-head">
          ${levelBadge(item.priority)}
          <h3>${escapeHtml(pick(item.title))}</h3>
        </div>
        <div class="tools-card-body">
          <p class="muted tools-card-obs">${escapeHtml(pick(item.observation))}</p>
          <p class="tools-card-act">${escapeHtml(pick(item.action))}</p>
        </div>
        <div class="tools-card-actions">${actions}</div>
      </article>
    `;
  }

  function renderRecommendations() {
    const el = byId("tools-recs");
    if (!diagnose || !data?.recommendations) {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    const { top = [], additional = [], dismissed = [] } = data.recommendations;
    const active = [...top, ...additional];
    const buckets = new Map(diagGroups.map((g) => [g.id, []]));
    for (const item of active) {
      const gid = item.group || ruleGroupFallback[item.ruleId] || "context";
      if (!buckets.has(gid)) buckets.set(gid, []);
      buckets.get(gid).push(item);
    }
    for (const gid of [...expandedGroups]) {
      if (!(buckets.get(gid)?.length)) expandedGroups.delete(gid);
    }
    const catsHtml = diagGroups.map((g) => {
      const items = buckets.get(g.id) ?? [];
      const hit = items.length > 0;
      const open = hit && expandedGroups.has(g.id);
      const topPriority = hit
        ? items.reduce((best, cur) => (priorityOrder[cur.priority] ?? 2) < (priorityOrder[best] ?? 2) ? cur.priority : best, items[0].priority)
        : null;
      const countText = hit ? tx(`${items.length} 条`, `${items.length}`) : tx("0 条", "0");
      return `
        <button type="button" class="tools-cat${hit ? " is-hit" : ""}${open ? " is-open" : ""}" data-diag-group="${g.id}" aria-expanded="${open}"${hit ? "" : " disabled"}>
          <span class="tools-cat-top">
            <span class="tools-cat-name">${tx(g.zh, g.en)}</span>
            ${topPriority ? levelBadge(topPriority) : ""}
          </span>
          <span class="tools-cat-meta">
            <b>${countText}</b>
            ${hit ? `<span class="tools-cat-arrow" aria-hidden="true">${open ? "▾" : "▸"}</span>` : ""}
          </span>
        </button>
      `;
    }).join("");

    const expandedHtml = diagGroups
      .filter((g) => expandedGroups.has(g.id) && (buckets.get(g.id)?.length > 0))
      .map((g) => {
        const items = buckets.get(g.id);
        return `
          <div class="tools-group-detail" data-group-panel="${g.id}">
            <div class="tools-group-head">
              <h3>${tx(g.zh, g.en)}</h3>
              <span class="muted">${tx(`${items.length} 条`, `${items.length} items`)}</span>
            </div>
            <div class="tools-grid">${items.map((i) => recCard(i)).join("")}</div>
          </div>
        `;
      }).join("");

    const dismissedBlock = dismissed.length > 0
      ? `<details class="tools-snoozed"><summary>${tx(`已忽略（${dismissed.length}）`, `Dismissed (${dismissed.length})`)}</summary><div class="tools-grid">${dismissed.map((i) => recCard(i, true)).join("")}</div></details>`
      : "";
    el.innerHTML = `
      <div class="tools-section-head">
        <h2>${tx("用量诊断", "Diagnostics")}</h2>
        <div class="tools-head-actions">
          <button class="button quiet" type="button" data-tool-close="recs">${tx("收起", "Hide")}</button>
        </div>
      </div>
      ${active.length
        ? `<div class="tools-cat-grid" role="group" aria-label="${tx("诊断类别", "Diagnostic categories")}">${catsHtml}</div>${expandedHtml}`
        : `<p class="muted tools-empty">${tx("未发现明显异常。", "No notable issues found.")}</p>`}
      ${dismissedBlock}
    `;
    el.hidden = false;
  }

  function renderRankings() {
    const el = byId("tools-rankings");
    const { mcpServers = [], skills = [], builtins = [] } = data?.rankings ?? {};
    let body = "";
    if (rankTab === "mcp") {
      body = mcpServers.length ? `
        <div class="tools-table-wrap">
          <table class="tools-table">
            <thead><tr>
              <th scope="col">${tx("服务 / 工具", "Server / tool")}</th>
              <th scope="col" class="num">${tx("调用", "Calls")}</th>
              <th scope="col" class="num">${tx("失败", "Errors")}</th>
              <th scope="col" class="num">${tx("重试", "Retries")}</th>
              <th scope="col" class="num">${tx("返回体积", "Bytes")}</th>
              <th scope="col" class="num">${tx("P90", "P90")}</th>
              <th scope="col" class="num">${tx("最大 5 次占比", "Top 5 share")}</th>
              <th scope="col" class="num">${tx("会话", "Sessions")}</th>
            </tr></thead>
            <tbody>
              ${mcpServers.map((s) => {
                const open = expandedServers.has(s.server);
                const parent = `
                  <tr>
                    <td><button type="button" class="tools-expand" data-expand-server="${escapeHtml(s.server)}" aria-expanded="${open}">${open ? "▾" : "▸"} ${escapeHtml(s.server)}</button></td>
                    <td class="num">${s.calls}</td>
                    <td class="num">${s.errors}</td>
                    <td class="num">${s.retryCalls}</td>
                    <td class="num">${formatBytes(s.totalBytes)}</td>
                    <td class="num">${formatBytes(s.p90Bytes)}</td>
                    <td class="num">${formatPct(s.top5Share)}</td>
                    <td class="num">${s.sessions}</td>
                  </tr>
                `;
                const children = open ? s.tools.map((tool) => `
                  <tr class="tools-subrow">
                    <td>${escapeHtml(tool.name)}${tool.imageCount ? ` <span class="muted">(${tool.imageCount} img)</span>` : ""}</td>
                    <td class="num">${tool.calls}</td>
                    <td class="num">${tool.errors}</td>
                    <td class="num">${tool.retryCalls}</td>
                    <td class="num">${formatBytes(tool.totalBytes)}</td>
                    <td class="num">${formatBytes(tool.p90Bytes)}</td>
                    <td class="num">${formatPct(tool.top5Share)}</td>
                    <td class="num">${tool.sessions}</td>
                  </tr>
                `).join("") : "";
                return parent + children;
              }).join("")}
            </tbody>
          </table>
        </div>
      ` : `<p class="muted tools-empty">${tx("当前范围内没有 MCP 调用记录。", "No MCP calls recorded in this range.")}</p>`;
    } else if (rankTab === "skills") {
      body = skills.length ? `
        <div class="tools-table-wrap">
          <table class="tools-table">
            <thead><tr>
              <th scope="col">${tx("Skill", "Skill")}</th>
              <th scope="col" class="num">${tx("明确调用", "Explicit")}</th>
              <th scope="col" class="num">${tx("推断调用", "Inferred")}</th>
              <th scope="col" class="num">${tx("关联请求", "Assoc. reqs")}</th>
              <th scope="col" class="num">${tx("关联 Token*", "Assoc. tokens*")}</th>
              <th scope="col" class="num">${tx("会话", "Sessions")}</th>
            </tr></thead>
            <tbody>
              ${skills.map((sk) => `
                <tr>
                  <td>${escapeHtml(sk.name)}</td>
                  <td class="num">${sk.explicitCalls}</td>
                  <td class="num">${sk.inferredCalls}</td>
                  <td class="num">${sk.assocRequests ?? "—"}</td>
                  <td class="num">${sk.assocRequests > 0 ? compactNumber(sk.assocTokens, locale()) : "—"}</td>
                  <td class="num">${sk.sessions}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
        <p class="muted tools-footnote">${tx("* 关联请求 Token 为跨工具重叠切片，不重复计入账本总额。", "* Associated request tokens overlap across tools and are not summed into ledger totals.")}</p>
      ` : `<p class="muted tools-empty">${tx("当前范围内没有 Skill 调用记录。", "No Skill calls recorded in this range.")}</p>`;
    } else {
      body = builtins.length ? `
        <div class="tools-table-wrap">
          <table class="tools-table">
            <thead><tr>
              <th scope="col">${tx("工具", "Tool")}</th>
              <th scope="col" class="num">${tx("调用", "Calls")}</th>
              <th scope="col" class="num">${tx("失败", "Errors")}</th>
              <th scope="col" class="num">${tx("重复读", "Dup reads")}</th>
              <th scope="col" class="num">${tx("返回体积", "Bytes")}</th>
              <th scope="col" class="num">${tx("P90", "P90")}</th>
              <th scope="col" class="num">${tx("会话", "Sessions")}</th>
            </tr></thead>
            <tbody>
              ${builtins.map((b) => `
                <tr>
                  <td>${escapeHtml(b.name)}${b.schemaLoads ? ` <span class="muted">(${b.schemaLoads} schema)</span>` : ""}</td>
                  <td class="num">${b.calls}</td>
                  <td class="num">${b.errors}</td>
                  <td class="num">${b.dupReads}</td>
                  <td class="num">${formatBytes(b.totalBytes)}</td>
                  <td class="num">${formatBytes(b.p90Bytes)}</td>
                  <td class="num">${b.sessions}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      ` : `<p class="muted tools-empty">${tx("当前范围内没有内置工具调用记录。", "No built-in tool calls recorded in this range.")}</p>`;
    }
    el.innerHTML = `
      <div class="tools-section-head tools-rankings-head">
        <div class="tasks-switch" role="group" aria-label="${tx("排行维度", "Breakdown")}">
          <button type="button" data-rank-tab="mcp" aria-pressed="${rankTab === "mcp"}">${tx("MCP 服务", "MCP")}</button>
          <button type="button" data-rank-tab="skills" aria-pressed="${rankTab === "skills"}">${tx("Skill", "Skills")}</button>
          <button type="button" data-rank-tab="builtins" aria-pressed="${rankTab === "builtins"}">${tx("内置工具", "Built-in")}</button>
        </div>
      </div>
      ${body}
    `;
    el.hidden = false;
  }

  function verdictLabel(verdict) {
    switch (verdict) {
      case "improved": return tx("已改善", "Improved");
      case "mixed": return tx("待复查", "Needs review");
      case "unchanged": return tx("无明显变化", "Unchanged");
      default: return tx("样本积累中", "Collecting");
    }
  }

  function formatMechanism(mechanism) {
    if (!mechanism) return ["—", "—"];
    const fmt = (v) => {
      if (v == null) return "—";
      switch (mechanism.key) {
        case "p90Bytes": return formatBytes(v);
        case "medianCostUSD": return formatUsd(v);
        case "dupReadRate":
        case "cacheRebuildShare":
        case "longSessionShare":
        case "uncompactedShare":
        case "retryRate": return formatPct(v);
        default: return compactNumber(v, locale());
      }
    };
    return [fmt(mechanism.before), fmt(mechanism.after)];
  }

  function renderImpacts() {
    const el = byId("tools-impacts");
    const impacts = data?.impacts ?? [];
    if (!impacts.length) {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    el.innerHTML = `
      <div class="tools-section-head">
        <h2>${tx("优化效果追踪", "Optimization impact")}</h2>
      </div>
      <div class="tools-grid">
        ${impacts.map((imp) => {
          const [mBefore, mAfter] = formatMechanism(imp.mechanism);
          const key = imp.mechanism?.key;
          return `
            <article class="tools-card tools-impact">
              <div class="tools-card-head">
                <span class="tools-verdict tools-verdict-${escapeHtml(imp.verdict)}">${verdictLabel(imp.verdict)}</span>
                <h3>${escapeHtml(imp.targetName || imp.ruleId)}</h3>
              </div>
              <p class="muted tools-meta">${tx("标记时间", "Marked")} ${formatDate(imp.markedAt)} · ${imp.before.tasks} → ${imp.after.tasks} ${tx("会话", "sessions")}</p>
              <table class="tools-compare">
                <thead><tr>
                  <th>${tx("指标", "Metric")}</th>
                  <th class="num">${tx("优化前", "Before")}</th>
                  <th class="num">${tx("优化后", "After")}</th>
                </tr></thead>
                <tbody>
                  <tr><td>${escapeHtml(pick(imp.mechanism?.label))}</td><td class="num">${mBefore}</td><td class="num">${mAfter}</td></tr>
                  ${key === "medianRequests" ? "" : `<tr><td>${tx("中位请求数", "Median reqs")}</td><td class="num">${imp.before.medianRequests ?? "—"}</td><td class="num">${imp.after.medianRequests ?? "—"}</td></tr>`}
                  <tr><td>${tx("中位输入", "Median input")}</td><td class="num">${compactNumber(imp.before.medianInputTokens, locale())}</td><td class="num">${compactNumber(imp.after.medianInputTokens, locale())}</td></tr>
                  ${key === "medianCostUSD" ? "" : `<tr><td>${tx("中位费用", "Median cost")}</td><td class="num">${formatUsd(imp.before.medianCostUSD)}</td><td class="num">${formatUsd(imp.after.medianCostUSD)}</td></tr>`}
                  ${key === "retryRate" ? "" : `<tr><td>${tx("重试率", "Retry rate")}</td><td class="num">${formatPct(imp.before.retryRate)}</td><td class="num">${formatPct(imp.after.retryRate)}</td></tr>`}
                </tbody>
              </table>
              <div class="tools-card-actions">
                <button class="button quiet" type="button" data-impact-reset="${escapeHtml(imp.actionKey)}" data-impact-rule="${escapeHtml(imp.ruleId)}">${tx("取消标记", "Reset")}</button>
              </div>
            </article>
          `;
        }).join("")}
      </div>
    `;
    el.hidden = false;
  }

  function render() {
    if (!data) return;
    renderFilters();
    renderSummary();
    renderRecommendations();
    renderRankings();
    renderImpacts();
  }

  function openEvidence(item) {
    if (!item?.sessionKeys?.length) return;
    const { from, to, today, timezone, preset } = data.range;
    const { device, agent } = appliedFilters;
    const { devices = [] } = data.filters ?? {};
    sessionOrigin = { key: item.actionKey, scroll: window.scrollY };
    openSessions({
      scope: { today, timezone, devices },
      filters: { from, to, device, agent, sessionKeys: item.sessionKeys },
      preset,
    });
  }

  function bindEvents() {
    if (section.dataset.bound) return;
    section.dataset.bound = "1";
    section.addEventListener("click", (event) => {
      const agentBtn = event.target.closest("[data-tool-agent]");
      if (agentBtn) {
        agent = agentBtn.dataset.toolAgent;
        load();
        return;
      }
      const tabBtn = event.target.closest("[data-rank-tab]");
      if (tabBtn) {
        rankTab = tabBtn.dataset.rankTab;
        renderRankings();
        return;
      }
      const expandBtn = event.target.closest("[data-expand-server]");
      if (expandBtn) {
        const name = expandBtn.dataset.expandServer;
        if (expandedServers.has(name)) expandedServers.delete(name);
        else expandedServers.add(name);
        renderRankings();
        return;
      }
      if (event.target.closest("#tools-diagnose")) {
        diagnose = !diagnose;
        if (!diagnose) {
          expandedGroups.clear();
          renderFilters();
          renderRecommendations();
          return;
        }
        load();
        return;
      }
      if (event.target.closest("[data-tool-close='recs']")) {
        diagnose = false;
        expandedGroups.clear();
        renderFilters();
        renderRecommendations();
        return;
      }
      const catBtn = event.target.closest("[data-diag-group]");
      if (catBtn && !catBtn.disabled) {
        const gid = catBtn.dataset.diagGroup;
        if (expandedGroups.has(gid)) expandedGroups.delete(gid);
        else expandedGroups.add(gid);
        renderRecommendations();
        return;
      }
      const recBtn = event.target.closest("[data-rec-action], [data-rec-session]");
      if (recBtn && data) {
        const { recAction, recKey, recSession } = recBtn.dataset;
        const all = [
          ...(data.recommendations?.top ?? []),
          ...(data.recommendations?.additional ?? []),
          ...(data.recommendations?.dismissed ?? []),
        ];
        const item = all.find((r) => r.actionKey === (recSession ?? recKey));
        if (recSession) openEvidence(item);
        else if (item) updateAction(item, recAction);
        return;
      }
      const resetBtn = event.target.closest("[data-impact-reset]");
      if (resetBtn) {
        updateAction({ actionKey: resetBtn.dataset.impactReset, ruleId: resetBtn.dataset.impactRule }, "active");
        return;
      }
      if (event.target.closest("#tools-retry")) load();
    });
    section.addEventListener("change", (event) => {
      if (event.target.id === "tools-device") {
        device = event.target.value;
        agent = "";
        load();
      }
    });
  }

  return {
    open() {
      opened = true;
      mount();
      bindEvents();
      if (displayedDates !== deps.dateFilter.value) {
        data = null;
        dates.reset();
        for (const id of ["agents", "summary", "coverage", "recs", "rankings", "impacts"]) {
          byId("tools-" + id).hidden = true;
        }
      }
      return load();
    },
    translate() {
      if (data) render();
    },
    restoreSessionOrigin() {
      if (!sessionOrigin) return false;
      const { key, scroll } = sessionOrigin;
      sessionOrigin = undefined;
      const entry = section.querySelector(`[data-rec-session="${CSS.escape(key)}"]`);
      (entry ?? byId("tools-title")).focus({ preventScroll: true });
      window.scrollTo(0, scroll);
      return true;
    },
    close() {
      opened = false;
      pending?.abort();
      dates.close();
    },
  };
}
