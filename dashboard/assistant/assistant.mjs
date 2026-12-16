import { messages } from "./messages.mjs";

const $ = (id) => document.getElementById(id);
const textPattern = /^[A-Za-z0-9_-]{43}$/;
const theme = matchMedia("(prefers-color-scheme: dark)");
const languageControl = $("language");
const appControl = $("source-id");
const candidateControl = $("candidate");
const workspace = $("workspace");
const codeControl = $("code");
const originControl = $("origin");
const controls = workspace.querySelectorAll("button, input, select");

let language = navigator.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
let launchToken = location.hash.slice(1);
// The browser launch grants one request. The resulting session stays in this tab's memory.
history.replaceState(null, "", location.pathname);
let sessionToken = "";
let state, toolList = [], agents = [];
let busy = false, expired = false, selection, expiresAt, timer, sourceInfo;
let notice, warning, problem;

function t(key) {
  return messages[language][key] ?? messages.en[key] ?? messages[language].ASSISTANT_ACTION_FAILED;
}

function syncTheme() {
  document.documentElement.dataset.theme = theme.matches ? "dark" : "light";
}

function refreshMessages() {
  for (const [id, key] of [["notice", notice], ["error", problem]]) {
    $(id).hidden = !key;
    $(id).textContent = key ? t(key) : "";
  }
  $("notice").toggleAttribute("data-warning", warning === true);
}

function announce(key = "", error = "", caution = false) {
  notice = key;
  problem = error;
  warning = caution;
  refreshMessages();
}

function applyLocks() {
  const directory = toolList.find((tool) => tool.id === appControl.value)?.kind ?? "directory";
  $("pick").textContent = t(directory);
  for (const control of controls) control.disabled = busy;
  $("done").disabled = busy;
  $("pick").disabled = busy || !appControl.value;
  $("save-source").disabled = busy || !appControl.value || !(selection || candidateControl.value);
  $("picked").hidden = !selection;
  workspace.setAttribute("aria-busy", String(busy));
}

function showAgents() {
  const list = $("sources-list");
  const known = new Map(toolList.map(({ id, label }) => [id, label]));
  const sorted = agents.filter(({ id }) => known.has(id))
    .sort((a, b) => known.get(a.id).localeCompare(known.get(b.id), language, { numeric: true }));
  list.replaceChildren(...sorted.map(({ id, status, reason }) => {
    const row = document.createElement("li");
    const indicator = document.createElement("span");
    indicator.className = "indicator";
    indicator.dataset.state = status;
    indicator.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.textContent = known.get(id);
    const label = document.createElement("span");
    label.className = "state";
    label.textContent = t(reason ?? status);
    row.append(indicator, name, label);
    return row;
  }));
  list.hidden = !sorted.length;
  $("sources-status").textContent = sourceInfo ? t(sourceInfo) : !sorted.length ? t("noSources") : "";
  $("sources-status").hidden = !$("sources-status").textContent;
}

function updateTools() {
  const current = appControl.value;
  const sorted = [...toolList].sort((a, b) =>
    a.label.localeCompare(b.label, language, { numeric: true, sensitivity: "base" }));
  appControl.replaceChildren(new Option(t("chooseApp"), ""),
    ...sorted.map(({ id, label }) => new Option(label, id)));
  appControl.value = sorted.some(({ id }) => id === current) ? current : "";
}

function showState() {
  if (!state) return;
  $("setup").hidden = state.linked;
  $("connected").hidden = !state.linked;
  $("linked-origin").textContent = state.origin ?? "—";
  $("linked-history").textContent = state.history === "all" ? t("historyAll") :
    state.since ? t("historySince").replace("{date}", state.since) : t("historyToday");
  const autoStatus = state.schedulerIssue === "AUTO_SYNC_UNAVAILABLE" ? "automaticUnavailable" :
    state.autoSync ? "automaticOn" : "automaticOff";
  $("linked-auto").textContent = t(autoStatus);
  $("toggle-auto").textContent = t(state.autoSync ? "pause" : "resume");
  $("last-sync").textContent = state.lastSync
    ? new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" })
      .format(new Date(state.lastSync))
    : t("noSync");
}

function localize() {
  document.documentElement.lang = language;
  document.title = t("title") + " · " + t("brand");
  for (const node of document.querySelectorAll("[data-text]")) node.textContent = t(node.dataset.text);
  for (const field of document.querySelectorAll("[data-placeholder]")) field.placeholder = t(field.dataset.placeholder);
  updateTools();
  showState();
  showAgents();
  applyLocks();
  refreshMessages();
}

function finish(key) {
  clearTimeout(timer);
  expired = true;
  sessionToken = "";
  codeControl.value = "";
  candidateControl.value = "";
  workspace.hidden = true;
  $("done").hidden = true;
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close("cancel");
  announce(key);
  $("title").focus();
}

function checkExpiry() {
  clearTimeout(timer);
  if (!expiresAt || busy || expired) return;
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) finish("expired");
  else timer = setTimeout(checkExpiry, remaining);
}

async function post(route, body = {}, token = sessionToken) {
  let res;
  try {
    res = await fetch("/api/" + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Abacat-Assistant": token },
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
  } catch {
    throw Error("ASSISTANT_FORBIDDEN");
  }
  const result = await res.json();
  if (!res.ok) throw Error(result.error);
  if (Number.isFinite(result.expiresAt)) expiresAt = result.expiresAt;
  checkExpiry();
  return result;
}

async function run(action, working = "") {
  if (busy || expired) return;
  busy = true;
  applyLocks();
  announce(working);
  try {
    await action();
  } catch (error) {
    if (error.message === "ASSISTANT_FORBIDDEN") finish("expired");
    else announce("", error.message);
  } finally {
    busy = false;
    applyLocks();
    checkExpiry();
  }
}

function updateState(result, done = "") {
  state = result.state;
  agents = state.agents.length ? state.agents : agents;
  showState();
  showAgents();
  const caution = state.pending ? state.lastError ?? "DEVICE_LINKED_UPLOAD_PENDING" :
    state.warning ?? state.schedulerIssue;
  announce(caution ?? done, "", Boolean(caution));
}

async function refreshSources() {
  sourceInfo = "checking";
  showAgents();
  try {
    ({ agents } = await post("sources"));
    sourceInfo = "";
  } catch (error) {
    if (error.message === "ASSISTANT_FORBIDDEN") throw error;
    sourceInfo = "sourcesUnavailable";
  }
  showAgents();
}

function confirm(id) {
  const dialog = $(id);
  return new Promise((resolve) => {
    dialog.returnValue = "cancel";
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
    dialog.showModal();
  });
}

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function initialize() {
  if (!textPattern.test(launchToken)) return finish("expired");
  const launch = launchToken;
  launchToken = "";
  sessionToken = newToken();
  await run(async () => {
    await post("session", { token: sessionToken }, launch);
    const result = await post("status");
    toolList = result.tools;
    updateTools();
    updateState(result);
    workspace.hidden = false;
    $("done").hidden = false;
    await refreshSources();
  }, "starting");
}

languageControl.value = language;
languageControl.addEventListener("change", () => {
  language = languageControl.value;
  localize();
});
theme.addEventListener("change", syncTheme);
syncTheme();
localize();

for (const field of [originControl, codeControl]) {
  field.addEventListener("paste", (event) => {
    const pasted = event.clipboardData?.getData("text/plain");
    if (!pasted) return;
    const [address, code, ...rest] = pasted.trim().split(/\r?\n/);
    if (rest.length || !/^https:\/\/[^\s]+$/i.test(address) || !textPattern.test(code ?? "")) return;
    event.preventDefault();
    originControl.value = address;
    codeControl.value = code;
  });
}

$("connect-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const fields = {
    origin: originControl.value,
    code: codeControl.value,
    history: event.currentTarget.querySelector("input:checked[name=history]").value,
    autoSync: $("auto").checked,
    name: $("device-name").value,
  };
  run(async () => {
    let polling = true;
    const checkProgress = async () => {
      if (!polling) return;
      try {
        const { progress } = await post("progress");
        if (polling && progress && notice !== progress) announce(progress);
      } catch {}
      if (polling) setTimeout(checkProgress, 750);
    };
    setTimeout(checkProgress, 750);
    let result;
    try {
      result = await post("connect", fields);
    } finally {
      polling = false;
    }
    updateState(result);
    if (state.linked) {
      codeControl.value = "";
      $("connected-title").focus();
    }
    await refreshSources();
  }, "connecting");
});

$("sync").addEventListener("click", () => run(async () => {
  updateState(await post("sync"), "synced");
  await refreshSources();
}, "syncing"));

$("toggle-auto").addEventListener("click", () => run(async () => {
  updateState(await post("automatic", { enabled: !state.autoSync }), "automaticSaved");
}));

$("disconnect").addEventListener("click", async () => {
  if (await confirm("disconnect-dialog")) {
    await run(async () => updateState(await post("disconnect"), "disconnected"));
    if (!state.linked && !expired) originControl.focus();
  }
});

$("done").addEventListener("click", () => run(async () => {
  await post("close");
  finish("closed");
}));

function clearSelection() {
  selection = undefined;
  applyLocks();
}

appControl.addEventListener("change", () => {
  candidateControl.value = "";
  clearSelection();
});

candidateControl.addEventListener("input", clearSelection);

$("pick").addEventListener("click", () => run(async () => {
  selection = undefined;
  try {
    const result = await post("source-selection", { id: appControl.value, language: language });
    if (result.selected) {
      selection = result;
      candidateControl.value = "";
      $("manual-source").open = false;
    }
  } catch (error) {
    if (error.message === "PICKER_UNAVAILABLE") $("manual-source").open = true;
    throw error;
  }
}));

$("source-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const id = appControl.value;
  run(async () => {
    if (!selection) selection = await post("source-selection", { id, candidate: candidateControl.value });
    if (selection.outsideHome && !await confirm("source-dialog")) {
      await post("source-cancel");
      selection = undefined;
      return;
    }
    try {
      await post("source-authorization", { id, confirmOutside: selection.outsideHome });
    } finally {
      selection = undefined;
    }
    candidateControl.value = "";
    $("source-editor").open = false;
    $("manual-source").open = false;
    await refreshSources();
    announce("saved");
  });
});

initialize();
