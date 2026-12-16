# 贡献指南

[English](../.github/CONTRIBUTING.md)

## 提交问题

在 **Issues → New issue** 选择对应模板，中文或英文均可。

- 用量或费用对不上时，选择「用量或费用不符」，比较相同时段和设备。
- 安装、同步或小组件设置遇到问题时，选择「安装与使用求助」。
- 其他问题按类型选择「故障反馈」「功能建议」或「新增 Agent」。

安全问题请[私下报告](SECURITY.zh.md)。请勿公开私人日志、配对码或密钥。

## 提交改动

1. 使用 Node.js 24 开发，最低支持 22.15。每次提交聚焦一项改动，配置、账本和凭据留在仓库外。
2. 使用临时账本、合成日志和回环服务测试。涉及设备操作或接口的缺陷先用测试数据复现，再更新中英文说明。
3. 推送前在本机按改动范围选择一条验证命令。

| 改动范围 | 验证命令 |
| --- | --- |
| 常规改动 | `npm run verify` |
| 涉及看板 | `npm run verify:full`，包含常规检查和 Chromium 交互测试 |

首次运行看板测试前，依次执行 `npm ci --ignore-scripts` 和 `npx playwright install chromium`。发布前核对打包文件列表。

[架构说明](architecture.zh.md) · [接入采集器](providers.zh.md) · [API 契约](api.zh.md) · [合成数据截图与性能测试](../test/perf/README.md)
