# 技能调用

[English](skills.md) · [首页](../README.zh.md)

用 `abacat skills` 查看受支持客户端的技能调用次数，或用 `abacat codex skills` 查看单个客户端。

| 参数 | 报表范围 |
| --- | --- |
| `--since DATE\|Nd\|all` | 按本地时区，从起日统计到今天，含首尾两天。默认 `30d` 从 30 天前开始。例如 11 月 18 日运行 `--since 3d`，起点是 11 月 15 日零点。用 `all` 查询留存的全部历史。 |
| `--strict`（默认） | 按技能名精确匹配 `~/.agents/skills` 中含 `SKILL.md` 的目录，包含子目录和符号链接。目录不存在或为空时匹配不到技能。 |
| `--full` | 纳入内置和已卸载的技能，以及名称未知的调用。 |
| `--include-inferred` | 在明确调用之外，纳入符合条件的单个 `SKILL.md` 读取记录。默认只计明确调用。 |
| `--json` | 以 JSON 输出次数和覆盖情况。 |

首次技能同步后读取本机账本，此前直接扫描本机日志。运行 `abacat ledger sync` 可立即刷新。已安装的采集任务约每 15 分钟随用量一起更新。
原日志清理后，已入账事件仍可查询，并随账本一起备份。查询参数只影响报表范围。

## 读懂结果

表格在技能名旁显示合计，按合计降序排列，同次数按技能名排序。零表示该来源可解析但未观察到符合条件的调用，长横线表示无法统计。
星号表示部分覆盖，缺口见表下说明。

开启 `--include-inferred` 后，`5 (~2)` 表示共 5 次，其中 2 次来自推断。同一回合内，同一技能的分块读取合并，优先计入明确调用。
技能在同一回合中被编辑过时，该回合的读取不计为推断调用。
独立的明确调用按各自的事件标识计数。无法还原名称的明确调用在 `--full` 中列为「技能名未知」，并计入调用合计。

<details>
<summary>各客户端的调用证据</summary>

| 客户端 | 证据与覆盖范围 |
| --- | --- |
| Claude、Codex | Claude 记录 Skill 工具调用和带标记的技能加载。Codex 记录客户端选中技能的标记。 |
| WorkBuddy、Qoder | 识别 Skill 工具调用和带标记的预加载或加载。WorkBuddy 的会话索引可以指出所选日期内已删除的会话。 |
| ZCode | 关联已完成的工具用量和会话参数，同一原始消息的分叉副本只算一次。原件清理后，带原始标识和时间的副本可还原事件。仅有桌面索引任务、缺少调用事件的日期标为部分覆盖。 |
| Kimi | 新版 wire 日志记录 Skill 工具调用和激活标记，标记与工具调用重复时只算一次。旧版 wire 日志及 Kimi 桌面端成功读取内建技能的事件可用于推断。推断时排除后台技能摘要任务。 |
| DSH | 读取 v4 会话明细中的技能工具参数和带 `skill-invocation` 标记的手动激活。用量缓存无法补回缺失的技能事件。 |
| pi | v3 会话中的工具读取记录可用于推断。 |

普通消息、技能列表和金额中的美元符号不能作为调用证据。推断要求工具参数能确认读取了技能目录下的单个 `SKILL.md`。

</details>

<details>
<summary>JSON 字段</summary>

- `interval` 含起止日和时区。全历史的 `start` 为 `null`。`scope` 为 `strict` 或 `full`，`mode` 为 `explicit` 或 `include-inferred`。
- `coverage` 给出各来源的状态和原因。排序后的 `rows` 包含 `name`、各来源的次数 `bySource` 和行合计 `total`。未知名称为 `null`。
- `subtotals` 和 `total` 给出各来源小计和总计。计数对象含数值字段 `explicit`、`inferred`、`total`，
  不可统计的计数为 `null`。`skillCount` 只计已知名称。
- `syncedAt` 为账本同步时间，直接读取日志时为 `null`。

</details>

用 `abacat skills --help` 查看参数，或用 `abacat SOURCE skills --help` 查看各客户端的说明。
