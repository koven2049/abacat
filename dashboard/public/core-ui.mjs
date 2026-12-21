const apiRoot = "/api/v1";

const byId = (id) => document.getElementById(id);

const settings = document.documentElement;
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
const translatedElements = [];

function registerTranslations(root) {
  for (const element of root.querySelectorAll("[data-en], [data-en-aria-label], [data-en-placeholder]")) {
    for (const attribute of ["text", "aria-label", "placeholder"]) {
      const english = element.getAttribute(attribute === "text" ? "data-en" : `data-en-${attribute}`);
      if (english == null) continue;
      const original = element.aiusageOriginal ??= {};
      const chinese = original[attribute] ??= attribute === "text" ? element.textContent : element.getAttribute(attribute);
      const translation = { element, attribute, chinese, english };
      translatedElements.push(translation);
      if (locale) translateElement(translation);
    }
  }
}

function translateElement({ element, attribute, chinese, english }) {
  if (attribute === "text") element.textContent = t(chinese, english);
  else element.setAttribute(attribute, t(chinese, english));
}

let locale;
let theme;

const t = (chinese, english) => locale === "zh-CN" ? chinese : english;

let feedbackTimer;
let onUnauthorized;
let initialRequests;

class ApiError extends Error {
  constructor(response, diagnostic) {
    super(`HTTP ${response.status}`);
    this.status = response.status;
    this.code = diagnostic?.code;
    this.requestId = response.status >= 500 ? response.headers.get("X-Request-Id") ?? diagnostic?.requestId : undefined;
    this.detail = diagnostic?.error;
  }
}

async function api(path, { method = "GET", body, signal } = {}) {
  const buffered = method === "GET" && initialRequests?.get(path);
  if (buffered) {
    initialRequests.delete(path);
    if (Object.hasOwn(buffered, "data")) return buffered.data;
  }
  const response = await (buffered?.promise ?? fetch(`${apiRoot}${path}`, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal,
    ...(body === undefined ? {} : {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  }));
  if (response.status === 401) onUnauthorized?.();
  if (!response.ok) {
    const diagnostic = await response.json().catch(() => null);
    throw new ApiError(response, diagnostic);
  }
  if (response.status === 204) return null;
  return response.json();
}

function preference(key, values, fallback) {
  try {
    const saved = localStorage.getItem(`aiusage.${key}`);
    if (values.includes(saved)) return saved;
  } catch {}
  return fallback;
}

function savePreference(key, value) {
  try {
    localStorage.setItem(`aiusage.${key}`, value);
  } catch {}
}

function setLocale(value) {
  settings.lang = locale = value;
  byId("language").value = value;
  translatedElements.forEach(translateElement);
  byId("app-title").content = byId("brand-name").textContent;
  const manifest = byId("app-manifest");
  const href = new URL(t("manifest.zh.webmanifest", "manifest.webmanifest"), manifest.href).href;
  if (manifest.href !== href) manifest.href = href;
}

function setTheme(value = theme) {
  theme = value;
  const dark = value === "dark" || (value === "system" && darkScheme.matches);
  settings.dataset.theme = dark ? "dark" : "light";
  byId("theme").value = value;
  byId("theme-color").content = getComputedStyle(settings).getPropertyValue("--canvas").trim();
}

function showMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function notify(message, error = false) {
  const feedback = byId("app-feedback");
  feedback.toggleAttribute("data-error", error);
  showMessage(feedback, message);
  clearTimeout(feedbackTimer);
  if (message) feedbackTimer = setTimeout(() => showMessage(feedback, ""), error ? 8000 : 3500);
}

function initAppearance(onLanguage, onTheme = () => {}, appearance = {}, options) {
  registerTranslations(document);
  const browserLanguage = /^zh\b/i.test(navigator.language) ? "zh-CN" : "en";
  setLocale(appearance.language ?? preference("language", ["en", "zh-CN"], browserLanguage));
  setTheme(appearance.theme ?? preference("theme", ["system", "light", "dark"], "system"));
  const menu = byId("appearance");
  document.addEventListener("pointerdown", event => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  }, options);
  menu.addEventListener("keydown", event => {
    if (event.key === "Escape" && menu.open) {
      menu.open = false;
      menu.querySelector("summary").focus();
    }
  }, options);
  byId("theme").addEventListener("change", (event) => {
    setTheme(event.target.value);
    savePreference("theme", theme);
    onTheme();
  }, options);
  darkScheme.addEventListener("change", () => {
    setTheme();
    onTheme();
  }, options);
  byId("language").addEventListener("change", (event) => {
    savePreference("language", event.target.value);
    setLocale(event.target.value);
    onLanguage(locale);
  }, options);
  return onLanguage(locale);
}
