"use strict";

// Fixed task categories. Index 7 is reserved for ledger sessions without
// local transcript metadata and is never assigned by the keyword rules.
const categories = Object.freeze([
  { id: 0, zh: "编码开发", en: "Coding", color: "#0b7057" },
  { id: 1, zh: "排障修复", en: "Debugging", color: "#4087c7" },
  { id: 2, zh: "技术研究", en: "Research", color: "#8c75c4" },
  { id: 3, zh: "财经研究", en: "Finance", color: "#b67814" },
  { id: 4, zh: "文艺创作", en: "Creative", color: "#c65d49" },
  { id: 5, zh: "运维部署", en: "Operations", color: "#47889a" },
  { id: 6, zh: "其他", en: "Other", color: "#788780" },
  { id: 7, zh: "记录缺失", en: "Missing log", color: "#96a4a1" },
]);
const MISSING = 7;
const OTHER = 6;
const RULE_VERSION = "task-rules-3";

// Latin keywords match whole words so common words like "capital" or "history"
// do not trigger "api" or "story". Chinese keywords stay substring matches.
const words = (...list) => `\\b(?:${list.join("|")})\\b`;
const rules = [
  [3, new RegExp(`股票|财经|投资|基金|财报|估值|行情|交易|经济|金融|债券|宏观|证券|${words(
    "portfolio", "stocks?", "financ(?:e|ial)", "markets?", "trading", "invest(?:s|ed|ing|ments?)?", "equity")}`, "i")],
  [4, new RegExp(`小说|故事|诗歌|散文|剧本|创作|文案|文章|写作|播客|歌词|随笔|书评|影评|${words(
    "story", "stories", "novels?", "poems?", "essays?", "creative", "writing", "blogs?")}`, "i")],
  [1, new RegExp(`修复|排查|报错|错误|崩溃|异常|故障|定位问题|不工作|${words(
    "bugs?", "errors?", "fix(?:es|ed|ing)?", "debug(?:s|ged|ging)?", "crash(?:es|ed|ing)?", "broken", "regressions?")}`, "i")],
  [5, new RegExp(`部署|服务器|运维|发布|上线|域名|证书|备份|监控|迁移|定时任务|日志|${words(
    "nginx", "docker", "ssh", "deploy(?:s|ed|ing|ment)?", "servers?", "backups?", "ops", "migrations?")}`, "i")],
  [0, new RegExp(`开发|实现|重构|代码|功能|编写|新增|接入|组件|接口|页面|测试|脚本|${words(
    "build", "implement(?:s|ed|ing)?", "refactor(?:s|ed|ing)?", "code", "features?", "apis?", "components?")}`, "i")],
  [2, new RegExp(`调研|研究|分析|方案|评估|对比|探索|了解|学习|技术|原理|架构|${words(
    "research", "investigat(?:e|es|ed|ing|ion)", "analyz(?:e|es|ed|ing)", "compare", "explor(?:e|es|ed|ing)", "study", "design")}`, "i")],
];

const priority = new Map(rules.map(([category], index) => [category, index]));
const OTHER_PRIORITY = rules.length;

function categoryPriority(category) {
  return priority.has(category) ? priority.get(category) : OTHER_PRIORITY;
}

function classifyTask(title, prompt) {
  const text = [title, prompt].filter((part) => typeof part === "string" && part).join("\n");
  if (!text.trim()) return OTHER;
  for (const [category, pattern] of rules) {
    if (pattern.test(text)) return category;
  }
  return OTHER;
}

// Combine categories from separate metadata files for the same session by
// rule priority so it matches classifying the combined title and prompt.
function mergeCategory(left, right) {
  if (!Number.isInteger(left)) return right;
  if (!Number.isInteger(right)) return left;
  return categoryPriority(left) <= categoryPriority(right) ? left : right;
}

module.exports = { categories, classifyTask, mergeCategory, MISSING, OTHER, RULE_VERSION };
