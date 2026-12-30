# API 与消费方契约

[English](api.md) · [首页](../README.zh.md)

- **读取用量**　[本机日报](#本机用量日报-json) · [外部只读 API](#外部只读-https-api)
- **管理看板**　[价格](#看板价格管理) · [设备](#看板设备管理) · [数据源](#看板数据源管理)
- **同步与展示**　[跨设备快照](#跨设备快照) · [手机看板](#手机看板会话) · [iPhone 小组件](#iphone-锁屏小组件)

## 本机用量日报 JSON

在源码或共享安装目录运行以下命令，读取全部留存历史。

```sh
node report.js daily --json
```

用 `--since YYYYMMDD` 或 `--since YYYY-MM-DD` 指定起始日。日期按本地时区计算，包含首尾两天。
例如 `--since 7d` 从 7 天前算到今天，共 8 个自然日。`--since all` 读取全部历史。
日期非法时命令向 stderr 输出错误并非零退出。

账本结果包含 `generatedAt`、`granularity: "daily"`、`since`、`revision`、`ledger_id`、
`tenant_id`、`lastSync`、`rows`、`requested` 和 `failed`。`lastSync` 是最近采集的 UTC 时间，
读取不会刷新它。规则待重算时会附 `rulesPending: true`，并在 `failed` 标记所选来源，直至重算完成。
尚未入账时 Claude Code 和 Codex 的预览省略该字段和账本身份。
`rows` 按 `date` 和 `source` 分组：

| 字段 | 含义 |
| --- | --- |
| `date`、`source`、`models` | ISO 本地日期、采集器 ID 和模型字符串。 |
| `requests`、`totalTokens`、`inputTokens`、`outputTokens` | 来源报告的请求、总量、输入和输出计数。 |
| `cacheCreationTokens`、`cacheReadTokens`、`modelTokens`、`modelCosts` | 缓存计数和可用的各模型 Token 数及美元金额。 |
| `costUSD`、`unknownPriceRequests`、`costBasis` | 记录或估算的美元、缺价请求数及可选估算说明。 |
| `credits`、`tokenPlanRequests` | 可用的积分和只有请求数的记录。 |

`models` 省略路径、网址、超过 256 个 UTF-16 码元或含控制字符、格式字符的模型名。
`modelTokens` 和 `modelCosts` 还会省略 `unknown` 和 `<synthetic>`。这些记录仍计入当天该来源的请求、用量与费用总额。

提供 `modelCosts` 时，其模型 ID 与 `modelTokens` 一致。每项包含 `costUSD`（有限数值或 `null`）
和 `costPartial`（布尔值）。金额合计该模型在账本中的已知费用。部分或全部费用未知时，
`costPartial` 为 `true`。全部未知时 `costUSD` 为 `null`，已知零费用用 `0` 表示。

需要新鲜数据的消费方可以要求 `lastSync` 落在同一个本地日，
且不晚于现在、距今不超过 15 分钟。过期时运行 `node ledger.js sync`，再查原日期窗口。
新鲜账本的空结果可以表示没有活动。预览或采集不完整时，不能用空结果证明零用量。
下游上报和内部接口分别使用自己的凭据，账房猫的只读令牌仅用于访问本看板。

## 看板工具与技能排行

配置[访客排行来源](dashboard-deploy.zh.md#演示站借用另一台看板的工具排行)后，访客查询使用来源看板的排行。来源不可用或设备不匹配时返回 503。

匿名登录后可请求 `GET /api/v1/tools`，可选 `format=mobile`。两种请求均返回手机排行字段，保留工具、MCP 服务和技能原名，可按日期、设备和 Agent 筛选。访客传入 `project` 或 `diagnose=1`、写入 `/tools/actions` 时返回 403。

- `GET /api/v1/tools` 向管理员返回完整的工具、MCP 与 Skill 统计。可选 `preset`（`today`、`24h`、`yesterday`、`7d`、`30d`、`90d`，省略日期时默认 `30d`，电脑看板传入当前共享日期，初始为 `7d`）或成对 `from`/`to`（含首尾最多 90 天），以及 `device`、`agent`、`project` 和 `diagnose=1`。电脑端的 `range.lastSync` 为当前设备范围内最新的同步时间（ISO 字符串，无记录时为 `null`）。响应包含 `range`、`diagnosed`、`filters`、`coverage`、`summary`、`rankings` 与 `impacts`；`recommendations` 仅在传入 `diagnose=1` 时按需计算。覆盖数区分可分析、缺本地记录和缺远端明细的账本会话。建议的 `sessionKeys` 仅包含当前范围内可打开的会话。Skill 缺少关联证据时 `assocRequests` 和 `assocTokens` 为 `null`。
- 管理员请求 `GET /api/v1/tools?format=mobile` 可获取手机排行。日期、设备和 Agent 筛选与电脑相同。响应只含 `range`、`filters`（设备和 Agent）、`coverage`、`summary` 和 `rankings`。排行及 MCP 子行省略 `sessionKeys` 和 `agents`。手机模式不计算诊断和优化效果，传入 `diagnose=1` 或 `project` 时返回 400。
- `PUT /api/v1/tools/actions` 需要管理员会话和同源请求，接受 `{"key":"<actionKey>","ruleId":"<ruleId>","status":"optimized|dismissed|snoozed|active"}`。标记时原样传回建议中的 `deviceId`、`projectKey`、`agent`、`category`、`targetName`、`targetKind`、`cohort`。效果追踪独立比较标记前后各 30 天的同类样本。缺少可比样本或直接指标时保持 `collecting`。

## 看板价格管理

以下接口需要管理员会话，写入还需同源。外部只读 API 不提供账本中的待定价清单。

- `GET /api/v1/prices?review=all` 包含可见设备用过的模型。用 `pending`、`conflicts` 或 `matches` 筛选待处理、冲突或自动匹配的报价组。
  `review` 返回搜索前的模型数和各组数量。搜索可用 `matches` 中的原名。
  确认冲突时向 `PUT /api/v1/prices/<模型>` 提交 `{"keepKey":"<选定名称>","version":"<版本>"}`，
  使用 `choices[].model` 的原始拼写和当前 `version`，报价变化返回 409。
- `GET /api/v1/prices/targets?model=<模型>&q=<关键词>` 返回可关联的本地和内置价格。
- `PUT /api/v1/prices/<模型>` 接受 `{"aliasOf":"<目标模型>"}` 或手工费率，二者互斥。
  手工保存输入、输出价可替换关联。关联项的 `aliasOf` 标识所用价格的来源。
- `POST /api/v1/prices/refresh` 接受 `{}` 或 `{"model":"<模型>"}`。用同路径的 `GET` 查询状态。
  `result.fetchFailed` 表示上游请求失败，`unmatched` 列出目录未命中的模型，
  `unresolved` 列出仍缺少可靠完整费率的模型。请求失败仍可能用内置价格补缺，查看 `changed` 判断是否有写入。

## 外部只读 HTTPS API

1. 在看板「管理 → 只读 API 令牌」启用 API，点「创建令牌」。填写名称，设置 1–365 天的有效期，勾选所需权限，点「创建」。
2. 将令牌保存到密钥管理器。令牌只显示一次，服务端仅保存 SHA-256 摘要。丢失后立即撤销。
3. 从「管理 → API 文档」复制看板地址。远程调用使用 `--origin` 配置的 HTTPS 地址，本机可用回环地址。
4. 在请求头发送 `Authorization: Bearer <token>`。令牌仅能读取授权范围内的数据。请勿将令牌写入网址、脚本或日志。

| GET 路径 | 所需权限 | 查询参数 |
| --- | --- | --- |
| `/api/v1/ext/usage` | `usage:read` | 默认看板当地今天。可选 `date=YYYY-MM-DD`、`preset`（`today`、`yesterday`、`7d`、`30d`、`90d`）或成对的 `from` 和 `to`，三种方式任选一种。区间含首尾，最长 90 天，截止日期不晚于今天。 |
| `/api/v1/ext/prices` | `prices:read` | 可用 `q` 搜索模型或提供商，`limit` 默认 50、上限 200，`offset` 从 0 起。费率单位为美元／百万 Token。 |
| `/api/v1/ext/sources` | `sources:read` | 无参数。返回采集器和设备的采集状态。 |

以下请求使用令牌占位符，JSON 示例只展示部分返回字段。

```http
GET /api/v1/ext/usage?preset=7d HTTP/1.1
Host: usage.example.com
Authorization: Bearer <token>
```

```json
{"sources":[{"id":"local","totalTokens":1200,"costUSD":0.03,"costPartial":false}]}
```

`GET /api/v1/ext/prices?q=example&limit=1&offset=0`

```json
{"total":1,"items":[{"model":"example","rates":{"input":1,"output":2}}]}
```

`GET /api/v1/ext/sources`

```json
{"sources":[{"id":"codex","status":"ready"}]}
```

`200` 返回 JSON。`400` 表示参数错误，`401` 需要有效令牌，`403` 表示来源或权限不符，
`404` 表示接口已关闭或路由不存在。每枚令牌每分钟限 60 次请求，收到 `429` 时按
`Retry-After` 指定的秒数等待。`503` 表示数据暂不可用。错误响应可带 `requestId`。

<details>
<summary>管理令牌、暂停或恢复 API</summary>

API 默认关闭。`--enable-external-api` 仅设置初始值。网页保存的设置优先，重启后保留。
关闭 API 会立即暂停外部读取和网页签发，仍可列出和撤销令牌。重新启用后，未过期且未撤销的令牌恢复使用。
浏览器会话和签名上报各自独立认证。本机管理命令见 `abacat ui token -h`。

管理员会话可使用以下接口。

- `GET /api/v1/tokens` 读取列表。`PUT /api/v1/tokens/settings` 接收 `{"enabled":true}` 或 `{"enabled":false}`。两者均返回 `{enabled, tokens}`，不含令牌明文。
- `POST /api/v1/tokens` 创建令牌，明文仅返回一次。`DELETE /api/v1/tokens/<id>` 撤销令牌。

</details>

## 看板设备管理

看板收到远端快照后，若本机没有账本，用量、设备和数据源接口只列出远端设备。

管理员看板优先显示设备别名，其次使用上报的主机名。外部用量和数据源接口不会自动把
新增主机名填入名称字段。手动别名和已有的设备 ID 仍可见，包括旧设备的 SSH 标识。

以下操作需要管理员会话。测试和推送仅适用于已配置的 SSH 出站目标。

- 在 HTTPS 看板同源提交 `POST /api/v1/devices/enrollment`。可选字段为 `name`、`history`（`all` 或 `today`）、`autoSync`。重新授权时使用指定账本的 `replaceId`。仅创建时返回一次性接入码及其有效期。
- 使用返回的 `requestId` 查询 `GET /api/v1/devices/enrollment/{requestId}`。状态为 `pending`、`linked`、`synced`、`empty` 或 `expired`。完成授权与收到第一份汇总分别记录。Agent 摘要只含内置来源标识和 `ok`、`empty` 或 `blocked`。
- `GET /api/v1/device-sync` 返回设备 ID、名称、传输方式、地址、最近采集、接收和推送时间、状态及 `canPush`。
- 向 `POST /api/v1/device-sync/test` 或 `POST /api/v1/device-sync/push` 发送同源 JSON `{"id":"<设备 ID>"}`。成功返回 `{"ok":true}`，操作正在进行时返回 409，连接或推送失败返回 502，超时返回 504。

## 看板数据源管理

使用管理员会话，同源提交 JSON。外部令牌无法执行测试或查看自定义路径。

| 操作 | 接口 | 参数与返回值 |
| --- | --- | --- |
| 查看数据源 | `GET /api/v1/sources` | 返回目录和最近的检测结果。 |
| 扫描 | `POST /api/v1/sources/scan` | `{}` 扫描全部已启用的来源，`{"id":"codex"}` 扫描单项。 |
| 预检草稿 | `POST /api/v1/sources/test` | 返回 `ok`、`code` 和 `checkedAt`，保留已保存的检测结果。 |
| 保存 | `PUT /api/v1/sources/config` | 新建传 `name`、`format`、`paths`。修改时带上已有 `id`。内置源用 `paths: null` 恢复默认。 |

仅管理接口返回 `singleDatabase`。为 `true` 时，`paths` 只能填一个 SQLite 文件，其他格式填写目录。详见[数据源](sources.zh.md)。

保存和扫描都返回目录。每项的 `check` 保留最近一次检测结果，重启后仍可读取。
未检测、已停用或格式和路径与检测时不符，`check` 为 `null`。停用状态为 `disabled`。

## 缓存分析

管理员登录后可用 `GET /api/v1/usage/cache?from=YYYY-MM-DD&to=YYYY-MM-DD`。
日期、可选的 `device` 和 `rolling=1` 与会话分析一致。每一行 `rows[]` 含 `agent`、
`agentName`、`model` 和 `cache`，按用量发生时的模型与 Agent 汇总。
同一会话切换模型后，各段分别归入对应模型。无法归属模型的用量使用 `model: null`。
顶层 `partial` 表示计数或分组信息不完整，行内 `cache.partial` 表示节省金额覆盖不全。
读取占比的分母为所选范围的缓存读取总量，命中率的分母为该项的全部输入。
此接口不向外部令牌或小组件开放。

登录后的缓存分析、会话分析和 `format=mobile` 用量请求可附加 `cache=counts`。
此时每个 `cache` 仅含 `input`、`read`、`write`，费用、命中率所用计数及顶层缺报标记保持不变。
省略该参数时仍返回完整缓存数据。该选项也适用于会话的日期预设和 `scope=1` 请求。

## 2026 年终总结

管理员在同源看板请求 `GET /api/v1/usage/year-review`，返回自包含的 HTML 附件 `abacat-2026.html`（private, no-store）。默认中文，`lang=en` 切换英文。统计全部可见设备，不受页面筛选影响。2026 年无记录时返回 204。匿名访客返回 403，未登录返回 401，外部只读令牌不可用。

看板使用 `preview=1` 在浏览器中打开 HTML 年报，响应为 `inline`。没有数据时显示空态提示。预览中的「下载图片集」在浏览器本地生成 `abacat-2026.zip`，仅含五张 1080 × 1440 PNG，无需再次请求数据。

## 用量对比

已登录的管理员和访客可在同源看板请求 `GET /api/v1/usage?format=compare&preset=7d`。
支持与用量页相同的 `preset`，或用 `from` 和 `to` 指定含首尾最多 90 天的范围。默认最近 7 天。
响应中的 `from`、`to` 表示所选时段。选择 1 至 13 天时，`sources[].daily` 还包含紧邻的上一等长时段，计算本期总量应先按日期截取。
只返回可见设备。`daily[].tools` 按 Agent 提供 Token、估算费用、请求数、`modelTokens` 及可用时的 `modelCosts`。
每个模型的费用字段为 `costUSD` 和 `costPartial`。不含会话内容或按模型拆分的请求数。该格式仅用于看板会话。

电脑看板的 `format=panel`、`format=compare`、会话、工具和任务接口都支持 `preset=24h`。
它沿用手机的当前小时及此前 23 小时。用量对比返回 `rolling: true`、24 个 `hourStarts` 和对应的 `hourly`，`daily` 为空。
会话明细和缓存查询使用 `from`、`to` 和 `rolling=1`。若部分工具或技能日汇总无法拆分，忽略这些记录并返回 `coverage.rollingPartial: true`。
跨越边界且只有日汇总的远端任务轮次标为未知。`preset=yesterday` 仍可查前一自然日。

选择今天或昨天时（包括 `from` 和 `to` 相同的自选日期），响应会带上
`hourStarts` 和 `elapsedHours`。`hourStarts` 是 ISO 时间戳，沿用用量页的看板本地时区
与自然日小时轴，包含夏令时变动。`elapsedHours` 是截至当前小时的起点数。
每台可见设备的 `hourly` 数组与 `hourStarts` 逐项对应。未上报或未来的小时为
`null`，已上报项含 `totalTokens`、`costUSD` 和 `costPartial`。
有分时明细时，`tools` 沿用每日 Agent 字段，已知请求数时提供 `requests`。
`tools: []` 表示确认没有 Agent 用量，省略 `tools` 表示仅有设备合计。
分时数据覆盖所选日，上一时段仍通过 `daily` 提供。

## 会话分析

桌面管理员可在会话列表查询中加 `names=1`。每行的 `identity` 包含 `projectId`、`projectName`、`title`、`parentId`、`parentTitle`、`rootTitle`、`nativeId` 和 `parentNativeId`，未知字段为 null。仅看板所在主机采集的 DSH 会话提供原生 ID。即使缺少上级日志，子会话仍可提供上级原生 ID。远端会话和其他来源的两个原生 ID 字段均为 null。父会话标识指向直接上级。跨多级时额外提供主会话标题。行金额只计本会话。访客、外部令牌及小组件均无权读取名称或调用以下接口。

- `GET /api/v1/session-ai` 返回 `{baseURL, model, hasKey}`。同源 `PUT` 接受 `{baseURL, model, apiKey}`，同一地址留空 Key 可沿用已保存的值。更换地址须重填。用 `DELETE` 清除设置。仅接受本机回环或已配置的 HTTPS 看板地址。
- `GET /api/v1/usage/session-diagnosis` 沿用会话详情的查询参数，必须指定 `id` 和日期范围。返回数值统计 `summary` 、按模型拆分的 `models` 和可空的最高费用小时 `peak`。同源 `POST` 仅接受 `{"language":"zh"}` 或 `{"language":"en"}`，重新从账本读取并仅把统计摘要交给配置的模型，额外返回 `ai`（文本、模型、输入和输出 Token、缓存标记、本次分析估算费用 `costUSD`）。

管理员登录后可用 `GET /api/v1/usage/sessions?from=YYYY-MM-DD&to=YYYY-MM-DD`。
打开会话页时，可传 `preset`（`today`、`24h`、`yesterday`、`7d`、`30d`、`90d`），或在成对的 `from` 和 `to` 上加 `scope=1`。两种请求都可按 `device` 筛选，响应另含 `scope`，提供 `from`、`to`、`today`、`timezone` 和可见设备 `devices`。
其他筛选和详情请求使用不带 `scope` 的起止日期。
范围含首尾两天，最长 90 天。可按 `device`、`agent`、`model` 筛选。
会话列表与详情沿用 `entryPoint` 表示创建会话的跨平台 Agent，目前支持 `"orca"`。
手机和电脑端均按此字段在本地筛选。没有该字段的会话仍计入总量，跨平台面板只展示已匹配的用量。模型明细按所选日期和可见设备汇总已匹配的 `sessionUsage` 分段，沿用分段的 `model`、`totalTokens`、`costUSD` 和 `costPartial`。
`rolling=1` 选择截至当前小时的 24 个小时。列表返回 `sessions` 和 `partial`，
不含隐藏设备。每项含不透明的 `id`、设备、Agent、模型、最后活动时间、
请求数、Token、估算费用和缓存汇总。加 `id` 返回选中范围内的 `session`。
列表可带已记录耗时 `durationMs`。详情可含毫秒计时、输出速度和最近的上下文用量。
已知计时有缺口时标记 `timingPartial: true`。本机日志还可提供分类估算和时间轴。
来源没有提供的数据会省略。外部令牌及小组件不能读取这些接口。

看板的 `cache` 中，`input`、`read`、`write` 分别为未缓存输入、缓存读取和写入 Token。
命中率用读取量除以三者之和。`savedUSD` 为同一批输入按普通输入价计算和按缓存价
计算的差额，写入溢价可能使其为负。只累加可核对的金额，全部未知时为 `null`，
部分或全部缺价时 `partial` 为真。缺少 `cache` 对象表示未上报，区别于已上报零用量。

## 任务分析

`GET /api/v1/tasks/summary` 不登录也可读取，只返回汇总白名单：项目数、主会话数、按类别的会话数和 Token、`tokenKnown`。可传 `preset`（`today`、`24h`、`yesterday`、`7d`、`30d`、`90d`）或成对的 `from` 和 `to`（含首尾、最长 90 天），可加 `device` 和 `agent`。响应不含项目名称、项目排名、会话标题、轮次、逐条记录、会话标识、设备标识或 Agent 明细。

管理员登录后可用 `GET /api/v1/tasks`，参数相同。仅管理员响应提供顶层 `lastSync`，含义同工具报告的 `range.lastSync`。返回 `summary`（项目数、主会话数、已知轮次、`roundsPartial`、Token、`tokenKnown`）、`categories`、`projects`（含 `id`、`name`、`kind`、`detail`、会话数、轮次、Token）、`sessions`（主会话的 `id`、标题、项目、设备、Agent、类别、轮次、Token、最后活动时间和 `rawCount`）以及 `devices`、`agents`。只有账本用量而没有日志的会话计入「记录缺失」类别和项目，不计入会话数，也不出现在 `sessions`。Qoder 的 `tokenKnown` 为 `false`。`PATCH /api/v1/tasks/session` 接收 `{"id":"<32 位会话 ID>","category":0..6}` 保存人工类别修正，`category: null` 清除修正。`PATCH /api/v1/tasks/project` 接收 `{"id":"<16 位项目 ID>","name":"...","mergeInto":"<项目 ID>"}` 保存显示名或合并目标。这些接口要求管理员会话和同源写入，不向 guest、外部令牌或小组件开放。

管理员响应的每个 `sessions` 条目包含估算费用 `costUSD` 和 `costPartial`。费用与 Token
按相同的日期范围合并主会话和子会话。`costUSD` 合计已知美元费用，已知零费用为 `0`，
全部未知为 `null`。部分或全部费用未知时，`costPartial` 为 `true`。

## 跨设备快照

在已接入设备上，暂停或恢复同步通过同一路径的签名 `PATCH` 更新状态。此操作不上传用量，也不会更改最近接收时间。

签名 HTTPS 使用 `PUT /api/v1/ledgers/<ledger-id>/daily-snapshot`。SSH 由接收端的账房猫 CLI
读取同类日报。两种方式兼容 v1 和带日期窗的 v2。超过上限的全量可通过 v3 拆成多个有序日期窗，
兼容接收端会在收齐后发布。单条上限 16 MiB，单日超过上限则该次发送失败。
接收端保留覆盖窗外已有日期。首次发送后通常只发送最近 90 天，并定期全量校对。
范围外的历史修正也会触发全量。旧修订和重放不会覆盖已接收版本。

HTTPS 接收器要求 `Content-Type: application/json`，最多同时读取两份快照，每份限时 15 秒。
同一来源一分钟内验签失败 8 次后暂缓接收。无法区分客户端的代理按已登记账本分别计数。
收到 `429` 后按 `Retry-After` 等待。请求体超限返回 `413` 并关闭连接。

SSH 和签名 HTTPS 快照沿用日报的模型名校验。收到旧版日报时，先核对字段、计数和金额，
再过滤不合规的模型名并保留总额。读取历史快照时也会过滤这些模型明细。
两种快照的日报行可附带 `modelCosts`、`cache`、`sessionUsage` 和 `sessionMetrics`。
`sessionUsage` 按匿名会话、模型和 15 分钟时间段分组，包含统计量、最后活动时间和可选的 `entryPoint`（只接受 `"orca"`）。该标记不增加用量。请先更新接收端再更新发送端。
`sessionMetrics` 按天为同一匿名会话附带一份计时、各阶段时长及最近的上下文计数。
会话正文、原始标识、路径和工具参数不会发送。可选的 `hourlyCache` 与最近 24 个小时一一对应。
名称同步需由采集端按看板开启。仅当签名快照响应包含 `X-Aiusage-Task-Names: v1`，客户端才向同一 HTTPS 地址发送带同名请求头和独立签名的 `PATCH`。只接受与最近完成的快照匹配的 `requestId`、`sentAt` 和 `names`（包含已知标识的 `projects` 和 `titles`，撤回时为 `null`）。新快照会使上一份名称失效。

可选的顶层 `taskSessions` 携带脱敏任务元数据：匿名会话 `key`、来源、项目哈希 `project` 与类型、任务类别、父会话 `parent`、首末时间、`turnsKnown` 和按本地日期计数的 `turns`。其中不含标题、项目名称、路径和对话正文。旧设备或受限的快照可省略这些扩展字段，对应会话按「记录缺失」统计。

仅当发送端为当前 SSH 目标启用 `pushTo.taskNames` 时，快照在 `report` 外附带 `taskNames`。
`projects` 和 `titles` 分别以本次任务元数据里的项目哈希和匿名会话键为索引，值为项目显示名或独立标题。
分片只在末片附送。接收端独立加密保存，管理员读取任务详情时才解密。普通报表和签名 HTTPS 均不包含此扩展。
同一修订可重新推送名称或撤回，历史修订不能改写当前名称。缺少独立标题时保留匿名编号。

顶层 `hourly` 是截至 `lastSync` 所在小时的 24 个连续小时。可选的顶层 `hourlyTools`
由 24 个数组组成，顺序与 `hourly` 一致。每个数组中同一 Agent 最多一行，含 `source`、
`totalTokens`、`costUSD`、`costPartial` 和 `modelTokens`。各 Agent 汇总后须与对应小时的总量和费用一致。

为覆盖看板的昨天和今天，带有 `hourly` 的快照还可附带 `earlierHourly`，包含紧接在
`hourly` 之前的 25 个连续小时，兼顾夏令时回拨日。每项只有 `start`、`totalTokens`、
`costUSD` 和 `costPartial`，遵循相同的历史起点限制。两个数组均按时间升序排列。

可选的顶层 `hourlyModelCosts` 由 24 个对象组成，与 `hourlyTools` 逐项对应。每个对象以 `source`
为键，值为对应 Agent 在该小时的 `modelCosts`。无用量的小时用 `{}`。模型费用遵循
[日报 JSON 契约](#本机用量日报-json)。旧版 v2 接收端可忽略新增的顶层字段。大小限制见[账本说明](ledger.zh.md)。

## 手机看板会话

管理员登录后，同源调用 `GET /api/v1/usage?format=mobile&hourly=1` 读取已采集的用量。
固定返回截至看板时区 `today` 的 60 个自然日，覆盖
今天、近 7 天、近 30 天及各自的上一个等长周期，不接受额外日期参数。
`sources[].daily[].tools` 提供各日 Agent 汇总、`modelTokens` 和可用的 `modelCosts`。

会话用量 JSON 可加 `hourly=1` 取得 `sources[].hourly`。共 24 个连续小时，最后一项
为看板当前小时。每项含 ISO 绝对时间 `start`、`totalTokens`、`costUSD` 和
`costPartial`。数组为 null 表示没有兼容快照，单个小时的 Token 为 null 表示缺报，
零表示已上报且无用量。标签按返回的 `timezone` 展示。

手机用量的 `sources[].daily[]` 和已上报的 `sources[].hourly[]` 有匹配记录时提供 `platforms` 数组。
每项按平台和模型汇总，包含 `id`、`model`（未知时为 null）、`totalTokens`、`costUSD` 和 `costPartial`。不含会话标识，不重复计入总量。

仅 `format=mobile&hourly=1` 的响应可附带 `sources[].hourly[].tools`。每个 Agent
一行，含 `id`、`name`、`totalTokens`、`costUSD`、`costPartial`、`modelTokens` 和可用的 `modelCosts`。
已上报且无用量的小时可返回 `tools: []`，省略 `tools` 表示没有小时明细。「近 24 小时」
只合计已上报的时段，缺报时标明数据不完整，不提供环比。缺失的 Agent 或模型明细不用日报
补齐，也不按 Token 占比推算模型费用。模型费用由手机看板会话接口提供。桌面汇总和外部令牌
API 沿用现有结构。响应使用 `Cache-Control: no-store`。

在已配置的 HTTPS 地址上，登录后同源调用 `POST /api/v1/mobile-link` 可获得短链接
`url`、毫秒时间戳 `expiresAt` 和二维码矩阵 `matrix`，以及同样包含这三个字段的 `widget` 对象。
顶层链接跳转到 `/#mobile`。`widget.url` 指向独立的 `/m/<id>/Abacat.scriptable`，
允许未登录的手机 GET 脚本或 HEAD 查看响应头。文件包含看板地址，不含配对码和凭证。
两条链接都不创建登录会话，5 分钟后或服务器内存中已无该链接时返回 HTTP 410。

## iPhone 锁屏小组件

[Scriptable 小组件](iphone-widget.zh.md)通过看板的 HTTPS 地址配对，使用独立凭证。
各接口均拒绝查询参数和来自其他源的浏览器请求。请勿把凭证写入网址或日志。

| 请求 | 授权 | 请求体 | 成功响应 |
| --- | --- | --- | --- |
| `GET /api/v1/widget/pairing` | 管理员会话 | 无 | `{paired, leaders?}` |
| `POST /api/v1/widget/pairing` | 同源管理员会话 | `{code, leaders?}` | `{paired, leaders?}` |
| `PATCH /api/v1/widget/pairing` | 同源管理员会话 | `{leaders: true}` 或 `{leaders: false}` | `{paired, leaders?}` |
| `DELETE /api/v1/widget/pairing` | 同源管理员会话 | 无 | `{"paired":false}` |
| `POST /api/v1/widget/claim` | 手机新生成的 Bearer 凭证 | `{code}` | `{"paired":true}` |
| `GET /api/v1/widget/today` | 已配对的 Bearer 凭证 | 无 | 今日汇总 |

两次 POST 均在 JSON 请求体中发送同一个 8 位数字字符串。仅最新的配对码有效，
5 分钟后、配对成功或服务重启时失效。输错时保留有效码，频繁尝试会触发限流。配对成功后会替换旧配对。
DELETE 会同时撤销配对码和已配对的凭证。

Scriptable 自行生成凭证，通过 `Authorization` 头发送，服务端只保存 SHA-256 摘要。
今日汇总按看板日期合计所有可见设备，基础字段为 `date`、`timezone`、`totalTokens`、
`lastSync` 和 `incomplete`。缺失的合计或同步时间为 `null`。

| `X-Abacat-Widget` 请求头 | 今日汇总中的附加字段 |
| --- | --- |
| `tokens` | 无费用和趋势字段 |
| `trends` | `hourly` 为今日截至当前小时的 `{hour, totalTokens}` 数组，小时为两位本地时间，无分时记录时为空数组。`daily` 为最近 7 个自然日的 Token 数，今天在末尾。缺测用 `null`，零值保留。 |
| 未传 | 为旧脚本保留 `costUSD` 和 `costPartial` |

其他值返回 HTTP 400。时间范围固定，排名权限与该请求头无关。

管理员可在创建配对码时传入 `leaders: true`，或通过 PATCH 为已配对的手机开启或关闭排名。
旧配对和省略该选项的配对默认关闭。仅在当前手机已获授权时，配对状态带有 `leaders: true`，
今日汇总才会增加 `topAgent` 和 `topModel`。两者均为 `{name, totalTokens}` 或 `null`。
先跨设备按 Agent 合计 Token，再只在第一名 Agent 内合计同名模型的 Token。
无正用量、名称不适合公开或模型归属不完整时，相应排名为 `null`。不返回设备名和完整榜单。
小组件请求不会延长网页登录时间。
