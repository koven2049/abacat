export function createSourceControls({
  api, appendCopy, button, issue, node, notify, setBusy, setFieldError, t, timeText, action, openDialog, dialogForm,
}) {
  let toolbar;
  let editor;
  let currentSources;
  let pending;

  async function change(body, save) {
    const operation = api(save ? "/sources/config" : "/sources/scan", { method: save ? "PUT" : "POST", body });
    pending = operation;
    try {
      return await operation;
    } finally {
      if (pending === operation) pending = undefined;
    }
  }

  async function reload() {
    if (pending) {
      try {
        return await pending;
      } catch (error) {
        if (error.status === 401) throw error;
        notify(errorText(error, t("操作失败，请重试。", "The action failed. Try again.")), true);
      }
    }
    return api("/sources");
  }

  function reset() {
    currentSources = undefined;
    toolbar?.remove();
    toolbar = undefined;
    editor?.close();
    editor = undefined;
  }

  function sourceLabel(state) {
    return {
      ready: t("已采集", "Collected"),
      disabled: t("已停用", "Disabled"),
      stale: t("离线", "Offline"),
      failed: t("采集失败", "Collection failed"),
      skipped: t("已跳过", "Skipped"),
      waiting: t("等待采集", "Waiting for collection"),
      partial: t("部分采集", "Partially collected"),
      missing: t("未发现日志", "No logs found"),
    }[state] ?? "—";
  }

  function addField(list, name, value) {
    if (!value) return;
    list.append(node("dt", null, name));
    const entry = node("dd");
    entry.append(value);
    list.append(entry);
  }

  const sourceTranslations = new Map([
    ["Catalog USD estimate", "按目录费率估算美元费用"],
    ["Exact model USD estimate when available", "有精确模型价格时估算美元费用"],
    ["Reported USD", "日志记录的美元费用"],
    ["Reported USD when present", "有记录时使用日志中的美元费用"],
    ["Session-level token estimates", "按会话估算 Token"],
    ["Subscription credits when available", "有记录时显示订阅 Credits"],
    ["Token Plan request counts", "Token Plan 请求数"],
    ["Billing depends on local token_count events", "依赖本机日志中的 token_count 事件"],
    ["Client database schema varies by version", "客户端数据库结构随版本变化"],
    ["Copied prefixes count once; older logs may omit model names", "复制的会话前缀只计一次，旧版日志可能没有模型名称"],
    ["Credits are recorded only when the client exposes them", "仅记录客户端提供的 Credits"],
    ["Generation metadata must contain usage counters", "生成记录需包含用量计数"],
    ["Model aliases require underlying model evidence", "识别模型别名依赖原始模型记录"],
    ["Projection totals fill missing detail only when counters agree", "汇总与明细计数相符时才用汇总补齐缺失数据"],
    ["Pruned transcripts are unavailable until archived", "已清理的对话需要归档后才能读取"],
    ["Recent Qoder logs omit local token and credit amounts", "新版 Qoder 日志缺少本机 Token 和 Credits 用量"],
    ["Zero-usage failed calls are omitted", "无用量的失败调用不计入"],
  ]);

  function displayValues(values) {
    return Array.isArray(values) ? values.map((value) => t(sourceTranslations.get(value) ?? value, value)).join(" · ") : values;
  }

  function verdict(ok) {
    return ok ? t("本机测试通过", "Local test passed") : t("本机测试失败", "Local test failed");
  }

  function checkResult(check, disabled = false) {
    const line = node("div", "source-check");
    if (disabled || !check) {
      line.append(disabled ? t("已停用", "Disabled") : t("本机未测试", "Not tested locally"));
      return line;
    }
    const reasons = {
      missing: t("路径不存在", "Path not found"),
      empty: t("未找到日志或日志为空", "Logs are missing or empty"),
      "invalid-format": t("未识别出兼容的用量记录", "No compatible usage records found"),
      "permission-denied": t("没有读取权限", "Read access denied"),
      "invalid-path": t("路径无效或不允许读取", "Invalid or restricted path"),
      "read-failed": t("读取失败", "Read failed"),
      "runtime-unavailable": t("当前环境不支持此格式", "Format unsupported in this environment"),
      timeout: t("检测超时", "Test timed out"),
    };
    line.classList.add(check.ok ? "passed" : "failed");
    line.append(node("strong", null, verdict(check.ok)));
    line.append(node("span", null, check.ok ? t("已读到用量记录", "Usage records found")
      : reasons[check.code] ?? t("无法验证日志", "Could not verify logs")));
    const time = timeText(check.checkedAt);
    if (time) {
      time.textContent = new Date(check.checkedAt).toLocaleString(document.documentElement.lang,
        { dateStyle: "medium", timeStyle: "medium" });
      line.append(time);
    }
    return line;
  }

  function errorText(error, fallback) {
    const messages = {
      SINGLE_DATABASE: t("每个 Agent 只能读取一个数据库。", "Use one database per agent."),
      INVALID_PATH: t("请填写看板用户主目录下允许读取的路径。", "Use an allowed path under the dashboard user's home directory."),
      OVERLAPPING_PATH: t("路径重复或有重叠，请检查其他数据源。", "Paths overlap. Check this list and other sources."),
      INVALID_SOURCE: t("请检查名称、日志格式和路径。", "Check the name, log format and paths."),
      DUPLICATE_SOURCE: t("Agent 名称已存在，请换一个名称。", "That agent name is in use. Choose another name."),
    };
    return issue(error, messages[error.code] ?? fallback);
  }

  function details(source, formats) {
    const list = node("dl", "provider-info");
    const paths = node("div");
    for (const path of source.paths ?? []) {
      const block = node("div", "command");
      appendCopy(block, path, t("复制路径", "Copy path"));
      paths.append(block);
    }
    addField(list, t("看板主机路径", "Dashboard host paths"), paths.childElementCount ? paths : "—");
    if (source.custom) addField(list, t("日志格式", "Log format"), formats.get(source.format)?.name ?? source.format);
    const collected = node("span");
    collected.append(sourceLabel(source.status), " · ", timeText(source.lastSync) ?? "—");
    addField(list, t("最近采集", "Last collected"), collected);
    const devices = node("ul");
    for (const device of source.devices ?? []) {
      const item = node("li");
      const connection = { local: t("本机", "Local"), peer: "SSH", https: "HTTPS" }[device.kind];
      item.append([device.name, connection, sourceLabel(device.status)].filter(Boolean).join(" · "));
      if (device.kind !== "local") item.append(t(" · 最近上报 ", " · Last reported "), timeText(device.lastSync) ?? "—");
      else if (device.lastSync) item.append(" · ", timeText(device.lastSync) ?? "—");
      devices.append(item);
    }
    if (devices.childElementCount) addField(list, t("设备", "Devices"), devices);
    addField(list, t("支持版本", "Supported versions"), displayValues(source.versions));
    addField(list, t("计费口径", "Billing units"), displayValues(source.billing));
    addField(list, t("覆盖缺口", "Coverage gaps"), displayValues(source.coverage));
    return list;
  }

  function field(label, input) {
    const wrapper = node("label", "source-field", label);
    wrapper.append(input);
    return wrapper;
  }

  function edit(anchor, source, formats, onSave) {
    const title = source ? t(`编辑 ${source.name}`, `Edit ${source.name}`) : t("添加 Agent", "Add agent");
    const dialog = openDialog(title, anchor);
    editor = dialog;
    const leave = () => dialog.close();
    window.addEventListener("hashchange", leave);
    dialog.addEventListener("close", () => {
      window.removeEventListener("hashchange", leave);
      if (editor === dialog) editor = undefined;
    }, { once: true });
    dialog.classList.add("source-editor");
    const fields = [];
    const custom = !source || source.custom;
    const name = Object.assign(node("input"), { name: "name", value: source?.name ?? "", required: true, autofocus: true });
    if (custom) fields.push(field(t("Agent 名称", "Agent name"), name));
    const format = Object.assign(node("select"), { name: "format", required: true });
    if (!source) {
      format.append(Object.assign(node("option", null, t("选择兼容格式", "Select a compatible format")), { value: "" }));
      const order = new Intl.Collator(document.documentElement.lang, { numeric: true, sensitivity: "base" });
      for (const [id, entry] of [...formats].sort((a, b) => order.compare(a[1].name, b[1].name))) {
        format.append(Object.assign(node("option", null, entry.name), { value: id }));
      }
      fields.push(field(t("日志格式", "Log format"), format));
    } else if (custom) {
      const fixed = Object.assign(node("input"), { value: formats.get(source.format)?.name ?? source.format, readOnly: true });
      fields.push(field(t("日志格式", "Log format"), fixed));
    }
    const paths = Object.assign(node("textarea"), {
      name: "paths", rows: 4, required: true, spellcheck: false, autofocus: !custom, value: source?.paths.join("\n") ?? "",
    });
    const hint = node("p", "muted");
    hint.id = "source-path-hint";
    paths.setAttribute("aria-describedby", hint.id);
    function updateHint() {
      const db = formats.get(source?.format ?? format.value)?.singleDatabase;
      paths.placeholder = db ? "~/.example/db.sqlite" : "~/.example/sessions";
      hint.textContent = db
        ? t("填写一个数据库文件，限看板用户主目录（~/）内。", "One database file under the dashboard user's home (~/).")
        : t("每行一个日志目录，限看板用户主目录（~/）内。", "One log directory per line under the dashboard user's home (~/).");
    }
    updateHint();
    format.addEventListener("change", updateHint);
    const result = node("div");
    result.setAttribute("role", "status");
    fields.push(field(t("看板主机路径", "Dashboard host paths"), paths), hint, result);

    function payload(data) {
      return {
        ...(source && { id: source.id }),
        name: custom ? data.get("name").trim() : source.name,
        format: source?.format ?? data.get("format"),
        paths: data.get("paths").split(/\r?\n/).map((path) => path.trim()).filter(Boolean),
      };
    }
    dialogForm(dialog, t("保存", "Save"), fields, async (data, form) => {
      const input = payload(data);
      const body = custom ? { ...input, ...(source && { disabled: source.disabled }) } : { id: source.id, paths: input.paths };
      result.textContent = source?.disabled ? t("正在保存…", "Saving…") : t("正在保存并测试…", "Saving and testing…");
      try {
        const next = await change(body, true);
        if (dialog.open) {
          dialog.close();
          onSave(next, input);
        }
      } catch (error) {
        if (!dialog.open || error.status === 401) return;
        result.replaceChildren();
        setFieldError(form, errorText(error, t("保存失败，请重试。", "Couldn't save. Try again.")));
      }
    });
    const form = dialog.querySelector("form");
    form.addEventListener("input", () => {
      result.replaceChildren();
      setFieldError(form, "");
    });
    const test = action(t("测试", "Test"), async () => {
      if (!form.reportValidity()) return;
      const body = payload(new FormData(form));
      setBusy(form, true);
      setFieldError(form, "");
      result.textContent = t("正在测试…", "Testing…");
      try {
        const check = await api("/sources/test", { method: "POST", body });
        if (dialog.open) result.replaceChildren(checkResult(check));
      } catch (error) {
        if (!dialog.open || error.status === 401) return;
        result.replaceChildren();
        setFieldError(form, errorText(error, t("无法测试，请重试。", "Couldn't run the test. Try again.")));
      } finally {
        setBusy(form, false);
        if (dialog.open) test.focus();
      }
    });
    form.querySelector(".dialog-actions").prepend(test);
  }

  function render(container, { sources }, view) {
    reset();
    currentSources = { sources };
    const header = node("div", "toolbar");
    toolbar = header;
    const grid = node("ul", "provider-grid");
    const formats = new Map(sources.filter((source) => !source.custom).map((source) => [source.format ?? source.id, source]));
    const controls = new Map();
    const current = () => header === toolbar && grid.isConnected && !view.hidden;

    function update(next, key, message, failed = false) {
      if (!current()) return;
      const buttons = render(container, next, view);
      buttons.get(key)?.focus();
      notify(message, failed);
    }

    function saved(next, input) {
      const item = next.sources.find((source) => input.id ? source.id === input.id : source.name === input.name);
      const message = !item?.disabled && item?.check?.ok === false
        ? t("数据源已保存，本机测试失败。", "Source saved. Local test failed.")
        : t("数据源已保存。", "Source saved.");
      update(next, item ? `edit-${item.id}` : "add", message);
    }

    async function request(control, key, body, save = false) {
      const label = control.textContent;
      for (const item of controls.values()) item.disabled = true;
      grid.setAttribute("aria-busy", "true");
      control.textContent = save ? t("正在保存…", "Saving…") : t("刷新中…", "Refreshing…");
      try {
        const next = await change(body, save);
        if (save) return update(next, key, t("数据源已更新。", "Source updated."));
        const checked = next.sources.filter((item) => !item.disabled && (!body.id || item.id === body.id));
        const passed = checked.filter((item) => item.check?.ok).length;
        const failed = checked.length - passed;
        const message = body.id ? verdict(passed > 0)
          : t(`刷新完成，${passed} 个通过，${failed} 个失败。`, `Refresh complete. ${passed} passed, ${failed} failed.`);
        update(next, key, message, failed > 0);
      } catch (error) {
        if (current() && error.status !== 401) {
          notify(errorText(error, t("操作失败，请重试。", "The action failed. Try again.")), true);
        }
      } finally {
        for (const item of controls.values()) item.disabled = false;
        grid.removeAttribute("aria-busy");
        control.textContent = label;
        if (current()) control.focus();
      }
    }

    const refresh = action(t("全部刷新", "Refresh all"), (control) => request(control, "refresh", {}));
    refresh.disabled = !sources.some((source) => !source.disabled);
    const add = action(t("添加 Agent", "Add agent"), (anchor) => edit(anchor, null, formats, saved), true);
    controls.set("refresh", refresh);
    controls.set("add", add);
    header.append(refresh, add);
    view.querySelector(".page-header").append(header);
    for (const source of sources) {
      const card = node("li", "provider-card");
      const heading = node("div", "panel-heading");
      const title = node("div");
      title.append(node("h2", null, source.name), node("code", "muted", source.id));
      const actions = node("div", "source-actions");
      const result = checkResult(source.check, source.disabled);
      function addButton(id, label, callback) {
        const key = `${id}-${source.id}`;
        const control = button(label, (anchor) => callback(anchor, key), `${label} ${source.name}`);
        controls.set(key, control);
        actions.append(control);
        return control;
      }
      if (!source.disabled) {
        const scan = addButton("refresh", t("刷新", "Refresh"), (anchor, key) => request(anchor, key, { id: source.id }));
        scan.classList.add("source-refresh");
        scan.dataset.state = !source.check ? "idle" : source.check.ok ? "passed" : "failed";
        result.id = `source-check-${source.id}`;
        scan.setAttribute("aria-describedby", result.id);
      }
      addButton("edit", t("编辑", "Edit"), (anchor) => edit(anchor, source, formats, saved));
      if (source.custom) {
        const label = source.disabled ? t("启用", "Enable") : t("停用", "Disable");
        addButton("toggle", label, (anchor, key) => request(anchor, key, {
          id: source.id, name: source.name, format: source.format, paths: source.paths, disabled: !source.disabled,
        }, true));
      } else if (source.overridden) {
        addButton("defaults", t("恢复默认", "Restore defaults"), (anchor) =>
          request(anchor, `edit-${source.id}`, { id: source.id, paths: null }, true));
      }
      heading.append(title, actions);
      card.append(heading, result, details(source, formats));
      grid.append(card);
    }
    if (!sources.length) grid.append(node("li", "empty", t("暂无数据源。", "No sources available.")));
    container.replaceChildren(grid);
    return controls;
  }

  return { render, reset, reload, get latest() { return pending ? undefined : currentSources; } };
}
