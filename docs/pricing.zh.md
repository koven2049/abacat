# 定价与本地覆盖

[English](pricing.md) · [首页](../README.zh.md)

看板的美元列是 API 等价估算。客户端直接提供费用时保留其记录。模型缺价时显示不可用或部分已知。积分和只有请求数的套餐单独计数。

## 第一次定价

首次安装可离线查看 181 条内置报价，包含不同渠道、版本和估算。升级后已有缓存会继续使用。
要补入新版报价，在「模型价格」点「刷新全部」。刷新时下载公开价表，在本机匹配模型和提供商，
无需模型 API Key，也不会向价表来源发送对话或模型列表。

1. 点「待定价」查看缺价、费率不全或估价待确认的模型。
2. 选「填价格」，按美元／百万 Token 填输入和输出单价，免费填 0，填写后点「保存」。手填价格优先，刷新时保留。
   也可选「关联价格」，核对目标费率后点「确认关联」。关联沿用目标费率，保留原模型名和用量。
   可更改关联，也可保存手填价格来解除。
3. 将新费率用于历史记录时，点「重算账本」，等到显示「账本重算完成」。客户端已报金额和旧修订保留。
   预演和按范围重算见[重算和回退](ledger.zh.md#重算和回退)。

内置的 `auto` 跟随 `qwen3.6-plus`，`codex-auto-review` 跟随 `gpt-5.3-codex-spark`。
两项都用于估算。如果实际路由不同，可在「关联价格」中修改。标为「估价待确认」的报价也可手动校正。

<details>
<summary>价表缓存位置与修复</summary>

每账户缓存默认在 `~/.cache/aiusage/pricing-cache.json`。`XDG_CACHE_HOME` 可调整缓存目录，
`AIUSAGE_PRICING_CACHE` 可指定文件。缓存不存在时读取内置价表，缓存损坏会给出错误，避免静默按零元计算。
缓存中的费率、生效区间或倍率无效时，先修复文件或还原备份再刷新。

</details>

### 刷新规则

「刷新全部」、单行「刷新」和 `node lib/update-price.js [MODEL]` 均查询 LiteLLM 目录，关联项查询目标模型。
省略命令中的模型名时，扫描支持目录定价的本机记录和账本，包括 Codex 实时和归档会话。
命令更新缓存后会同步已有账本。

目录按提供商和模型名匹配有效费率，GPT 可使用 `openai/` 同名别名。刷新失败或无匹配时保留可用的本地费率，
缺项可用内置价表补齐。命令请求目录失败时非零退出。下载上限为 16 MiB，不接受重定向。

同一提供商省略缓存读写价或分档时保留已有值。无日期的新报价与当前分时费率冲突时，
按取得报价的 UTC 日期切换，保留更早的区间。生效日期按 UTC 升序，快速模式倍率须为有限正数。
自动采集只尝试补缺，成功查询目录仍无报价时等待 24 小时再试。

## 缓存命中率

命中率等于缓存读取量除以全部输入量。全部输入包括未缓存输入、缓存读取和缓存写入。
汇总时先合计各项 Token，再计算比例。没有输入时显示「—」。
账本费用已按相应的缓存费率计算。旧设备可能缺少缓存计数，缓存分析会注明缺报。

## 费率来源

内置价表只放可公开的费率与标明口径的估算。来源别名或估算原因在对应条目的 `source` 中说明。

| 来源 | 费率依据 |
| --- | --- |
| 离线扩展价表 | [LiteLLM 目录 `d72be33`](https://github.com/BerriAI/litellm/blob/d72be3331a65d61fbbc286a91ffda9a44a1deb56/model_prices_and_context_window.json)，2026-12-22。提供商前缀区分同名模型的不同渠道。 |
| GPT 系列与生效时间段 | [OpenAI 模型参考](https://developers.openai.com/api/docs/models)和各条目的来源。 |
| Claude Fable 5 | [LiteLLM 目录 `3b40ac9`](https://github.com/BerriAI/litellm/blob/3b40ac987fb4fe08061b67dda91b286dc41bee28/model_prices_and_context_window.json)，基础费率于 2026-12-10 核对。 |
| GLM 和 DeepSeek | [智谱模型参考](https://docs.bigmodel.cn/cn/guide/models/text/glm-5.3)和 [DeepSeek 定价](https://api-docs.deepseek.com/quick_start/pricing)，分别于 2026 年 9 月、10 月原始核实。 |
| 在线刷新 | [LiteLLM 公开价表](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json)，刷新时查询。 |

实际费用以厂商账单为准。账户专属报价可作为本地覆盖，留在本机价表。
