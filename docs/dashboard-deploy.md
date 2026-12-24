# Managed dashboard deployment

[简体中文](dashboard-deploy.zh.md) · [Home](../README.md)

## First installation

For everyday use and multi-device sync, [start with the ZIP](../README.md#quick-start). Follow the steps below for a dedicated Mac service. This installation requires a Git checkout.

1. **Prepare the Mac.** Sign in to the service owner’s macOS desktop. Install Node.js 24 (minimum 22.15) and check that Git, tar and rsync are available.
2. **Preview the installation.** [Clone the repository with Git](../README.md#source-installation), open the project folder and run `./manage.sh stage --dry-run`. Check the destination and revision. This previews file changes without starting the service.
3. **Install and start.** If switching from the ZIP, [disable startup at login if enabled and stop the local dashboard](maintenance.md#daily-use). In the Git checkout, run `./manage.sh init`. Set and confirm the password if prompted. The dashboard starts automatically at login.
4. **Verify the installation.** Sign in at the printed URL. Run `./manage.sh status` and check for `Health: OK` and `Startup: login (LaunchAgent)`.

To collect this Mac’s usage, run `node bin/abacat.js ledger sync` in the checkout. To [schedule collection](ledger.md#collect-and-verify), run `node bin/abacat.js ledger install-schedule`. To include other computers, follow the [pairing guide](dashboard.md#add-a-device).

<details>
<summary>Check status and change the password</summary>

Run `./manage.sh status` from the checkout or installed directory to see the installation and data paths,
URL, health and scheduled collector directory when configured. Add `--json` for machine-readable output.
To change the password, run `./manage.sh changepw` in the installed directory. This revokes all sessions
and widget access. See `./manage.sh -h` for operator commands.

</details>

## Optional settings

As the dashboard user, edit `~/.ai/aiusage/instance.env` on the dashboard host. Enter one `KEY=value`
per line, using raw values without shell quotes and absolute paths for directories and executables.
Keep the configuration on the host and store credentials separately.

After changing runtime settings such as the port, public origin or refresh interval, run
`./manage.sh restart` from the installed directory and check the URL and health with `./manage.sh status`.
To add a dedicated tunnel to a login-managed dashboard for the first time, configure Cloudflare Access below,
then run `./manage.sh init` from the checkout to register the tunnel job.

<details>
<summary>Instance settings</summary>

| Setting | Purpose |
| --- | --- |
| `AIUSAGE_DASHBOARD_ROOT` | Staged code directory owned by the current user. |
| `AIUSAGE_DASHBOARD_DATA_DIR` | Dashboard state directory. Default `~/.ai/aiusage/ui`. |
| `AIUSAGE_DASHBOARD_LABEL` | Unique launchd label. |
| `AIUSAGE_DASHBOARD_PORT` | Loopback port. Default `8400`. |
| `AIUSAGE_DASHBOARD_ORIGIN` | HTTPS URL for other devices, with an optional port and no path. Leave empty for local use. |
| `AIUSAGE_TUNNEL_NAME`, `AIUSAGE_TUNNEL_METRICS_PORT` | Dedicated Cloudflare tunnel and local metrics port. |
| `AIUSAGE_TUNNEL_MODE` | Use `managed` for a new tunnel or `existing` to reuse an already routed tunnel. |
| `AIUSAGE_CLOUDFLARE_ACCESS_CONFIGURED` | Set to `true` after configuring Access for public browser traffic. |
| `AIUSAGE_DASHBOARD_TRUSTED_PROXY` | Accept client IPs from the trusted Cloudflare proxy. Default off. |
| `AIUSAGE_DASHBOARD_EXTERNAL_API` | Initial read-only API setting. The saved Manage switch takes precedence. |
| `AIUSAGE_DASHBOARD_ALLOW_ANONYMOUS` | Set to `true` to let anyone who can reach the dashboard sign in as a read-only guest. Guests can see usage, sessions, prices and rankings with original tool, MCP server and skill names. Admin controls still require a password. Default off. |
| `AIUSAGE_DASHBOARD_AUTO_REFRESH_SECONDS` | Usage refresh interval in seconds. Use a value from 5 to 86400, or `0` to disable. |
| `AIUSAGE_SVC_CTL` | Absolute path to the `svc-ctl` helper for system jobs. |

</details>

### Show tool rankings from another dashboard

For a demo with the same time zone and visible devices as the source, enable guest
sign-in on both dashboards. In the demo's dashboard data directory, create
`guest-tools.json` with `{"origin":"https://dashboard.example.org"}` and restart.
Use an independent source's HTTPS origin. Avoid loops. The demo uses its own guest
session to read rankings by date, device and agent, including original tool, MCP
and skill names. It caches matching queries in memory for 30 seconds. If the source
is unavailable or device lists differ, the report shows a load error. Admin reports,
usage totals and sync settings stay local. Remove the file and restart to switch back.

## Configure HTTPS

**Skip this section if you only use one computer.** Abacat requires HTTPS for mobile QR codes and one-time pairing to encrypt sign-in details, pairing codes and usage summaries in transit.

Suppose the dashboard runs on an office Mac. The default address `http://127.0.0.1:8400` only works on that Mac because `127.0.0.1` always refers to the device you’re using. After setup, the laptop and phone can open the same dashboard using one HTTPS URL and the existing dashboard password.

![The local address works on the office Mac. A laptop and phone use the same HTTPS URL to reach that dashboard.](images/https-example.svg)

The example domain is `office-mac.example.ts.net`. **Enter the full dashboard URL** `https://office-mac.example.ts.net`, including `https://`. Omit page paths and fragments such as `#mobile`. Use your own URL throughout the steps below.

### Step 1. Get a URL on the Mac

If you already have an HTTPS URL pointing to the local dashboard, skip to step 2. Otherwise, [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) provides one without requiring you to buy a domain. Only authorized devices on the same Tailscale network can use it.

1. [Install Tailscale](https://tailscale.com/download) on the Mac and the laptop or phone. Sign in and connect them to the same Tailscale network.
2. On the Mac, check that `http://127.0.0.1:8400` opens Abacat. Run the following command in a terminal. If you use another dashboard port, substitute it for `8400` and add `--port` with the same number to the `start` command in step 2.

   ```sh
   tailscale serve --bg 8400
   ```

   If the terminal can’t find `tailscale`, [enable the macOS command-line tool](https://tailscale.com/docs/reference/tailscale-cli?tab=macos) and try again.

3. Follow any first-time prompts to enable HTTPS. Copy the URL starting with `https://` from the terminal for the next step.

### Step 2. Set the dashboard URL

**ZIP installation.** Open a terminal in the Abacat folder on the dashboard computer. Replace the example URL on the second line with your URL from step 1 before running these commands.

```sh
node bin/abacat.js stop
node bin/abacat.js start --origin https://office-mac.example.ts.net
node bin/abacat.js status
```

Check the displayed HTTPS URL and collection status. After you close the terminal, the dashboard and 15-minute collection schedule continue running in the background.

- **Startup at login enabled.** Run `node bin/abacat.js autostart enable` again to update the saved settings.
- **Manual startup.** Use the command with `--origin` each time you start the dashboard. To restore local-only access, stop the dashboard, run `node bin/abacat.js start` and refresh startup at login if enabled.

<details>
<summary>Dashboard managed with ./manage.sh init</summary>

Edit [`~/.ai/aiusage/instance.env`](#optional-settings) on the Mac. Replace the example URL below with the URL from step 1. Update the existing line if present.

```ini
AIUSAGE_DASHBOARD_ORIGIN=https://office-mac.example.ts.net
```

Run `./manage.sh restart` in the deployment directory, then check the URL and health with `./manage.sh status`.

</details>

### Step 3. Check access from the laptop or phone

Open the URL from step 1 on the other device. You should see the sign-in page without a certificate warning and be able to view usage with your existing password. You can now [add your work laptop](dashboard.md#add-a-device) or [view usage on your phone](dashboard.md#mobile-dashboard).

If the page won’t open, check that the dashboard is running and the URL in step 2 matches step 1. If you use Tailscale, keep both devices connected.

<details>
<summary>Proxy and device upload settings</summary>

- Set `Host` to the dashboard's HTTPS hostname including any non-default port. Set `X-Forwarded-Proto: https`.
  Keep the dashboard on loopback. For Tailscale Serve or a LAN proxy, leave `--trusted-proxy` off
  and enforce per-client limits at the proxy.
- For a dedicated Cloudflare tunnel, install `cloudflared` and authorize the account. Configure
  [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
  for public browser access and enable Access validation on the tunnel. Enable `--trusted-proxy` only if
  the origin accepts connections exclusively from trusted Cloudflare ingress that overwrites `CF-Connecting-IP`.
- The built-in pairing and upload commands need direct access to `POST /api/v1/devices/enrollment/claim`
  and `/api/v1/ledgers/*/daily-snapshot` (`PUT` for usage, `PATCH` for automatic sync status). They do not send Access service credentials or follow login redirects.
  Scope non-interactive access to the required paths and retain enrollment proof and signature checks.
  If `/api/v1/ext/*` is enabled, set up a separate access policy and [read-only tokens](api.md#external-read-only-https-api)
  for those clients.

For a separate receiver, see `node dashboard/cli.js receive -h` and `allow-upload -h` in the same CLI.

Identified IPv6 clients share a limit per /64. Unidentified proxy clients share a gradually refilled login
allowance. Local sign-ins have a separate limit. Administrator writes require the same origin. If the browser
sends `Sec-Fetch-Site`, the server accepts `same-origin` or `none`.

</details>

<details>
<summary>Consolidate legacy settings or retain an existing tunnel</summary>

A local `config/instance.env` takes precedence in each copy. Before switching to the shared instance file,
back up and consolidate the settings from the checkout and installed directory, then move the overrides aside.
Each collecting account manages its SSH target and allowed senders in its own [`peers.json`](ledger.md#peer-snapshots).
Configure the remote deployment target on the sending machine.

To retain a dedicated tunnel with an existing route, use `AIUSAGE_TUNNEL_MODE=existing`, the tunnel name and
its current HTTPS origin. This uses the tunnel ID from the installed directory and the existing proxy trust settings.
For a new tunnel, use `managed` mode after configuring Access.

</details>

## Configuration and start at boot

To run the dashboard before macOS login, migrate a running, healthy login-managed installation to
system LaunchDaemons. Keep the service owner's graphical session available for rollback.
Install `svc-ctl` on the dashboard host and authorize the service owner to control the dashboard,
log rotation and optional tunnel jobs.

- **From the sending machine.** [Deploy the current version](#upgrades), then run
  `scripts/abacat-install-boot.command --check`. If the check passes, double-click the same file.
  Confirm the displayed hostname before entering its administrator password at the sudo prompt.
- **On the dashboard host.** In the installed directory, run `./manage.sh install-daemon` as the service owner
  to review the generated plists and migration plan. Run the following as the same user, supplying administrator
  authorization when sudo prompts.

  ```sh
  plan="$(./manage.sh install-daemon)" && /bin/bash -c "$plan"
  ```

Run `./manage.sh status` and confirm `Startup: boot (LaunchDaemon)` and `Health: OK`.
The dashboard and tunnel start at boot and recover from unexpected exits by default.
Use `./manage.sh start` to resume after an explicit `./manage.sh stop`. Scheduled collection
still runs under each user's login.

<details>
<summary>Restore login startup</summary>

A failed migration attempts to restore the login jobs. To roll back an installed system job, open the installed
directory from the original service owner's desktop session and run:

```sh
plan="$(./manage.sh install-daemon --rollback)" && /bin/bash -c "$plan"
```

Run `./manage.sh status` and confirm `Startup: login (LaunchAgent)` and `Health: OK`.

</details>

## iPhone Lock Screen widget

Follow the [Scriptable widget guide](iphone-widget.md) on a dashboard with [HTTPS configured](#configure-https).
Keep the dashboard and `/api/v1/widget/pairing` behind browser sign-in. If the proxy requires interactive
login, configure these exceptions:

| When | Requests to allow |
| --- | --- |
| Daily refresh | `GET /api/v1/widget/today` |
| Script download from a QR code | `GET` or `HEAD /m/<id>/Abacat.scriptable` |
| Pairing | `POST /api/v1/widget/claim` |

Forward `Authorization` and `X-Abacat-Widget` without redirects. Mask the path after `/m/` in proxy logs
and keep credential headers and request bodies out of logs. Run the widget on the phone and confirm it
shows today's usage. For QR code expiry and response fields, see [mobile sessions](api.md#mobile-dashboard-session)
and [widget requests](api.md#iphone-lock-screen-widget).

## WeChat domain verification

If WeChat provides a plain-text domain verification file whose name is 32 lowercase hexadecimal
characters plus `.txt`, place it unchanged in the `verification/` directory under the deployment
root. The dashboard serves `/<filename>` at the site root without sign-in, and only at that root
path. The directory is not committed to Git and is excluded from deployment sync; remove the file
to stop serving it.

## Upgrades

| Run from | Preview | Deploy |
| --- | --- | --- |
| Source checkout on the dashboard host | `./manage.sh deploy-local --dry-run` | `./manage.sh deploy-local` |
| Source checkout on the sending machine | `./manage.sh deploy --dry-run` | `./manage.sh deploy` |
| Source checkout on the sending machine (UI only) | `./manage.sh deploy-ui --dry-run` | `./manage.sh deploy-ui` |

Use `./manage.sh deploy-ui` to update only the remote dashboard without updating the shared CLI. Commit the updated source before deploying locally. Push to `main` before remote deployment. The source checkout needs the Git history for both the installed and the target revisions. Fetch missing commits from the original repository before upgrading.

Run `./manage.sh status` on the host after deployment. An active dashboard should report `Health: OK`. An intentionally stopped dashboard stays stopped.

<details>
<summary>Recover from a failed upgrade</summary>

If a file update, restart or health check fails, the deployment script attempts to restore the previous dashboard files and revision. It restarts the dashboard if it was running. Settings, ledgers and logs stay in place.

If automatic recovery fails, keep the recovery directory. Resolve the reported problem, such as a port conflict or a permission issue. From the host’s source checkout, run `./manage.sh deploy-local --recover` and check `./manage.sh status`.

Recovery applies to the deployed dashboard. The source checkout retains its updated commit. If a subsequent shared CLI update fails during remote deployment, the verified dashboard stays running. Resolve the CLI installation issue separately.

</details>

<details>
<summary>Configure remote deployment</summary>

On the sending machine, create a private `config/deploy.cfg` from [the example](../config/deploy.cfg.example).
Set `env` to `test` or `production` and `ssh_target` to the SSH hostname or user and hostname.
Set `remote_path` to the target's source checkout, using an absolute path or one relative to the SSH user's
home directory. Use a path without spaces. Set `install_global = true` if the target account maintains
the shared CLI. Verify that SSH and Git work without prompts. If you rename the target checkout, update
`remote_path`. For the first migration of a shared launcher, run `./scripts/init.sh --global` in the
target checkout with permission to update the command directory.

Preview the deployment and check the target host and revision. Confirm the target checkout has no
uncommitted changes. Deployment updates the host to the published revision and keeps its local settings.

</details>

## Search discovery for a public demo

For a public demo with anonymous access enabled and an administrator password set,
set `AIUSAGE_DASHBOARD_SEARCH_ORIGIN=https://<demo-host>` for `ui serve` to match
`--origin` exactly, without a trailing slash. Restart the service. On that HTTPS origin,
the signed-out landing page includes a bilingual introduction, installation link and
canonical URL. `/robots.txt` points to `/sitemap.xml`, which lists only the home page.
Signed-in dashboards and password setup pages send `noindex`. Search discovery is off
by default and independent of traffic logging. Unset the variable and restart to
disable it. Access controls stay in effect.

## Public demo traffic

Traffic logging is off by default. On a public demo with anonymous access enabled, set
`AIUSAGE_DASHBOARD_TRAFFIC_ORIGIN=https://<demo-host>` for the `ui serve` process.
The value must match `--origin` exactly. Restart after setting or removing the variable.
Use `--trusted-proxy` only when the proxy replaces the client IP and country headers.

Each successful landing or guest dashboard load counts once. Switching tabs within the page adds no views.
A random first-party cookie lasts 30 days. Admin views, background requests, prefetches and known monitors
are excluded. Set the site's `traffic_exclude=1` cookie to exclude your own visits.
The browser sends cumulative visible seconds to the same site's `POST /traffic/duration`.
Use the largest value per page ID. Missing reports mean the duration is unknown.

The service account writes `logs/traffic.jsonl` under the deployment root. Each line contains a timestamp,
host, route, anonymous visitor digest, page ID, referring domain, recognized campaign source, country, device
and estimated visitor type, or a duration for that page. Logs omit IP addresses, raw headers, query strings,
credentials and page contents. Use one writer per directory. Keep the directory across deployments.
The log rotates at 8 MiB and retains up to 32 numbered archives.
