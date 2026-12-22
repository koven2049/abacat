# 数据源

[English](sources.md) · [首页](../README.zh.md)

在运行客户端的账户下执行 `abacat ledger sync`。采集范围取决于客户端实际记录并留存的用量。看板的「数据源」页列出受支持的版本、各设备的采集状态和覆盖缺口。

## 其他电脑上的数据源

[连接助手](dashboard.zh.md#添加设备)检查常用位置，并在本机记住已验证的自定义位置。手动配置优先，未发现的 Agent 默认隐藏。已识别但暂无用量的 Agent 可在首次使用后重新同步。

如缺少某项，在该电脑上选择对应 Agent 的用量目录或数据库文件。主目录外的位置须在本机明确授权。请选择包含有效用量记录的实际位置，符号链接不受支持。若显示无法读取，请先检查账户权限和日志格式。位置和原始日志仅保存在本机。

## 支持的日志

| 来源 ID | 默认读取位置 | 计数与金额 |
| --- | --- | --- |
| `claude` | `~/.claude/projects`、`~/.config/claude/projects` | 统计请求、Token 和已记录或按 API 费率估算的费用，去除重放请求。 |
| `codex` | `~/.codex/sessions`、`~/.codex/archived_sessions` | 累积 `token_count` 换算成请求增量。保留可用的已记录费用，其余按模型估算。 |
| `workbuddy` | `~/.workbuddy/projects` | 统计客户端公开的 Token 和积分。 |
| `kimi` | `~/.kimi-code/sessions`、`~/.kimi/sessions`、[Kimi Work 桌面端运行目录](../providers/kimi.js) | 读取用量记录或旧版状态增量，复制前缀只算一次，美元列按目录价估算。 |
| `qoder` | `~/.qoder/projects`、`~/.qoder-cn/projects` | 有积分则统计旧版订阅积分，新版可退化为请求数。Token Plan 统计请求数。 |
| `zcode` | `~/.zcode/cli/db/db.sqlite` | 读取 SQLite 用量表，部分客户端版本缺少字段或使用其他表结构。 |
| `pi` | `~/.pi/agent/sessions`、`~/.multica/pi-sessions` | 读取 v3 会话 JSONL，保留已记录或目录估算费用。 |
| `dsh` | `~/.dsh/sessions`、`~/.multica/dsh-sessions` 和投影缓存 | 读取 v4 Zstandard 明细，总量一致时用会话级估算填补缺口。 |
| `antigravity` | `~/.gemini/antigravity/conversations`、`~/.gemini/antigravity-cli/conversations` | 桌面和 CLI 用量元数据。有可靠的精确模型记录时才估算费用。 |
| `opencode` | `~/.local/share/opencode/opencode.db` | 统计助手消息和 V2 上下文压缩用量，保留已记录的美元费用或按价表估算。 |

Windows 和 Linux 上的客户端须使用受支持的日志格式和路径。macOS 桌面端路径仅适用于 macOS。[价格说明](pricing.zh.md)中列有记录值和估算值的口径。

## Orca 会话识别（macOS）

采集时自动只读查询 `~/Library/Application Support/orca/agent-session-domain.db`，匹配本机 Orca 创建的 Claude Code、Codex 和 Antigravity 会话。账本只新增 Agent 类型和匿名会话键。已识别的关联会保留，清理 Orca 历史不会抹掉这些关联。

Token、请求和费用取自底层 Agent 日志，同一会话只计一次。在其他应用续聊时，会话仍归属创建它的平台。仅导入、远程运行或缺少原生会话 ID 的记录无法归入 Orca。没有底层用量日志时不会推算用量。

## 任务分析元数据

`abacat ledger sync` 只使用会话中已有的工作目录和仓库地址识别项目。相同目录只有一个已知仓库地址时可合并统计。没有地址或地址冲突时，未标明仓库的会话按目录归类。采集、看板和定时上报都不会读取项目的 `.git`，也无需安装 Git。

账房猫提取可信的独立标题、用户提问的时间和去重标识，不保存提问与回复原文。默认同步匿名任务统计。采集端可向[指定 SSH 目标](ledger.zh.md#在另一台机器上查看项目名和会话标题)附送项目显示名和独立标题。完整路径和 Git 地址留在本机。

Claude Code 优先采用手动标题，其次采用日志中已有且通过首问比对的 `ai-title`。Codex 读取 `session_index.jsonl` 和 `state_*.sqlite` 的线程标题，DSH 只采用 `provider` 来源标题，Kimi 读取 `state.json` 的工作目录和 `turn.prompt`/`turn.steer`，ZCode 读取会话表与 `real_user` 提问，Antigravity 读取会话摘要和 `USER_EXPLICIT` 输入。

发送前会在来源机器核对 Codex、Antigravity 的首条提问和 ZCode 的标题来源。缺少依据、疑似复制首问、含路径或疑似凭据的标题会被省略。项目显示名优先采用仓库短名，其次采用目录末级名称。

## 测试和配置数据源

1. 用管理员身份打开「数据源」。点「刷新」检查一项，或点「全部刷新」检查看板主机上所有已启用的数据源。页面显示最近的检测结果和时间，重启后仍可查看。其他设备显示上次上报状态，无法从这里检查。
2. 查看「刷新」旁的指示灯。灰色表示尚未检测，绿色表示至少一条路径读到了兼容的用量记录，红色表示检测失败。失败原因见卡片。检测采用只读抽样，可能漏掉零散记录。
3. 点「用量 → 立即采集」导入用量，或等待下一次账本同步。看板发起的采集和重新计价任务最多运行 15 分钟。

迁移日志时点「编辑」，保留原有 ID 和历史。接入兼容的新来源时点「添加 Agent」。每行填写看板用户主目录下的一个日志目录，例如
`~/my-agent/sessions`。ZCode 和 OpenCode 每个来源填写一个 SQLite 文件。客户端还没写日志时也可以先保存路径。
「测试」只检查草稿，不覆盖已保存的结果。保存已启用的数据源会立即复测。

各路径不能重叠或经过符号链接。`~/.ssh`、`~/.cloudflared`、`~/.abacat-service`、`~/.config/gcloud` 和
`~/.docker` 等目录不能用作数据源。已有路径命中限制时，数据源会停用，改用允许的路径后可启用，内置源也可以「恢复默认」。
停用 Agent 会保留路径和历史。用卡片上的 ID 执行 `abacat <id> daily --json` 可查询该来源。

## OpenCode

用 `XDG_DATA_HOME` 更改数据目录，或用 `AIUSAGE_OPENCODE_DB` 直接指定文件。采集器只读打开数据库。

统计 V1 `message` 和 V2 `session_message` 中的助手用量，以及 V2 单独记录的上下文压缩用量。两个版本中同一 ID 的消息只算一次。
消息分块、会话汇总、旧版 JSON 文件和技能调用均不计入。

推理 Token 计入输出，缓存读取和写入分开统计。优先保留已记录的美元金额（含 0），缺失时按价表估算，无法定价则标为未知。

已有互推配置时，先升级看板和接收端 CLI，再升级发送端。若 `abacat ledger status` 显示 `rulesPending: true`，
按[账本升级步骤](ledger.zh.md#采集和核对)处理。

## 配置与采集器细节

- 网页与同一账户的 CLI 共用 `~/.ai/aiusage/sources.json`。版本 1 的 `sources` 列表存放路径覆盖和新增 Agent。
  每项包含固定的 `id`、名称 `name`、固定的日志格式 `format`、路径 `paths` 和可选停用标记 `disabled`。解析、计价和去重沿用所选格式。
- `~/.ai/aiusage/source-checks.sqlite3` 按看板状态目录保存检测结果，用摘要匹配数据源和配置，不保存原始路径或日志内容。
  SQLite 检测在非可信架构模式下读取普通表。
- JSONL 单行上限为 32 MiB。跳过超长行，尚未写完的行留待下次采集。DSH 的 Zstandard 压缩帧、解压输出和解压窗口各限 32 MiB。
  帧超限时停止读取该文件并保留此前的记录。在 POSIX 系统上，Qoder 模型名缓存仅文件所有者可读写。
- 采集器设置见[注册表](../providers/index.js)。全新日志格式需先[接入采集器](providers.zh.md)。
