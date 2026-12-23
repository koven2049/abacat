const guest = document.documentElement.dataset.initialSession === "guest";
if (guest && !["", "#usage", "#compare", "#sessions", "#tools", "#tasks", "#prices", "#mobile"].includes(location.hash)) {
  history.replaceState(null, "", "#usage");
}
const management = !guest && ["#settings", "#sources"].includes(location.hash);
const compact = matchMedia("(max-width: 47.99rem), (pointer: coarse) and (max-height: 33rem)");
const phone = matchMedia("(max-width: 47.99rem), (pointer: coarse), (display-mode: standalone)");
const mobileRoute = () => location.hash === "#mobile" ? phone.matches || navigator.standalone === true
  : !location.hash && compact.matches;
const mobile = mobileRoute();
window.addEventListener("hashchange", () => {
  if (mobile !== mobileRoute()) location.reload();
});
const section = location.hash.slice(1);
const subView = ["compare", "tasks", "tools"].includes(section) ? section : undefined;
const view = mobile ? "mobile" : management ? "manage-entry" : location.hash === "#prices" ? "prices" : subView || "usage";
const root = document.documentElement.dataset.assetPrefix;
const stylesheet = document.createElement("link");
stylesheet.rel = "stylesheet";
stylesheet.setAttribute("blocking", "render");
stylesheet.href = `${root}/${view}.css`;
stylesheet.dataset.view = management ? "management" : view;
const styleLoad = new Promise((resolve, reject) => {
  stylesheet.onload = resolve;
  stylesheet.onerror = reject;
});
document.head.append(stylesheet);
const direct = ["#mobile", "#sessions"].includes(location.hash);
const entry = location.hash === "#sources" ? "sources-entry"
  : subView ? "shell"
  : { prices: "prices-entry", usage: direct ? "shell" : "app" }[view] ?? view;
const entryLoad = import(`${root}/${entry}.js`);
let language = /^zh\b/i.test(navigator.language) ? "zh-CN" : "en";
let theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
try {
  const saved = localStorage.getItem("aiusage.language");
  if (saved === "en" || saved === "zh-CN") language = saved;
  const savedTheme = localStorage.getItem("aiusage.theme");
  if (savedTheme === "light" || savedTheme === "dark") theme = savedTheme;
} catch {}
document.documentElement.lang = language;
document.documentElement.dataset.theme = theme;
document.querySelector('meta[name="color-scheme"]').content = theme;
const discovered = new Set();
// Keep desktop filter selections with this dashboard, including its early requests.
const dateFilter = { value: { preset: "7d" } };
const usageDevice = { value: "" };
function prepare(hash, locale, filters) {
  const requests = new Map();
  const range = new URLSearchParams(dateFilter.value);
  function start(path) {
    const promise = fetch("/api/v1" + path, { redirect: "error", cache: "no-store" });
    promise.catch(() => {});
    requests.set(path, { promise });
  }
  function preload(...files) {
    for (const file of files) {
      if (discovered.has(file)) continue;
      discovered.add(file);
      const link = document.createElement("link");
      link.rel = "modulepreload";
      link.href = root + "/" + file;
      document.head.append(link);
    }
  }
  if (hash === "#sessions") {
    if (filters) {
      const { from, to, device } = filters;
      range.delete("preset");
      range.set("from", from);
      range.set("to", to);
      if (device) range.set("device", device);
    } else if (!dateFilter.value.preset) range.set("scope", "1");
    start("/usage/sessions?" + range + "&cache=counts");
    preload("desktop-sessions.mjs", "session-view.mjs", "session-format.mjs", "usage-math.mjs", "usage-days.mjs");
  } else if (hash === "#compare") {
    start("/usage?format=compare&" + range);
    preload("desktop-compare.mjs", "compare-math.mjs", "compare-charts.mjs", "desktop-dates.mjs", "usage-days.mjs");
  } else if (hash === "#mobile") {
    start("/usage?format=mobile&hourly=1&cache=counts");
    preload("mobile-usage.mjs", "mobile-chart.mjs", "usage-days.mjs", "usage-math.mjs", "session-format.mjs");
    if (!mobile) preload("mobile.js");
  } else if (hash === "#settings") {
    if (!guest) {
      start("/device-sync");
      start("/tokens");
    }
  } else if (hash === "#sources") {
    if (!guest) start("/sources");
  } else if (hash === "#tools") {
    start("/tools?" + range);
    preload("desktop-tools.mjs");
  } else if (hash === "#tasks") {
    start((guest ? "/tasks/summary?" : "/tasks?") + range);
    preload("desktop-tasks.mjs");
  } else if (hash === "#prices") start("/prices?q=&limit=40&offset=0&review=all" + (guest ? "" : "&includeRefresh=1"));
  else {
    if (usageDevice.value) range.set("device", usageDevice.value);
    start("/usage?format=panel&lang=" + locale + "&" + range);
  }
  return requests;
}
const requests = prepare(mobile ? "#mobile" : location.hash, language);
const ready = new Promise((resolve) => {
  document.addEventListener("DOMContentLoaded", resolve, { once: true });
});
if (!guest && !mobile && location.protocol === "https:") ready.then(() => {
  const button = document.getElementById("phone-qr");
  if (!button) return;
  button.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    try { (await import(`${root}/mobile-link.mjs`)).openMobileLink(); }
    catch { document.getElementById("boot-error").hidden = false; }
    finally { button.disabled = false; }
  };
});
Promise.all([entryLoad, ready, styleLoad]).then(([dashboard]) => {
  // Also guard browsers that don't support render-blocking dynamic stylesheets.
  for (const element of document.querySelectorAll(".skip-link, .topbar")) element.hidden = false;
  return dashboard.startDashboard(requests, undefined, { prepare, dateFilter, usageDevice });
}).catch(async () => {
  await ready;
  if (document.documentElement.lang === "en") {
    for (const el of document.querySelectorAll("[data-en]")) el.textContent = el.dataset.en;
    for (const el of document.querySelectorAll("[data-en-aria-label]")) el.setAttribute("aria-label", el.dataset.enAriaLabel);
  }
  document.getElementById("boot-error").hidden = false;
});
