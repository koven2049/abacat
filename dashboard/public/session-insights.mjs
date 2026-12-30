import { escape, cacheHitRate } from "./session-format.mjs";

export const insightsMarkup = `
  <div id="session-find">
    <select id="session-project" aria-label="筛选项目" data-en-aria-label="Filter projects"></select>
    <input type="search" id="session-search" autocomplete="off" maxlength="160"
      aria-label="搜索会话" data-en-aria-label="Search sessions"
      placeholder="搜索标题、项目或会话 ID" data-en-placeholder="Search titles, projects or session IDs">
    <button type="button" class="button quiet" id="session-mask" data-en="Hide titles">隐藏标题</button>
    <button type="button" class="button" id="session-config" data-en="AI settings">AI 设置</button>
  </div>
  <dialog id="session-provider" aria-labelledby="session-provider-title">
    <form autocomplete="off">
      <h2 id="session-provider-title" data-en="AI settings">AI 设置</h2>
      <p class="muted" data-en="Use a public HTTPS endpoint compatible with OpenAI Chat Completions. This dashboard stores the key encrypted. AI analysis sends anonymous usage and tool counts on demand. Provider fees may apply.">使用兼容 OpenAI Chat Completions 的公网 HTTPS 服务。密钥加密保存在此看板。仅点击 AI 分析时发送匿名用量和工具统计，服务商可能收费。</p>
      <label><span data-en="Base URL">服务地址</span>
        <input type="url" name="baseURL" required maxlength="512" placeholder="https://api.example.com/v1" spellcheck="false"></label>
      <label><span data-en="Model ID">模型 ID</span>
        <input name="model" required maxlength="256" autocapitalize="none" spellcheck="false"></label>
      <label>API Key<input type="password" name="apiKey" autocomplete="new-password" spellcheck="false" maxlength="4096"></label>
      <p role="alert" class="field-error" hidden></p>
      <div class="provider-actions">
        <button class="button quiet" type="button" data-remove hidden data-en="Remove key">删除密钥</button>
        <button class="button" type="button" data-cancel data-en="Cancel">取消</button>
        <button class="button primary" type="submit" data-en="Save">保存</button>
      </div>
    </form>
  </dialog>`;

function projectLabel(identity, t) {
  return identity.projectName || (identity.projectId
    ? t("项目 ", "Project ") + identity.projectId.slice(0, 6) : t("未归属", "Unassigned"));
}

function shortId(id) {
  return "#" + id.slice(0, 6);
}

function parentLabel(value, t) {
  return t("上级 ", "Parent ") + value;
}

export function matchesSessionSearch(row, query, masked, t) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const i = row.identity;
  return [row.id, shortId(row.id), i?.parentId, i?.parentId && parentLabel(shortId(i.parentId), t),
    i?.nativeId, i?.parentNativeId, i?.parentNativeId && parentLabel(i.parentNativeId, t),
    i && projectLabel(i, t), ...(masked ? [] : [i?.title, i?.parentTitle, i?.rootTitle])]
    .some(value => value?.toLowerCase().includes(q));
}

function findings({ models, summary: s, peak, ai }, f, t) {
  const signals = s.tools;
  const notes = [];
  const input = s.uncachedInputTokens + s.cacheWriteTokens;
  const hit = cacheHitRate({ input, write: 0, read: s.cacheReadTokens });
  if (peak?.costUSD > 0) {
    const amount = f.money(peak.costUSD);
    const share = !s.costPartial && s.costUSD >= peak.costUSD ? f.share(peak.costUSD / s.costUSD) : null;
    notes.push(t(`已知费用最高的时段从 ${f.date(peak.start)} 开始，一小时内 ${f.whole(peak.requests)} 次请求，估算 ${amount}${share ? "，占 " + share : ""}。`,
      `Highest known spend in one hour: ${amount}${share ? " (" + share + ")" : ""} from ${f.whole(peak.requests)} requests starting at ${f.date(peak.start)}.`));
  }
  if (s.totalTokens > 0) {
    notes.push(t(`未命中输入 ${f.tokens(input)} Token，输出 ${f.tokens(s.outputTokens)} Token，缓存命中率 ${f.share(hit)}。`,
      `Uncached input: ${f.tokens(input)} tokens. Output: ${f.tokens(s.outputTokens)} tokens. Cache hit rate: ${f.share(hit)}.`));
    if (input > 0 && s.requests > 1) notes.push(t(`每次请求平均有 ${f.tokens(Math.round(input / s.requests))} 个输入 Token 未命中缓存。`,
      `An average of ${f.tokens(Math.round(input / s.requests))} input tokens per request missed the cache.`));
  }
  if (signals.available) {
    notes.push(t(`工具调用 ${f.whole(signals.calls)} 次，报错 ${f.whole(signals.errors)} 次，返回 ${f.compact(signals.outputBytes)} 字节。`,
      `${f.whole(signals.calls)} tool calls, ${f.whole(signals.errors)} errors and ${f.compact(signals.outputBytes)} bytes returned.`));
    if (signals.retries) notes.push(t(`失败后重试了 ${signals.retries} 次。检查报错和参数后再重试。`,
      `${signals.retries} retries after failures. Check the errors and arguments before retrying.`));
    if (signals.repeatedReads) notes.push(t(`重复读取 ${signals.repeatedReads} 次。可复用已有结果，或只读取变更部分。`,
      `${signals.repeatedReads} repeat reads. Reuse earlier results or read only the changes.`));
    if (signals.cacheRebuilds) notes.push(t(`疑似缓存重建 ${signals.cacheRebuilds} 次。检查是否频繁改动了相同的上下文前缀。`,
      `${signals.cacheRebuilds} possible cache rebuilds. Check for changes to shared context prefixes.`));
    if (signals.compactions) notes.push(t(`有 ${signals.compactions} 次上下文用量骤降，可能发生了压缩。`,
      `Context size dropped sharply ${signals.compactions} time(s), possibly due to compaction.`));
    if (signals.subagents) notes.push(t(`发起了 ${signals.subagents} 次子 Agent 调用，子会话费用另计。`,
      `${signals.subagents} subagent launches. Child sessions are billed separately here.`));
  }
  if (!signals.available || signals.partial) notes.push(signals.available
    ? t("工具记录只覆盖部分时段。", "Tool records cover only part of this period.")
    : t("缺少可核对的工具记录，无法判断重试和重复读取。", "No tool records to verify retries or repeat reads."));
  return `<section class="session-findings">
    ${models.map(m => `<div class="session-line"><strong>${escape(m.model || t("未知模型", "Unknown model"))}</strong>
      <span>${f.whole(m.requests)} ${t("次请求", "requests")} · ${f.compact(m.totalTokens)} Token · ${f.money(m.costUSD)}${m.costPartial && m.costUSD != null ? "*" : ""}</span></div>`).join("")}
    ${s.costPartial ? `<p class="session-note">${t("部分或全部费用未知。", "Some or all costs are unknown.")}</p>` : ""}
    <ul>${notes.map(note => `<li>${escape(note)}</li>`).join("")}</ul>
    ${ai ? `<h3>${t("AI 解读", "AI explanation")} · ${escape(ai.model)}</h3><p class="ai-text">${escape(ai.text)}</p>
      <p class="session-note">${ai.cached ? t("已复用分析结果，本次未调用模型。", "Cached result. No new model request.") :
        t("本次分析用量", "Analysis usage") + " · " + t("输入 ", "Input ") + f.whole(ai.inputTokens) +
        " · " + t("输出 ", "Output ") + f.whole(ai.outputTokens) + " Token · " + (ai.costUSD == null ? t("费用未知", "Cost unknown") :
          t("估算 ", "Est. ") + f.money(ai.costUSD))}</p>` : ""}
    </section>`;
}

export function createInsights({ api, byId, language, t, notify, onFilter }) {
  const project = byId("session-project");
  const search = byId("session-search");
  const mask = byId("session-mask");
  const dialog = byId("session-provider");
  const form = dialog.querySelector("form");
  const remove = form.querySelector("[data-remove]");
  const alert = form.querySelector("[role=alert]");
  const fields = form.elements;
  let masked = false, active, configRequest, settings, confirming = false;
  const reset = () => {
    active?.request?.abort();
    active = undefined;
  };
  function feedback(message = "") {
    alert.hidden = !message;
    alert.textContent = message;
  }
  function close() {
    configRequest?.abort();
    form.reset();
    if (dialog.open) dialog.close();
  }
  function removeLabel(confirm = false) {
    confirming = confirm;
    remove.textContent = confirm ? t("确认删除", "Confirm removal") : t("删除密钥", "Remove key");
  }
  function setBusy(value) {
    for (const input of form.elements) if (!input.hasAttribute("data-cancel")) input.disabled = value;
  }
  async function configure(method = "GET") {
    const reading = method === "GET";
    configRequest?.abort();
    const request = configRequest = new AbortController();
    feedback();
    removeLabel();
    if (reading) {
      form.reset();
      remove.hidden = true;
      dialog.showModal();
    }
    const body = method === "PUT" ? { baseURL: fields.baseURL.value.trim(), model: fields.model.value.trim(),
      apiKey: fields.apiKey.value.trim() } : undefined;
    setBusy(true);
    try {
      const result = await api("/session-ai", { method, body, signal: request.signal });
      if (request.signal.aborted) return;
      settings = result;
      if (reading) {
        fields.baseURL.value = settings.baseURL;
        fields.model.value = settings.model;
        fields.apiKey.required = !settings.hasKey;
        fields.apiKey.placeholder = settings.hasKey ? t("已保存，同地址留空保留", "Saved. Leave blank for the same URL.") : "";
        remove.hidden = !settings.hasKey;
      } else {
        close();
        notify(method === "DELETE" ? t("AI 设置已删除", "AI settings removed") : t("AI 设置已保存", "AI settings saved"));
        if (active) {
          active.request?.abort();
          active.request = active.result = active.error = undefined;
          render();
        }
      }
    } catch (error) {
      if (!request.signal.aborted) {
        feedback(language() === "zh-CN" && error.detail ? error.detail :
          t("无法更新 AI 设置。", "Check the HTTPS URL, model and API key. A new URL needs a new key."));
      }
    } finally {
      if (request === configRequest) {
        fields.apiKey.value = "";
        setBusy(false);
        if (reading && dialog.open) fields.baseURL.focus();
      }
    }
  }
  byId("session-config").addEventListener("click", () => configure());
  form.addEventListener("submit", event => { event.preventDefault(); configure("PUT"); });
  form.addEventListener("input", () => { feedback(); removeLabel(); });
  form.querySelector("[data-cancel]").addEventListener("click", close);
  dialog.addEventListener("cancel", close);
  remove.addEventListener("click", () => confirming ? configure("DELETE") : removeLabel(true));

  function updateMask() {
    mask.textContent = masked ? t("显示标题", "Show titles") : t("隐藏标题", "Hide titles");
    mask.setAttribute("aria-pressed", String(masked));
    if (masked) search.placeholder = t("搜索项目或会话 ID", "Search projects or session IDs");
    else search.placeholder = t("搜索标题、项目或会话 ID", "Search titles, projects or session IDs");
  }
  mask.addEventListener("click", () => {
    masked = !masked;
    search.value = "";
    updateMask();
    onFilter();
  });
  project.addEventListener("change", onFilter);
  search.addEventListener("input", onFilter);

  function render() {
    const { host, request, result, error, format } = active;
    host.innerHTML = `<div class="insight-actions">
      <button type="button" data-diagnose="local">${t("本地诊断", "Local diagnosis")}</button>
      <button type="button" data-diagnose="ai">${t("AI 分析", "AI analysis")}</button>
      ${request ? `<span role="status">${t("分析中…", "Analyzing…")}</span>` : ""}
      ${settings?.hasKey ? `<span>${escape(settings.model)}</span>` : ""}
    </div>
    ${error ? `<p class="field-error" role="alert">${escape(error)}</p>` : ""}
    ${result ? findings(result, format, t) : ""}`;
    for (const button of host.querySelectorAll("[data-diagnose]")) {
      button.disabled = !!request;
      button.onclick = () => analyze(button.dataset.diagnose === "ai");
    }
  }
  async function analyze(ai) {
    const selected = active;
    if (!selected || selected.request) return;
    const request = selected.request = new AbortController();
    selected.error = "";
    render();
    try {
      if (ai && !settings?.hasKey) {
        settings = await api("/session-ai", { signal: request.signal });
        if (request.signal.aborted) return;
        if (!settings.hasKey) return configure();
      }
      const path = "/usage/session-diagnosis?" + selected.query + "&id=" + encodeURIComponent(selected.id);
      const result = await api(path, { signal: request.signal,
        ...(ai ? { method: "POST", body: { language: language() === "zh-CN" ? "zh" : "en" } } : {}) });
      if (!request.signal.aborted) selected.result = result;
    } catch (error) {
      if (!request.signal.aborted) selected.error = language() === "zh-CN" && error.detail ? error.detail :
        error.status === 429 ? t("请稍后重试。", "Another analysis is in progress. Try again shortly.") :
        ai ? t("无法调用模型，请检查 AI 设置。", "AI request failed. Check AI settings.") :
          t("无法完成诊断，请刷新重试。", "Diagnosis failed. Refresh and try again.");
    } finally {
      if (request === selected.request && active === selected) {
        selected.request = undefined;
        render();
      }
    }
  }

  return {
    reset,
    update(rows) {
      const value = project.value;
      const names = new Map();
      for (const { identity } of rows) {
        if (identity) names.set(identity.projectId ?? "-", projectLabel(identity, t));
      }
      const ordered = [...names].sort((a, b) => a[1].localeCompare(b[1], language(), { numeric: true, sensitivity: "base" }));
      project.replaceChildren(new Option(t("全部项目", "All projects"), ""), ...ordered.map(([id, label]) => new Option(label, id)));
      if (names.has(value)) project.value = value;
      updateMask();
    },
    matches(row) {
      if (project.value && (row.identity?.projectId ?? "-") !== project.value) return false;
      return matchesSessionSearch(row, search.value, masked, t);
    },
    filtered: () => !!(project.value || search.value),
    label(row, detail = false) {
      const i = row.identity;
      if (!i) return "";
      const id = i.nativeId || shortId(row.id);
      const parent = i.parentId && ((!masked && i.parentTitle) || i.parentNativeId || shortId(i.parentId));
      const title = (!masked && i.title) || (parent ? t("子会话", "Child session") : t("未命名会话", "Untitled session"));
      const line = [projectLabel(i, t), title, parent && parentLabel(parent, t),
        !masked && i.rootTitle && t("主会话 ", "Root ") + i.rootTitle,
        (detail || !i.title || masked) && id].filter(Boolean).join(" · ");
      return `<span class="session-identity" title="${escape(line)}">${escape(line)}</span>`;
    },
    attach(host, id, query, format) {
      if (!host) return reset();
      if (active?.id !== id || active.query !== query) {
        reset();
        active = { id, query };
      }
      Object.assign(active, { host, format });
      render();
    },
    close() {
      reset();
      close();
      search.value = "";
      project.replaceChildren();
      settings = undefined;
    },
  };
}
