export function startDashboard(requests, appearance, startup = {}) {
  initialRequests = requests;
  const guest = settings.dataset.initialSession === "guest";
  const allowedIds = ["usage", "compare", "sessions", "tools", "tasks", "prices",
    ...(guest ? [] : ["sources", "settings"]), "mobile"];
  const views = allowedIds.map(byId).filter(Boolean);
  const pages = new Map();
  const stylesheets = new Map();
  const pageTypes = {
    usage: { file: "usage-view.js", factoryName: "createUsageView",
      bundled: typeof createUsageView === "undefined" ? undefined : createUsageView },
    compare: { file: "desktop-compare.mjs", factoryName: "createDesktopCompare" },
    prices: { file: "prices-view.js", factoryName: "createPricesView",
      bundled: typeof createPricesView === "undefined" ? undefined : createPricesView },
    sessions: { file: "desktop-sessions.mjs", factoryName: "createDesktopSessions", styles: ["usage"] },
    tasks: { file: "desktop-tasks.mjs", factoryName: "createDesktopTasks", styles: ["tasks"] },
    tools: { file: "desktop-tools.mjs", factoryName: "createDesktopTools", styles: ["tools"] },
    mobile: { file: "mobile.js", factoryName: "createMobilePreview", styles: ["usage", "mobile-preview"] },
  };
  let sessionIntent = startup.sessionIntent;
  let authenticated = true;
  let authGeneration = 0;
  let routeVersion = 0;
  let actionsModule;
  let actions;
  let rateFormat;

  async function loadActions() {
    const factory = typeof createAppActions === "function" ? createAppActions
      : (await import(new URL("app-actions.js", import.meta.url))).createAppActions;
    actions = factory({
      api, appendCopy, button, byId, ensureStyles, issue, node, notify, setBusy, setFieldError, showMessage, t,
      language: () => locale, generation: () => authGeneration,
      signOut: () => showLogin(),
      refreshPrices: () => pages.get("prices")?.checkRefresh(),
      refreshUsage: () => { if (!byId("usage").hidden) pages.get("usage")?.refresh(); },
    });
    return actions;
  }

  function runAction(action, ...args) {
    actionsModule ??= loadActions().catch((error) => {
      actionsModule = undefined;
      throw error;
    });
    return actionsModule.then((module) => module[action](...args)).catch((error) => {
      if (authenticated && error.status !== 401) {
        notify(issue(error, t("无法加载操作，请重试。", "Couldn't open this action. Try again.")), true);
      }
    });
  }

  function showLogin(expired = false) {
    if (!authenticated) return;
    authenticated = false;
    if (expired) {
      try {
        sessionStorage.setItem("aiusage.expired", "1");
      } catch {
        // The login screen still works without browser storage.
      }
    }
    for (const view of views) view.hidden = true;
    authGeneration += 1;
    for (const page of pages.values()) page.close();
    actions?.close();
    location.reload();
  }

  onUnauthorized = () => showLogin(true);

  async function route(focusTitle = false, translate = false) {
    if (!authenticated) return;
    const version = ++routeVersion;
    if (version > 1) initialRequests?.clear();
    if (focusTitle) byId("appearance").open = false;
    let view = views.find((section) => location.hash === `#${section.id}`);
    if (!view) {
      if (guest && location.hash && location.hash !== "#usage") history.replaceState(null, "", "#usage");
      view = views[0];
    }
    const { id } = view;
    if (id !== "sessions") sessionIntent = undefined;
    // On first entry, overlap the data request with the page module and styles.
    if (version > 1 && !translate && !pages.has(id) && pageTypes[id]) {
      initialRequests = startup.prepare?.("#" + id, locale, sessionIntent?.filters);
    }
    for (const section of views) {
      section.hidden = section !== view;
      if (section.hidden) pages.get(section.id)?.close();
    }
    for (const link of byId("nav").querySelectorAll("a")) {
      if (link.hash === `#${view.id}`) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    const heading = () => view.querySelector("h1:not([hidden] h1)");
    const originalHeading = heading();
    if (focusTitle) {
      window.scrollTo(0, 0);
      originalHeading?.focus({ preventScroll: true });
    }
    const type = pageTypes[id];
    if (!type) {
      await runAction("renderManagement", view, translate);
      return;
    }
    try {
      let page = pages.get(id);
      const reuse = translate && page?.translate;
      if (!page) {
        const module = type.bundled ? undefined : import(new URL(type.file, import.meta.url));
        const [loaded] = await Promise.all([module, ...(type.styles ?? [id]).map(ensureStyles)]);
        if (version !== routeVersion || !authenticated) return;
        const factory = type.bundled ?? loaded[type.factoryName];
        page = factory(id === "mobile" ? { ...deps, root: byId("mobile-preview") } : deps);
        pages.set(id, page);
      }
      if (reuse) {
        await page.translate();
      } else if (id === "sessions") {
        const intent = sessionIntent;
        sessionIntent = undefined;
        await page.open(intent);
      } else {
        await page.open();
      }
      if (version !== routeVersion || !authenticated) return;
      actions?.updateControls();
      const focusReady = document.activeElement === document.body || document.activeElement === originalHeading;
      if (focusTitle && focusReady && !page.restoreSessionOrigin?.()) {
        heading()?.focus({ preventScroll: true });
      }
    } catch (error) {
      if (version === routeVersion && authenticated) {
        notify(issue(error, t("无法加载页面，请重试。", "Couldn't load the page. Try again.")), true);
      }
    }
  }

  byId("logout").addEventListener("click", async (event) => {
    const element = event.currentTarget;
    element.disabled = true;
    try {
      await api("/logout", { method: "POST" });
      showLogin();
    } catch (error) {
      if (error.status !== 401) notify(issue(error, t("退出失败，请重试。", "Couldn't sign out. Try again.")), true);
    } finally {
      element.disabled = false;
    }
  });

  document.querySelector(".skip-link").addEventListener("click", (event) => {
    event.preventDefault();
    const section = document.querySelector("main > section:not([hidden])");
    const heading = section?.querySelector("h1:not([hidden] h1)");
    const target = heading ?? byId("main");
    target.tabIndex = -1;
    target.focus();
  });
  window.addEventListener("hashchange", () => route(true));

  function bindDialog(dialog, anchor, clearAnchor) {
    const form = dialog.querySelector("form");
    dialog.querySelector(".cancel").addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", (event) => {
      if (form.getAttribute("aria-busy") === "true") event.preventDefault();
    });
    dialog.addEventListener("close", () => {
      if (document.activeElement === document.body && anchor()?.isConnected) anchor().focus();
      clearAnchor();
    });
  }

  function ensureStyles(id) {
    if (stylesheets.has(id)) return stylesheets.get(id);
    if (document.querySelector(`link[data-view="${id}"]`)) return undefined;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = new URL(`${id}.css`, import.meta.url);
    link.dataset.view = id;
    const loaded = new Promise((resolve, reject) => {
      link.addEventListener("load", resolve, { once: true });
      link.addEventListener("error", () => {
        link.remove();
        stylesheets.delete(id);
        reject(new Error("Stylesheet unavailable"));
      }, { once: true });
    });
    stylesheets.set(id, loaded);
    document.head.append(link);
    return loaded;
  }

  function mountMarkup(id, source) {
    const view = byId(id);
    const template = document.createElement("template");
    template.innerHTML = source;
    registerTranslations(template.content);
    view.replaceChildren(template.content);
    view.querySelector("h1").tabIndex = -1;
  }

  const deps = {
    byId, api, issue, appendCopy, button, node, notify, setBusy, setFieldError, setCallout, showMessage, t,
    bindDialog, mountMarkup, registerTranslations, showCommand, dateFilter: startup.dateFilter,
    usageDevice: startup.usageDevice ?? { value: "" },
    formatRate: (value) => (rateFormat ??= new Intl.NumberFormat(locale, { maximumFractionDigits: 12 })).format(value),
    language: () => locale,
    generation: () => authGeneration,
    isAuthenticated: () => authenticated,
    isGuest: () => guest,
    initialCache: startup.initialCache, usageOrigin: startup.usageOrigin,
    openSessions: (intent) => {
      sessionIntent = intent;
      location.hash = "#sessions";
    },
    startCollection: (reprice) => (guest ? undefined : runAction("collect", reprice)),
    openEnrollment: (anchor) => (guest ? undefined : runAction("enroll", anchor)),
    updateOperationControls: () => actions?.updateControls(),
  };

  let ready;
  initAppearance(() => {
    rateFormat = undefined;
    const movedFromUsage = !ready && startup.fromUsage && !["", "#usage"].includes(location.hash);
    ready = route(movedFromUsage, Boolean(ready));
  }, undefined, appearance);
  return ready;
}
