import { pairingCode } from "./widget-setup.mjs";

const lifetime = 300_000;

// Load once with the scan dialog, keeping its styles off the dashboard's critical path.
await new Promise((resolve, reject) => {
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = new URL("mobile-link.css", import.meta.url).href;
  stylesheet.onload = resolve;
  stylesheet.onerror = reject;
  document.head.append(stylesheet);
});

function draw(canvas, matrix) {
  // Leave four white modules on each side so a phone can find the edges.
  const cell = 10;
  canvas.width = canvas.height = (matrix.length + 8) * cell;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#0b1b17";
  matrix.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] === "1") ctx.fillRect((x + 4) * cell, (y + 4) * cell, cell, cell);
    }
  });
}

function element(tag, text = "", cls = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function qrPanel(title, description) {
  const section = element("section");
  const canvas = element("canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", title);
  const time = element("p", "", "mobile-link-time");
  section.append(element("h3", title), element("p", description), canvas, time);
  return { section, canvas, time, deadline: 0 };
}

function connectionGuide(t) {
  const guide = element("article", "", "mobile-link-guide");
  guide.id = "mobile-link-guide";
  guide.hidden = true;
  guide.append(
    element("p", t("请保持看板运行，并使用手机信任的 HTTPS 证书。",
      "Keep the dashboard running and use an HTTPS certificate your phone trusts.")),
    element("h3", t("有公网域名", "Public domain")),
    element("p", t("用自己的域名配置 HTTPS 看板。手机连 Wi-Fi 或用流量都能刷新。",
      "Set up HTTPS on your public domain. You can refresh over Wi-Fi or cellular data.")),
    element("h3", t("没有公网域名，用 Tailscale", "Tailscale without a public domain")),
    element("p", t("电脑和手机加入同一个 Tailscale 网络。在电脑上用 Tailscale Serve 生成 HTTPS 地址，设为看板的 --origin，再用该地址打开看板扫码。",
      "Join both devices to the same Tailscale network. On the computer, use Tailscale Serve to get an HTTPS URL. Set it as the dashboard’s --origin and open that URL to scan.")),
    element("h3", t("只在同一局域网使用", "Local network only")),
    element("p", t("为看板配置内网 HTTPS 地址。手机连上主机所在的 Wi-Fi 就能刷新，离开后暂停更新。",
      "Set up a local HTTPS address. Refreshes pause when your phone leaves the host’s network.")),
    element("p", t("小组件离线时只显示当天最后一次更新的用量。跨天后，刷新成功才会显示用量。",
      "Offline, the widget shows the last update from the same day. After midnight, usage stays hidden until the next successful refresh.")),
  );
  return guide;
}

export function openMobileLink() {
  const t = (zh, en) => document.documentElement.lang === "zh-CN" ? zh : en;
  // An external dashboard session is served only on the configured HTTPS origin.
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const canScan = location.protocol === "https:" && !loopback;
  const port = loopback && location.port ? location.port : "8400";
  const modal = element("dialog", "", "mobile-link");
  modal.setAttribute("aria-labelledby", "mobile-link-title");
  const scanTitle = t("手机扫码", "Scan on phone");
  const guideTitle = t("连接说明", "Connection guide");
  const title = element("h2", scanTitle);
  title.id = "mobile-link-title";
  const toggle = element("button", guideTitle, "mobile-link-toggle");
  toggle.type = "button";
  const close = element("button", t("关闭", "Close"), "button quiet");
  close.type = "button";
  close.autofocus = true;
  close.onclick = () => modal.close();
  const header = element("div", "", "mobile-link-header");
  header.append(title, toggle, close);

  const dashboard = qrPanel(t("看用量 · 手机看板", "View usage · Mobile dashboard"),
    t("扫码打开看板，按提示登录。", "Scan to open. Sign in if prompted."));
  const widget = qrPanel(t("装小组件 · Scriptable", "Install widget · Scriptable"),
    t("先装 Scriptable，再扫码下载脚本。", "Install Scriptable, then scan for the script."));
  const panels = [dashboard, widget];
  const grid = element("div", "", "mobile-link-panels");
  grid.append(...panels.map(panel => panel.section));

  const hint = element("p", "", "mobile-link-hint");
  hint.classList.toggle("needs-https", !canScan);
  const viewGuide = element("button", t("查看连接说明", "View connection guide"), "mobile-link-toggle");
  viewGuide.type = "button";
  hint.append(
    t("无公网域名？电脑和手机都装上 Tailscale，在电脑上运行 ", "No public domain? Install Tailscale on both devices and run "),
    element("code", `tailscale serve --bg ${port}`),
    t(" 获取 HTTPS 地址。", " on your computer for HTTPS. "),
    viewGuide,
  );

  const status = element("p", "", "mobile-link-status");
  status.setAttribute("role", "status");
  const retry = element("button", t("重新生成二维码", "Generate QR codes again"), "button");
  retry.type = "button";
  const controller = new AbortController();
  const request = { credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store",
    signal: controller.signal };
  let timer;

  function clearQR(panel) {
    panel.canvas.width = 0;
    panel.canvas.hidden = true;
    panel.time.hidden = true;
    panel.deadline = 0;
  }

  function tick() {
    let expired = false;
    for (const panel of panels) {
      if (!panel.deadline) continue;
      const left = Math.ceil((panel.deadline - Date.now()) / 1000);
      if (left <= 0) {
        clearQR(panel);
        expired = true;
      } else {
        const time = Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
        panel.time.textContent = t(time + " 后失效", "Expires in " + time);
      }
    }
    if (expired) {
      status.textContent = t("二维码已过期。", "QR codes expired.");
      retry.hidden = false;
    }
    if (panels.every(panel => !panel.deadline)) clearInterval(timer);
  }

  async function issue() {
    clearInterval(timer);
    panels.forEach(clearQR);
    status.textContent = t("正在生成二维码…", "Generating QR codes…");
    retry.hidden = true;
    const start = Date.now();
    try {
      const response = await fetch("/api/v1/mobile-link", { ...request, method: "POST" });
      if (!modal.open) return;
      if (response.status === 401) return location.reload();
      hint.classList.toggle("needs-https", response.status === 403);
      if (!response.ok) throw Error();
      const result = await response.json();
      if (!modal.open) return;
      const serverTime = Date.parse(response.headers.get("Date")) || start;
      panels.forEach((panel, index) => {
        const { matrix, expiresAt } = index === 0 ? result : result.widget;
        if (!Array.isArray(matrix) || !matrix.length || !Number.isFinite(expiresAt)) throw Error();
        panel.deadline = start + Math.min(lifetime, expiresAt - serverTime);
        draw(panel.canvas, matrix);
        panel.canvas.hidden = panel.time.hidden = false;
      });
      status.textContent = "";
      timer = setInterval(tick, 1000);
      tick();
    } catch {
      if (!modal.open) return;
      panels.forEach(clearQR);
      status.textContent = t("生成二维码失败，请重试。", "Couldn’t generate QR codes. Try again.");
      retry.hidden = false;
    }
  }

  const pair = element("button", t("生成配对码", "Get pairing code"), "button primary");
  pair.type = "button";
  const code = element("strong", "", "pairing-code");
  code.setAttribute("aria-live", "polite");
  code.hidden = true;
  const pairingHelp = element("p", t("新手机配对后会替换旧手机。", "Pairing a new phone replaces the previous one."));
  const pairingStatus = element("p", "", "mobile-link-status");
  pairingStatus.setAttribute("role", "status");
  const pairing = element("div", "", "mobile-link-pairing");
  const instructions = element("div");
  instructions.append(element("strong", t("首次配对小组件", "First-time widget setup")), pairingHelp, pairingStatus);
  pairing.append(instructions, pair, code);

  let expiry;
  function clearCode(message) {
    clearTimeout(expiry);
    code.textContent = "";
    code.hidden = true;
    pair.hidden = false;
    pairingStatus.textContent = message;
  }

  pair.onclick = async () => {
    pair.disabled = true;
    pairingStatus.textContent = "";
    try {
      const value = pairingCode();
      const deadline = Date.now() + lifetime;
      const response = await fetch("/api/v1/widget/pairing", {
        ...request, method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: value, leaders: true }),
      });
      if (!modal.open) return;
      if (response.status === 401) return location.reload();
      if (response.status === 429) {
        pairingStatus.textContent = t("操作太频繁，请稍后再试。", "Too many attempts. Try again later.");
        return;
      }
      if (!response.ok) throw Error();
      const expired = () => clearCode(t("配对码已过期，请重新生成。", "Code expired. Get a new one."));
      if (Date.now() >= deadline) return expired();
      code.textContent = value.slice(0, 4) + " " + value.slice(4);
      code.hidden = false;
      pair.hidden = true;
      pairingStatus.textContent = t("在 Scriptable 运行 Abacat，5 分钟内输入配对码。请勿分享。",
        "Run Abacat in Scriptable. Enter the code within 5 minutes. Keep it private.");
      expiry = setTimeout(expired, deadline - Date.now());
    } catch {
      if (modal.open) pairingStatus.textContent = t("生成配对码失败，请重试。", "Couldn’t generate a pairing code. Try again.");
    } finally {
      pair.disabled = false;
    }
  };

  retry.onclick = issue;
  modal.onclick = event => {
    if (event.target !== modal) return;
    const { left, top, right, bottom } = modal.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) modal.close();
  };
  modal.onclose = () => {
    controller.abort();
    clearInterval(timer);
    panels.forEach(clearQR);
    clearCode("");
    modal.remove();
    document.getElementById("phone-qr")?.focus();
  };
  const actions = element("div", "", "mobile-link-actions");
  actions.append(status, retry);
  const scan = element("div");
  if (canScan) scan.append(grid, hint, actions, pairing);
  else scan.append(hint);
  const guide = connectionGuide(t);
  const backTitle = canScan ? t("返回二维码", "Back to QR codes") : t("返回", "Back");
  let returnFocus = toggle;
  function showGuide(open, trigger = toggle) {
    if (open) returnFocus = trigger;
    scan.hidden = open;
    guide.hidden = !open;
    title.textContent = open ? guideTitle : scanTitle;
    toggle.textContent = open ? backTitle : guideTitle;
    for (const button of [toggle, viewGuide]) button.setAttribute("aria-expanded", String(open));
    modal.scrollTop = 0;
    (open ? toggle : returnFocus).focus();
  }
  for (const button of [toggle, viewGuide]) {
    button.setAttribute("aria-controls", guide.id);
    button.setAttribute("aria-expanded", "false");
    button.onclick = () => showGuide(guide.hidden, button);
  }
  modal.oncancel = event => {
    if (guide.hidden) return;
    event.preventDefault();
    showGuide(false);
  };
  modal.append(header, scan, guide);
  document.body.append(modal);
  modal.showModal();
  if (canScan) issue();
}
