export function pairingCode() {
  const digits = [];
  // Reject the last six byte values so each digit has equal probability.
  while (digits.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(8))) {
      if (byte < 250) digits.push(byte % 10);
      if (digits.length === 8) break;
    }
  }
  return digits.join("");
}

export function widgetFile(template, origin) {
  if (template.split("__AIUSAGE_ORIGIN__").length !== 2) throw Error("Invalid widget template");
  return {
    name: "Abacat", icon: { color: "green", glyph: "chart-bar" },
    always_run_in_app: false, share_sheet_inputs: [],
    script: template.replace("__AIUSAGE_ORIGIN__", () => JSON.stringify(origin).slice(1, -1)),
  };
}

export async function setupWidget({ content, sheet, api, t, el, preview }) {
  if (location.protocol !== "https:") {
    content.textContent = t("请在 iPhone 上打开看板的 HTTPS 地址来配对。",
      "Open the HTTPS dashboard on your iPhone to pair.");
    return;
  }

  const path = "/widget/pairing";
  const active = () => content.isConnected && sheet.open;
  const [status, response] = await Promise.all([
    api(path), fetch(new URL("iphone-widget.txt", import.meta.url), { mode: "same-origin", redirect: "error" }),
  ]);
  const template = await response.text();
  if (!response.ok) throw Error("Invalid widget template");
  if (!active()) return;
  // The exported file is reusable. Pairing codes and credentials never enter it or a URL.
  const widget = widgetFile(template, location.origin);
  const { script } = widget;
  const file = new File([JSON.stringify(widget)], "Abacat.scriptable", { type: "application/octet-stream" });
  const url = URL.createObjectURL(file);
  const feedback = el("small", "");
  feedback.setAttribute("role", "status");
  function report(message, failed = false) {
    feedback.textContent = message;
    feedback.classList.toggle("failure", failed);
  }
  function reportFailure(error) {
    if (error.status === 429) report(t("操作太频繁，请稍后再试。", "Too many attempts. Try again later."), true);
    else if (error.name !== "AbortError") report(t("操作失败，请重试。", "Couldn’t complete the action. Try again."), true);
  }
  function action(label, fn, cls = "") {
    const button = el("button", "button " + cls, label);
    button.type = "button";
    button.addEventListener("click", async () => {
      report("");
      button.disabled = true;
      try { await fn(); }
      catch (error) { reportFailure(error); }
      finally { button.disabled = false; }
    });
    return button;
  }

  const app = el("a", "", "Scriptable");
  app.href = "https://apps.apple.com/app/id1405459188";
  app.target = "_blank";
  app.rel = "noreferrer";
  const download = el("a", "button", t("下载脚本", "Download script"));
  download.href = url;
  download.download = file.name;
  const share = navigator.share && navigator.canShare?.({ files: [file] })
    ? action(t("分享给 Scriptable", "Share to Scriptable"), () => navigator.share({ files: [file] })) : download;
  let isPaired = false, leaders = false;
  const copy = action(t("复制脚本", "Copy script"), async () => {
    await navigator.clipboard.writeText(script);
    report(isPaired ? t("已复制。在 Scriptable 编辑原脚本，全选替换并保存。",
      "Copied. Edit the existing script in Scriptable, replace all its text and save.")
      : t("已复制。在 Scriptable 点「+」，粘贴后命名为 Abacat。",
      "Copied. Tap + in Scriptable, paste, then name it Abacat."));
  });
  const install = el("p", "", t("1. 安装 ", "1. Install "), app,
    t("，导入 Abacat 脚本。", " and import the Abacat script."));
  const update = el("p", "", t("更新时，在 Scriptable 中替换原脚本，保留原名和配对。",
    "To update, replace the existing script in Scriptable. Keep its name and pairing."));
  const setup = el("section", "",
    install, update,
    el("div", "split", share, copy));

  let deadline = 0, expiry, poll, checking = false;
  const code = el("strong", "pairing-code");
  code.setAttribute("aria-live", "polite");
  const copyCode = action(t("复制配对码", "Copy code"), async () => {
    if (Date.now() >= deadline) return check();
    await navigator.clipboard.writeText(code.textContent.replace(" ", ""));
    if (Date.now() < deadline) report(t("已复制，运行 Abacat 后粘贴配对码。", "Copied. Run Abacat and paste the code."));
  });
  const run = el("a", "button primary", t("运行 Abacat", "Run Abacat"));
  run.href = "scriptable:///run/Abacat";
  run.rel = "noreferrer";
  const codeActions = el("div", "split", copyCode, run);
  const help = el("small", "");
  const pair = action(t("生成配对码", "Get pairing code"), async () => {
    const value = pairingCode();
    const expires = Date.now() + 300_000;
    await api(path, { method: "POST", body: { code: value, leaders: true } });
    if (!active()) return;
    deadline = expires;
    pair.hidden = true;
    if (Date.now() >= deadline) return check();
    code.textContent = value.slice(0, 4) + " " + value.slice(4);
    code.hidden = codeActions.hidden = false;
    help.textContent = t("配对码 5 分钟内有效，请勿分享。", "Valid for 5 minutes. Keep this code private.");
    expiry = setTimeout(check, deadline - Date.now());
    poll = setTimeout(check, 4000);
  }, "primary");
  const connect = el("section", "",
    el("p", "", t("2. 在 Scriptable 运行 Abacat，输入配对码。", "2. Run Abacat in Scriptable and enter the code.")),
    pair, code, codeActions, help);
  const revoke = action(t("取消配对", "Unpair"), async () => {
    await api(path, { method: "DELETE" });
    paired({ paired: false });
    report(t("已取消配对。", "Widget unpaired."));
  }, "quiet revoke");
  const connected = el("strong", "paired");
  const toggle = action("", async () => {
    const result = await api(path, { method: "PATCH", body: { leaders: !leaders } });
    if (!active()) return;
    paired(result);
    if (!result.paired) report(t("配对已失效，请重新配对。", "Pairing expired. Pair again."), true);
  });
  const access = el("div", "split", connected, toggle);
  const add = el("section", "");
  const privacy = el("small", "");
  function clearCode() {
    clearTimeout(expiry);
    clearTimeout(poll);
    code.textContent = "";
    code.hidden = codeActions.hidden = true;
  }
  function paired({ paired: yes, leaders: enabled = false }) {
    isPaired = yes;
    leaders = enabled;
    deadline = 0;
    clearCode();
    report("");
    install.hidden = share.hidden = connect.hidden = yes;
    update.hidden = access.hidden = revoke.hidden = !yes;
    connected.textContent = enabled ? t("已配对 · 含排名", "Paired · Rankings on")
      : t("已配对 · 仅合计", "Paired · Totals only");
    toggle.textContent = enabled ? t("关闭排名", "Hide rankings") : t("开启排名", "Show rankings");
    const totalsOnly = yes && !enabled;
    for (const row of preview?.querySelectorAll(".widget-leader") ?? []) row.hidden = totalsOnly;
    privacy.textContent = totalsOnly
      ? t("开启后，锁屏还会显示 Token 用量最高的 Agent 和它的第一名模型。",
        "Show rankings to share your top agent and its top model on the Lock Screen.")
      : t("汇总可见设备的 Token。锁屏上也能看到第一名 Agent 和它的第一名模型。",
        "Tokens across visible devices. Your top agent and its top model are visible on the Lock Screen.");
    pair.hidden = false;
    help.textContent = t("一次可配对一部手机。", "Pair one phone at a time.");
    add.textContent = (yes ? "" : "3. ") + t(
      "长按锁屏 → 自定义 → 锁定屏幕 → 添加小组件。选 Scriptable 长方形，轻点它并选择 Abacat。",
      "Hold the Lock Screen, tap Customize → Lock Screen → Add Widgets. Add the Scriptable rectangle, tap it and select Abacat.");
  }
  async function check() {
    clearTimeout(poll);
    if (!active() || !deadline) return;
    const expected = deadline;
    const expired = Date.now() >= expected;
    if (expired && !code.hidden) {
      clearCode();
      help.textContent = "";
      report("");
    }
    if (document.hidden || checking) return;
    checking = true;
    try {
      const result = await api(path);
      if (!active() || deadline !== expected) return;
      if (result.paired) return paired(result);
      if (expired) {
        paired(result);
        return report(t("配对码已过期，请重新生成。", "Code expired. Get a new one."), true);
      }
    } catch (error) {
      if (expired && active() && deadline === expected) reportFailure(error);
    } finally { checking = false; }
    if (!active() || deadline !== expected || document.hidden) return;
    // A poll started before expiry can miss a claim made in the last few seconds.
    if (!expired && Date.now() >= expected) return check();
    poll = setTimeout(check, 4000);
  }
  document.addEventListener("visibilitychange", check);
  sheet.addEventListener("close", () => {
    deadline = 0;
    clearCode();
    document.removeEventListener("visibilitychange", check);
    URL.revokeObjectURL(url);
  }, { once: true });
  paired(status);
  content.classList.add("widget-setup");
  content.replaceChildren(preview ? el("div", "widget-overview", preview, privacy) : privacy,
    access, setup, connect, feedback, add, revoke);
}
