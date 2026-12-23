# 安装与维护

[English](maintenance.md) · [首页](../README.zh.md)

## 本机启动

请使用平时运行 AI 编程工具的系统账户，按[简易安装](../README.zh.md#手动简易安装)下载并解压 ZIP，也可[交给 AI 助手安装](../README.zh.md#交给-ai-助手安装)。
如需通过 Git 更新，可按[源码安装](../README.zh.md#源码安装)中的说明克隆仓库。
推荐使用 [Node.js 24](https://nodejs.org/zh-cn/download)，最低版本为 22.15。本机使用无需运行 `npm install`。

在同时包含 `bin` 和 `dashboard` 的文件夹中打开终端，运行以下命令。

```sh
node bin/abacat.js start
```

看板没有默认密码。首次启动时，按 `New password` 和 `Confirm new password` 提示输入同一密码，每次输入后按回车键。
用浏览器打开终端显示的网址，使用刚设置的密码登录。默认地址为 `http://127.0.0.1:8400`，仅限本机访问。

账房猫启动时会采集一次用量，此后每 15 分钟采集一次。看板每分钟刷新。
如需查看最新记录，在「用量」中选择「立即采集」。

## 日常操作

关闭浏览器或终端后，账房猫仍在后台运行。以下命令均在原文件夹中执行。

| 操作 | 命令 |
| --- | --- |
| 查看网址、运行状态和最近采集时间 | `node bin/abacat.js status` |
| 登录电脑时自动启动 | `node bin/abacat.js autostart enable` |
| 确认是否已启用登录自启 | `node bin/abacat.js autostart status` |
| 取消登录自启，当前服务继续运行 | `node bin/abacat.js autostart disable` |
| 停止本机看板及其采集任务 | `node bin/abacat.js stop` |
| 再次启动，保留密码和历史用量 | `node bin/abacat.js start` |

供助手或脚本检查时，使用 `node bin/abacat.js status --json`。`healthy` 只反映本机服务是否正常，`collection.status` 单独显示采集结果。已停止时 `state` 为 `stopped`。

登录自启默认关闭，需在看板运行时启用。重复运行 `start` 可查看已运行的看板地址。
独立托管的 Mac 看板请参阅[看板托管说明](dashboard-deploy.zh.md#首次安装)。

<details>
<summary>登录自启与采集设置</summary>

登录自启会记录当前端口和已配置的 [HTTPS 网址](dashboard-deploy.zh.md#配置-https)，并使用默认数据路径。更改端口或网址后，再次运行 `node bin/abacat.js autostart enable` 更新登录自启。移动源码或更换 Node.js 路径前，请先取消自启并停止服务。
在新位置启动后，重新启用登录自启。

macOS 使用当前用户的 LaunchAgent，Windows 使用系统 Windows PowerShell 创建启动快捷方式，
Ubuntu 需要支持 XDG 自动启动的桌面会话。Ubuntu 登录前启动或崩溃恢复需单独配置服务托管。

macOS 已加载独立采集任务时，账房猫沿用该任务，任务超期时自动补采。
跨机推送和每日备份由[账本任务](ledger.zh.md#采集和核对)管理。

</details>

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 无法识别 `node` 或提示版本过低 | 安装 Node.js 24 后重新打开终端，运行 `node --version` 确认版本。 |
| 找不到 `bin/abacat.js` | 完整解压 ZIP，在包含 `bin` 和 `dashboard` 的文件夹中打开终端。 |
| 端口已被占用 | 若已有托管看板，请使用原网址。需要单独启动本机看板时，运行 `node bin/abacat.js start --port 0`，使用新显示的网址。 |
| 看板无法打开 | 运行 `node bin/abacat.js status` 核对当前网址。若显示已停止，请重新启动。若服务无响应，请用原账户依次执行停止和启动命令。 |
| 忘记看板密码 | 在看板所在电脑上，用原账户运行 `node bin/abacat.js ui changepw` 设置新密码。已登录的设备需要重新登录。 |
| 登录后白屏，浏览器提示 CSP 拦截内联脚本 | 如果启动脚本使用 Windows 换行符，请[更新看板](#更新与卸载)到 1.1.7 或更高版本，重启服务并刷新页面。原密码仍然有效。 |
| 登录后暂无用量 | 核对日期范围和设备，在本机完成一次对话后选择「用量 → 立即采集」。仍无记录时，选择「数据源 → 全部刷新」，检查[工具支持情况和记录位置](sources.zh.md#测试和配置数据源)。 |
| 采集失败 | 运行 `node bin/abacat.js ledger sync` 查看错误详情。 |
| 未显示「手机扫码」 | 在电脑上使用已配置的 [HTTPS 地址](dashboard-deploy.zh.md#配置-https)打开看板。 |

已运行的看板会沿用当前端口。如需固定使用其他端口，请先停止服务，再运行 `node bin/abacat.js start --port 8500`。

## 命令行入口

<details>
<summary>自动化安装与密码输入</summary>

首次安装推荐由用户在本机终端设置密码。已有受保护的凭据管理工具时，简易安装可用 `node bin/abacat.js start --stdin`，Mac 独立托管可用 `./manage.sh init --password-stdin`，从标准输入读取一行密码。请让凭据管理工具直接提供输入，避免在聊天、命令参数、环境变量、日志或文件中保留密码。

</details>

在源码目录运行 `node bin/abacat.js --help` 查看帮助。Windows 也可使用 `.\bin\abacat.cmd`。
其他指南中的 `abacat` 适用于已安装命令的账户。直接使用源码时，将命令开头的 `abacat` 替换为 `node bin/abacat.js`。

仅需报表时，可直接采集并导出最近 7 天的用量，无需启动看板。

```sh
node bin/abacat.js ledger sync
node bin/abacat.js --since 7d --json
```

如需在前台运行看板，执行 `node bin/abacat.js ui`。仅在尚未设置看板密码时，先运行 `node bin/abacat.js ui init`。

<details>
<summary>安装 abacat 命令（macOS、Linux）</summary>

在源码目录以当前账户运行 `./scripts/init.sh --dry-run` 预览，再运行 `./scripts/init.sh` 安装。
默认安装至 `~/.local/bin`。要更改目录，设置 `AIUSAGE_BIN_DIR`。
安装器会验证命令并列出已安装的组件和检测到的 Agent。终端找不到命令或选中旧版本时，执行安装摘要中的 `export PATH` 命令。

在 macOS 安装摘要中看到 `Schedule: Not loaded` 时，登录采集账户的桌面并运行摘要给出的
`abacat ledger install-schedule` 命令，保留其中的完整路径。任务已加载但上报延迟时，运行
`abacat peers` 查上次推送结果，再运行 `abacat ledger status` 查看是否[需要重算](ledger.zh.md#重算和回退)。

</details>

<details>
<summary>安装共享命令（macOS、Linux）</summary>

准备 Git、tar 和 rsync，在已提交的检出目录用普通账户运行 `./scripts/init.sh --global --dry-run` 预览，
再运行 `./scripts/init.sh --global`。默认前缀为 `/usr/local`，共享代码放在 `/usr/local/lib/aiusage`。
自定义前缀时，将 `AIUSAGE_INSTALL_PREFIX` 设为账户可写的目录。脚本核对目录所有权和
`.aiusage-install` 标记，沿用有效的入口。预览会列出涉及 `/usr/local` 写权限的步骤。
各账户分别保存账本和价表缓存。

</details>

<details>
<summary>切换 macOS 上的 Node.js</summary>

Shell 入口和托管任务优先使用当前账户的 `~/.local/share/mise/installs/node/24/bin/node`。
该文件不存在时，Shell 使用 `PATH` 中的 Node.js，采集任务使用安装时记录的运行时。
切换后，在原安装目录运行 `abacat ledger install-schedule`。已安装的登录托管看板在部署目录运行
`./manage.sh restart`，重新生成用户作业。

</details>

<details>
<summary>从 npm 归档运行</summary>

在源码目录运行 `npm pack --ignore-scripts`，将生成的 `.tgz` 复制到已安装 Node.js 的目标电脑。
解压后进入 `package` 目录，运行 `node bin/abacat.js start`。
如需直接查看归档中的命令帮助，将归档文件名填入 `npm exec --package="./<归档文件名>" -- abacat --help`。

</details>

## Mac 轻量客户端

新装电脑统一使用 HTTPS 接入码，见[添加设备](dashboard.zh.md#添加设备)。在采集端解压后运行 `node bin/abacat.js connect`，无需配置 SSH 互推、`peers.json` 或 `abacat peers setup`。以下 SSH 步骤仅用于已有 SSH 配对和旧版兼容，不用于新安装。

### 通过 SSH 安装或更新（旧版兼容）

适用于需要定期向已有看板上报用量的 Mac。以下步骤以看板主机负责安装、另一台 Mac 负责采集为例。
两台 Mac 均需安装 Node.js 24，允许相应账户通过 SSH 远程登录，并预先核验对方的主机密钥。
安装时，看板主机需能免交互登录采集端。自动上报时，采集端需能免交互登录看板主机。

1. **安装客户端**　在采集端登录日常使用的 macOS 桌面账户。在看板主机的 Git 源码目录执行以下命令，
   将 `USER@HOST` 替换为采集端的 SSH 地址。可先运行 `./manage.sh deploy-client USER@HOST --dry-run` 预览安装内容。

   ```sh
   ./manage.sh deploy-client USER@HOST
   ./manage.sh status USER@HOST
   ```

2. **确认定时采集**　核对版本和命令路径 `~/.local/bin/abacat`。`loaded (idle)` 表示任务已就绪。
   若任务尚未加载，在采集端登录桌面后运行 `~/.local/bin/abacat ledger install-schedule`。
3. **授权设备**　在看板主机的源码目录运行 `node bin/abacat.js peers`，查看 `Receive from` 列表。
   每台采集端使用唯一的设备 ID。以下示例首次授权 `laptop`。如已授权 `work`，请使用 `--receive-from work,laptop` 保留原授权。

   ```sh
   node bin/abacat.js peers setup --receive-from laptop
   ```

4. **配对并上报**　在采集端使用相同的设备 ID，将 `VIEWER@DASHBOARD` 替换为看板账户的 SSH 地址。

   ```sh
   ~/.local/bin/abacat peers setup --id laptop --push-to VIEWER@DASHBOARD
   ~/.local/bin/abacat ledger sync
   ~/.local/bin/abacat peers push
   ```

终端显示 `saved` 或 `already has` 后，在看板的「管理 → 设备管理」中确认「最近收到」时间。
此后定时任务约每 15 分钟采集并上报一次。更新已配对的客户端时，只需执行前两步。

<details>
<summary>安装位置、更新与故障处理</summary>

`deploy-client` 严格校验主机密钥，将当前提交的运行文件安装至 `~/.local/share/abacat-client`。
用同一命令更新，保留账本、配对和定时任务。如已手动解压客户端，需确保文件与当前归档一致。
采集繁忙或传输中断后，等采集结束再重试。选项见 `./manage.sh deploy-client --help`。

系统会自动查找标准安装位置。若接收端使用自定义目录或仅解压了 ZIP，且系统找不到命令，
请在配对命令中添加 `--remote-cli`，指定接收端 `scripts/usage.sh` 的绝对路径。
更多选项见[跨机用量互推](ledger.zh.md#跨机用量互推)。

远端 `status` 只读取安装与任务状态。查找已配对设备或最近推送记录时，运行 `abacat peers`。
若 `ledger status` 提示计费规则待重算，按[账本说明](ledger.zh.md#重算和回退)预演并应用重算，再同步并确认送达。

</details>

### 手工打包

在 Git 检出目录打包当前提交。

```bash
git archive HEAD -- $(cat dashboard/deploy/client-files.txt) | gzip -9 > abacat-client.tar.gz
```

使用接入码时，解压到固定目录并运行 `node bin/abacat.js connect`，按[添加设备](dashboard.zh.md#添加设备)操作即可。以下步骤仅适用于 SSH。

把归档复制到采集端，以产生用量的账户解压到固定目录。用 Node.js 24，在该目录运行
`node bin/abacat.js ledger sync`。向其他设备上报时，按[跨机用量互推](ledger.zh.md#跨机用量互推)配对并验证推送。
使用 `node bin/abacat.js` 作为采集端的命令入口。登录该账户的 macOS 桌面后，运行
`node bin/abacat.js ledger install-schedule` 启用定时采集与推送。

更新时在原目录替换程序文件，保留账本和配对。定时任务记录 Node.js 和账本脚本的绝对路径。

## 更新与卸载

**更新本机看板**　使用原账户取消已启用的登录自启并停止服务。通过 ZIP 安装时，按[快速开始](../README.zh.md#快速开始)下载新版 ZIP，解压到新文件夹。通过 Git 安装时，在原目录运行 `git pull --ff-only`。
在更新后的目录运行 `node bin/abacat.js start`，登录后核对历史用量，按需重新启用登录自启。

**本机卸载**　按[日常操作](#日常操作)取消登录自启并停止服务。仅使用 ZIP 安装时，可删除解压的程序文件夹。
默认情况下，历史用量与看板设置保存在程序文件夹之外，卸载后仍可使用。

**命令行安装**　更新源码并通过[验证](#验证)后，按安装方式执行对应命令。

| 安装方式 | 更新动作 |
| --- | --- |
| 当前账户的 `abacat` 命令 | `./scripts/init.sh` |
| 共享命令或首次迁移共享入口 | `./scripts/init.sh --global` |
| 仅更新已验证的共享安装代码 | `./scripts/init.sh --global --code-only` |

更新时保留 `~/.ai/aiusage` 和 `AIUSAGE_*` 设置。变更账本结构或重算价格前，先[备份账本](ledger.zh.md#一致性备份和恢复)。

<details>
<summary>项目目录或旧命令改名</summary>

先改名再安装。旧同级目录移走后，macOS 用户级安装器会修复依旧引用该路径的定时任务。
如需恢复原先未加载的任务，在原账户桌面运行安装摘要给出的命令。同步更新自定义任务和部署路径，
将脚本中的旧命令改成 `abacat`。[标准 SSH 命令路径](ledger.zh.md#跨机用量互推)会自动识别。

</details>

<details>
<summary>卸载命令行工具和清理数据</summary>

卸载命令前加 `--dry-run` 预览影响。

- `./scripts/init.sh --uninstall` 移除匹配的用户级命令入口。卸载共享入口时另加 `--global`。
- 加 `--purge` 同时删除用户级 LaunchAgent、看板部署目录和价表缓存。与 `--global` 合用时也会删除共享发布目录。
- 再加 `--purge-data` 会删除 `~/.ai/aiusage` 下的账本、配置和看板状态，以及 `AIUSAGE_LEDGER_DB` 指定的外部账本。执行前先备份。
  当 `AIUSAGE_UI_DATA_DIR` 指向外部目录时，仅在该目录只包含经核验的独立私有 `auth.sqlite3` 时删除该库及空目录。核验失败会中止卸载。

使用系统 LaunchDaemon 时，先按[开机启动说明](dashboard-deploy.zh.md#配置与开机启动)回退到登录任务，再执行清理。

</details>

## 验证

在源码目录运行 `npm run verify`，检查文档、运行测试并离线试装。看板测试及环境准备见[贡献指南](CONTRIBUTING.zh.md#提交改动)。
