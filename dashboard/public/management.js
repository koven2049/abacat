export function createManagement({ api, appendCopy, button, issue, node, notify, setBusy, setFieldError, signOut, t, timeText }) {
  let version = 0;
  let activeDialog;
  let pendingDeviceAction;
  let displayedDevices, displayedTokens;
  let loading;

  function action(label, callback, primary = false) {
    const control = button(label, callback);
    control.className = `button${primary ? " primary" : ""}`;
    return control;
  }

  function openDialog(title, anchor) {
    activeDialog?.close();
    const dialog = node("dialog", "manage-dialog");
    const heading = node("h2", null, title);
    heading.id = "management-dialog-title";
    dialog.setAttribute("aria-labelledby", heading.id);
    dialog.append(heading);
    document.body.append(dialog);
    activeDialog = dialog;
    dialog.addEventListener("close", () => {
      dialog.replaceChildren();
      dialog.remove();
      if (activeDialog === dialog) activeDialog = undefined;
      if (anchor.isConnected && !anchor.closest("[hidden]")) anchor.focus();
    });
    return dialog;
  }

  function labeledInput(id, label, options) {
    const field = node("label");
    field.htmlFor = id;
    field.append(label);
    const input = Object.assign(node("input"), { id, name: id, ...options });
    field.append(input);
    return field;
  }

  function dialogForm(dialog, submitText, fields, submit) {
    const form = node("form");
    form.append(...fields);
    const message = node("p", "field-error");
    message.setAttribute("role", "alert");
    message.hidden = true;
    const actions = node("div", "dialog-actions");
    const send = node("button", "button primary", submitText);
    send.type = "submit";
    actions.append(action(t("取消", "Cancel"), () => dialog.close()), send);
    form.append(message, actions);
    dialog.append(form);
    dialog.addEventListener("cancel", (event) => {
      if (!form.hidden && form.getAttribute("aria-busy") === "true") event.preventDefault();
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      setBusy(form, true);
      setFieldError(form, "");
      try {
        await submit(data, form);
      } catch (error) {
        if (error.status !== 401 && dialog.open) setFieldError(form, issue(error,
          error.status === 400 ? t("请检查所填内容。", "Check the information you entered.")
            : t("操作失败，请重试。", "The action failed. Try again.")));
      } finally {
        setBusy(form, false);
      }
    });
    dialog.showModal();
  }

  function copyField(value, label) {
    const block = node("div", "command");
    appendCopy(block, value, label);
    return block;
  }

  function showResult(dialog, form, ...content) {
    if (!dialog.open) return;
    form.hidden = true;
    const footer = node("div", "dialog-actions");
    const done = action(t("完成", "Done"), () => {
      dialog.replaceChildren();
      dialog.close();
    }, true);
    footer.append(done);
    dialog.append(...content, footer);
    done.focus();
  }

  const enrollmentPath = "/devices/enrollment";
  const enrollmentHttps = () => t("请用看板的 HTTPS 地址打开此页面，再连接设备。",
    "Open this page at the dashboard’s HTTPS address, then connect the device.");
  const remoteAgentNames = new Map(Object.entries({
    antigravity: "Antigravity", claude: "Claude Code", codex: "Codex", dsh: "DSH", kimi: "Kimi Work",
    opencode: "OpenCode", pi: "pi", qoder: "Qoder", workbuddy: "WorkBuddy", zcode: "ZCode",
  }));

  function remoteAgents(agents) {
    if (!Array.isArray(agents)) return null;
    const labels = new Map([
      ["ok", t("可读取", "Readable")], ["empty", t("无用量", "No usage")], ["blocked", t("无法读取", "Unavailable")],
    ]);
    const statuses = new Map(agents.map(({ id, status }) => [id, status]));
    const list = node("ul", "remote-agents");
    for (const [id, name] of remoteAgentNames) {
      const label = labels.get(statuses.get(id));
      if (label) list.append(node("li", null, `${name} · ${label}`));
    }
    return list.childElementCount ? list : null;
  }

  function enrollmentFields() {
    const name = labeledInput("enroll-name", t("设备名称（选填）", "Device name (optional)"),
      { maxLength: 80, autofocus: true, autocomplete: "off" });
    const history = node("label", "enrollment-history");
    const select = Object.assign(node("select"), { name: "enroll-history" });
    select.append(
      Object.assign(node("option", null, t("全部历史", "All history")), { value: "all" }),
      Object.assign(node("option", null, t("从今天起", "From today")), { value: "today" }),
    );
    history.append(t("历史用量", "Usage history"), select);
    const auto = node("label", "enrollment-auto-sync");
    auto.append(Object.assign(node("input"), { type: "checkbox", name: "enroll-auto-sync", checked: true }),
      t("每 15 分钟自动同步", "Sync every 15 minutes"));
    return [name, history, auto];
  }

  function enrollmentSetup({ origin, code, expiresAt, history, autoSync }, replacement) {
    const setup = node("div", "enrollment-setup");
    function valueField(caption, value, copyLabel) {
      const group = node("div", "enrollment-value");
      group.append(node("p", null, caption), copyField(value, copyLabel));
      return group;
    }
    const expiry = node("p", "muted");
    expiry.append(`${t("有效至", "Expires")} `, timeText(expiresAt));
    const feedback = node("p", "muted enrollment-copy-feedback");
    feedback.setAttribute("role", "status");
    const copy = action(t("复制接入信息", "Copy connection details"), async () => {
      try {
        await navigator.clipboard.writeText(`${origin}\n${code}`);
        feedback.textContent = t("已复制接入信息。", "Connection details copied.");
      } catch {
        feedback.textContent = t("无法复制接入信息。请分别复制看板地址和接入码。",
          "Couldn’t copy the connection details. Copy the address and code separately.");
      }
    }, true);
    // A fresh --today would replace the existing cutoff when reauthorizing.
    const flags = replacement ? "" : `${history === "today" ? " --today" : ""}${autoSync === false ? " --manual" : ""}`;
    const command = node("details", "enrollment-command");
    command.append(node("summary", null, t("命令行方式", "Command-line setup")),
      node("p", null, t("在已解压的 ZIP 目录中运行命令，然后按提示粘贴接入码。",
        "Run the command from the extracted ZIP folder, then paste the code at the prompt.")),
      copyField(`node bin/abacat.js enroll "${origin}"${flags}`, t("复制命令", "Copy command")));
    const instructions = replacement
      ? t("在原设备上打开账房猫连接助手，一次粘贴下方接入信息。",
        "Open the Abacat Connection Assistant on the existing device and paste the connection details in one step.")
      : t("在新电脑上打开账房猫连接助手，一次粘贴下方接入信息。",
        "Open the Abacat Connection Assistant on your new computer and paste the connection details in one step.");
    setup.append(
      node("p", null, instructions), copy, feedback,
      valueField(t("看板地址", "Dashboard address"), origin, t("复制地址", "Copy address")),
      valueField(t("一次性接入码", "One-time code"), code, t("复制接入码", "Copy code")), expiry, command,
    );
    return setup;
  }

  function showEnrollment(dialog, form, result, signal, { onChange, replacement }) {
    if (!dialog.open) return;
    const { origin, code, expiresAt, requestId } = result;
    const address = new URL(origin);
    if (address.protocol !== "https:" || address.origin !== origin ||
        !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(address.hostname) ||
        typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code) || typeof requestId !== "string" || !requestId ||
        !Number.isFinite(Date.parse(expiresAt))) throw Error("Invalid enrollment receipt");

    form.hidden = true;
    const labels = {
      pending: t("等待设备授权", "Waiting for authorization"),
      linked: t("已授权，等待首次同步", "Authorized. Waiting for first sync"),
      synced: t("已收到首次同步", "First sync received"),
      empty: t("已连接，暂无可同步用量", "Connected. No usage to sync yet"),
    };
    const status = node("p", "enrollment-status", labels.pending);
    status.setAttribute("role", "status");
    status.tabIndex = -1;
    const setup = enrollmentSetup(result, replacement);
    const feedback = node("p", "field-error");
    feedback.setAttribute("role", "alert");
    feedback.hidden = true;
    const details = node("div", "enrollment-summary");
    const actions = node("div", "dialog-actions");
    const done = action(t("关闭", "Close"), () => dialog.close());
    const retry = action(t("重试", "Retry"), () => { void poll(); });
    retry.hidden = true;
    actions.append(retry, done);
    const panel = node("div", "enrollment-panel");
    panel.append(status, setup, details, feedback, actions);
    dialog.append(panel);
    status.focus();

    let linked = false;
    let nextPoll;
    const expiryTimer = setTimeout(eraseSetup, Math.max(0, Date.parse(expiresAt) - Date.now()));
    signal.addEventListener("abort", () => {
      clearTimeout(nextPoll);
      clearTimeout(expiryTimer);
    }, { once: true });
    dialog.addEventListener("close", () => {
      if (linked) onChange?.();
    }, { once: true });

    function eraseSetup() {
      clearTimeout(expiryTimer);
      if (setup.contains(document.activeElement)) status.focus();
      setup.replaceChildren();
      setup.remove();
    }

    function finish() {
      done.textContent = t("完成", "Done");
      done.classList.add("primary");
      if (document.activeElement === document.body) done.focus();
    }

    function update(receipt) {
      if (receipt.status === "expired") {
        eraseSetup();
        status.textContent = linked
          ? t("已授权。请在连接助手查看首次同步结果。", "Authorized. Check the first sync in the Connection Assistant.")
          : t("接入码已过期。", "The code expired.");
        if (linked) finish();
        else {
          const again = action(t("生成新接入码", "Generate new code"), () => {
            panel.remove();
            form.hidden = false;
            form.querySelector('button[type="submit"]').focus();
            form.requestSubmit();
          }, true);
          actions.prepend(again);
        }
        return;
      }
      if (!Object.hasOwn(labels, receipt.status)) throw Error("Invalid enrollment status");
      if (status.textContent !== labels[receipt.status]) status.textContent = labels[receipt.status];
      if (receipt.status !== "pending") {
        linked = true;
        eraseSetup();
        details.replaceChildren();
        if (receipt.name) details.append(node("p", null, receipt.name));
        const summary = remoteAgents(receipt.agents);
        if (summary) details.append(node("p", "muted", t("已识别的 Agent", "Detected agents")), summary);
      }
      if (receipt.status === "synced" || receipt.status === "empty") finish();
      else nextPoll = setTimeout(poll, 2000);
    }

    async function poll() {
      if (!dialog.open || signal.aborted) return;
      const fromRetry = retry === document.activeElement;
      retry.disabled = true;
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      const timeout = setTimeout(abort, 10_000);
      signal.addEventListener("abort", abort, { once: true });
      try {
        const receipt = await api(`${enrollmentPath}/${encodeURIComponent(requestId)}`, { signal: attempt.signal });
        if (!dialog.open || signal.aborted) return;
        feedback.hidden = true;
        if (fromRetry && document.activeElement === document.body) status.focus();
        retry.hidden = true;
        update(receipt);
      } catch (error) {
        if (!dialog.open || signal.aborted || error.status === 401) return;
        if (error.status === 404) {
          if (fromRetry && document.activeElement === document.body) status.focus();
          retry.hidden = true;
          feedback.hidden = true;
          update({ status: "expired" });
          return;
        }
        feedback.textContent = t("暂时无法查询连接状态，请重试。", "Connection status is temporarily unavailable. Try again.");
        feedback.hidden = retry.hidden = false;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        retry.disabled = false;
        if (fromRetry && dialog.open && !retry.hidden && document.activeElement === document.body) retry.focus();
      }
    }
    void poll();
  }

  function enroll(anchor, options = {}) {
    const { replacement } = options;
    const dialog = openDialog(replacement ? t("重新授权", "Reauthorize") : t("添加设备", "Add device"), anchor);
    dialog.classList.add("enrollment-dialog");
    if (location.protocol !== "https:") {
      const footer = node("div", "dialog-actions");
      footer.append(action(t("关闭", "Close"), () => dialog.close()));
      dialog.append(node("p", "field-error", enrollmentHttps()), footer);
      dialog.showModal();
      return;
    }
    const controller = new AbortController();
    dialog.addEventListener("close", () => controller.abort(), { once: true });
    const fields = replacement ? [node("p", null, replacement.name), node("p", "muted", t(
      "此设备重新授权后，旧授权将失效。设备名称和历史用量会保留。",
      "The previous authorization will expire once this device is authorized again. Its name and usage history will be kept."))]
      : enrollmentFields();
    dialogForm(dialog, t("生成接入码", "Generate code"), fields, async (data, form) => {
      const name = String(data.get("enroll-name") ?? "").trim();
      const body = replacement ? { replaceId: replacement.id } : {
        ...(name ? { name } : {}), history: data.get("enroll-history"), autoSync: data.has("enroll-auto-sync"),
      };
      try {
        const result = await api(enrollmentPath, { method: "POST", body, signal: controller.signal });
        showEnrollment(dialog, form, result, controller.signal, options);
      } catch (error) {
        if (!dialog.open || controller.signal.aborted || error.status === 401) return;
        let message = t("无法生成接入码，请重试。", "Couldn’t generate the code. Try again.");
        if (error.code === "ENROLLMENT_HTTPS_REQUIRED" || (!replacement && error.status === 409)) {
          message = enrollmentHttps();
        } else if (error.status === 429) {
          message = t("请等待旧接入码过期后重试。", "Wait for earlier codes to expire, then try again.");
        } else if (replacement && error.status === 404) {
          message = t("设备授权已变更。请关闭此窗口并刷新设备列表。",
            "The device authorization has changed. Close this dialog and refresh the device list.");
        }
        setFieldError(form, message);
      }
    });
  }

  function issueToken(anchor, view) {
    const dialog = openDialog(t("创建令牌", "Create token"), anchor);
    const label = labeledInput("token-name", t("名称", "Name"), { required: true, maxLength: 80, autofocus: true });
    const expires = labeledInput("token-expiry", t("有效天数", "Valid days"),
      { type: "number", min: 1, max: 365, step: 1, value: 30, required: true });
    const scopes = node("fieldset");
    scopes.append(node("legend", null, t("读取权限", "Read permissions")));
    for (const [scope, title] of [["usage", t("用量", "Usage")], ["prices", t("价格", "Prices")], ["sources", t("数据源", "Sources")]]) {
      const control = node("label");
      control.append(Object.assign(node("input"), { type: "checkbox", name: "scope", value: `${scope}:read` }), ` ${title}`);
      scopes.append(control);
    }
    dialogForm(dialog, t("创建", "Create"), [label, expires, scopes], async (data, form) => {
      const selected = data.getAll("scope");
      if (!selected.length) {
        setFieldError(form, t("请选择至少一种读取权限。", "Select at least one read permission."));
        return;
      }
      const body = { name: data.get("token-name").trim(), scopes: selected, expiresDays: Number(data.get("token-expiry")) };
      let result;
      try {
        result = await api("/tokens", { method: "POST", body });
      } catch (error) {
        if (error.status !== 404 && error.status !== 409) throw error;
        setFieldError(form, issue(error, error.status === 404
          ? t("API 已关闭，请刷新页面后重新启用。", "The API is off. Reload the page to enable it.")
          : t("有效令牌已达上限，请先撤销一枚。", "Revoke an active token before creating another.")));
        return;
      }
      if (!dialog.open) return;
      showResult(dialog, form,
        node("p", null, t("请现在复制令牌。关闭后，令牌将不再显示。", "Copy the token now. This is the only time it is displayed.")),
        copyField(result.token, t("复制令牌", "Copy token")));
      dialog.addEventListener("close", () => {
        if (!view.hidden) void render(view).then(() => view.querySelector(".token-create")?.focus());
      }, { once: true });
    });
  }

  let sourceControls;

  async function loadSources() {
    const [factory, result] = await Promise.all([
      typeof createSourceControls === "function" ? createSourceControls : import("./source-controls.js").then(m => m.createSourceControls),
      sourceControls ? sourceControls.reload() : api("/sources"),
    ]);
    sourceControls ??= factory({
      api, appendCopy, button, issue, node, notify, setBusy, setFieldError, t, timeText, action, openDialog, dialogForm,
    });
    return result;
  }

  function apiGuide() {
    const guide = node("details", "api-guide");
    guide.append(node("summary", null, t("API 文档", "API guide")));
    guide.addEventListener("toggle", async () => {
      if (!guide.open || guide.childElementCount > 1 || guide.hasAttribute("aria-busy")) return;
      guide.setAttribute("aria-busy", "true");
      try {
        const { populateGuide } = await import("./api-guide.js");
        if (guide.isConnected) populateGuide(guide, { copyField, node, t });
      } catch (error) {
        guide.open = false;
        notify(issue(error, t("无法加载 API 文档，请重试。", "Couldn’t load the API guide. Try again.")), true);
      } finally {
        guide.removeAttribute("aria-busy");
      }
    });
    return guide;
  }

  function deviceCard(device, controls, run, onChange) {
    const { id, name, kind, canPush, receivedAt, status, registered, agents, autoSync } = device;
    const card = node("li", "provider-card");
    const heading = node("div", "panel-heading");
    heading.append(node("h3", null, name));
    const actions = node("div", "source-actions");
    if (canPush) {
      for (const [operation, label] of [["test", t("测试连接", "Test connection")], ["push", t("立即推送", "Push now")]]) {
        const key = `${operation}-${id}`;
        const control = button(label, () => run(key, operation, device), `${label} · ${name}`);
        controls.set(key, control);
        actions.append(control);
      }
    }
    if (kind === "https" && registered === true) {
      const key = `reauthorize-${id}`;
      const reauthorize = button(t("重新授权", "Reauthorize"),
        (anchor) => enroll(anchor, { replacement: device, onChange: () => onChange(key) }),
        t(`重新授权 ${name}`, `Reauthorize ${name}`));
      controls.set(key, reauthorize);
      actions.append(reauthorize);
    }
    if (actions.childElementCount) heading.append(actions);
    const states = {
      ok: t("正常", "Up to date"), stale: t("更新延迟", "Stale"),
      missing: t("暂无数据", "No data"), failed: t("推送失败", "Push failed"),
    };
    const line = node("div", `source-check ${status === "ok" ? "passed" : "failed"}`);
    line.append(node("strong", null, states[status] ?? "—"));
    if (kind === "local") line.append(t("看板本机", "Dashboard host"));
    else {
      const direction = !canPush ? t("设备 → 看板", "Device → dashboard")
        : receivedAt ? t("看板 ↔ 设备", "Dashboard ↔ device") : t("看板 → 设备", "Dashboard → device");
      line.append(`${kind === "peer" ? "SSH" : "HTTPS"} · ${direction}`);
    }
    const info = node("dl", "provider-info");
    function field(label, value) {
      const entry = node("dd");
      entry.append(value ?? "—");
      info.append(node("dt", null, label), entry);
    }
    if (kind !== "local" || device.address) field(t("地址", "Address"), node("code", null, device.address ?? "—"));
    field(t("最近采集", "Last collected"), timeText(device.lastSync));
    if (kind !== "local" && (!canPush || receivedAt)) field(t("最近收到", "Last received"), timeText(receivedAt));
    if (canPush) field(t("最近推送", "Last push"), timeText(device.lastPush));
    if (kind === "https") {
      if (typeof autoSync === "boolean") field(t("自动同步", "Auto-sync"), autoSync ? t("已开启", "On") : t("已关闭", "Off"));
      if (Array.isArray(agents)) field(t("已识别的 Agent", "Detected agents"), remoteAgents(agents) ?? t("无", "None"));
    }
    card.append(heading, line, info);
    if (canPush) {
      const result = node("div", "source-check connection-result");
      result.setAttribute("role", "status");
      result.hidden = true;
      card.append(result);
    }
    return card;
  }

  async function renderDevices(panel, view, request, previous) {
    const current = () => request === version && !view.hidden && panel.isConnected;
    const heading = node("div", "panel-heading");
    const refresh = action(t("刷新", "Refresh"), () => run("refresh"));
    refresh.setAttribute("aria-label", t("刷新设备", "Refresh devices"));
    const add = action(t("添加设备", "Add device"),
      (anchor) => enroll(anchor, { onChange: () => reloadAndFocus("add") }), true);
    const actions = node("div", "toolbar");
    actions.append(refresh, add);
    heading.append(node("h2", null, t("设备管理", "Devices")), actions);
    const errorLine = node("p", "field-error");
    errorLine.setAttribute("role", "alert");
    errorLine.hidden = true;
    const grid = node("ul", "provider-grid");
    panel.append(heading, errorLine, grid);
    const controls = new Map([["refresh", refresh]]);

    async function reloadAndFocus(key) {
      await run();
      if (current() && document.activeElement === document.body) (controls.get(key) ?? add).focus();
    }

    async function submit(operation, { id, name }) {
      const test = operation === "test";
      const connection = controls.get(`test-${id}`).closest("li").querySelector(".connection-result");
      function showConnection(ok) {
        connection.hidden = false;
        connection.className = `source-check connection-result ${ok ? "passed" : "failed"}`;
        connection.replaceChildren(node("strong", null, ok ? t("连接正常", "Connected") : t("连接失败", "Connection failed")));
      }
      try {
        await api(`/device-sync/${operation}`, { method: "POST", body: { id } });
        if (current() && test) showConnection(true);
        if (current()) notify(test ? t(`已连接到 ${name}。`, `Connected to ${name}.`)
          : t(`已向 ${name} 推送最新快照。`, `Latest snapshot pushed to ${name}.`));
      } catch (error) {
        if (!current() || error.status === 401) return;
        if (test && ["DEVICE_TEST_FAILED", "DEVICE_SYNC_TIMEOUT"].includes(error.code)) showConnection(false);
        const messages = {
          DEVICE_SYNC_BUSY: t("设备同步正在进行，请稍后重试。", "Sync in progress. Try again later."),
          DEVICE_SYNC_INVALID: t("设备已变更，请刷新。", "Device changed. Refresh the list."),
          DEVICE_SYNC_UNAVAILABLE: t("此设备不支持推送，请刷新。", "Push unavailable. Refresh the list."),
          DEVICE_SYNC_TIMEOUT: t("操作超时，请重试。", "Operation timed out. Try again."),
          DEVICE_TEST_FAILED: t("连接失败，请检查 SSH 权限、主机密钥和远端 CLI。", "Check SSH access, the host key and the remote CLI."),
          DEVICE_PUSH_FAILED: t("推送失败，请检查本机账本和接收账户。", "Check the local ledger and the receiving account."),
        };
        notify(issue(error, messages[error.code] ?? (test ? t(`无法连接到 ${name}。`, `Couldn't connect to ${name}.`)
          : t(`向 ${name} 推送失败。`, `Couldn't push to ${name}.`))), true);
      }
    }

    async function run(key, operation, device) {
      const control = controls.get(key) ?? refresh;
      if (!current() || control.disabled) return;
      const label = control.textContent;
      for (const item of controls.values()) item.disabled = true;
      grid.setAttribute("aria-busy", "true");
      control.textContent = operation === "test" ? t("正在测试…", "Testing…")
        : operation === "push" ? t("正在推送…", "Pushing…") : t("正在刷新…", "Refreshing…");
      try {
        if (operation) {
          pendingDeviceAction = submit(operation, device);
          await pendingDeviceAction;
          pendingDeviceAction = undefined;
          if (operation === "test") return;
        } else if (pendingDeviceAction) {
          // A route or language change can remount the panel during a push.
          await pendingDeviceAction;
        }
        if (!current()) return;
        const { devices } = previous ?? await api("/device-sync");
        previous = undefined;
        if (!current()) return;
        displayedDevices = { devices };
        controls.clear();
        controls.set("refresh", refresh);
        grid.replaceChildren(...devices.map((item) => deviceCard(item, controls, run, reloadAndFocus)));
        if (!devices.length) grid.append(node("li", "empty", t("暂无设备。", "No devices yet.")));
        errorLine.hidden = true;
        if (key === "refresh") notify(t("设备已刷新。", "Devices refreshed."));
      } catch (error) {
        if (!current() || error.status === 401) return;
        errorLine.textContent = issue(error, t("无法加载设备，请刷新重试。", "Couldn't load devices. Refresh to retry."));
        errorLine.hidden = false;
      } finally {
        control.textContent = label;
        for (const item of controls.values()) item.disabled = false;
        grid.removeAttribute("aria-busy");
        if (current() && key && document.activeElement === document.body) (controls.get(key) ?? refresh).focus();
      }
    }

    return run();
  }

  function renderTokens(container, result, view) {
    displayedTokens = result;
    const tokens = node("section", "settings-panel token-panel");
    const heading = node("div", "panel-heading");
    const controls = node("div", "token-controls");
    const guide = apiGuide();
    heading.append(node("h2", null, t("只读 API 令牌", "Read-only API tokens")), controls);
    const toggle = action(result.enabled ? t("已开启", "On") : t("已关闭", "Off"), async (control) => {
      control.disabled = true;
      try {
        const updated = await api("/tokens/settings", { method: "PUT", body: { enabled: !result.enabled } });
        if (!control.isConnected || view.hidden) return;
        renderTokens(container, updated, view);
        container.querySelector(".api-guide").open = guide.open;
        container.querySelector(".api-switch").focus();
        notify(updated.enabled ? t("API 已开启。", "API enabled.") : t("API 已关闭。", "API disabled."));
      } catch (error) {
        if (error.status !== 401) notify(issue(error, t("无法更改 API 设置。", "Couldn't change API settings.")), true);
      } finally {
        control.disabled = false;
      }
    });
    toggle.classList.add("api-switch");
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", t("启用只读 API", "Enable read-only API"));
    toggle.setAttribute("aria-checked", String(result.enabled));
    controls.append(toggle);
    if (result.enabled) {
      const create = action(t("创建令牌", "Create token"), (anchor) => issueToken(anchor, view), true);
      create.classList.add("token-create");
      controls.append(create);
    }
    tokens.append(heading, node("p", "muted", t("持有有效令牌的人只能读取授权范围内的数据，不能写入。",
      "Anyone with a valid token can read only the granted data and cannot make changes.")));
    if (result.tokens.some((token) => !token.revokedAt && Date.parse(token.expiresAt) > Date.now())) {
      tokens.append(node("p", "muted", t("关闭 API 会暂停所有令牌。重新开启后，未过期且未撤销的令牌恢复使用。",
        "Turning off the API pauses all tokens. Unexpired, unrevoked tokens work again when it is back on.")));
    }
    tokens.append(guide);
    const list = node("ul", "settings-list");
    for (const token of result.tokens ?? []) {
      const row = node("li");
      const info = node("div");
      const expiration = timeText(token.expiresAt);
      const expired = token.expiresAt && new Date(token.expiresAt) <= new Date();
      const state = token.revokedAt ? t("已撤销", "Revoked") : expired ? t("已过期", "Expired") : "";
      const scope = node("p", "muted", token.scopes.join(" · "));
      info.append(node("strong", null, token.name), scope);
      if (expiration || state) {
        const line = node("p", "muted");
        if (expiration) line.append(`${t("有效至", "Expires")} `, expiration);
        if (state) line.append(expiration ? ` · ${state}` : state);
        info.append(line);
      }
      row.append(info);
      if (!token.revokedAt && !expired) {
        const revoke = button(t("撤销", "Revoke"), async (control) => {
          control.disabled = true;
          try {
            await api(`/tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" });
            if (!view.hidden) await render(view);
            notify(t("令牌已撤销。", "Token revoked."));
          } catch (error) {
            if (error.status !== 401) notify(issue(error, t("无法撤销令牌。", "Couldn't revoke the token.")), true);
          } finally {
            control.disabled = false;
          }
        }, t(`撤销 ${token.name}`, `Revoke ${token.name}`));
        row.append(revoke);
      }
      list.append(row);
    }
    if (list.childElementCount) tokens.append(list);
    else if (result.enabled) tokens.append(node("p", "muted", t("暂无令牌。", "No tokens yet.")));
    const sessions = node("section", "settings-panel panel-heading");
    sessions.append(node("h2", null, t("登录会话", "Sessions")), action(t("退出所有会话", "Sign out all sessions"), async (control) => {
      control.disabled = true;
      try {
        await api("/sessions/revoke", { method: "POST", body: {} });
        signOut();
      } catch (error) {
        if (error.status !== 401) notify(issue(error, t("无法退出所有会话。", "Couldn't sign out all sessions.")), true);
      } finally {
        control.disabled = false;
      }
    }));
    container.replaceChildren(tokens, sessions);
  }

  async function render(view, translate = false) {
    const content = view.querySelector(".management-content");
    if (!content) return;
    // A language change should not rescan logs or refetch the current settings.
    if (translate && loading === view) return;
    loading = view;
    const sources = view.id === "sources";
    const previous = translate && view.dataset.ready
      ? sources ? sourceControls?.latest : displayedTokens : undefined;
    const devicesData = previous && !pendingDeviceAction ? displayedDevices : undefined;
    displayedDevices = displayedTokens = undefined;
    sourceControls?.reset();
    const request = ++version;
    delete view.dataset.ready;
    const container = sources ? content : node("div", "account-settings");
    let devicesReady;
    if (!sources) {
      const devices = node("section", "device-sync");
      content.replaceChildren(devices, container);
      devicesReady = renderDevices(devices, view, request, devicesData);
    }
    container.replaceChildren(node("p", "muted", t("正在加载…", "Loading…")));
    try {
      const result = previous ?? await (sources ? loadSources() : api("/tokens"));
      if (request !== version || view.hidden) return;
      if (sources) sourceControls.render(container, result, view);
      else renderTokens(container, result, view);
      await devicesReady;
      if (request === version && !view.hidden) view.dataset.ready = view.id;
    } catch (error) {
      if (request !== version || view.hidden || error.status === 401) return;
      const callout = node("div", "callout");
      const message = node("p", null, issue(error, t("无法加载页面。", "Couldn't load the page.")));
      message.setAttribute("role", "alert");
      callout.append(message, action(t("重试", "Retry"), () => render(view)));
      container.replaceChildren(callout);
    } finally {
      if (request === version) loading = undefined;
    }
  }

  function reset() {
    version += 1;
    loading = undefined;
    displayedDevices = displayedTokens = undefined;
    sourceControls?.reset();
    if (activeDialog) {
      activeDialog.replaceChildren();
      activeDialog.close();
    }
    for (const section of document.querySelectorAll(".management-content")) section.replaceChildren();
  }

  return { enroll, render, reset };
}
