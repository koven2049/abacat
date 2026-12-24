# 看板托管部署

[English](dashboard-deploy.md) · [首页](../README.zh.md)

## 首次安装

日常使用和多设备同步优先选择[简易安装](../README.zh.md#快速开始)。需要将看板作为独立服务运行时，使用以下 Mac 托管方式。此方式需要完整的 Git 仓库，不能在解压后的 ZIP 中执行。

1. **准备 Mac**　登录运行看板的 macOS 桌面账户，安装 Node.js 24（最低 22.15），确认 Git、tar 和 rsync 可用。
2. **预览安装**　[使用 Git 克隆仓库](../README.zh.md#源码安装)，进入项目目录，运行 `./manage.sh stage --dry-run` 核对目标目录和版本。预览只检查将要复制的文件，不会启动服务。
3. **安装并启动**　从简易安装切换时，请先[取消已启用的登录自启并停止本机看板](maintenance.zh.md#日常操作)。在 Git 仓库运行 `./manage.sh init`。若尚未设置密码，请按提示输入并确认。看板会随该账户登录自动启动。
4. **确认结果**　打开命令打印的网址并登录，运行 `./manage.sh status`。确认显示 `Health: OK` 和 `Startup: login (LaunchAgent)`。

如需统计这台 Mac 的用量，请在仓库目录运行 `node bin/abacat.js ledger sync`。如需[定时采集](ledger.zh.md#采集和核对)，运行 `node bin/abacat.js ledger install-schedule`。其他电脑请按[添加设备指南](dashboard.zh.md#添加设备)接入。

<details>
<summary>查看状态和更改密码</summary>

从源码目录或部署目录运行 `./manage.sh status`，可查看安装目录、数据目录、网址、健康状态和已配置的
采集程序目录。供脚本读取时加 `--json`。在部署目录运行 `./manage.sh changepw` 更改密码。
改密会撤销全部会话和小组件访问权限。操作入口见 `./manage.sh -h`。

</details>

## 可选设置

以看板账户编辑看板主机上的 `~/.ai/aiusage/instance.env`。每项写一行 `KEY=value`，
直接填写原始值，省略 Shell 引号，目录和可执行文件使用绝对路径。配置留在本机，凭据另行保存。

更新现有实例的端口、公开地址或刷新间隔等运行参数后，在部署目录运行 `./manage.sh restart`，
再用 `./manage.sh status` 核对网址和健康状态。首次为登录托管实例添加专用隧道时，
先配置下方的 Cloudflare Access，再在源码目录运行 `./manage.sh init` 注册隧道任务。

<details>
<summary>配置项</summary>

| 配置 | 用途 |
| --- | --- |
| `AIUSAGE_DASHBOARD_ROOT` | 当前用户所有的托管代码目录。 |
| `AIUSAGE_DASHBOARD_DATA_DIR` | 看板状态目录，默认 `~/.ai/aiusage/ui`。 |
| `AIUSAGE_DASHBOARD_LABEL` | 实例专用的 launchd 标签。 |
| `AIUSAGE_DASHBOARD_PORT` | 回环端口，默认 `8400`。 |
| `AIUSAGE_DASHBOARD_ORIGIN` | 其他设备使用的 HTTPS 看板网址，可含端口，省略路径。留空表示仅本机。 |
| `AIUSAGE_TUNNEL_NAME`、`AIUSAGE_TUNNEL_METRICS_PORT` | 专用 Cloudflare 隧道和本机指标端口。 |
| `AIUSAGE_TUNNEL_MODE` | 新建隧道用 `managed`，复用已有路由的隧道用 `existing`。 |
| `AIUSAGE_CLOUDFLARE_ACCESS_CONFIGURED` | 完成浏览器访问的 Access 配置后设为 `true`。 |
| `AIUSAGE_DASHBOARD_TRUSTED_PROXY` | 允许受信任的 Cloudflare 反代传递客户端 IP，默认关。 |
| `AIUSAGE_DASHBOARD_EXTERNAL_API` | 只读 API 初始值。「管理」页保存的开关优先。 |
| `AIUSAGE_DASHBOARD_ALLOW_ANONYMOUS` | 设为 `true` 后，能打开看板的人都可匿名登录，查看用量、会话、工具与技能排行和价格。工具、MCP 服务和技能均显示原名。管理操作仍需密码。默认关闭。 |
| `AIUSAGE_DASHBOARD_AUTO_REFRESH_SECONDS` | 用量页自动刷新间隔。单位为秒，填 5 至 86400 或填 `0` 关闭。 |
| `AIUSAGE_SVC_CTL` | 管理系统作业的 `svc-ctl` 可执行文件绝对路径。 |

</details>

### 演示站借用另一台看板的工具排行

两台看板都允许匿名登录、时区和可见设备相同时，可在演示站的看板数据目录放置
`guest-tools.json`，写入 `{"origin":"https://dashboard.example.org"}` 后重启。
来源必须是另一台独立看板的 HTTPS 根地址，不能指回演示站。
访客按日期、设备和 Agent 查询时，演示站使用独立访客会话读取来源的排行，保留工具、
MCP 和技能原名。相同查询在内存中保留 30 秒。来源不可用或设备范围不符时显示加载失败。
管理员报告、用量账本和同步设置不受影响。删除此文件并重启即可恢复本地排行。

## 配置 HTTPS

**只在一台电脑上查看用量，可以跳过本节。** 用手机扫码或用接入码添加电脑时，账房猫需要 HTTPS 来加密传输登录信息、接入码和用量汇总。

假设看板运行在办公室的 Mac 上。默认网址 `http://127.0.0.1:8400` 只能在这台 Mac 上使用，因为 `127.0.0.1` 始终指向当前设备。配置完成后，笔记本和手机都能用同一个 HTTPS 网址打开 Mac 上的看板，仍用原来的密码登录。

![办公室 Mac 的本机地址仅供本机使用。笔记本和手机通过同一个 HTTPS 网址访问该看板。](images/https-example.zh.svg)

示例中的域名是 `office-mac.example.ts.net`。**看板地址要填完整网址** `https://office-mac.example.ts.net`，保留 `https://`，省略页面路径和 `#mobile` 等后缀。下文请使用您自己取得的网址。

### 第一步　在 Mac 上获取网址

已有指向本机看板的 HTTPS 网址，可直接进入第二步。没有域名时，可以使用 [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)，无需购买域名。这个示例只允许同一 Tailscale 网络中有访问权限的设备连接。

1. 在 Mac 和需要访问看板的笔记本或手机上[安装 Tailscale](https://tailscale.com/download)，登录并连接到同一 Tailscale 网络。
2. 在 Mac 上确认 `http://127.0.0.1:8400` 打开的是账房猫。在终端运行以下命令。如果看板使用其他端口，请将 `8400` 换成实际端口，第二步的 `start` 命令也需加上 `--port` 和相同的端口号。

   ```sh
   tailscale serve --bg 8400
   ```

   如提示找不到 `tailscale` 命令，请按 [macOS 设置说明](https://tailscale.com/docs/reference/tailscale-cli?tab=macos)启用命令行工具后重试。

3. 首次使用时，按终端提示启用 HTTPS。复制终端显示的 `https://` 开头的网址，供下一步使用。

### 第二步　让账房猫使用这个网址

**简易安装**　在看板所在电脑的账房猫文件夹中打开终端。先把第二行的示例网址替换为第一步取得的网址，再运行以下命令。

```sh
node bin/abacat.js stop
node bin/abacat.js start --origin https://office-mac.example.ts.net
node bin/abacat.js status
```

核对显示的 HTTPS 网址和采集状态。关闭终端后，看板和每 15 分钟一次的用量采集仍会在后台运行。

- **已开启登录自启**　再次运行 `node bin/abacat.js autostart enable` 更新启动设置。
- **手动启动**　以后请使用上面带 `--origin` 的启动命令。若要恢复仅本机访问，先停止看板，再运行 `node bin/abacat.js start`，并同步更新已启用的登录自启。

<details>
<summary>通过 ./manage.sh init 托管的看板</summary>

编辑 Mac 上的 [`~/.ai/aiusage/instance.env`](#可选设置)，将以下一行中的示例网址替换为第一步取得的网址。已有该项时请修改原值。

```ini
AIUSAGE_DASHBOARD_ORIGIN=https://office-mac.example.ts.net
```

在部署目录运行 `./manage.sh restart`，再用 `./manage.sh status` 核对网址和健康状态。

</details>

### 第三步　在笔记本或手机上验证

在另一台设备的浏览器中打开第一步取得的网址。能直接看到登录页、没有证书警告，并能用原密码查看用量，即表示配置成功。此时可以[添加工作笔记本](dashboard.zh.md#添加设备)或[在手机上查看用量](dashboard.zh.md#手机看板)。

如果打不开，请确认 Mac 上的看板仍在运行，且第二步填写的网址与第一步一致。使用 Tailscale 时，两台设备都要保持连接。

<details>
<summary>代理与设备上报设置</summary>

- 代理须将 `Host` 设为看板 HTTPS 地址中的主机名及非默认端口，并设置 `X-Forwarded-Proto: https`。
  保持看板仅监听本机地址。使用 Tailscale Serve 或局域网代理时，关闭 `--trusted-proxy`，并在代理层按客户端限流。
- 使用专用 Cloudflare 隧道时，先安装 `cloudflared` 并完成账户授权，按
  [Cloudflare 自托管应用说明](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)为公网浏览器配置 Access，在隧道启用 Access 验证。
  只有源站仅接受可信 Cloudflare 入口的连接，且该入口覆盖 `CF-Connecting-IP` 时，才启用 `--trusted-proxy`。
- 内置配对和上报命令需要直接访问 `POST /api/v1/devices/enrollment/claim` 和
  `/api/v1/ledgers/*/daily-snapshot`（`PUT` 上传汇总，`PATCH` 更新自动同步状态）。命令不发送 Access 服务认证头，也不跟随登录重定向。
  请仅为所需路径配置非交互访问策略，保留看板对接入证明和签名的校验。
  若启用了 `/api/v1/ext/*`，请为相应客户端单独配置访问策略和[只读令牌](api.zh.md#外部只读-https-api)。

部署独立接收器时，查看 `node dashboard/cli.js receive -h` 和同入口的 `allow-upload -h`。

已识别的 IPv6 客户端按 /64 计数。匿名反代共享逐步恢复的登录额度，本机登录独立计数。
管理操作须同源。浏览器发送 `Sec-Fetch-Site` 时，只接受 `same-origin` 或 `none`。

</details>

<details>
<summary>合并旧配置或保留已有隧道</summary>

检出和部署目录各自的 `config/instance.env` 优先。迁到统一配置时，先备份并合并两处设置，再移走旧文件。
各采集账户的 SSH 地址和接收名单由各自的 [`peers.json`](ledger.zh.md#跨机用量互推) 管理。跨机部署目标在开发机配置。

保留已配置路由的专用隧道时，设 `AIUSAGE_TUNNEL_MODE=existing`，填已有隧道名称和 HTTPS 地址。
此模式复用部署目录中的隧道 ID 和原代理信任设置。新建隧道时，使用 `managed` 模式并先完成 Access 配置。

</details>

## 配置与开机启动

需要在 macOS 开机后运行看板时，在已启动并通过健康检查的登录托管实例上迁移至系统 LaunchDaemon。
迁移期间保持原看板账户的图形会话，以便回退。看板主机需单独安装 `svc-ctl`，
并授权看板账户控制该实例的看板、日志和可选隧道作业。

- **从开发机操作**　先[部署当前版本](#升级)，再运行 `scripts/abacat-install-boot.command --check`。
  预检通过后双击同一文件。确认终端显示的目标主机名，再按 sudo 提示输入该主机的管理员密码。
- **在看板主机操作**　以看板账户进入部署目录，运行 `./manage.sh install-daemon` 审阅生成的 plist 和迁移命令。
  以同一账户执行下列命令，在 sudo 提示时使用管理员权限。

  ```sh
  plan="$(./manage.sh install-daemon)" && /bin/bash -c "$plan"
  ```

运行 `./manage.sh status` 确认显示 `Startup: boot (LaunchDaemon)` 和 `Health: OK`。
看板和隧道会在开机后运行，默认在异常退出后重新拉起。执行 `./manage.sh stop` 后，使用
`./manage.sh start` 恢复服务。定时采集仍随各账户登录运行。

<details>
<summary>恢复登录启动</summary>

迁移失败时会尝试恢复原登录任务。要从已安装的系统作业回退，在原看板账户的桌面会话中进入部署目录并运行：

```sh
plan="$(./manage.sh install-daemon --rollback)" && /bin/bash -c "$plan"
```

用 `./manage.sh status` 确认恢复为 `Startup: login (LaunchAgent)`，并显示 `Health: OK`。

</details>

## iPhone 锁屏小组件

在[已配置 HTTPS 的看板](#配置-https)上按 [Scriptable 小组件说明](iphone-widget.zh.md)安装并配对。
看板登录和 `/api/v1/widget/pairing` 保持浏览器认证。若代理要求交互式登录，配置以下例外：

| 时机 | 放行的请求 |
| --- | --- |
| 日常刷新 | `GET /api/v1/widget/today` |
| 从二维码下载脚本 | `GET` 或 `HEAD /m/<id>/Abacat.scriptable` |
| 配对 | `POST /api/v1/widget/claim` |

直接转发 `Authorization` 和 `X-Abacat-Widget` 请求头，避免重定向。屏蔽代理日志中的 `/m/` 后续路径，
排除凭证请求头和请求体。用手机运行小组件确认返回今日用量。二维码有效期和接口字段见[手机会话](api.zh.md#手机看板会话)
和[小组件接口](api.zh.md#iphone-锁屏小组件)。

## 微信网站验证

微信提供域名验证文本文件时（文件名为 32 位小写十六进制字符加 `.txt`），将其原样放到部署根目录
的 `verification/` 目录。看板在网站根路径 `/<文件名>` 匿名提供该文件，且仅提供该根路径。该目录
不提交到 Git，也不随部署同步；移除文件即可停止提供。

## 升级

| 执行位置 | 预览 | 部署 |
| --- | --- | --- |
| 看板主机的源码目录 | `./manage.sh deploy-local --dry-run` | `./manage.sh deploy-local` |
| 开发机的源码目录 | `./manage.sh deploy --dry-run` | `./manage.sh deploy` |
| 开发机的源码目录（仅看板 UI） | `./manage.sh deploy-ui --dry-run` | `./manage.sh deploy-ui` |

跨机仅更新看板 UI、不更新共享命令行工具时，使用 `./manage.sh deploy-ui`。本机部署前请提交源码，跨机部署前请将版本推送到 `main`。升级时，源码目录需要包含当前已安装版本和目标版本的 Git 历史。缺少旧版本时，请先从原仓库获取对应提交。

升级结束后，在看板主机运行 `./manage.sh status`。运行中的看板应显示 `Health: OK`。手动停用的看板升级后仍保持停用。

<details>
<summary>升级失败时如何恢复</summary>

更新文件、启动或健康检查失败时，部署脚本会尝试恢复上一版看板文件和版本号。原先运行的看板会重新启动。配置、账本和日志保留在原处。

如果脚本提示自动恢复失败，请保留恢复目录。排除端口占用、权限等问题后，在看板主机的源码目录运行 `./manage.sh deploy-local --recover`，再用 `./manage.sh status` 核对状态。

恢复仅涉及已部署的看板。源码目录保留更新后的提交。跨机部署若在后续更新共享命令行工具时失败，已通过检查的看板会继续运行，请单独处理命令行工具的安装问题。

</details>

<details>
<summary>配置跨机部署</summary>

在开发机按[示例](../config/deploy.cfg.example)创建私有的 `config/deploy.cfg`。
`env` 填 `test` 或 `production`，`ssh_target` 填 SSH 主机或用户和主机。
`remote_path` 填目标机的源码检出目录，可用绝对路径或相对 SSH 账户主目录的路径，使用不含空格的路径。
目标账户也维护共享 CLI 时设 `install_global = true`。确保 SSH 和 Git 支持免交互访问。
目标源码目录改名后更新 `remote_path`。首次迁移共享 CLI 时，在目标机的源码目录先运行
`./scripts/init.sh --global`，并确保可以更新命令目录。

先预览并核对目标主机与版本。确认目标源码目录没有未提交的改动后，再执行部署。
部署会将目标主机更新到已发布的版本并保留该主机的原有配置。

</details>

## 演示站搜索入口

仅在允许匿名登录、已设置管理员密码的公开演示站启用。为 `ui serve` 设置
`AIUSAGE_DASHBOARD_SEARCH_ORIGIN=https://<演示站域名>`，值与 `--origin` 完全一致，不带末尾斜杠。
重启后，指定 HTTPS 站点的未登录首页提供中英文简介、安装指南和规范网址。
`/robots.txt` 指向 `/sitemap.xml`，地图仅列出首页。登录后的看板与初始设置页标记为不索引。
该选项默认关闭，与访问统计独立。移除变量并重启即可关闭，不影响访问控制。

## 演示站访问统计

默认关闭。仅在开放匿名登录的公网演示站，为运行 `ui serve` 的进程设置
`AIUSAGE_DASHBOARD_TRAFFIC_ORIGIN=https://<演示站域名>`，须与 `--origin` 完全一致，重启生效。
移除变量并重启即可停用。仅在可信代理覆盖客户端地址和地区头时使用 `--trusted-proxy`。

每次成功打开首页或访客看板记一次浏览，同一页面内切换页签不另计。站点使用 30 天随机 Cookie 去重。
后台、预取、管理员和已识别的监控请求不计。给本站设置 `traffic_exclude=1` Cookie 可排除自己的访问。
浏览器向本站 `POST /traffic/duration` 上报累计可见秒数，按页面 ID 取最大值。未上报的时长未知。

部署目录下的 `logs/traffic.jsonl` 仅供本机服务账户读写。每行记录时间、域名、路由、匿名访客摘要、
页面 ID、来源域名、已知推广渠道、地区、设备及估计的访客类型，或关联该页面的时长。
不记录 IP、原始请求头、查询串、凭证或页面内容。每个目录只运行一个写入进程，单文件 8 MiB，
保留最近 32 份编号归档。部署时保留整个日志目录。
