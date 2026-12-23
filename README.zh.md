# 账房猫（Abacat）

[![Release](https://img.shields.io/github/v/release/koven2049/abacat?label=release)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.15-339933.svg)](https://nodejs.org/)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Ubuntu-lightgrey.svg)](#快速开始)

[English](README.md) · 简体中文　|　[快速开始](#快速开始) · [工具与技能](#工具与技能) · [多设备使用](#多设备使用) · [开发与部署](#开发与部署) · [使用指南](#使用指南)

**Token 花在哪儿？AI 调用了哪些 MCP 服务、Skill 和内置工具？**

账房猫在本机统计 Codex、Claude Code 等 AI 编程工具的用量，支持合并多台电脑的记录。在看板上可[按项目和任务对比](docs/dashboard.zh.md#任务分析)，找出[最费 Token 的会话](docs/dashboard.zh.md#会话分析)，查看[缓存命中率](docs/dashboard.zh.md#缓存分析)和按 API 费率估算的费用。

代码和对话原文都留在本机。账房猫无需注册，自托管默认不采集访问数据。在线演示站使用 30 天匿名 Cookie 统计[访问量和可见停留时间](docs/dashboard-deploy.zh.md#演示站访问统计)。

[在线演示（可匿名登录）](https://abacat.koven2049.app) · [电脑预览](docs/images/web-demo.zh.webp) · [手机预览](docs/images/mobile-demo.zh.webp)

<div align="center">
  <a href="docs/media/abacat-demo.mp4"><img src="docs/media/abacat-demo.gif" width="320" alt="点击播放 20 秒账房猫演示视频（有声）"></a>
</div>

![单机可独立运行看板。多台电脑可向同一看板同步用量，手机可查看看板或小组件。](docs/images/device-overview.zh.svg)

![任务分布按类别查看会话数、Token 和占比。](docs/images/tasks.zh.png)

![项目与会话列出项目内会话的标题、任务类别、轮次和 Token。](docs/images/task-sessions.zh.png)

## 工具与技能

管理员展开 **MCP 服务**，就能看出哪个工具返回的内容最多、哪些调用在反复重试。下图用模拟数据举例，Playwright 近四分之三的返回量都来自 `browser_snapshot`。

![MCP 服务排行展开 Playwright 和 GitHub，显示各工具的返回体积和重试次数。](docs/images/tools-mcp.zh.png)

**Skill** 排行区分明确调用和推断调用，**内置工具** 排行能看出 AI 读了多少次文件、执行了多少次命令。电脑端的「用量诊断」还能带你回到相关会话，排查反复重试的原因。[查看使用指南](docs/dashboard.zh.md#工具与技能)

![Skill 排行和两条诊断建议，分别针对 Playwright 返回量偏大和 GitHub 代码搜索反复重试。](docs/images/tools-skills.zh.png)

## 快速开始

推荐使用 **ZIP 简易安装**，无需 Git。请使用平时运行 AI 编程工具的系统账户，任选以下一种方式。

### 交给 AI 助手安装

将以下请求发给能在本机执行命令的 Codex 或 Claude Code 等助手。请勿在对话中发送密码或接入码。

```text
请在本机安装并启动账房猫。已有安装请先检查并复用。
首次安装请解压以下 ZIP，按 docs/agent-install.zh.md 操作。
https://github.com/koven2049/abacat/archive/refs/heads/main.zip
密码由我在本机设置。完成后请告知看板网址和用量采集状态。
```

### 手动简易安装

![下载解压 → 准备 Node.js → 启动 → 登录](docs/images/quick-start.zh.svg)

1. **[下载账房猫（ZIP）](https://github.com/koven2049/abacat/archive/refs/heads/main.zip)**，完整解压到固定位置。
2. **[安装 Node.js 24](https://nodejs.org/zh-cn/download)**。已有 22.15 或更高版本可跳过。
3. **启动账房猫**　在解压后包含 `bin` 和 `dashboard` 的文件夹中打开终端，运行以下命令。

   ```sh
   node bin/abacat.js start
   ```

4. **登录看板**　首次启动时设置并确认密码。用浏览器打开终端显示的网址，登录后查看「用量」。

账房猫启动时采集一次，此后每 15 分钟自动采集。关闭终端后仍会运行。重启电脑后，请再次运行启动命令，或[设置登录自启](docs/maintenance.zh.md#日常操作)。

## 多设备使用

![添加其他电脑以同步用量，或用手机扫码查看。](docs/images/multiple-devices.zh.svg)

例如，Mac 已运行看板，笔记本和手机需要通过 **HTTPS 网址**访问它。若只有本机地址 `http://127.0.0.1:8400`，请先[按图配置 HTTPS](docs/dashboard-deploy.zh.md#配置-https)。

### 添加其他电脑

在笔记本上完成[手动简易安装](#手动简易安装)的前两步，在解压目录运行以下命令。浏览器会打开 ZIP 自带的「连接助手」。

```sh
node bin/abacat.js connect
```

另开标签页登录 Mac 看板，在「用量 → 添加设备」生成接入码并复制接入信息。粘贴到助手的「看板地址」栏，选择「连接」。在「管理 → 设备管理」看到「最近收到」时间即表示同步成功。[查看配对图解](docs/dashboard.zh.md#添加设备)

### 在手机上查看用量

在电脑看板选择「手机扫码」，按用途扫码即可，无需添加其他电脑。

- **看用量**　扫码登录[手机看板](docs/dashboard.zh.md#手机看板)，可通过「更多 → 打开完整版看板」进入主站。
- **装小组件**　在 iPhone 上使用 Scriptable [安装主屏幕或锁屏小组件](docs/iphone-widget.zh.md#扫码安装)。

## 开发与部署

![准备环境 → 克隆仓库 → 本机启动或 Mac 托管 → 登录](docs/images/development-flow.zh.svg)

### 源码安装

如需二次开发、通过 Git 更新或在 Mac 上独立托管，请准备 Git 和 Node.js 24，然后克隆仓库。

```sh
git clone https://github.com/koven2049/abacat.git abacat
cd abacat
```

本机运行请执行 `node bin/abacat.js start`。独立托管请先按 [Mac 托管指南](docs/dashboard-deploy.zh.md#首次安装)预览安装，再执行 `./manage.sh init`。

## 使用指南

- **安装与维护**　[AI 安装示例](docs/agent-install.zh.md) · [常见问题](docs/maintenance.zh.md#常见问题) · [更新与卸载](docs/maintenance.zh.md#更新与卸载)
- **用量与费用**　[支持的工具](docs/sources.zh.md) · [用量账本](docs/ledger.zh.md) · [价格与费用](docs/pricing.zh.md)
- **开发者**　[命令行](docs/maintenance.zh.md#命令行入口) · [SSH 同步（旧版兼容）](docs/ledger.zh.md#跨机用量互推) · [只读 API](docs/api.zh.md#外部只读-https-api) · [开发与验证](docs/CONTRIBUTING.zh.md)
