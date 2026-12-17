# 账房猫（Abacat）

[![Release](https://img.shields.io/github/v/release/koven2049/abacat?label=release)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.15-339933.svg)](https://nodejs.org/)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Ubuntu-lightgrey.svg)](#快速开始)

[English](README.md) · 简体中文　|　[快速开始](#快速开始) · [选不选账房猫](#选不选账房猫) · [多设备使用](#多设备使用) · [开发与部署](#开发与部署) · [使用指南](#使用指南)

账房猫是本地优先的 AI 编程工具用量账本。统计 Codex、Claude Code 等 Agent 的 Token 用量，按 API 费率估算费用，并覆盖多台电脑和手机：[按模型和 Agent 比较缓存读取量与命中率](docs/dashboard.zh.md#缓存分析)，再查看[单次会话的 Token 构成、耗时和上下文](docs/dashboard.zh.md#会话分析)。

<div align="center">
  <video src="https://github.com/user-attachments/assets/6facf2f9-6009-41ef-ba41-c2d78849a6ba" width="520" controls muted autoplay loop playsinline></video>
</div>

![主电脑上的账房猫看板与台式电脑、笔记本电脑和手机相连。两台电脑是用量采集端，手机显示看板或小组件。](docs/images/device-overview.zh.svg)

图中是多台电脑和手机共用一个看板的部署示例。单机使用时，看板和采集端可以在同一台电脑上运行。

**每台设备独立记账，对话和代码留在本机。账房猫不收集遥测数据。**

[在线演示（支持匿名登录）](https://abacat.koven2049.app) · [预览电脑看板](docs/images/web-demo.zh.webp) · [预览手机看板](docs/images/mobile-demo.zh.webp)

## 快速开始

建议先用 **ZIP 简易安装**，支持本机看板和多设备使用，无需 Git。需要修改功能、通过 Git 管理版本或在 Mac 上独立托管时，请选择[源码安装](#源码安装)。

### 交给 AI 助手安装

在需要安装账房猫的电脑上，将以下内容发给 Codex、Claude Code 等具备本机操作权限的 AI 助手。

```text
请在这台电脑上安装并启动账房猫，优先使用简易安装。已有安装请先检查并复用。
首次安装请下载并解压以下 ZIP，按其中的 docs/agent-install.zh.md 操作。
https://github.com/koven2049/abacat/archive/refs/heads/main.zip
密码由我在本机设置。完成后请告诉我看板网址和用量采集状态。
```

请勿将密码或接入码发给助手。[查看多设备接入与源码安装示例](docs/agent-install.zh.md)

### 手动简易安装

![下载并解压 ZIP，准备 Node.js，启动账房猫，登录看板。](docs/images/quick-start.zh.svg)

支持 macOS、Windows 和 Ubuntu。请使用平时运行 AI 编程工具的系统账户。

1. **[下载账房猫（ZIP）](https://github.com/koven2049/abacat/archive/refs/heads/main.zip)**　将压缩包完整解压到固定位置。打开解压后的文件夹，确认能看到 `bin` 和 `dashboard` 两个子文件夹。
2. **[安装 Node.js 24](https://nodejs.org/zh-cn/download)**　如果已安装 Node.js 22.15 或更高版本，可跳过此步。
3. **启动账房猫**　在解压后的账房猫文件夹中打开终端，粘贴以下命令并按回车键。

   ```sh
   node bin/abacat.js start
   ```

4. **登录看板**　首次启动时，按提示设置并确认密码，每次输入后按回车键。在浏览器中打开终端显示的网址，用刚设置的密码登录。

登录后，在「用量」中查看本机记录。若暂无记录，请在本机使用 Codex 或 Claude Code 等工具完成一次对话，再选择「立即采集」。

账房猫启动时采集一次用量，此后每 15 分钟自动采集。关闭终端后仍会继续运行。重启电脑后，在原文件夹中再次运行启动命令即可。

## 选不选账房猫

- **本地优先，注重隐私。** 账本、对话和代码留在自己的设备上——无账号、无云端、无遥测。
- **多设备是设计起点。** 多台电脑向一个看板上报；手机查看用量，可添加主屏幕或锁屏小组件。
- **面向 Agent 的分析。** 按模型和 Agent 比较缓存读取与命中率，单会话的 Token、耗时与上下文构成，按 API 费率计价。
- **部署轻量。** 每台设备一个 Node.js 进程——无需 Docker、无需数据库、无需浏览器扩展。

需要云端团队看板、组织级预算或 SSO 时请选其他方案：账房猫有意只运行在你自己这一侧。

## 多设备使用

![登录看板后，可添加其他电脑，配对并确认用量已上传。也可选择手机扫码，查看用量或添加小组件。](docs/images/multiple-devices.zh.svg)

例如，办公室的 Mac 已在运行看板。添加笔记本后，您可以在同一个看板查看两台电脑的用量。如果只想[用手机查看用量](#在手机上查看用量)，可跳过添加电脑的步骤。

本机网址 `http://127.0.0.1:8400` 只能在 Mac 上使用。若还没有可在笔记本或手机上打开的看板网址，请先[按图示配置 HTTPS](docs/dashboard-deploy.zh.md#配置-https)。

### 添加其他电脑

以添加笔记本为例，以下操作都在**笔记本**上完成。连接助手随账房猫 ZIP 提供，无需单独下载或再启动一个看板。

1. [下载账房猫（ZIP）](https://github.com/koven2049/abacat/archive/refs/heads/main.zip)并解压，按需[安装 Node.js 24](https://nodejs.org/zh-cn/download)。在包含 `bin` 和 `dashboard` 的文件夹中打开终端，运行以下命令，浏览器会自动打开「连接助手」。

   ```sh
   node bin/abacat.js connect
   ```

2. 另开一个标签页，用 HTTPS 网址登录 Mac 上的看板。选择「用量 → 添加设备」，确认同步范围后，依次选择「生成接入码」和「复制接入信息」。
3. 返回「连接助手」，在「看板地址」栏粘贴。网址和接入码会自动填入。默认同步全部历史用量，也可选择「从今天起」。核对后选择「连接」。

助手会自动识别电脑名称和常用 Agent。在看板的「管理 → 设备管理」中，查看笔记本的「最近收到」时间。[查看图解、同步范围与首次同步结果](docs/dashboard.zh.md#添加设备)

已通过 [SSH](docs/maintenance.zh.md#通过-ssh-安装或更新) 上报的电脑可沿用原有方式。

### 在手机上查看用量

在电脑上通过 HTTPS 地址登录看板，选择「手机扫码」。根据用途选择对应的二维码。

- **看用量 · 手机看板**　用手机扫码并登录，即可查看用量。可将[手机看板添加到主屏幕](docs/dashboard.zh.md#手机看板)，或选择「更多 → 打开完整版看板」进入主站。
- **装小组件 · Scriptable**　先在 iPhone 上安装 Scriptable，再扫码导入脚本。在电脑上选择「生成配对码」，在手机上运行 `Abacat` 并输入 8 位配对码。看到用量预览后，即可[添加主屏幕或锁屏小组件](docs/iphone-widget.zh.md#扫码安装)。

## 开发与部署

![准备 Git 和 Node.js，克隆仓库，选择本机启动或在 Mac 上独立托管，最后登录看板。](docs/images/development-flow.zh.svg)

### 源码安装

如需二次开发或独立托管，请安装 Git 和 Node.js 24（最低版本为 22.15），然后克隆仓库。日常使用建议先选[简易安装](#快速开始)。

```sh
git clone https://github.com/koven2049/abacat.git abacat
cd abacat
```

### 选择运行方式

**本机启动**　在项目目录中运行以下命令，同时启动看板和本机用量采集。

```sh
node bin/abacat.js start
```

**Mac 独立托管**　仅安装看板，随账户登录自动启动。从本机看板切换时，请先取消已启用的登录自启，再运行 `node bin/abacat.js stop`。

登录 Mac 桌面，确认 tar 和 rsync 可用。在项目目录中运行 `./manage.sh stage --dry-run` 预览，确认后运行 `./manage.sh init`。详见[托管指南](docs/dashboard-deploy.zh.md#首次安装)。

### 登录看板

首次启动时，按提示设置并确认密码。在浏览器中打开终端显示的网址，使用该密码登录。

## 使用指南

- **本机使用**　[安装与维护](docs/maintenance.zh.md) · [登录自启](docs/maintenance.zh.md#日常操作) · [常见问题](docs/maintenance.zh.md#常见问题) · [更新与卸载](docs/maintenance.zh.md#更新与卸载)
- **设备接入**　[接入码配对](docs/dashboard.zh.md#添加设备) · [Mac 轻量客户端](docs/maintenance.zh.md#通过-ssh-安装或更新) · [SSH 同步](docs/ledger.zh.md#跨机用量互推)
- **远程访问**　[Mac 看板托管](docs/dashboard-deploy.zh.md) · [配置 HTTPS](docs/dashboard-deploy.zh.md#配置-https) · [手机看板](docs/dashboard.zh.md#手机看板) · [iPhone 小组件](docs/iphone-widget.zh.md)
- **用量统计**　[支持的工具](docs/sources.zh.md) · [用量账本](docs/ledger.zh.md) · [价格与费用](docs/pricing.zh.md)
- **开发者**　[命令行](docs/maintenance.zh.md#命令行入口) · [只读 API](docs/api.zh.md#外部只读-https-api) · [开发与验证](docs/CONTRIBUTING.zh.md)

[MIT 许可证](LICENSE)
