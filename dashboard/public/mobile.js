const mobileReportPath = "/usage?format=mobile&hourly=1&cache=counts";

function mobileState() {
  return {
    device: "", page: "overview", section: "tokens", group: "model",
    selected: null, tailExpanded: false, sessionFilter: null, sessionPeriod: null,
    tools: document.documentElement.dataset.initialSession === "active"
      ? { preset: "30d", device: "", agent: "", tab: "mcpServers" } : null,
    rank: preference("rank", ["agent", "model"], "agent"),
    period: preference("trend", ["today", "24h", "7d", "30d"], "today"),
    metric: "totalTokens", displayMetric: "totalTokens", ambient: false,
    report: null, outdated: false, error: "", offline: !navigator.onLine, wakeFailed: false,
  };
}

function createMobileDashboard({ main, path, state, api, t, language, notify, issue, preview = false }) {
  main.classList.add("mobile-ui");
  if (!preview) main.classList.add("mobile-native");
  const screen = node("div", "mobile-screen");
  const sheet = node("dialog", "mobile-sheet");
  const scrim = preview ? node("div", "mobile-sheet-scrim") : null;
  if (scrim) scrim.setAttribute("aria-hidden", "true");
  main.prepend(screen, ...(scrim ? [scrim] : []), sheet);
  const events = new AbortController();
  const { signal } = events;
  const view = createMobileView({ screen, sheet, state, t, api, language, preview,
    clearSessionFilter: () => {
      state.sessionFilter = null;
      render();
    },
    openSessions,
  });
  let timer, clockTimer, pending, closed = false, retrySeconds = 0;

  function render(resetScroll = false) {
    if (closed) return;
    state.outdated = !!state.report && view.dayChanged();
    view.render(resetScroll);
    if (!preview) byId("theme-color").content = getComputedStyle(screen).getPropertyValue("--surface").trim();
  }

  function closeSheet() {
    if (preview) screen.inert = false;
    sheet.close();
  }

  function destroy() {
    if (closed) return;
    closed = true;
    events.abort();
    clearTimeout(timer);
    clearInterval(clockTimer);
    if (!preview) wake(false);
    view.destroy();
    closeSheet();
    screen.remove();
    scrim?.remove();
    sheet.remove();
  }

  function leave(expired) {
    state.report = null;
    destroy();
    if (expired) {
      try { sessionStorage.setItem("aiusage.expired", "1"); } catch {}
    }
    location.reload();
  }

  async function refresh(manual = false) {
    if (pending || closed || (state.report && (document.hidden || !navigator.onLine))) return;
    clearTimeout(timer);
    pending = true;
    screen.setAttribute("aria-busy", "true");
    try {
      const report = await api(path, { signal });
      if (closed) return;
      if (!report?.today || !report.timezone || !Array.isArray(report.sources) ||
          report.sources.some(source => !Array.isArray(source?.daily) ||
            source.daily.some(day => !Array.isArray(day?.tools)))) {
        throw new Error("Incomplete mobile usage report");
      }
      const outdated = view.dayChanged(report);
      if (!outdated || !state.report) state.report = report;
      if (outdated) throw new Error("Outdated mobile usage report");
      state.offline = !navigator.onLine;
      state.error = "";
      if (manual) notify(t("用量已刷新", "Usage updated"));
    } catch (error) {
      if (closed) return;
      state.offline = !navigator.onLine;
      state.error = state.offline ? "" : issue(error, t("无法刷新用量，请重试。", "Couldn’t update usage. Try again."));
    } finally {
      pending = false;
      screen.removeAttribute("aria-busy");
      render();
      // A previous-day response also needs a retry, even when periodic refresh is disabled.
      retrySeconds = state.outdated ? Math.min(300, retrySeconds * 2 || 30) : 0;
      const seconds = retrySeconds || state.report?.autoRefreshSeconds;
      if (!closed && seconds > 0 && !document.hidden && navigator.onLine) timer = setTimeout(refresh, seconds * 1000);
    }
  }

  // A permission prompt may resolve after leaving the display or after the next request.
  let sentinel, generation = 0;
  async function wake(active) {
    const version = ++generation;
    if (!active || document.hidden) {
      const previous = sentinel;
      sentinel = undefined;
      await previous?.release().catch(() => {});
      return;
    }
    if (sentinel && !sentinel.released) return;
    try {
      const locked = await navigator.wakeLock.request("screen");
      if (version !== generation) {
        await locked.release();
        return;
      }
      sentinel = locked;
      locked.addEventListener("release", () => {
        if (sentinel !== locked) return;
        sentinel = undefined;
        state.wakeFailed = true;
        render();
      }, { once: true });
      state.wakeFailed = false;
    } catch {
      if (version !== generation) return;
      state.wakeFailed = true;
    }
    render();
  }

  function ambient(enabled) {
    state.ambient = enabled;
    state.wakeFailed = false;
    if (enabled) state.displayMetric = state.metric;
    if (!preview) wake(enabled);
    render(true);
  }

  function openSessions(filters) {
    state.page = "sessions";
    state.sessionPeriod = state.period;
    state.sessionFilter = filters;
    state.selected = null;
    return render(true);
  }

  function action(key, value, control) {
    switch (key) {
      case "devices": case "periods": case "ranking": case "agent": case "menu": case "widget":
        return view.openSheet(key, value);
      case "close-sheet": return closeSheet();
      case "refresh": return refresh(true);
      case "tool-refresh":
        return view.refreshTools()?.then(updated => {
          if (updated && !closed) notify(t("工具与技能已刷新", "Tools and skills updated"));
        });
      case "reopen": return preview ? refresh(true) : location.reload();
      case "ambient": return ambient(true);
      case "exit": return ambient(false);
      case "retry-wake": return wake(true);
      case "overview": case "details": case "session-list": case "tools": {
        const page = key === "session-list" ? "sessions" : key;
        if (state.page === page || (page === "tools" && !state.tools)) return;
        closeSheet();
        if (page === "sessions") state.sessionFilter = null;
        state.page = page;
        return render(true);
      }
      case "ranks": case "model":
        closeSheet();
        state.page = "details";
        state.section = "tokens";
        state.group = key === "ranks" ? state.rank : "model";
        state.selected = key === "model" ? value : null;
        state.tailExpanded = false;
        return render(true);
      case "device":
        closeSheet();
        state.device = value;
        state.selected = null;
        state.tailExpanded = false;
        if (state.sessionFilter?.device) state.sessionFilter = null;
        break;
      case "period":
        closeSheet();
        if (state.page === "sessions" && !state.ambient) {
          state.sessionPeriod = value;
          return render(true);
        }
        state.period = value;
        if (!preview) savePreference("trend", value);
        state.selected = null;
        state.tailExpanded = false;
        return render(true);
      case "tool-period":
        if (state.page !== "tools" || state.tools.preset === value) return;
        state.tools.preset = value;
        return render(true);
      case "detail-section":
        if (state.page === "details" && state.section === value) return;
        state.page = "details";
        state.section = value;
        state.sessionFilter = null;
        return render(true);
      case "group":
        if (state.group === value) return;
        state.group = value;
        state.selected = null;
        state.tailExpanded = false;
        return render(true);
      case "sessions":
        return openSessions(value ? { [state.group]: value } : null);
      case "tail":
        state.tailExpanded = control.getAttribute("aria-expanded") !== "true";
        if (!state.tailExpanded) state.selected = null;
        break;
      case "select": state.selected = state.selected === value ? null : value; break;
      case "metric": case "displayMetric": state[key] = value; break;
      case "rank":
        closeSheet();
        state.rank = value;
        if (!preview) savePreference("rank", value);
        break;
      default: return;
    }
    render();
  }

  main.addEventListener("click", event => {
    const control = event.target.closest("[data-action]");
    if (control) action(control.dataset.action, control.dataset.value, control);
    else if (event.target === scrim) closeSheet();
    else if (!preview && event.target === sheet) {
      const rect = sheet.getBoundingClientRect();
      if (event.clientY < rect.top || event.clientY > rect.bottom ||
          event.clientX < rect.left || event.clientX > rect.right) closeSheet();
    }
  }, { signal });
  document.addEventListener("keydown", event => {
    if (preview && !main.contains(event.target)) return;
    if (event.key === "Escape") {
      if (preview && sheet.open) {
        event.preventDefault();
        return closeSheet();
      }
      if (!sheet.open && state.ambient) return ambient(false);
    }
    if (["Enter", " "].includes(event.key) && event.target.matches?.("circle[data-action]")) {
      event.preventDefault();
      action(event.target.dataset.action, event.target.dataset.value, event.target);
    }
  }, { signal });
  if (!preview) byId("logout").addEventListener("click", async event => {
    const control = event.currentTarget;
    control.disabled = true;
    try {
      await api("/logout", { method: "POST" });
      leave(false);
    } catch (error) {
      closeSheet();
      if (!closed) notify(issue(error, t("退出失败，请重试。", "Couldn’t sign out. Try again.")), true);
    } finally { control.disabled = false; }
  }, { signal });
  window.addEventListener("offline", () => {
    clearTimeout(timer);
    state.offline = true;
    render();
  }, { signal });
  window.addEventListener("online", () => refresh(), { signal });
  document.addEventListener("visibilitychange", () => {
    if (closed) return;
    if (state.ambient && !preview) wake(!document.hidden);
    if (document.hidden) clearTimeout(timer);
    else {
      updateClock();
      refresh();
    }
  }, { signal });
  if (!preview) {
    window.addEventListener("pagehide", () => wake(false), { signal });
    window.addEventListener("pageshow", event => {
      if (event.persisted) location.reload();
    }, { signal });
  }
  // Only a date change requires relabeling the chart and totals.
  function updateClock() {
    if (state.report && view.dayChanged() !== state.outdated) render();
    else if (state.ambient) view.tick();
  }
  clockTimer = setInterval(() => {
    if (closed || document.hidden || !state.report) return;
    updateClock();
    if (state.outdated && !retrySeconds) refresh();
  }, 15000);
  function translate() {
    if (sheet.open) closeSheet();
    render();
  }

  return { refresh, render, destroy, translate, leave, signal };
}

export function startDashboard(requests) {
  initialRequests = requests;
  const [path = mobileReportPath] = requests.keys();
  const dashboard = createMobileDashboard({ main: byId("main"), path, state: mobileState(),
    api, t, language: () => locale, notify, issue });
  onUnauthorized = () => dashboard.leave(true);
  initAppearance(dashboard.translate, dashboard.render, {}, { signal: dashboard.signal });
  return dashboard.refresh();
}

export function createMobilePreview({ root, t, api, language, notify, issue }) {
  const state = mobileState();
  let dashboard;
  return {
    open() {
      if (dashboard) return;
      dashboard = createMobileDashboard({ main: root, path: mobileReportPath,
        state, api, t, language, notify, issue, preview: true });
      if (state.report) dashboard.render();
      return dashboard.refresh();
    },
    close() {
      dashboard?.destroy();
      dashboard = null;
    },
    translate() { dashboard?.translate(); },
  };
}
