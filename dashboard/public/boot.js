const guest = document.documentElement.dataset.initialSession === "guest";
if (guest && !["", "#usage", "#sessions", "#prices", "#mobile"].includes(location.hash)) {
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
const view = mobile ? "mobile" : management ? "manage-entry" : location.hash === "#prices" ? "prices" : "usage";
const root = document.documentElement.dataset.assetPrefix;
const stylesheet = document.createElement("link");
stylesheet.rel = "stylesheet";
stylesheet.href = `${root}/${view}.css`;
stylesheet.dataset.view = management ? "management" : view;
const styleLoad = new Promise((resolve, reject) => {
  stylesheet.onload = resolve;
  stylesheet.onerror = reject;
});
document.head.append(stylesheet);
const direct = ["#mobile", "#sessions"].includes(location.hash);
const entry = location.hash === "#sources" ? "sources-entry"
  : { prices: "prices-entry", usage: direct ? "shell" : "app" }[view] ?? view;
const entryLoad = import(`${root}/${entry}.js`);
let language = /^zh\b/i.test(navigator.language) ? "zh-CN" : "en";
try {
  const saved = localStorage.getItem("aiusage.language");
  if (saved === "en" || saved === "zh-CN") language = saved;
} catch {}
document.documentElement.lang = language;
const discovered = new Set();
function prepare(hash, locale, filters) {
  const requests = new Map();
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
    let range = "preset=7d";
    if (filters) {
      const { from, to, device } = filters;
      const params = new URLSearchParams({ from, to });
      if (device) params.set("device", device);
      range = params.toString();
    }
    start("/usage/sessions?" + range + "&cache=counts");
    preload("desktop-sessions.mjs", "session-view.mjs", "session-format.mjs", "usage-math.mjs", "usage-days.mjs");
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
  } else if (hash === "#prices") start("/prices?q=&limit=40&offset=0&review=all" + (guest ? "" : "&includeRefresh=1"));
  else start("/usage?format=panel&lang=" + locale + "&preset=7d");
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
Promise.all([entryLoad, ready, styleLoad]).then(([dashboard]) => dashboard.startDashboard(requests, undefined, { prepare })).catch(async () => {
  await ready;
  if (document.documentElement.lang === "en") {
    for (const el of document.querySelectorAll("[data-en]")) el.textContent = el.dataset.en;
    for (const el of document.querySelectorAll("[data-en-aria-label]")) el.setAttribute("aria-label", el.dataset.enAriaLabel);
  }
  document.getElementById("boot-error").hidden = false;
});
