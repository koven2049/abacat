export function createPriceDialogs(deps, rateFields, savedPrice) {
  const { byId, api, issue, setBusy, setFieldError, t, bindDialog, generation, registerTranslations } = deps;
  const template = document.createElement("template");
  template.innerHTML = `
  <dialog id="price-dialog" aria-labelledby="price-dialog-title">
    <form id="price-form">
      <h2 id="price-dialog-title" data-en="Edit price">编辑价格</h2>
      <label for="model-name" data-en="Model ID">模型 ID</label>
      <input id="model-name" name="model" spellcheck="false" autocomplete="off" maxlength="256" required>
      <p class="muted price-unit" data-en="USD per million tokens">USD / 百万 Token</p>
      <p id="variant-note" class="muted" hidden data-en="Edits apply to base rates.">仅修改基础费率。</p>
      <p id="unlink-note" class="muted" hidden data-en="Saving replaces the link with manual rates.">保存后将取消关联，改用手填价格。</p>
      <div class="rate-fields">
        <div><label for="price-input" data-en="Input">输入</label><input id="price-input" name="input" type="number" min="0" step="any" inputmode="decimal" required></div>
        <div><label for="price-output" data-en="Output">输出</label><input id="price-output" name="output" type="number" min="0" step="any" inputmode="decimal" required></div>
        <div><label for="price-cache-read" data-en="Cache read">缓存读取</label><input id="price-cache-read" name="cacheRead" type="number" min="0" step="any" inputmode="decimal"></div>
        <div><label for="price-cache-write" data-en="Cache write">缓存写入</label><input id="price-cache-write" name="cacheWrite" type="number" min="0" step="any" inputmode="decimal"></div>
        <div><label for="price-cache-write-1h" data-en="1h write">1h 缓存写</label><input id="price-cache-write-1h" name="cacheWrite1h" type="number" min="0" step="any" inputmode="decimal"></div>
      </div>
      <p class="field-error" role="alert" hidden></p>
      <div class="dialog-actions">
        <button class="button cancel" type="button" data-en="Cancel">取消</button>
        <button class="button primary" type="submit" data-en="Save">保存</button>
      </div>
    </form>
  </dialog>`;
  registerTranslations(template.content);
  byId("prices").append(template.content);
  const priceDialog = byId("price-dialog");
  const priceForm = byId("price-form");
  let dialogAnchor;

  function editPrice(item, anchor) {
    dialogAnchor = anchor;
    byId("price-dialog-title").textContent = item ? t("编辑价格", "Edit price") : t("添加价格", "Add price");
    const modelInput = byId("model-name");
    modelInput.value = item?.model ?? "";
    modelInput.readOnly = Boolean(item);
    byId("variant-note").hidden = !item?.hasVariants || !!item.aliasOf;
    byId("unlink-note").hidden = !item?.aliasOf;
    for (const [key] of rateFields) priceForm.elements[key].value = item?.rates[key] ?? "";
    setFieldError(priceForm, "");
    priceDialog.showModal();
    (item ? byId("price-input") : modelInput).focus();
  }

  priceForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const model = byId("model-name").value.trim();
    if (!model || /[\s\p{Cc}]/u.test(model) || model.startsWith("-") || model === "." || model === "..") {
      setFieldError(priceForm, t("请输入有效的模型 ID。", "Enter a valid model ID."));
      return;
    }
    const requestGeneration = generation();
    const rates = {};
    for (const [key] of rateFields) {
      const input = priceForm.elements[key];
      rates[key] = input.value === "" ? null : input.valueAsNumber;
    }
    setBusy(priceForm, true);
    setFieldError(priceForm, "");
    try {
      const saved = await api(`/prices/${encodeURIComponent(model)}`, { method: "PUT", body: rates });
      if (requestGeneration !== generation()) return;
      priceDialog.close();
      await savedPrice(saved);
    } catch (error) {
      if (error.status === 401 || requestGeneration !== generation()) return;
      setFieldError(priceForm, issue(error, error.status === 400 ? t("无法保存，请检查模型 ID 和各项费率。", "Check the model ID and rates before saving.") : t("保存价格失败，请重试。", "Couldn't save the price. Try again.")));
    } finally {
      setBusy(priceForm, false);
    }
  });

  bindDialog(priceDialog, () => dialogAnchor, () => { dialogAnchor = null; });

  return { edit: editPrice, link: createPriceLink(deps, savedPrice) };
}

function createPriceLink(deps, onSaved) {
  const { api, bindDialog, byId, formatRate, generation, issue, node, notify, setBusy, setFieldError, showMessage, t } = deps;
  return (item, anchor) => {
    if (byId("price-link-dialog")) return;
    const dialog = node("dialog");
    const confirmLabel = t("确认关联", "Link selected model");
    dialog.id = "price-link-dialog";
    dialog.setAttribute("aria-labelledby", "price-link-title");
    dialog.innerHTML = `
      <form>
        <h2 id="price-link-title">${t("关联价格", "Link pricing")}</h2>
        <p class="price-link-model"></p>
        <p class="price-link-model muted" data-current hidden></p>
        <p class="muted">${t("价格随目标模型更新，保留原始用量。", "Rates follow the target model. Recorded usage is preserved.")}</p>
        <label for="price-link-search">${t("搜索目标模型", "Search target models")}</label>
        <input type="search" id="price-link-search" name="query" autocomplete="off">
        <fieldset class="price-link-targets">
          <legend>${t("目标模型（美元／百万 Token）", "Target model (USD per million tokens)")}</legend>
          <p class="muted" role="status"></p>
          <div class="price-link-options"></div>
          <button type="button" class="button quiet" name="retry" hidden>${t("重试", "Retry")}</button>
        </fieldset>
        <p class="field-error" role="alert" hidden></p>
        <div class="dialog-actions">
          <button type="button" class="button cancel">${t("取消", "Cancel")}</button>
          <button type="button" class="button primary" name="confirm" disabled>${confirmLabel}</button>
        </div>
      </form>`;
    dialog.querySelector(".price-link-model").textContent = item.model;
    showMessage(dialog.querySelector("[data-current]"),
      item.aliasOf ? t(`当前关联到 ${item.aliasOf}`, `Currently linked to ${item.aliasOf}`) : "");
    const form = dialog.querySelector("form");
    const { query, retry, confirm } = form.elements;
    const status = form.querySelector('[role="status"]');
    const options = form.querySelector(".price-link-options");
    const session = generation();
    let request, timer;

    function targetOption({ model, rates }) {
      const label = node("label", "price-link-target");
      const radio = Object.assign(node("input"), { type: "radio", name: "aliasOf", value: model });
      const text = node("span", null, model);
      const rate = (value) => value == null ? "—" : formatRate(value);
      text.append(node("span", "model-meta", t(
        `输入 ${rate(rates.input)} · 输出 ${rate(rates.output)}`,
        `Input ${rate(rates.input)} · Output ${rate(rates.output)}`)));
      label.append(radio, text);
      return label;
    }

    function search(delay = 0) {
      request?.abort();
      clearTimeout(timer);
      request = new AbortController();
      const { signal } = request;
      options.replaceChildren();
      retry.hidden = confirm.disabled = true;
      setFieldError(form, "");
      status.textContent = t("正在加载目标模型…", "Loading target models…");
      const params = new URLSearchParams({ model: item.model, q: query.value.trim() });
      timer = setTimeout(async () => {
        try {
          const { items, total } = await api(`/prices/targets?${params}`, { signal });
          if (signal.aborted || !dialog.open || session !== generation()) return;
          options.replaceChildren(...items.map(targetOption));
          status.textContent = !items.length ? t("没有匹配的目标模型。", "No matching target models.")
            : items.length < total ? t(`显示 ${items.length} 个，共 ${total} 个。可搜索以缩小范围。`,
              `Showing ${items.length} of ${total}. Search to narrow the results.`) : "";
        } catch (error) {
          if (signal.aborted || !dialog.open || session !== generation() || error.status === 401) return;
          status.textContent = issue(error, t("无法加载目标模型。", "Couldn't load target models."));
          retry.hidden = false;
        }
      }, delay);
    }

    query.addEventListener("input", () => search(180));
    retry.addEventListener("click", () => { query.focus(); search(); });
    form.addEventListener("submit", (event) => event.preventDefault());
    options.addEventListener("change", () => {
      confirm.disabled = false;
      setFieldError(form, "");
    });
    confirm.addEventListener("click", async () => {
      const selected = options.querySelector(":checked");
      if (!selected || confirm.disabled) return;
      setBusy(form, true);
      setFieldError(form, "");
      confirm.textContent = t("正在关联…", "Linking…");
      const saved = await api(`/prices/${encodeURIComponent(item.model)}`, {
        method: "PUT", body: { aliasOf: selected.value },
      }).catch((error) => {
        if (dialog.open && session === generation() && error.status !== 401) {
          setFieldError(form, issue(error, t("无法保存关联，请重试。", "Couldn't save the link. Try again.")));
        }
      });
      setBusy(form, false);
      confirm.textContent = confirmLabel;
      if (session !== generation()) return;
      if (!saved) {
        if (dialog.open) confirm.focus();
        return;
      }
      dialog.close();
      await onSaved(saved).catch((error) => {
        if (session === generation() && error.status !== 401) {
          notify(issue(error, t("关联已保存，但无法更新列表。", "Link saved. Couldn't update the price list.")), true);
        }
      });
    });
    bindDialog(dialog, () => anchor, () => {
      clearTimeout(timer);
      request?.abort();
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
    query.focus();
    search();
  };
}
