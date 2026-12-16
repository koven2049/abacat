# 新增用量来源

[English](providers.md) · [首页](../README.zh.md)

客户端已有兼容格式时，直接在[数据源](sources.zh.md#测试和配置数据源)中添加。接入新格式时，在 `providers/` 中新增 CommonJS 采集器，
并在 `providers/index.js` 注册。来源 ID、命令行筛选和看板来源说明都来自同一份注册表。

## 接口

| 字段 | 用途 |
| --- | --- |
| `id` | 稳定的小写标识。账本证据、报表和设备快照均使用该值。 |
| `label`、`paths`、`versions`、`billing`、`gaps` | 公开说明。路径、版本、计费单位和覆盖缺口均为字符串数组。路径使用 `~/…` 模板。 |
| `discover(context)` | 枚举 `{ file, origin }`。同一文件多次扫描的 `origin` 应保持一致。`jsonlProvider` 会根据 `roots()` 查找会话文件。 |
| `defaultDb()`、`sampleDatabase(db)` | 单文件 SQLite 来源提供默认文件路径和只读抽样函数。限制抽样行数，返回 `ok`、`empty` 或 `invalid-format`，由注册表管理探测连接。 |
| `parse(input, context)` | 从一个输入中提取用量。使用 `jsonlProvider` 时，收到的是逐行解码后的对象和文件状态。 |
| `normalize(observation)` | 返回带 `source`、`origin`、`position`、`time`、`model`、`session`、`eventId`、`kind` 和 `usage` 的账本观察。时间使用 Unix 毫秒，只保留计量和核对所需字段。 |
| `dedupe(observation)` | 返回稳定的去重键。事件标识应限定在签发它的作用域。工具函数会在没有事件标识时使用来源、文件和位置。 |
| `price(observation, entry, counters)` | 返回记录自带或估算的美元费用，或者用 `null` 表示未知。默认优先用记录费用，其次用账本当前定价表。 |
| `capabilities` | `incremental` 用于只追加或可验证前缀、且解析状态可序列化的来源。`ordered` 用于依赖其他条目时间顺序的来源。`catalogPrices: false` 用于不按美元计价的来源。`live` 允许在创建账本前读取。 |

Token 和请求计数须为非负安全整数。计数无效时跳过该条记录。读取失败或遇到无效计数的文件留待重试。
共用读取器会保存已读到的完整记录。使用 `fileProvider` 时，用 `reportIssue` 报告不完整的输入。
持久化的解析状态只保留计费数据和标识。看板显示采集状态与问题总数。采集日志以哈希值标识来源。

## 示例

下面的 `providers/example.js` 可读取每行一条请求用量的 JSONL。

```js
"use strict";

const os = require("node:os");
const path = require("node:path");
const { jsonlProvider } = require("./provider.js");

module.exports = jsonlProvider({
  id: "example",
  label: "Example Agent",
  paths: ["~/.example-agent/usage"],
  versions: ["Example billing JSONL v1"],
  billing: ["Catalog USD estimate"],
  gaps: ["Only completed requests appear in the transcript"],
  capabilities: { incremental: true },
  roots: () => [process.env.AIUSAGE_EXAMPLE_DIR ?? path.join(os.homedir(), ".example-agent/usage")],
  parse(event, state) {
    if (event.type !== "request.completed" || !Number.isFinite(event.inputTokens)) return;
    return {
      time: Date.parse(event.timestamp),
      model: event.model,
      session: state.fileSession,
      eventId: event.id,
      kind: "request",
      usage: { input: event.inputTokens },
    };
  },
});
```

在 `providers/index.js` 的 provider 数组中新增 `require("./example.js"),`。将下面的代码保存为 `test/ledger-example.test.js`，运行 `node --test test/ledger-example.test.js`。

```js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { readJsonSources } = require("../lib/ledger-json.js");

test("archives only Example billing fields", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "abacat-example-"));
  const previous = process.env.AIUSAGE_EXAMPLE_DIR;
  process.env.AIUSAGE_EXAMPLE_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.AIUSAGE_EXAMPLE_DIR;
    else process.env.AIUSAGE_EXAMPLE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, "demo.jsonl"), JSON.stringify({
    type: "request.completed", timestamp: "2026-01-01T00:00:00Z", model: "demo",
    id: "request-1", inputTokens: 12, prompt: "Synthetic transcript text",
  }) + "\n");
  const [row] = await Array.fromAsync(readJsonSources({ only: ["example"] }));
  assert.equal(row.source, "example");
  assert.equal(row.eventId, "request-1");
  assert.deepEqual(row.usage, { input: 12 });
  assert.equal(JSON.stringify(row).includes("Synthetic transcript text"), false);
});
```

增量采集器应核对先导入再追加的结果是否与全量扫描一致。测试一条在下次扫描前补写完成的尾行。
若客户端会修改旧记录，再测试一次原地修正。
