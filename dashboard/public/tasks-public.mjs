export const TASK_CATEGORIES = [
  { id: 0, zh: "编码开发", en: "Coding", color: "#0b7057" },
  { id: 1, zh: "排障修复", en: "Debugging", color: "#4087c7" },
  { id: 2, zh: "技术研究", en: "Research", color: "#8c75c4" },
  { id: 3, zh: "财经研究", en: "Finance", color: "#b67814" },
  { id: 4, zh: "文艺创作", en: "Creative", color: "#c65d49" },
  { id: 5, zh: "运维部署", en: "Operations", color: "#47889a" },
  { id: 6, zh: "其他", en: "Other", color: "#788780" },
  { id: 7, zh: "记录缺失", en: "Missing log", color: "#96a4a1" },
];

export const taskText = (locale, zh, en) => (locale === "zh-CN" ? zh : en);

export function categoryName(id, locale) {
  const category = TASK_CATEGORIES[id];
  return category ? taskText(locale, category.zh, category.en) : "";
}

const compactFormat = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
const exactFormat = new Intl.NumberFormat("en-US");
export const compactNumber = (value) => (Number.isFinite(value) ? compactFormat.format(value) : "—");
export const exactNumber = (value) => (Number.isFinite(value) ? exactFormat.format(value) : "—");

export function ringMarkup(rows, total, metric, options = {}) {
  const size = options.size ?? 200;
  const radius = options.radius ?? 82;
  const width = options.width ?? 27;
  let position = 0;
  const circles = rows.map((row) => {
    const value = row[metric] ?? 0;
    const share = total > 0 ? (100 * value) / total : 0;
    const offset = position;
    position += share;
    const gap = Math.min(share * 0.15, 0.48);
    return `<circle cx="${size / 2}" cy="${size / 2}" r="${radius}" pathLength="100" fill="none" stroke="${row.color}" stroke-width="${width}" stroke-dasharray="${Math.max(0, share - gap)} ${100 - share + gap}" stroke-dashoffset="${-offset}" data-category="${row.id}"></circle>`;
  }).join("");
  return `<svg viewBox="0 0 ${size} ${size}" aria-hidden="true" focusable="false">${circles}</svg>`;
}

export function renderPublicSummary(container, data, { locale = "zh-CN" } = {}) {
  const t = (zh, en) => taskText(locale, zh, en);
  const tokenKnown = data.tokenKnown !== false;
  const metric = tokenKnown ? "tokens" : "sessions";
  const rows = (data.categories ?? []).map((row) => {
    const category = TASK_CATEGORIES[row.id] ?? TASK_CATEGORIES[6];
    return { ...row, label: taskText(locale, category.zh, category.en), color: category.color };
  }).filter((row) => row.sessions || row.tokens);
  const total = rows.reduce((sum, row) => sum + (row[metric] ?? 0), 0);
  container.replaceChildren();
  const summary = document.createElement("p");
  summary.className = "tasks-public-summary";
  summary.textContent = `${t("已识别项目", "Projects")} ${exactNumber(data.projectCount)} · ${t("主会话", "Main sessions")} ${exactNumber(data.sessionCount)}`;
  container.append(summary);
  const grid = document.createElement("div");
  grid.className = "tasks-public-grid";
  const ring = document.createElement("div");
  ring.className = "tasks-ring tasks-public-ring";
  ring.innerHTML = ringMarkup(rows, total, metric, { size: 200, radius: 82, width: 27 });
  const center = document.createElement("div");
  center.className = "tasks-ring-center";
  const centerValue = document.createElement("strong");
  centerValue.textContent = metric === "tokens" ? compactNumber(total) : exactNumber(total);
  const centerLabel = document.createElement("span");
  centerLabel.textContent = metric === "tokens" ? t("Token 用量", "Tokens") : t("会话数", "Sessions");
  center.append(centerValue, centerLabel);
  ring.append(center);
  const list = document.createElement("div");
  list.className = "tasks-public-rows";
  for (const row of rows) {
    const item = document.createElement("div");
    item.className = "tasks-public-row";
    const label = document.createElement("span");
    label.className = "tasks-category-label";
    const dot = document.createElement("i");
    dot.style.background = row.color;
    label.append(dot, document.createTextNode(row.label));
    const sessions = document.createElement("span");
    sessions.textContent = `${exactNumber(row.sessions)} ${t("个会话", "sessions")}`;
    const tokens = document.createElement("strong");
    tokens.textContent = tokenKnown ? compactNumber(row.tokens) : "—";
    const share = document.createElement("em");
    share.style.setProperty("--color", row.color);
    share.style.setProperty("--v", `${total > 0 ? (100 * (row[metric] ?? 0)) / total : 0}%`);
    item.append(label, sessions, tokens, share);
    list.append(item);
  }
  grid.append(ring, list);
  container.append(grid);
}
