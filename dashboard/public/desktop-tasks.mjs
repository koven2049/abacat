import { TASK_CATEGORIES, categoryName, compactNumber, exactNumber, ringMarkup, taskText } from "./tasks-public.mjs";
import { createReportDates, reportHeading } from "./desktop-dates.mjs";

const palette = ["#0b7057", "#4487c3", "#8971bf", "#db9439", "#ce6550", "#47a5a4", "#869397"];

const markup = `
  ${reportHeading("tasks",
    '<h1 id="tasks-title" tabindex="-1" data-en="What have I done with AI?">我用 AI 做了什么？</h1>',
    '<button id="tasks-mask" class="button quiet" type="button" hidden data-en="Hide titles">隐藏标题</button>')}
  <div id="tasks-agents" class="tasks-agents" role="group" aria-label="按 Agent 筛选" data-en-aria-label="Filter by agent"></div>
  <p id="tasks-token-note" class="muted tasks-note" hidden data-en="Qoder doesn't provide token counts; totals include known data only.">Qoder 未提供 Token 数，用量合计仅含已知数据。</p>
  <section id="tasks-summary" class="tasks-kpi" aria-label="当前范围合计" data-en-aria-label="Current range totals"></section>
  <div id="tasks-modes" class="tasks-modes" role="group" aria-label="查看方式" data-en-aria-label="View" hidden>
    <button class="button" type="button" data-task-mode="chart" aria-pressed="true" data-en="Task distribution">任务分布</button>
    <button class="button" type="button" data-task-mode="panel" aria-pressed="false" data-en="Project board">项目看板</button>
    <button class="button" type="button" data-task-mode="explore" aria-pressed="false" data-en="Projects & sessions">项目与会话</button>
  </div>
  <p id="tasks-loading" class="muted" role="status" hidden data-en="Loading…">正在加载…</p>
  <div id="tasks-error" class="callout" hidden>
    <p role="alert" data-en="Couldn't load task analysis.">无法加载任务分析。</p>
    <button id="tasks-retry" class="button" type="button" data-en="Retry">重试</button>
  </div>
  <section id="tasks-chart" class="tasks-section" hidden></section>
  <section id="tasks-panel" class="tasks-section" hidden></section>
  <section id="tasks-explore" class="tasks-section" hidden></section>
`;

function formatTime(ms, locale) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function untitled(locale, id) {
  return `${taskText(locale, "未命名会话", "Untitled session")} · ${String(id ?? "").slice(0, 6)}`;
}

export function createDesktopTasks(deps) {
  const { api, byId, language, mountMarkup, notify, t } = deps;
  const section = byId("tasks");
  const dates = createReportDates("tasks", deps, load);
  let device = "";
  let agent = "";
  let mode = "chart";
  let metric = "tokens";
  let sort = "sessions";
  let projectId = "";
  let categoryFilter = -1;
  let mask = false;
  let data = null;
  let pending;
  let version = 0;
  let opened = false;

  const locale = () => language() ?? "zh-CN";
  const isGuest = () => section.ownerDocument.documentElement.dataset.initialSession === "guest";

  function mount() {
    if (byId("tasks-title")) return;
    mountMarkup("tasks", markup);
    dates.mount();
  }

  function query() {
    const params = dates.params();
    if (device) params.set("device", device);
    if (agent) params.set("agent", agent);
    return params.toString();
  }

  async function load() {
    if (!opened) return;
    mount();
    pending?.abort();
    const controller = pending = new AbortController();
    const current = ++version;
    const loading = byId("tasks-loading");
    const error = byId("tasks-error");
    loading.hidden = false;
    error.hidden = true;
    try {
      const payload = await api(`${isGuest() ? "/tasks/summary" : "/tasks"}?${query()}`, { signal: controller.signal });
      if (!opened || controller.signal.aborted || current !== version) return;
      data = payload;
      if (agent && !(data.agents ?? []).some((item) => item.id === agent)) agent = "";
      if (device && !(data.devices ?? []).some((item) => item.id === device)) device = "";
      if (isGuest()) mode = "chart";
      if (!data.tokenKnown) metric = "sessions";
      render();
    } catch (err) {
      if (!opened || controller.signal.aborted || current !== version) return;
      if (err?.status !== 401) error.hidden = false;
      loading.hidden = true;
    } finally {
      if (pending === controller) {
        pending = undefined;
        loading.hidden = true;
      }
    }
  }

  function projectLabel(project) {
    if (project?.id === "__missing__") return t("记录缺失", "Missing log");
    if (project?.id === "__unassigned__") return t("未归属", "Unassigned");
    return project?.name ?? "";
  }

  function projectDetail(project) {
    if (project?.id === "__missing__") return t("仅账本用量", "Ledger usage only");
    if (project?.id === "__unassigned__") return t("工作目录不明确", "Unknown working directory");
    return project?.detail ?? "";
  }

  function renderFilters() {
    dates.render(data);
    const select = byId("tasks-device");
    const deviceLabel = select.closest(".device-filter");
    const agents = byId("tasks-agents");
    if (isGuest()) {
      if (deviceLabel) deviceLabel.hidden = true;
      agents.hidden = true;
      select.replaceChildren();
      agents.replaceChildren();
      return;
    }
    if (deviceLabel) deviceLabel.hidden = false;
    agents.hidden = false;
    const devices = data.devices ?? [];
    const all = document.createElement("option");
    all.value = "";
    all.textContent = t("全部设备", "All devices");
    select.replaceChildren(all, ...devices.map((item) => {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = item.name;
      return option;
    }));
    select.value = device;
    agents.replaceChildren();
    const makeButton = (id, label, count) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tasks-agent";
      button.dataset.taskAgent = id;
      button.setAttribute("aria-pressed", String(agent === id));
      const name = document.createElement("span");
      name.textContent = label;
      const small = document.createElement("small");
      small.textContent = t(`${count} 个项目`, `${count} projects`);
      button.append(name, small);
      return button;
    };
    const allProjects = data.projects
      ? new Set(data.projects.filter((project) => project.id !== "__unassigned__" && project.id !== "__missing__").map((project) => project.id)).size
      : data.projectCount ?? 0;
    agents.append(makeButton("", t("全部 Agent", "All agents"), allProjects));
    for (const item of data.agents ?? []) agents.append(makeButton(item.id, item.name, item.projects));
  }

  function renderSummary() {
    const container = byId("tasks-summary");
    container.replaceChildren();
    const summary = isGuest() ? {
      projectCount: data.projectCount, sessionCount: data.sessionCount,
    } : data.summary ?? {};
    const items = isGuest() ? [
      [t("已识别项目", "Projects"), exactNumber(summary.projectCount)],
      [t("主会话", "Main sessions"), exactNumber(summary.sessionCount)],
    ] : [
      [t("已识别项目", "Projects"), exactNumber(summary.projectCount)],
      [t("主会话", "Main sessions"), exactNumber(summary.sessionCount)],
      [t("已知轮次", "Known rounds"), summary.roundsPartial ? `${exactNumber(summary.rounds)}*` : exactNumber(summary.rounds)],
      [t("已知 Token", "Known tokens"), data.tokenKnown ? compactNumber(summary.tokens) : t("未提供", "Not provided")],
    ];
    for (const [label, value] of items) {
      const cell = document.createElement("div");
      const span = document.createElement("span");
      span.textContent = label;
      const strong = document.createElement("b");
      strong.textContent = value;
      cell.append(span, strong);
      container.append(cell);
    }
    const note = byId("tasks-token-note");
    const hasTokenless = (data.agents ?? []).some((item) => item.tokensKnown === false);
    note.hidden = !(hasTokenless && (agent === "" || agent === "qoder"));
    const modes = byId("tasks-modes");
    modes.hidden = isGuest();
    for (const button of modes.querySelectorAll("[data-task-mode]")) {
      button.setAttribute("aria-pressed", String(button.dataset.taskMode === mode));
    }
    const maskButton = byId("tasks-mask");
    maskButton.hidden = isGuest();
    maskButton.textContent = mask ? t("显示标题", "Show titles") : t("隐藏标题", "Hide titles");
    maskButton.setAttribute("aria-pressed", String(mask));
  }

  function categoryRows() {
    return (data.categories ?? []).map((row) => {
      const category = TASK_CATEGORIES[row.id] ?? TASK_CATEGORIES[6];
      return { ...row, label: taskText(locale(), category.zh, category.en), color: category.color };
    }).filter((row) => row.sessions || row.tokens);
  }

  function renderChart() {
    const container = byId("tasks-chart");
    const tokenKnown = data.tokenKnown !== false;
    const activeMetric = tokenKnown ? metric : "sessions";
    const rows = categoryRows().sort((a, b) => (b[activeMetric] ?? 0) - (a[activeMetric] ?? 0) || b.tokens - a.tokens);
    const total = rows.reduce((sum, row) => sum + (row[activeMetric] ?? 0), 0);
    container.innerHTML = `
      <div class="tasks-chart-head">
        <h2>${t("任务分布", "Task distribution")}</h2>
        <div class="tasks-switch" role="group" aria-label="${t("指标", "Metric")}">
          <button type="button" data-task-metric="tokens" aria-pressed="${activeMetric === "tokens"}" ${tokenKnown ? "" : "disabled"}>${t("Token 用量", "Tokens")}</button>
          <button type="button" data-task-metric="sessions" aria-pressed="${activeMetric === "sessions"}">${t("会话数", "Sessions")}</button>
        </div>
      </div>
      <div class="tasks-chart-grid">
        <div class="tasks-ring">
          ${ringMarkup(rows, total, activeMetric, { size: 200, radius: 82, width: 27 })}
          <div class="tasks-ring-center" id="tasks-ring-center" aria-live="polite"></div>
        </div>
        <div class="tasks-chart-list">
          <div class="tasks-row tasks-row-head"><span>${t("任务类别", "Category")}</span><span></span><span>${t("会话数", "Sessions")}</span><span>${t("Token 用量", "Tokens")}</span></div>
          <div id="tasks-rows"></div>
          <div class="tasks-row tasks-row-foot" id="tasks-row-total"></div>
        </div>
      </div>`;
    const center = container.querySelector("#tasks-ring-center");
    const list = container.querySelector("#tasks-rows");
    const totalRow = container.querySelector("#tasks-row-total");
    const circles = [...container.querySelectorAll(".tasks-ring circle")];
    const buttons = [];
    const paint = (index) => {
      const row = rows[index];
      if (!row) {
        center.innerHTML = `<strong>${activeMetric === "tokens" ? compactNumber(total) : exactNumber(total)}</strong>
          <span>${activeMetric === "tokens" ? t("Token 用量", "Tokens") : t("会话数", "Sessions")}</span>
          <small>${t("合计", "Total")}</small>`;
      } else {
        const share = total > 0 ? (100 * (row[activeMetric] ?? 0)) / total : 0;
        center.innerHTML = `<strong>${share.toFixed(1)}%</strong>
          <span>${row.label}</span>
          <small>${activeMetric === "tokens" ? `${compactNumber(row.tokens)} Token` : t(`${row.sessions} 个会话`, `${row.sessions} sessions`)}</small>`;
      }
      buttons.forEach((button, i) => button.classList.toggle("on", i === index));
      circles.forEach((circle, i) => { circle.style.opacity = index < 0 || i === index ? "1" : ".28"; });
    };
    for (const [index, row] of rows.entries()) {
      const value = row[activeMetric] ?? 0;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tasks-row";
      button.style.setProperty("--color", row.color);
      button.style.setProperty("--v", `${rows[0] && rows[0][activeMetric] > 0 ? (100 * value) / rows[0][activeMetric] : 0}%`);
      button.dataset.chartIndex = String(index);
      const label = document.createElement("span");
      label.className = "tasks-category-label";
      const dot = document.createElement("i");
      label.append(dot, document.createTextNode(row.label));
      const bar = document.createElement("em");
      const sessions = document.createElement("span");
      sessions.textContent = exactNumber(row.sessions);
      const tokens = document.createElement("b");
      tokens.textContent = tokenKnown ? compactNumber(row.tokens) : "—";
      button.append(label, bar, sessions, tokens);
      button.addEventListener("pointerenter", () => paint(index));
      button.addEventListener("focus", () => paint(index));
      button.addEventListener("pointerleave", () => paint(-1));
      button.addEventListener("blur", () => paint(-1));
      buttons.push(button);
      list.append(button);
    }
    const totalSessions = rows.reduce((sum, row) => sum + row.sessions, 0);
    const totalTokens = rows.reduce((sum, row) => sum + row.tokens, 0);
    totalRow.innerHTML = `<span>${t("合计", "Total")}</span><span></span><b>${exactNumber(totalSessions)}</b><b>${tokenKnown ? compactNumber(totalTokens) : "—"}</b>`;
    paint(-1);
  }

  function projectColor(index) {
    return palette[index % palette.length];
  }

  function pieMarkup(parts, metricKey, total) {
    if (!(total > 0)) return `<div class="tasks-pie-empty">${t("暂无数据", "No data")}</div>`;
    let angle = -Math.PI / 2;
    const point = (a) => `${100 + 98 * Math.cos(a)} ${100 + 98 * Math.sin(a)}`;
    const paths = parts.map((part) => {
      const value = part[metricKey] ?? 0;
      if (value <= 0) return "";
      const start = angle;
      const sweep = (2 * Math.PI * value) / total;
      angle += sweep;
      const d = sweep >= 2 * Math.PI ? "M100 2 A98 98 0 1 1 100 198 A98 98 0 1 1 100 2Z"
        : `M100 100 L${point(start)} A98 98 0 ${sweep > Math.PI ? 1 : 0} 1 ${point(angle)} Z`;
      return `<path data-pie-project="${part.id}" data-value="${value}" d="${d}" fill="${part.color}"></path>`;
    }).join("");
    return `<svg viewBox="0 0 200 200" aria-hidden="true" focusable="false">${paths}</svg>`;
  }

  function panelParts(metricKey) {
    const real = data.projects.filter((project) => project.id !== "__unassigned__" && project.id !== "__missing__" && (project[metricKey] ?? 0) > 0)
      .sort((a, b) => b[metricKey] - a[metricKey] || a.id.localeCompare(b.id));
    const limit = real.length > palette.length ? palette.length - 1 : palette.length;
    const parts = real.slice(0, limit).map((project, index) => ({ ...project, color: projectColor(index) }));
    const tail = real.slice(limit);
    if (tail.length) parts.push({ id: "__tail__", name: t("其余项目", "Other projects"), color: "#baccc5",
      [metricKey]: tail.reduce((sum, project) => sum + project[metricKey], 0) });
    const missing = data.projects.find((project) => project.id === "__missing__");
    const unassigned = data.projects.find((project) => project.id === "__unassigned__");
    if (unassigned && unassigned[metricKey] > 0) parts.push({ ...unassigned, name: projectLabel(unassigned), color: "#919d99" });
    if (missing && missing[metricKey] > 0) parts.push({ ...missing, name: projectLabel(missing), color: "#96a4a1" });
    return parts;
  }

  function renderPanel() {
    const container = byId("tasks-panel");
    const tokenKnown = data.tokenKnown !== false;
    const totals = {
      sessions: data.projects.reduce((sum, project) => sum + project.sessions, 0),
      tokens: data.projects.reduce((sum, project) => sum + project.tokens, 0),
      rounds: data.projects.reduce((sum, project) => sum + project.rounds, 0),
    };
    const share = (project, key) => {
      if (key === "tokens" && !tokenKnown) return "—";
      const total = totals[key];
      return total > 0 ? `${((100 * (project[key] ?? 0)) / total).toFixed(1)}%` : "0.0%";
    };
    const sorted = [...data.projects].sort((a, b) => (b[sort] ?? 0) - (a[sort] ?? 0) || a.id.localeCompare(b.id));
    const sortButton = (key, label) => `<th scope="col" aria-sort="${sort === key ? "descending" : "none"}">
      <button type="button" class="tasks-sort" data-task-sort="${key}">${label}${sort === key ? " ↓" : ""}</button></th>`;
    const pie = (metricKey) => {
      const parts = panelParts(metricKey);
      return `<div class="tasks-pie">
        <svg class="tasks-pie-frame" viewBox="0 0 200 200">${pieMarkup(parts, metricKey, totals[metricKey])}</svg>
        <div><h3>${metricKey === "sessions" ? t("会话数占比", "Session share") : t("Token 用量占比", "Token share")}</h3>
          <div class="tasks-pie-readout" data-pie-readout="${metricKey}"></div></div>
      </div>`;
    };
    container.innerHTML = `<div class="tasks-pies">${pie("sessions")}${pie("tokens")}</div>
      <div class="tasks-table-wrap"><table class="tasks-table" aria-label="${t("项目用量排名", "Project usage ranking")}">
        <thead><tr><th scope="col">${t("项目", "Project")}</th>${sortButton("sessions", t("会话数", "Sessions"))}<th scope="col">${t("会话占比", "Session share")}</th>${sortButton("rounds", t("轮次", "Rounds"))}${sortButton("tokens", t("Token 用量", "Tokens"))}<th scope="col">${t("用量占比", "Token share")}</th></tr></thead>
        <tbody>${sorted.map((project) => `<tr data-task-row="${project.id}">
          <td><button type="button" class="tasks-project-button" data-task-project="${project.id}" style="--pc:${project.id === "__missing__" ? "#96a4a1" : project.id === "__unassigned__" ? "#919d99" : projectColor(data.projects.indexOf(project))}">${escapeHtml(projectLabel(project))}</button></td>
          <td>${exactNumber(project.sessions)}</td><td>${share(project, "sessions")}</td>
          <td>${exactNumber(project.rounds)}${project.roundsPartial ? "*" : ""}</td>
          <td title="${tokenKnown ? exactNumber(project.tokens) : ""}">${tokenKnown ? compactNumber(project.tokens) : "—"}</td>
          <td>${share(project, "tokens")}</td></tr>`).join("")}</tbody>
        <tfoot><tr><td>${t("合计", "Total")}</td><td>${exactNumber(totals.sessions)}</td><td>${totals.sessions > 0 ? "100.0%" : "0.0%"}</td>
          <td>${exactNumber(totals.rounds)}</td><td>${tokenKnown ? compactNumber(totals.tokens) : "—"}</td><td>${tokenKnown ? (totals.tokens > 0 ? "100.0%" : "0.0%") : "—"}</td></tr></tfoot>
      </table></div>`;
    const partsBy = { sessions: panelParts("sessions"), tokens: panelParts("tokens") };
    const readout = (metricKey, part) => {
      const target = container.querySelector(`[data-pie-readout="${metricKey}"]`);
      if (!target) return;
      if (!part) {
        target.innerHTML = `<span>${t("合计", "Total")}</span><strong>${metricKey === "tokens" ? (tokenKnown ? compactNumber(totals.tokens) : "—") : exactNumber(totals.sessions)}</strong>`;
        return;
      }
      const total = totals[metricKey];
      const value = part[metricKey] ?? 0;
      target.innerHTML = `<span>${escapeHtml(part.name)}</span><strong>${total > 0 ? ((100 * value) / total).toFixed(1) + "%" : "0.0%"}</strong>
        <small>${metricKey === "tokens" ? (tokenKnown ? `${compactNumber(value)} Token` : "—") : t(`${value} 个会话`, `${value} sessions`)}</small>`;
    };
    readout("sessions", null);
    readout("tokens", null);
    for (const path of container.querySelectorAll("[data-pie-project]")) {
      const metricKey = path.closest(".tasks-pie").querySelector("[data-pie-readout]").dataset.pieReadout;
      const id = path.dataset.pieProject;
      const part = (partsBy[metricKey] ?? []).find((item) => item.id === id);
      const show = () => readout(metricKey, part);
      path.addEventListener("pointerenter", show);
      path.addEventListener("pointerleave", () => readout(metricKey, null));
      path.addEventListener("click", () => {
        if (id === "__tail__" || id === "__missing__" || id === "__unassigned__") return;
        projectId = id;
        mode = "explore";
        categoryFilter = -1;
        render();
      });
    }
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  }

  function renderExplore() {
    const container = byId("tasks-explore");
    const tokenKnown = data.tokenKnown !== false;
    const projects = data.projects;
    if (projectId && !projects.some((project) => project.id === projectId)) projectId = "";
    const list = document.createElement("div");
    list.className = "tasks-project-list";
    const allButton = document.createElement("button");
    allButton.type = "button";
    allButton.className = "tasks-project-item";
    allButton.dataset.taskProject = "";
    allButton.setAttribute("aria-pressed", String(projectId === ""));
    allButton.innerHTML = `<span class="tasks-project-name">${t("全部项目", "All projects")}</span><small>${t(`${data.summary?.sessionCount ?? data.sessionCount ?? 0} 个会话`, `${data.summary?.sessionCount ?? data.sessionCount ?? 0} sessions`)}</small>`;
    list.append(allButton);
    for (const project of projects) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tasks-project-item";
      button.dataset.taskProject = project.id;
      button.setAttribute("aria-pressed", String(projectId === project.id));
      const name = document.createElement("span");
      name.className = "tasks-project-name";
      name.textContent = projectLabel(project);
      const small = document.createElement("small");
      small.textContent = `${projectDetail(project) || (project.kind === "git" ? "Git" : project.kind === "dir" ? t("目录", "Directory") : "")} · ${t(`${project.sessions} 个会话`, `${project.sessions} sessions`)}`;
      button.append(name, small);
      list.append(button);
    }
    const detail = document.createElement("div");
    detail.className = "tasks-detail";
    const selectedProject = projectId ? projects.find((project) => project.id === projectId) : null;
    const rows = data.sessions.filter((row) => (!projectId || row.projectId === projectId) &&
      (categoryFilter < 0 || row.category === categoryFilter));
    const title = selectedProject ? projectLabel(selectedProject) : t("全部项目", "All projects");
    const categoryOptions = `<option value="-1"${categoryFilter < 0 ? " selected" : ""}>${t("全部类别", "All categories")}</option>` +
      TASK_CATEGORIES.filter((category) => category.id !== 7).map((category) =>
        `<option value="${category.id}"${categoryFilter === category.id ? " selected" : ""}>${taskText(locale(), category.zh, category.en)}</option>`).join("");
    const settings = !isGuest() && selectedProject && selectedProject.id !== "__missing__" && selectedProject.id !== "__unassigned__"
      ? `<details class="tasks-project-settings"><summary>${t("项目设置", "Project settings")}</summary>
          <form id="tasks-project-form">
            <label><span>${t("显示名称", "Display name")}</span><input id="tasks-project-name" maxlength="80" value="${escapeHtml(projectLabel(selectedProject))}"></label>
            <label><span>${t("合并到", "Merge into")}</span><select id="tasks-project-merge"><option value="">${t("不合并", "Don't merge")}</option>${projects
              .filter((project) => project.id !== selectedProject.id && project.id !== "__missing__" && project.id !== "__unassigned__")
              .map((project) => `<option value="${project.id}">${escapeHtml(projectLabel(project))}</option>`).join("")}</select></label>
            <button class="button" type="submit">${t("保存", "Save")}</button>
          </form></details>`
      : "";
    detail.innerHTML = `<div class="tasks-detail-head">
        <div><h2>${escapeHtml(title)}</h2>
          <p class="muted">${selectedProject ? `${escapeHtml(projectDetail(selectedProject))} · ` : ""}${t(`${rows.length} 个主会话`, `${rows.length} main sessions`)}</p></div>
        <label class="session-filter tasks-category-filter"><span class="visually-hidden">${t("筛选任务类别", "Filter by category")}</span>
          <select id="tasks-category-filter">${categoryOptions}</select></label>
      </div>${settings}
      <div class="tasks-session-head"><span>${t("会话标题", "Session title")}</span><span>${t("任务类别", "Category")}</span><span>${t("轮次", "Rounds")}</span><span>${t("Token 用量", "Tokens")}</span></div>
      <div id="tasks-sessions"></div>`;
    const sessionsHost = detail.querySelector("#tasks-sessions");
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "muted tasks-empty";
      empty.textContent = t("没有符合条件的会话", "No matching sessions");
      sessionsHost.append(empty);
    }
    rows.forEach((row, index) => {
      const item = document.createElement("div");
      item.className = "tasks-session";
      const main = document.createElement("div");
      main.className = "tasks-session-title";
      const titleText = document.createElement("b");
      titleText.textContent = mask ? `${t("会话", "Session")} ${index + 1}` : (row.title || untitled(locale(), row.id));
      const meta = document.createElement("small");
      const sub = row.rawCount > 1 ? ` · ${t(`含 ${row.rawCount - 1} 个子会话`, `${row.rawCount - 1} sub-sessions`)}` : "";
      const rowProject = row.projectId === "__unassigned__" ? t("未归属", "Unassigned")
        : row.projectId === "__missing__" ? t("记录缺失", "Missing log") : row.projectName;
      meta.textContent = `${projectId ? "" : rowProject + " · "}${row.deviceName} · ${row.agentName} · ${formatTime(row.lastActive, locale())}${sub}`;
      main.append(titleText, meta);
      const categoryCell = document.createElement("div");
      categoryCell.className = "tasks-session-category";
      const select = document.createElement("select");
      select.dataset.sessionCategory = row.id;
      select.setAttribute("aria-label", t("任务类别", "Task category"));
      for (const category of TASK_CATEGORIES.filter((entry) => entry.id !== 7)) {
        const option = document.createElement("option");
        option.value = String(category.id);
        option.textContent = taskText(locale(), category.zh, category.en);
        if (category.id === row.category) option.selected = true;
        select.append(option);
      }
      categoryCell.append(select);
      const rounds = document.createElement("span");
      rounds.textContent = row.rounds == null ? "—" : exactNumber(row.rounds);
      const tokens = document.createElement("span");
      const tokenless = row.agentId === "qoder";
      tokens.textContent = tokenKnown && !tokenless ? compactNumber(row.tokens) : "—";
      tokens.title = tokenKnown && !tokenless ? exactNumber(row.tokens) : "";
      item.append(main, categoryCell, rounds, tokens);
      sessionsHost.append(item);
    });
    container.replaceChildren(list, detail);
  }

  function render() {
    if (!data || !opened) return;
    renderFilters();
    renderSummary();
    const views = ["chart", "panel", "explore"];
    for (const view of views) byId(`tasks-${view}`).hidden = view !== mode;
    if (mode === "chart") renderChart();
    else if (mode === "panel") renderPanel();
    else renderExplore();
    section.dataset.ready = "tasks";
  }

  section.addEventListener("click", (event) => {
    const target = event.target.closest("button");
    if (!target || !section.contains(target)) return;
    if (target.id === "tasks-retry") return load();
    if (target.id === "tasks-mask") { mask = !mask; render(); return; }
    if (target.dataset.taskAgent !== undefined) {
      agent = target.dataset.taskAgent;
      return load();
    }
    if (target.dataset.taskMode) { mode = target.dataset.taskMode; return render(); }
    if (target.dataset.taskMetric) { metric = target.dataset.taskMetric; return renderChart(); }
    if (target.dataset.taskSort) { sort = target.dataset.taskSort; return renderPanel(); }
    if (target.dataset.taskProject !== undefined) {
      projectId = target.dataset.taskProject;
      categoryFilter = -1;
      mode = "explore";
      return render();
    }
  });
  section.addEventListener("change", async (event) => {
    const target = event.target;
    if (target.id === "tasks-device") { device = target.value; return load(); }
    if (target.id === "tasks-category-filter") { categoryFilter = Number(target.value); return renderExplore(); }
    if (target.dataset.sessionCategory) {
      const id = target.dataset.sessionCategory;
      try {
        await api("/tasks/session", { method: "PATCH", body: { id, category: Number(target.value) } });
        if (!opened) return;
        return load();
      } catch {
        if (!opened) return;
        notify(t("无法保存任务类别，请重试。", "Couldn't save the category. Try again."), true);
        return render();
      }
    }
  });
  section.addEventListener("submit", async (event) => {
    if (event.target.id !== "tasks-project-form") return;
    event.preventDefault();
    const name = byId("tasks-project-name").value.trim();
    const mergeInto = byId("tasks-project-merge").value || null;
    try {
      await api("/tasks/project", { method: "PATCH", body: { id: projectId, name: name || null, mergeInto } });
      if (!opened) return;
      if (mergeInto) projectId = mergeInto;
      return load();
    } catch {
      if (!opened) return;
      notify(t("无法保存项目设置，请重试。", "Couldn't save project settings. Try again."), true);
    }
  });

  return {
    open: () => { opened = true; return load(); },
    translate: () => { if (data) render(); },
    close: () => {
      opened = false;
      pending?.abort();
      version++;
      data = null;
      projectId = "";
      categoryFilter = -1;
      // Clear private task content immediately when leaving or signing out.
      section.replaceChildren();
      delete section.dataset.ready;
    },
  };
}
