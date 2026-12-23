function controlKey(element) {
  if (element.id) return "#" + CSS.escape(element.id);
  const keys = ["deviceAction", "deviceId", "preset", "copyCommand", "sessionEntry", "sessionId", "sessionPlatform"];
  return keys.filter((key) => element.dataset[key] !== undefined).map((key) => {
    const attribute = key.replace(/[A-Z]/g, (character) => "-" + character.toLowerCase());
    return "[data-" + attribute + '="' + CSS.escape(element.dataset[key]) + '"]';
  }).join("");
}

function controlPosition(element) {
  const key = controlKey(element);
  if (!key) return;
  const index = Array.from(document.querySelectorAll(key)).indexOf(element);
  return () => document.querySelectorAll(key)[index];
}

export async function startDashboard(requests, appearance, { prepare, dateFilter, usageDevice }) {
  initialRequests = requests;
  const guest = settings.dataset.initialSession === "guest";
  const interactiveRoutes = ["#compare", "#prices", "#sessions", "#tools", "#tasks", "#mobile",
    ...(guest ? [] : ["#sources", "#settings"])];
  const interactiveRoute = (hash) => interactiveRoutes.includes(hash);
  const view = byId("usage");
  const listeners = new AbortController();
  const { signal } = listeners;
  let activation;
  let panel;
  let refresh;
  let path, pending;
  let cache;
  let drillDown;

  function sessionScope(filters = {}) {
    if (!panel) return;
    const { from, to, today, timezone, devices, activeDevice } = panel;
    return { scope: { today, timezone, devices }, filters: { from, to, device: activeDevice, ...filters },
      preset: view.querySelector("[data-preset][aria-pressed=true]")?.dataset.preset };
  }

  function activate({ fresh = false } = {}) {
    activation ??= (async () => {
      const hash = location.hash;
      const filters = hash === "#sessions" ? drillDown?.sessionIntent?.filters : undefined;
      const early = interactiveRoute(hash) ? prepare?.(hash, locale, filters) : undefined;
      const file = hash === "#prices" ? "prices-entry.js"
        : hash === "#sources" ? "sources-entry.js"
        : hash === "#settings" ? "manage-entry.js"
        : interactiveRoute(hash) ? "shell.js" : "usage-app.js";
      const { startDashboard: startInteractive } = await import(new URL(file, import.meta.url));
      const open = [...view.querySelectorAll("details[open]")].map((entry) => [entry.id, entry.dataset.modelKey]);
      const focus = view.contains(document.activeElement) && controlPosition(document.activeElement);
      const buffered = panel && !interactiveRoute(location.hash) && !fresh && !pending
        ? new Map([[path, { data: panel }]]) : hash === location.hash ? early : undefined;
      clearTimeout(refresh);
      listeners.abort();
      pending?.abort();
      await startInteractive(buffered, { language: locale, theme }, {
        prepare, dateFilter, usageDevice, initialCache: cache, fromUsage: Boolean(panel),
        ...(location.hash === "#sessions" ? drillDown : undefined),
      });
      for (const [id, model] of open) {
        const item = id ? byId(id) : view.querySelector('details[data-model-key="' + CSS.escape(model ?? "") + '"]');
        if (item && !item.closest("[hidden]")) item.open = true;
      }
      if (focus && !view.hidden && document.activeElement === document.body) {
        focus()?.focus({ preventScroll: true });
      }
    })().catch((error) => {
      activation = undefined;
      notify(t("无法加载操作，请重试。", "Couldn't open this action. Try again."), true);
      if (signal.aborted) byId("boot-error").hidden = false;
    });
    return activation;
  }

  function onAction(event) {
    if (event.target.closest("#usage-cache-analysis")) return;
    const chart = event.target.closest("#cost-chart, #token-chart");
    const target = chart ?? event.target.closest("button, select");
    if (!target) return;
    const { type } = event;
    if (chart && type === "click") return;
    if (chart && type === "keydown" && !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    if (!chart && !["click", "change"].includes(type)) return;
    if (type === "click" && target.matches("select")) return;
    if (type === "click" && target.dataset.preset) {
      // Navigation can happen before the interactive bundle has finished loading.
      dateFilter.value = { preset: target.dataset.preset };
      activate({ fresh: true });
      return;
    }
    if (type === "change" && target.id === "usage-device") {
      usageDevice.value = target.value;
      pending?.abort();
      activate({ fresh: true });
      return;
    }
    const resolveControl = controlPosition(target);
    if (!resolveControl) return;
    const value = target.value;
    const usageAction = view.contains(target);
    const options = { bubbles: true, key: event.key, clientX: event.clientX, clientY: event.clientY,
      pointerType: event.pointerType ?? "mouse" };
    if (type !== "pointermove" && type !== "pointerdown") event.preventDefault();
    activate().then(() => {
      if (!signal.aborted || (usageAction && view.hidden)) return;
      const next = resolveControl();
      if (!next) return;
      if (type === "click") next.click();
      else if (type === "change") {
        next.value = value;
        next.dispatchEvent(new Event(type, options));
      } else if (type === "keydown") {
        next.dispatchEvent(new KeyboardEvent(type, options));
      } else {
        if (type === "pointerdown") next.focus({ preventScroll: true });
        next.dispatchEvent(new PointerEvent(type, options));
      }
    });
  }

  for (const type of ["click", "change", "keydown", "pointermove", "pointerdown"]) {
    view.addEventListener(type, onAction, { signal });
  }
  byId("logout").addEventListener("click", onAction, { signal });
  document.querySelector(".skip-link").addEventListener("click", (event) => {
    event.preventDefault();
    byId("usage-title").focus();
  }, { signal });
  window.addEventListener("hashchange", () => {
    if (guest && location.hash && location.hash !== "#usage" && !interactiveRoute(location.hash)) {
      history.replaceState(null, "", "#usage");
      return;
    }
    if (interactiveRoute(location.hash)) activate();
  }, { signal });

  onUnauthorized = () => location.reload();
  async function loadCache(result) {
    try {
      const { createDesktopCache } = await import(new URL("desktop-cache.mjs", import.meta.url));
      if (signal.aborted || panel !== result) return;
      cache ??= createDesktopCache({ api, language: () => locale, t }, (filters) => {
        const sessionIntent = sessionScope(filters);
        const anchor = document.activeElement;
        const usageOrigin = { restore: () => anchor.isConnected ? anchor : undefined, scroll: window.scrollY };
        drillDown = { sessionIntent, usageOrigin };
        location.hash = "#sessions";
        activate();
      });
      cache.mount(byId("usage-cache-analysis"), result);
    } catch {
      if (!signal.aborted && panel === result) {
        notify(t("无法加载缓存分析。", "Couldn't load cache analysis."), true);
      }
    }
  }

  async function load(language) {
    const link = document.querySelector('#nav a[href="#usage"]');
    clearTimeout(refresh);
    pending?.abort();
    const request = pending = new AbortController();
    const range = new URLSearchParams(dateFilter.value);
    if (usageDevice.value) range.set("device", usageDevice.value);
    path = "/usage?format=panel&lang=" + language + "&" + range;
    try {
      const result = await api(path, { signal: request.signal });
      if (request.signal.aborted) return;
      if (interactiveRoute(location.hash)) return activate();
      pending = undefined;
      panel = result;
      usageDevice.value = panel.activeDevice ?? "";
      const cacheRoot = byId("usage-cache-analysis");
      view.innerHTML = panel.markup;
      if (cacheRoot) byId("usage-cache-analysis").replaceWith(cacheRoot);
      view.hidden = false;
      link.setAttribute("aria-current", "page");
      loadCache(result);
      if (panel.autoRefreshSeconds > 0) refresh = setTimeout(() => activate({ fresh: true }), panel.autoRefreshSeconds * 1000);
      view.dataset.ready = "dashboard";
    } catch (error) {
      if (!request.signal.aborted && error.status !== 401) await activate({ fresh: true });
    }
  }
  return initAppearance(load, undefined, undefined, { signal });
}
