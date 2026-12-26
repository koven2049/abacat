# 本地用量账本

[English](ledger.md) · [首页](../README.zh.md)

[采集核对](#采集和核对) · [跨机配对](#跨机用量互推) · [查报表](#报表和追溯) · [价格维护](#价格维护) · [重算和回退](#重算和回退) · [手工补记](#手工补记冲销和撤销) · [备份和恢复](#一致性备份和恢复)

## 账本和账户

每个账户的账本默认位于 `~/.ai/aiusage/ledger.sqlite3`。源日志仍由对应客户端维护。
设置 `AIUSAGE_LEDGER_DB` 可指定另一个账本路径，账本身份、修订与备份随该账户保留。
用户级安装从检出目录执行维护命令，共享安装从共享代码目录执行。

按日期查询时，账本通过时间索引定位当前有效记录。旧账本下次以可写方式打开时
（例如正常采集时）会在一个事务内自动建索引。升级前仍可只读查询。
建索引不会改动账目、历史修订或已入账费用。

## 采集和核对

```bash
abacat ledger sync
abacat ledger status
abacat --since all --json
```

每个账户首次运行 `sync` 时扫描可访问的数据源。按来源核对 `status` 的观察数、
源文件或表数量、时间覆盖、条目和 token，并用日报核对请求、积分、已知美元
费用和缺价请求。首次采集前已删且无可读备份的记录属于历史缺口。

账本同步时会一并更新[技能调用统计](skills.zh.md)，整库备份也会保留这些记录。
pi 和 DSH 的独立会话报表在 `title` 字段中显示会话 ID。

后续同步只处理有变化的来源。导入中断可重新运行 `sync`。原日志离线或被删不会抹去已采集的用量。
升级后若显示 `rulesPending: true`，账本继续保存新证据，报表沿用上次计算的 `lastSync`，
定时任务暂停推送。先预演并应用[全量重算](#重算和回退)，再运行 `abacat ledger sync`。

在 macOS 上，分别登录各采集账户的桌面，运行 `abacat ledger install-schedule`。
任务 `com.personal.aiusage.ledger` 加载时执行一次 `node ledger.js maintain`，此后约每 15 分钟执行一次。
`maintain` 还会按账户配置推送用量，并检查是否需要创建当日备份。任务错误日志位于
`~/.ai/aiusage/collector.err`。

`ledger status`、`ledger sync` 和 `maintain` 的 `taskCoverage` 核对今天和前两天本机及已收到的 SSH 快照。
`gaps` 按设备和来源列出缺任务记录的会话数、对应 Token（`missingSessions`、`missingTokens`），
以及日报与会话明细的 Token 差额（`ungroupedTokens`）。空列表表示已收到的用量能对上，仍需检查设备同步时间。
检查失败时返回 `null`。定时采集会把检查失败或发现的差异写入错误日志。

原日志轮换、暂时不可读或规则升级时，已采集的任务信息留在本机账本。原始依据缺失后不再从该记录外发名称。
接收端按账本、来源和会话匹配匿名任务信息，补回近期用量仍引用的旧记录。名称共享仍由发送方单独控制。

## 跨机用量互推

新安装设备统一使用[签名 HTTPS 上报](dashboard.zh.md#添加设备)，不需要本节配置。以下内容仅用于旧版 SSH 配对和兼容维护。

### 配对与验证

两端须能运行 `abacat`。预先在采集账户的 SSH 已知主机记录中确认接收端主机密钥，并确保能用现有密钥免交互登录。

以下以 `laptop` 为采集端配对 ID、`viewer@desk` 为接收账户的 SSH 地址。执行前替换为实际值。
已有配对的采集端沿用 `abacat peers` 显示的 `Local ID`。

1. 在接收账户下允许采集端的配对 ID。若已有允许列表，保留仍需接收的 ID，用逗号分隔。

   ```sh
   abacat peers setup --receive-from laptop
   ```

2. 在采集账户下配置接收地址，采集并推送。SSH 会自动查找远端 `PATH` 及标准 CLI、
   托管看板安装位置。若接收端使用自定义目录或仅解压了 ZIP，且无法自动找到命令，请用
   `--remote-cli '/path/to/scripts/usage.sh'` 指定接收端脚本的绝对路径。

   ```sh
   abacat peers setup --id laptop --push-to viewer@desk
   abacat ledger sync
   abacat peers push
   ```

3. 推送结果出现 `saved` 或 `already has` 表示接收账户已确认。回到接收账户，
   用 `abacat peers` 查看 `Received snapshots`，再查对应的日报。

   ```sh
   abacat --peer laptop --since 7d
   ```

互推时交换发送方和接收方再做一次。已安装定时采集的账户会在后续采集时自动推送，失败时保留已收到的快照并在下轮重试。
`abacat peers --json` 可读取配置、上次推送状态和已收快照，日报也可加 `--json`。

### 配置与升级

`abacat peers setup` 不加参数时启动向导，`abacat peers setup --help` 列出脚本参数。
配置保存在账本同目录的 `peers.json`，默认位于 `~/.ai/aiusage/peers.json`。
SSH 使用批处理和严格主机密钥检查，并禁用转发。

- 用 `abacat peers setup --port 2222` 设置 SSH 端口（1–65535），用 `--port ''` 恢复 SSH 默认配置。
  测试、手动推送和定时任务共用端口。
- 用 `--push-to ''` 暂停发送，用 `--receive-from ''` 暂停接收。向导里对应项填 `-`。
- 迁移命令名时先升级发送端。远端 `PATH` 中优先查找 `abacat`，缺少时使用 `aiusage`。
  如果已配置 `/usr/local/bin/aiusage`、`/Users/<user>/.local/bin/aiusage` 或 `/home/<user>/.local/bin/aiusage`，
  优先使用同目录的 `abacat`，只有该入口不存在才使用旧路径。其他绝对路径按配置使用。
  用 `abacat peers setup --remote-cli ''` 恢复 `PATH` 查找，再用 `abacat peers push` 核对送达。
- 新增数据源时先升级看板和接收端 CLI，再升级发送端。旧接收端会拒绝含未知来源 ID 的快照。

### 在另一台机器上查看项目名和会话标题

先更新接收端的 CLI 和看板，再更新采集端。确认 `abacat peers` 中的 SSH 目标是自己的可信账户，在采集端运行以下命令：

```sh
abacat peers setup --task-names on
abacat peers push
```

默认关闭。开启后，手动推送和定时任务都向当前 SSH 目标附送项目显示名和可信的独立标题。
更换目标、端口、远端 CLI 或本机配对 ID 会重置此选项。要撤回，在原采集端运行
`abacat peers setup --task-names off` 再推送。接收端会清除该来源的当前名称，历史备份保留原来的密文。
双向配对的两个方向分别设置。签名 HTTPS 同步始终只发匿名任务统计。

### 共享工具统计

工具统计另行授权，默认关闭。两端更新后，在采集端运行
`abacat peers setup --tool-stats on` 并执行 `abacat peers push`。后续定时推送也会向该
SSH 目标附送最近 90 个自然日的工具、MCP 和 Skill 名称、匿名会话标识及数字统计。
不附送对话、参数、命令、返回正文或路径。接收端单独加密保存，不经普通快照、HTTPS 或其他设备转发。
更换目标、端口、远端 CLI 或本机配对 ID 会重置授权。要清除接收端当前副本，在原采集端执行
`abacat peers setup --tool-stats off` 后再次推送。历史备份保留原有密文。
若接收端版本过旧或统计超出大小限制，用量仍可同步，命令会提示工具统计未获确认。

### 快照与报表

首次推送发送按发送方时区统计的全部日报，后续通常只发最近 90 天，接收方保留更早的日期。
满 7 天或更早的记录有修正时重新全量校对。大快照按日期分段，接收方收齐后更新，单条消息上限 16 MiB。
SSH 接收端将每个发送方 ID 绑定到首次收到的账本 UUID。

新快照可携带主机名。看板优先显示手动别名，其次显示上报的主机名，旧设备仍可用 SSH 主机或配对 ID 识别。
授权、推送和查询使用配对 ID。同一 ID 同时有 SSH 和已授权的[签名 HTTPS 快照](dashboard.zh.md#添加设备)时，看板使用签名快照。
将该设备切回 SSH 前，先撤销其 HTTPS 上报授权。

快照可附送截至 `lastSync` 所在小时的 24 个连续小时，以及此前 25 小时的汇总。
日报与小时数据来自同一修订，分段时小时数据只随最后一段发送。超出大小上限时，
依次尝试省略小时模型费用、小时 Agent 明细、较早的小时汇总、小时缓存和最近 24 小时的汇总。
如果仍放不下，先去掉会话计时和上下文，再尝试去掉会话分组。每次都重新尝试保留小时数据。日报含缓存汇总，旧版 v1 只有原有日报。
字段和校验见[跨设备快照契约](api.zh.md#跨设备快照)。

[手机看板](dashboard.zh.md#手机看板)按看板时区对齐小时，跨午夜或夏令时切换时按实际经过的小时计算。
「今天」用日报统计总量，图表绘制零点到当前小时。「近 24 小时」只合计当前及前 23 小时的已报用量，
缺报处留空并标明合计不完整。仅有会话累计数时，记在账本归属时间对应的小时。

没有兼容小时数据时仍可查看日报。只有小时汇总时，缺失的 Agent 或模型明细不能用日报补齐。
旧快照可保留模型 Token 数，缺少的模型费用显示为未知。发送端、接收端和看板均[升级](maintenance.zh.md)后，
下一次成功采集并推送的记录会带上模型费用。

## 报表和追溯

用 `abacat` 查看日报，或在看板按日期区间和设备查看用量。需要月报、小时报或会话明细时，
运行 `node report.js --help` 查看运维报表的用法。查询历史修订和计费证据时，直接使用账本脚本。

```bash
node report.js monthly --only workbuddy
node report.js session --expand
node ledger.js history
node ledger.js report daily --as-of 12
node ledger.js entries --source claude --since 20261101 --as-of 12
node ledger.js entry claude 'ENTRY_KEY' --as-of 12
```

`--as-of` 取 `history` 返回的修订号，按当时有效的计费明细与人工修正汇总。
`entries` 可按来源、起始日期和模型查找条目键。`entry` 返回指定条目和支持该条目的
来源证据，重算预览的 `examples` 与
`conflicts` 提供其中涉及的条目键。

`daily`、`monthly`、`hourly`、`session` 和 `days` 按本机时区聚合。`abacat` 默认输出表格，
加 `--json` 可输出 JSON。`node ledger.js report` 返回 JSON。逐事件数据按各条事件的时间分组。
只有会话累计量的记录会集中到记录的归属时间，其小时分布未知。
`costUSD` 统计已知价格，`unknownPriceRequests` 统计价格未知请求，`credits` 按来源
独立统计。

JSON 日报按日期和来源分组。每个模型在 `modelTokens` 中的计数是普通输入、输出、缓存写入和缓存读取
的带符号整数合计，在 `modelCosts` 中的金额合计已知美元费用。两项均包含所选修订中仍有效的人工差额。
模型名不合规或用量无法精确表示为整数时，记录只计入总量。没有可归属的用量时，两项均为 `{}`。
字段和缺价标记见[日报 JSON 契约](api.zh.md#本机用量日报-json)。

## Antigravity 用量

`abacat antigravity --since 7d` 显示 Antigravity 的逐日用量。

采集器只读打开每个会话的 SQLite 数据库，包含已提交到 WAL 的记录。默认目录为
`~/.gemini/antigravity/conversations/` 和 `~/.gemini/antigravity-cli/conversations/`，
也可用 `AIUSAGE_ANTIGRAVITY_DIR` 指定一个包含 `*.db` 的目录。
桌面端与 CLI 共用相同格式时可合并去重。每次模型生成保留实际响应模型、时间和用量。
普通输入、缓存读、缓存写和输出相加得到 Tokens；思考 token 已含在输出中。
定价使用实际响应模型的匹配费率，美元估算以 `~` 标记，缺价显示 `unknown USD`。
有些响应 ID 带有思考等级，或标识 Orchestrator 的规划和执行调用。明确标识底层模型的
编排别名可与对应模型合并统计，共用该模型费率。原始响应 ID 保存在采集证据中，归并后
也可在账本明细的 `responseModel` 核对。其他已确认费率的响应使用
`pricing-cache.json` 中 `antigravity/<RESPONSE_ID>` 的映射，按请求时间选择费率区间。
按角色建立的费率映射要求记录中的展示名与配置匹配，因为编排角色可以更换模型。
明细的 `estimatedModel` 和 `priceKey` 显示映射依据。可在看板价格页搜索响应 ID。
如果响应版本与界面展示模型相冲突，须有明确的定价归属才会建立映射。
订阅实扣和额度余额无法从这些 token 推算。已入账的记录支持离线查询和重算。

## 价格维护

费率更新见[定价与本地覆盖](pricing.zh.md)。运行 `abacat ledger sync` 将新费率补入未锁定的价格表，
也可用精确 GPT 报价替换旧的跨模型估价。同步发现缺价且本地缓存无报价时会尝试刷新，找到费率即以
`Price backfill` 为理由重算。价格表被 `rebuild --prices` 锁定或 `rulesPending` 为真时暂停回填。
需要将更新过的费率应用到历史条目时，按[重算和回退](#重算和回退)预演并应用 `node ledger.js rebuild --prices FILE`。

```bash
node report.js price
node report.js price gpt-6-astra claude-opus-4-8
```

查价为只读，费率单位为美元／百万 Token。指定模型可查看上下文阶梯、服务档位、1 小时缓存写入费率
和 Fast 模式倍率。上下文长度含输入与缓存 Token，Codex 的 Fast 档采用 `priority` 费率。

`Ledger` 为账本价格快照，`Cache only` 为仅见于本地缓存的报价。按模型查询时，费率不同会并列显示。
没有缓存时读取内置 `Seed`。账本使用快照估价，也可采用客户端记录的费用。
用 `node report.js price onerouter/gpt-6-luna` 查 Codex 自定义供应商报价，缺价时命令会标出用于估价的通用费率。
指定近似费率的条目会显示 `estimated_model` 所指的参照模型。账本明细的 `priceKey` 指向所用快照条目，
用量按原响应模型归集。用 `node ledger.js entries` 可核对具体条目。

## 重算和回退

```bash
# 预演及应用全量重算
node ledger.js rebuild
node ledger.js rebuild --apply --reason 'Apply updated accounting rules'

# 按来源、起始日期和模型重算
node ledger.js rebuild --source claude --since 20261101 --model claude-sonnet-4
node ledger.js rebuild --source claude --since 20261101 --model claude-sonnet-4 \
  --apply --reason 'Correct cache classification'

# 预演及应用撤销一次重算。假设当前修订 20 是重算，上一修订为 19。
node ledger.js restore 19 --reason 'Restore previous accounting results'
node ledger.js restore 19 --reason 'Restore previous accounting results' --apply
```

重算直接使用账本证据，支持在原客户端已卸载时执行。`--prices FILE` 接受和
`pricing-cache.json` 格式相同的模型价格表。预演列出增删改条目、token、已知美元金额、
各来源积分的差值，以及示例和人工修正冲突。预演回滚，显式传 `--apply` 才创建修订。
全量重算启用全局规则和价格，局部重算只修改范围内的条目。
`restore` 要求最新修订本身是重算，参数取这次重算的前一个修订号。

如果重算会修改已有人工修正关联的条目，应用前逐项核对 `conflicts`。确认原人工差额
在新计费明细上仍适用时，给应用命令加 `--accept-conflicts`。需要调整人工差额时，
先撤销原修正，再按重算后的条目追加正确的差额。回退重算请用 `restore`，
整库灾难恢复请使用快照。

## 手工补记、冲销和撤销

`adjust` 从 JSON 文件读取一笔带符号的修订。`time` 使用 Unix 毫秒，
`source` 是受支持的来源，另需 `model` 和 `session`。
`input`、`output`、`read`、`write`、`requests` 为可省略的整数差额，
默认均为 0。`cost` 为可省略的美元差额，`credits` 为可省略的来源积分差额。
增加用量填正数，冲销填负数。仅改价时只填金额差额和归属字段。
为原条目更正时可加 `factKey`，关联同来源有效条目并启用重算冲突检查。

例如将下列内容保存为 `correction.json`。

```json
{
  "source": "claude",
  "time": 1794960000000,
  "model": "claude-sonnet-4",
  "session": "manual-20261118",
  "input": 1200,
  "output": 200,
  "requests": 1,
  "cost": 0.0066
}
```

```bash
node ledger.js adjust correction.json --reason 'Add one missing request'
node ledger.js adjust correction.json --reason 'Add one missing request' --apply
node ledger.js history
node ledger.js undo 20 --reason 'Remove duplicate manual entry'
node ledger.js undo 20 --reason 'Remove duplicate manual entry' --apply
```

用实际修正号替换示例中的 `20`。撤销以新修订结束人工差额的效力，仍可用
`--as-of` 查询撤销前的结果。

## 一致性备份和恢复

```bash
node ledger.js backup "$HOME/usage-backup.sqlite3"
AIUSAGE_LEDGER_DB="$HOME/usage-backup.sqlite3" abacat ledger status
AIUSAGE_LEDGER_DB="$HOME/usage-backup.sqlite3" node ledger.js report daily
```

`backup` 通过 SQLite 生成一致快照，校验通过后写入尚不存在的目标文件。不要把
运行中的 `ledger.sqlite3` 单文件复制当作快照，未合并到主文件的事务可能在 WAL 中。
定时采集在 `~/.ai/aiusage/backups/` 内按 UTC 日期创建快照（`YYYY-MM-DD.sqlite3`），默认每 7 天备份一次、最多保留 1 份自动备份。可在账本同目录创建 `backup.json`（如 `{"intervalDays": 7, "keep": 1}`）或设置环境变量 `AIUSAGE_BACKUP_INTERVAL_DAYS`、`AIUSAGE_BACKUP_KEEP` 调整（环境变量优先于配置文件；任一项设为 `0` 可关闭自动备份）。
若需覆盖本机磁盘损坏，请另外保存经过校验的快照副本。

整库恢复先通过 `AIUSAGE_LEDGER_DB` 核对快照的 UUID、完整性、修订和各来源报表。
使用原账户暂停采集并关闭其他账本连接后，把旧数据库及其 SQLite 旁文件作为一组移到另存目录，再将
快照复制为默认数据库文件。恢复的目标不要残留旧 WAL 或 SHM 文件。

```bash
label=com.personal.aiusage.ledger
launchctl bootout "gui/$(id -u)/$label"  # 任务已加载时执行
ledger_dir="$HOME/.ai/aiusage"
mkdir -m 700 -p "$ledger_dir"
old_dir="$(mktemp -d "$ledger_dir/restore-old.XXXXXXXX")"
for suffix in '' -wal -shm; do
  file="$ledger_dir/ledger.sqlite3$suffix"
  if [ -e "$file" ]; then
    mv "$file" "$old_dir/"
  fi
done
install -m 600 "$HOME/usage-backup.sqlite3" "$ledger_dir/ledger.sqlite3"
abacat ledger status
node ledger.js history
node ledger.js report daily
```

对照快照核对各来源和最近修订后，运行 `abacat ledger install-schedule` 恢复采集。
下一次采集可追加快照之后仍留在客户端的数据。
