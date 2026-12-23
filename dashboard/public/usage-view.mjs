export function desktopSessionFilters(panel, { sessionEntry, sessionId, sessionLabel, sessionPlatform } = {}) {
  const { from, to, activeDevice } = panel;
  const filters = { from, to };
  if (activeDevice) filters.device = activeDevice;
  if (sessionEntry === "platform" && sessionPlatform) {
    filters.entryPoint = sessionPlatform;
    if (sessionId) filters.agent = sessionId;
  }
  if (sessionId && ["device", "agent", "model"].includes(sessionEntry)) {
    filters[sessionEntry] = sessionId;
    filters.label = sessionLabel;
  }
  return filters;
}

export function createUsageView(deps) {
  const {
    api, bindDialog, byId, dateFilter, generation, isAuthenticated, issue, language, node, notify, openEnrollment,
    initialCache, usageDevice, usageOrigin, setBusy, setFieldError, showMessage, startCollection, openSessions, t, updateOperationControls,
  } = deps;
  const view = byId("usage");
  const deviceStates = new Map();
  let deviceActions;
  let deviceActionsLoad;
  let panel;
  let displayedDates;
  let panelLocale;
  let pending;
  let timer;
  let failures = 0;
  let selected = -1;
  let cache = initialCache;
  let cacheModule;
  let sessionOrigin = usageOrigin;
  const cacheContext = { api, language, t };
  cache?.connect(cacheContext, openCacheSessions);

  function usagePath(device, locale) {
    const params = new URLSearchParams({ format: "panel", lang: locale, ...dateFilter.value });
    if (device) params.set("device", device);
    return `/usage?${params}`;
  }

  function setError(message) {
    let error = byId("usage-error");
    if (!error && message) {
      error = node("div", "callout");
      error.id = "usage-error";
      const detail = node("p");
      detail.setAttribute("role", "alert");
      const retry = node("button", "button", t("重试", "Retry"));
      retry.id = "usage-retry";
      retry.type = "button";
      error.append(detail, retry);
      view.append(error);
    }
    if (error) {
      error.hidden = !message;
      error.querySelector("p").textContent = message;
    }
  }

  function setLoading(loading) {
    const refresh = byId("refresh-usage");
    if (refresh) refresh.disabled = loading;
    let progress = byId("usage-loading");
    const showProgress = loading && (!panel || byId("usage-data").hidden);
    if (showProgress && !progress) {
      progress = node("p", "muted", t("正在加载用量…", "Loading usage…"));
      progress.id = "usage-loading";
      progress.setAttribute("role", "status");
      view.append(progress);
    }
    if (progress) progress.hidden = !showProgress;
  }

  function restoreSessionControl(control) {
    if (control.id) return () => byId(control.id);
    const { sessionEntry: kind, sessionId, sessionPlatform } = control.dataset;
    const entries = () => [...view.querySelectorAll("[data-session-entry]")].filter((button) =>
      button.dataset.sessionEntry === kind && button.dataset.sessionId === sessionId &&
      button.dataset.sessionPlatform === sessionPlatform);
    const index = entries().indexOf(control);
    return () => entries()[index];
  }

  function activePanelFocus() {
    const element = document.activeElement;
    if (!byId("usage-dashboard")?.contains(element)) return () => undefined;
    if (element.dataset.sessionEntry) return restoreSessionControl(element);
    const { preset, deviceAction, deviceId, copyCommand } = element.dataset;
    const modelKey = element.closest("details")?.dataset.modelKey;
    if (modelKey) return () => [...view.querySelectorAll("[data-model-key]")]
      .find((detail) => detail.dataset.modelKey === modelKey)?.querySelector("summary");
    if (deviceAction) return () => [...view.querySelectorAll("[data-device-action]")].find((control) =>
      control.dataset.deviceAction === deviceAction && control.dataset.deviceId === deviceId);
    if (preset) return () => [...view.querySelectorAll("[data-preset]")].find((control) => control.dataset.preset === preset);
    if (copyCommand) {
      const copies = () => [...view.querySelectorAll("[data-copy-command]")]
        .filter((control) => control.dataset.copyCommand === copyCommand);
      const index = copies().indexOf(element);
      return () => copies()[index];
    }
    const detailId = element.matches("summary") ? element.parentElement.id : "";
    if (detailId) return () => byId(detailId)?.querySelector("summary");
    const id = element.id;
    return () => id ? byId(id) : undefined;
  }

  function install(result, locale) {
    const restoreFocus = activePanelFocus();
    const open = new Set([...view.querySelectorAll("details[open]")].map((detail) => detail.dataset.modelKey || detail.id));
    const dateForm = byId("custom-dates");
    const dateFormWasOpen = dateForm && !dateForm.hidden;
    const dates = dateFormWasOpen ? [byId("usage-date").value, byId("usage-date-end").value] : null;
    const template = document.createElement("template");
    template.innerHTML = result.markup;
    const nextDialog = template.content.querySelector("#device-dialog");
    const currentDialog = byId("device-dialog");
    if (nextDialog && (!currentDialog || panelLocale !== locale)) {
      currentDialog?.remove();
      document.body.append(nextDialog);
      deviceActions = undefined;
    } else nextDialog?.remove();
    const currentDashboard = byId("usage-dashboard");
    const nextDashboard = template.content.querySelector("#usage-dashboard");
    const cacheRoot = currentDashboard?.querySelector("#usage-cache-analysis");
    if (cacheRoot) nextDashboard?.querySelector("#usage-cache-analysis")?.replaceWith(cacheRoot);
    if (currentDashboard && nextDashboard) currentDashboard.replaceWith(nextDashboard);
    else view.replaceChildren(template.content);
    for (const detail of view.querySelectorAll("details")) {
      if (open.has(detail.dataset.modelKey || detail.id)) detail.open = true;
    }
    if (dates) {
      setDateForm(true, false);
      [byId("usage-date").value, byId("usage-date-end").value] = dates;
    }
    const target = restoreFocus();
    if (target) {
      if (target.disabled && ["date-previous", "date-next"].includes(target.id)) byId("date-custom")?.focus();
      else target.focus({ preventScroll: true });
    }
    selected = Number(view.querySelector(".usage-chart .selected-point")?.dataset.chartIndex ?? -1);
    panelLocale = locale;
    panel = result;
    loadCache(result);
    updateOperationControls?.();
    view.dataset.ready = "dashboard";
  }

  async function loadCache(result) {
    try {
      if (!cache) {
        cacheModule ??= import(new URL("desktop-cache.mjs", import.meta.url)).catch((error) => {
          cacheModule = undefined;
          throw error;
        });
        const { createDesktopCache } = await cacheModule;
        cache ??= createDesktopCache(cacheContext, openCacheSessions);
      }
      if (view.hidden || panel !== result) return;
      cache.mount(byId("usage-cache-analysis"), result, { refresh: true });
    } catch (error) {
      if (!view.hidden) notify(issue(error, t("无法加载缓存分析。", "Couldn't load cache analysis.")), true);
    }
  }

  function sessionScope(filters) {
    if (!panel) return;
    const { today, timezone, devices } = panel;
    return {
      scope: { today, timezone, devices }, filters: filters ?? desktopSessionFilters(panel),
      preset: view.querySelector("[data-preset][aria-pressed=true]")?.dataset.preset,
    };
  }

  function drillDown(filters, restore) {
    if (!panel) return;
    sessionOrigin = { restore, scroll: window.scrollY };
    openSessions(sessionScope(filters));
  }

  function openCacheSessions(filters) {
    const active = document.activeElement;
    drillDown({ ...desktopSessionFilters(panel), ...filters }, () => active?.isConnected ? active : undefined);
  }

  function restoreSessionOrigin() {
    if (!sessionOrigin) return false;
    const { restore, scroll } = sessionOrigin;
    sessionOrigin = undefined;
    (restore() ?? byId("usage-title")).focus({ preventScroll: true });
    window.scrollTo(0, scroll);
    return true;
  }

  function compareStates(devices) {
    for (const device of devices) {
      const previous = deviceStates.get(device.id);
      if (!device.hidden && previous != null && previous !== device.stale) {
        notify(device.stale ? t(`${device.name} 已离线。`, `${device.name} went offline.`)
          : t(`${device.name} 已恢复同步。`, `${device.name} is syncing again.`));
      }
      deviceStates.set(device.id, device.stale);
    }
  }

  function schedule() {
    if (!isAuthenticated() || view.hidden || !panel?.autoRefreshSeconds) return;
    const interval = panel.autoRefreshSeconds * 1000;
    const delay = Math.min(interval * 2 ** Math.min(failures, 4), Math.max(interval, 300_000));
    timer = setTimeout(() => loadUsage(), delay);
  }

  async function loadUsage(next = dateFilter.value) {
    clearTimeout(timer);
    pending?.abort();
    const request = new AbortController();
    pending = request;
    dateFilter.value = next;
    const locale = language();
    setLoading(true);
    setError("");
    try {
      const result = await api(usagePath(usageDevice.value, locale), { signal: request.signal });
      if (request.signal.aborted || view.hidden) return false;
      compareStates(result.devices);
      install(result, locale);
      usageDevice.value = result.activeDevice ?? "";
      displayedDates = next;
      failures = 0;
      return true;
    } catch (error) {
      if (request.signal.aborted || error.status === 401) return false;
      failures += 1;
      const fallback = error.status === 400 ? t("日期范围无效，请重新选择。", "Invalid date range. Pick different dates.")
        : t("无法加载用量。", "Couldn't load usage.");
      setError(issue(error, fallback));
      if (panel && !byId("usage-data").hidden) {
        usageDevice.value = panel.activeDevice ?? "";
        byId("usage-device").value = usageDevice.value;
      }
      return false;
    } finally {
      if (pending === request) {
        pending = undefined;
        setLoading(false);
        schedule();
      }
    }
  }

  function setDateForm(open, focus = true) {
    byId("custom-dates").hidden = !open;
    byId("date-custom").setAttribute("aria-expanded", String(open));
    showMessage(byId("custom-date-error"), "");
    if (open && panel && focus) {
      byId("usage-date").value = panel.from;
      byId("usage-date-end").value = panel.to;
      byId("usage-date").focus();
    }
  }

  function stepUsage(direction) {
    if (!panel || pending) return;
    const { preset, from, to } = adjacentPeriod(panel, direction);
    setDateForm(false);
    loadUsage(preset ? { preset } : { from, to });
  }

  async function deviceAction(control) {
    const { deviceAction: action, deviceId: id } = control.dataset;
    const source = panel?.devices.find((device) => device.id === id);
    if (!source) return;
    const version = generation();
    try {
      deviceActionsLoad ??= import(new URL("device-actions.js", import.meta.url)).catch((error) => {
        deviceActionsLoad = undefined;
        throw error;
      });
      const { createDeviceActions } = await deviceActionsLoad;
      if (version !== generation() || view.hidden) return;
      deviceActions ??= createDeviceActions({ api, bindDialog, byId, generation, issue, notify,
        setBusy, setFieldError, t, usageView: view,
        updateDevice: (id, changes) => loadUsage(undefined, changes.hidden && id === panel?.activeDevice ? "" : panel?.activeDevice),
      });
      await deviceActions[action](source, control);
    } catch (error) {
      if (version === generation()) notify(issue(error, t("无法加载设备操作，请重试。", "Couldn't open device actions. Try again.")), true);
    }
  }

  async function copyCommand(control) {
    try {
      await navigator.clipboard.writeText(control.dataset.copyCommand);
      notify(t("已复制。", "Copied."));
    } catch {
      const code = control.closest(".command")?.querySelector("code");
      if (!code) return;
      const range = document.createRange();
      range.selectNodeContents(code);
      const highlight = getSelection();
      highlight.removeAllRanges();
      highlight.addRange(range);
      notify(t("已选中文本，请手动复制。", "Text selected. Copy it manually."));
    }
  }

  view.addEventListener("click", async (event) => {
    const control = event.target.closest("button");
    if (!control) return;
    if (control.dataset.sessionEntry && panel) {
      return drillDown(desktopSessionFilters(panel, control.dataset), restoreSessionControl(control));
    }
    if (control.dataset.deviceAction) return deps.isGuest?.() ? undefined : deviceAction(control);
    if (control.dataset.copyCommand) return copyCommand(control);
    if (control.dataset.preset) {
      setDateForm(false);
      return loadUsage({ preset: control.dataset.preset });
    }
    switch (control.id) {
      case "date-custom": if (!pending) setDateForm(byId("custom-dates").hidden); break;
      case "date-previous": stepUsage(-1); break;
      case "date-next": stepUsage(1); break;
      case "usage-retry": loadUsage(); break;
      case "refresh-usage": if (await loadUsage()) notify(t("用量已刷新。", "Usage refreshed.")); break;
      case "collect-now": startCollection(); break;
      case "add-device": openEnrollment(control); break;
    }
  });
  view.addEventListener("change", (event) => {
    if (event.target.id === "usage-device") {
      usageDevice.value = event.target.value;
      loadUsage();
    }
  });
  view.addEventListener("input", (event) => {
    if (event.target.closest("#custom-dates")) showMessage(byId("custom-date-error"), "");
  });
  view.addEventListener("submit", (event) => {
    if (event.target.id !== "custom-dates") return;
    event.preventDefault();
    const from = byId("usage-date").value;
    const to = byId("usage-date-end").value;
    if (from > to || rangeDays(from, to) > 90) {
      const message = from > to ? t("结束日期须在开始日期当天或之后。", "The end date must be on or after the start date.")
        : t("一次最多查看 90 天。", "Select up to 90 days at a time.");
      showMessage(byId("custom-date-error"), message);
      return;
    }
    setDateForm(false);
    byId("date-custom").focus();
    loadUsage({ from, to });
  });

  function selectPoint(index, announce = false) {
    if (index === selected && !announce) return;
    let point;
    for (const chart of view.querySelectorAll("#cost-chart, #token-chart")) {
      const points = chart.querySelectorAll("[data-chart-index]");
      const next = points[index];
      if (!next) continue;
      points[selected]?.classList.remove("selected-point");
      next.classList.add("selected-point");
      point = next;
      const guide = chart.querySelector(".chart-guide");
      if (guide) {
        const width = guide.ownerSVGElement.viewBox.baseVal.width;
        const x = Math.round(width * (index + 0.5) / points.length);
        guide.setAttribute("x1", x);
        guide.setAttribute("x2", x);
      }
      const current = byId(`${chart.id}-value`);
      if (!current) continue;
      const cost = chart.id === "cost-chart";
      const { date, hour, cost: amount, tokens, partial } = next.dataset;
      current.textContent = `${hour ?? date.slice(5).replace("-", "/")} · ${cost ? amount : tokens}`;
      if (cost && partial !== undefined && partial !== "false") {
        current.append(node("span", "partial", t("已知部分", "Known costs only")));
      }
    }
    if (!point) return;
    selected = index;
    if (announce) {
      const { date, hour, cost, tokens, partial } = point.dataset;
      const period = hour ? `${date} ${hour}` : date;
      const estimate = cost === "—" ? t("未知", "unknown")
        : partial === "true" ? `${cost}${t("（已知部分）", " (known costs only)")}` : cost;
      const total = tokens === "—" ? t("未知", "unknown") : tokens;
      byId("chart-announcement").textContent = t(`${period}，累计估算 ${estimate}，Token ${total}`,
        `${period}, cumulative estimate ${estimate}, tokens ${total}`);
    }
  }

  function pointAt(event) {
    if (event.pointerType === "touch" && event.type !== "pointerdown") return;
    const chart = event.target.closest("#cost-chart, #token-chart");
    if (!chart) return;
    const points = chart.querySelectorAll("[data-chart-index]");
    const bounds = chart.getBoundingClientRect();
    if (!bounds.width || !points.length) return;
    const index = Math.floor((event.clientX - bounds.left) * points.length / bounds.width);
    selectPoint(Math.min(points.length - 1, Math.max(0, index)), event.type === "pointerdown");
  }
  view.addEventListener("pointermove", pointAt);
  view.addEventListener("pointerdown", pointAt);
  view.addEventListener("keydown", (event) => {
    const chart = event.target.closest("#cost-chart, #token-chart");
    if (!chart) return;
    const count = chart.querySelectorAll("[data-chart-index]").length;
    const current = selected < 0 ? count - 1 : selected;
    const next = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: count - 1 }[event.key];
    if (!Number.isInteger(next) || !count) return;
    event.preventDefault();
    selectPoint(Math.min(count - 1, Math.max(0, next)), true);
  });

  return {
    open() {
      if (panel && panel.activeDevice !== usageDevice.value) {
        byId("usage-data").hidden = true;
        byId("usage-device").value = usageDevice.value;
      }
      // Don't offer drill-downs for the previous range while the new panel loads.
      if (byId("usage-data") && displayedDates !== dateFilter.value) {
        byId("usage-data").hidden = true;
        view.querySelector(".date-stepper").hidden = true;
        for (const button of view.querySelectorAll("[data-preset]")) {
          button.setAttribute("aria-pressed", String(button.dataset.preset === dateFilter.value.preset));
        }
        byId("date-custom").toggleAttribute("data-selected", !dateFilter.value.preset);
        byId("date-custom").disabled = true;
      }
      return loadUsage();
    },
    refresh: () => loadUsage(),
    restoreSessionOrigin,
    close: () => {
      pending?.abort();
      clearTimeout(timer);
      if (byId("custom-dates")) setDateForm(false);
      byId("device-dialog")?.close();
    },
  };
}
