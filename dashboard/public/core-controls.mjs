function issue(error, fallback) {
  const advice = languageSpecificError(error);
  const detail = advice || fallback;
  return error?.requestId ? `${detail} ${t("请求编号", "Request ID")} ${error.requestId}` : detail;
}

function languageSpecificError(error) {
  if (!error?.detail || error.status < 500 || !error.code) return "";
  if (locale !== "zh-CN") return error.detail;
  const messages = {
    DEVICE_SETTINGS_INVALID: "请检查看板状态目录中的 devices.json。",
    LEDGER_UNAVAILABLE: "请检查 ledger.sqlite3，并运行 abacat ledger status。",
    PEER_CONFIG_INVALID: "请检查 peers.json，并运行 abacat peers。",
    PRICE_CACHE_INVALID: "请检查 pricing-cache.json，再在看板刷新价格。",
    SNAPSHOT_UNAVAILABLE: "请检查看板状态目录中的 JSON 快照。",
  };
  return messages[error.code] ?? "";
}

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

function button(label, action, accessibleName) {
  const element = node("button", "button quiet", label);
  element.type = "button";
  if (accessibleName) element.setAttribute("aria-label", accessibleName);
  element.addEventListener("click", () => action(element));
  return element;
}

function appendCopy(container, value, label = t("复制", "Copy")) {
  const code = node("code", null, value);
  let reset;
  const copy = button(label, async () => {
    const feedback = (message) => {
      if (!container.closest("dialog")) {
        notify(message);
        return;
      }
      copy.textContent = message;
      clearTimeout(reset);
      reset = setTimeout(() => { copy.textContent = label; }, 3500);
    };
    try {
      await navigator.clipboard.writeText(value);
      feedback(t("已复制。", "Copied."));
    } catch {
      const selection = getSelection();
      const range = document.createRange();
      range.selectNodeContents(code);
      selection.removeAllRanges();
      selection.addRange(range);
      feedback(t("已选中文本，请手动复制。", "Text selected. Copy it manually."));
    }
  });
  container.append(code, copy);
}

function showCommand(container, value) {
  container.replaceChildren();
  appendCopy(container, value, t("复制命令", "Copy command"));
}

function setCallout(id, message) {
  const callout = byId(id);
  callout.querySelector("p").textContent = message;
  callout.hidden = !message;
}

function setFieldError(form, message) {
  showMessage(form.querySelector(".field-error"), message);
}

function setBusy(form, busy) {
  form.setAttribute("aria-busy", String(busy));
  for (const element of form.elements) element.disabled = busy;
}
