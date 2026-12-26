# Installation and maintenance

[简体中文](maintenance.zh.md) · [Home](../README.md)

## Start locally

Sign in with the account you use for your AI coding tools. [Download and extract the ZIP](../README.md#install-the-zip-yourself) or [ask an AI assistant to install it](../README.md#install-with-an-ai-assistant).
If you plan to update with Git, [clone the repository](../README.md#source-installation).
We recommend [Node.js 24](https://nodejs.org/en/download). The minimum version is 22.15.
You can start Abacat without running `npm install`.

Open a terminal in the folder containing both `bin` and `dashboard` and run the following command.

```sh
node bin/abacat.js start
```

There is no default password. On first launch, enter the same password at the **New password** and **Confirm new password** prompts.
Press Enter after each entry. Open the displayed URL in a browser and sign
in with that password. The default URL is `http://127.0.0.1:8400`, accessible only on this computer.

Abacat collects usage at startup and every 15 minutes thereafter. The dashboard refreshes every minute.
Select **Collect now** in **Usage** to import the latest records immediately.

## Daily use

Abacat continues to run in the background after you close the browser or terminal. Run these commands from the original folder.

| Task | Command |
| --- | --- |
| Check the URL, service status, and latest collection time | `node bin/abacat.js status` |
| Start automatically at desktop login | `node bin/abacat.js autostart enable` |
| Check whether login startup is enabled | `node bin/abacat.js autostart status` |
| Disable login startup and keep the current session running | `node bin/abacat.js autostart disable` |
| Stop the local dashboard and its collector | `node bin/abacat.js stop` |
| Start again with the existing password and usage history | `node bin/abacat.js start` |

For an assistant or script, use `node bin/abacat.js status --json`. `healthy` reports local service health. `collection.status` separately reports collection progress. When the service is stopped, `state` is `stopped`.

Login startup is off by default. Enable it while the dashboard is running. Running `start` again displays the existing URL.
Use the [managed dashboard commands](dashboard-deploy.md#first-installation) for a dedicated Mac host.

<details>
<summary>Login startup and collection settings</summary>

Login startup saves the current port and any [HTTPS URL](dashboard-deploy.md#configure-https) and uses the default data paths. Run `node bin/abacat.js autostart enable` again after changing the port or URL. Before moving the source folder or changing the Node.js path,
disable login startup and stop the service. Start it again from the new location, then re-enable login startup.

macOS uses a user LaunchAgent. Windows uses system Windows PowerShell to create a Startup shortcut.
Ubuntu requires a desktop session with XDG autostart support. Use a separate service manager to start before
login on Ubuntu or to restart after a crash.

On macOS, the service uses the existing scheduled collection job if loaded and collects locally if the job falls behind.
[Ledger jobs](ledger.md#collect-and-verify) handle peer uploads and scheduled backups.

</details>

## Troubleshooting

| Symptom | Resolution |
| --- | --- |
| The terminal cannot find `node` or reports an unsupported version | Install Node.js 24, reopen the terminal, and check the version with `node --version`. |
| The terminal cannot find `bin/abacat.js` | Extract the entire ZIP. Open a terminal in the folder containing both `bin` and `dashboard`. |
| The port is in use | If you already host a dashboard, use its URL. To start a local dashboard on a free port, run `node bin/abacat.js start --port 0` and open the new URL. |
| The dashboard does not open | Check the current URL with `node bin/abacat.js status`. Start the service if stopped. If it is unresponsive, stop and start it as the same user. |
| Forgotten password | Run `node bin/abacat.js ui changepw` on the dashboard host as the original user. All signed-in devices will need to sign in again. |
| Blank page after sign-in with a CSP error blocking an inline script | If the startup script has Windows line endings, [update the dashboard](#updates-and-removal) to 1.1.7 or later, restart it and reload the page. Your password stays the same. |
| No usage appears after sign-in | Check the date range and device. Complete a conversation on this computer, then select **Usage → Collect now**. If no records appear, select **Sources → Refresh all** and check the [supported tools and log locations](sources.md#test-and-configure-sources). |
| Collection fails | Run `node bin/abacat.js ledger sync` to see the error. |
| **Scan on phone** is missing | On your computer, open the dashboard at its [configured HTTPS URL](dashboard-deploy.md#configure-https). |

A running dashboard keeps its current port. To use a different fixed port, stop the service first, then run `node bin/abacat.js start --port 8500`.

## CLI entry

<details>
<summary>Automation and password input</summary>

For first-time setup, let the user set the password in their local terminal. With an existing secure credential manager, use `node bin/abacat.js start --stdin` for ZIP installations or `./manage.sh init --password-stdin` for dedicated Mac hosting. Supply one password line directly from the credential manager over standard input. Keep passwords out of chat, arguments, environment variables, logs and files.

</details>

Run `node bin/abacat.js --help` from the source folder. On Windows, you can also use `.\bin\abacat.cmd`.
Other guides use `abacat` for accounts with the command installed. When running from source,
replace the initial `abacat` with `node bin/abacat.js`.

To export the last seven days of usage without starting the dashboard, run these commands.

```sh
node bin/abacat.js ledger sync
node bin/abacat.js --since 7d --json
```

Run `node bin/abacat.js ui` for a foreground dashboard. Run `node bin/abacat.js ui init` first only if no dashboard password is set.

<details>
<summary>Install the abacat command (macOS and Linux)</summary>

From the source directory, run `./scripts/init.sh --dry-run` to preview, then `./scripts/init.sh` to install
as your regular user. The default command directory is `~/.local/bin`. Set `AIUSAGE_BIN_DIR` to change it.
The installer verifies the command and lists the installed components and detected agents.
If the shell cannot find the command or selects an older version, run the `export PATH` command in the summary.

If the macOS schedule is marked `Not loaded`, sign in to the collecting user's desktop and run the suggested
`abacat ledger install-schedule` command, including the full path if printed. If the job is loaded but
uploads lag, check the last push with `abacat peers`, then run `abacat ledger status` to see if
[the ledger needs a rebuild](ledger.md#inspect-and-recalculate).

</details>

<details>
<summary>Install a shared command (macOS and Linux)</summary>

With Git, tar and rsync available, run `./scripts/init.sh --global --dry-run` from a committed checkout
as your regular user. Then run `./scripts/init.sh --global`. The default prefix is `/usr/local` and
the shared code goes in `/usr/local/lib/aiusage`. To customize the prefix, set `AIUSAGE_INSTALL_PREFIX`
to a writable directory. The installer checks directory ownership and the `.aiusage-install` marker, and
reuses valid launchers. The preview identifies changes that require write access to `/usr/local`.
Each user has a separate ledger and pricing cache.

</details>

<details>
<summary>Switch Node.js on macOS</summary>

The shell launcher and managed jobs prefer the user's `~/.local/share/mise/installs/node/24/bin/node`.
If absent, the shell uses `PATH` and scheduled collection uses the runtime recorded at installation.
After switching runtimes, run `abacat ledger install-schedule` from the same installation.
For a managed dashboard that starts at login, run `./manage.sh restart` in the installed directory
to regenerate the user jobs.

</details>

<details>
<summary>Run from an npm archive</summary>

Run `npm pack --ignore-scripts` in the source folder. Copy the resulting `.tgz` to a computer with Node.js.
Extract it, enter `package`, and run `node bin/abacat.js start`. To check the packaged command help directly,
use the archive name in `npm exec --package="./<tarball>" -- abacat --help`.

</details>

## Lightweight Mac client

New computers use an HTTPS pairing code; see [Add a device](dashboard.md#add-a-device). Extract the archive on the collector and run `node bin/abacat.js connect`; no SSH sync, `peers.json` or `abacat peers setup` is needed. The SSH steps below are only for existing SSH pairings and legacy maintenance, not new installations.

### Install or update over SSH (legacy)

Use this option for scheduled uploads to an existing dashboard. In this example, the dashboard host installs the
client on a second Mac. Install Node.js 24 on both Macs, allow remote login over SSH for the relevant accounts,
and verify each host key. Installation requires non-interactive SSH from the host to the collector.
Scheduled uploads require non-interactive SSH in the other direction.

1. **Install the client.** Sign in to the collector's macOS desktop as the user who runs the coding tools.
   In the Git checkout on the dashboard host, replace `USER@HOST` with the collector's SSH address.
   To preview the installation, run `./manage.sh deploy-client USER@HOST --dry-run` first.

   ```sh
   ./manage.sh deploy-client USER@HOST
   ./manage.sh status USER@HOST
   ```

2. **Check the schedule.** Confirm the revision and command path `~/.local/bin/abacat`. A status of
   `loaded (idle)` means the job is ready. If it is not loaded, sign in to the collector's desktop
   and run `~/.local/bin/abacat ledger install-schedule`.
3. **Authorize the device.** In the source folder on the dashboard host, run `node bin/abacat.js peers` and check
   **Receive from**. Use a unique ID for each collector. The example authorizes `laptop` as the first device.
   If `work` is already authorized, use `--receive-from work,laptop` to retain its access.

   ```sh
   node bin/abacat.js peers setup --receive-from laptop
   ```

4. **Pair and upload.** On the collector, use that same ID and replace `VIEWER@DASHBOARD` with the
   dashboard account's SSH address.

   ```sh
   ~/.local/bin/abacat peers setup --id laptop --push-to VIEWER@DASHBOARD
   ~/.local/bin/abacat ledger sync
   ~/.local/bin/abacat peers push
   ```

When the terminal shows `saved` or `already has`, confirm **Last received** under **Manage → Devices**.
The scheduled job collects and uploads usage about every 15 minutes. To update an existing paired client, repeat only steps 1 and 2.

<details>
<summary>Install location, updates and troubleshooting</summary>

`deploy-client` enforces SSH host-key verification and installs runtime files from the current commit in
`~/.local/share/abacat-client`. Rerun it to update while keeping the ledger, pairing and scheduled job.
The installer can adopt a manually extracted client if its files match the release archive.
After a busy collector or an interrupted connection, retry when the collector is idle.
For options, run `./manage.sh deploy-client --help`.

Abacat discovers standard installation paths automatically. If it cannot find the command in a custom
installation or extracted ZIP, add `--remote-cli` to the pairing command with the absolute path to
`scripts/usage.sh` on the receiver. See [peer options](ledger.md#peer-snapshots).

Remote `status` reads the installation and job status. Run `abacat peers` for paired devices and recent
deliveries. If `ledger status` reports pending calculation rules, preview and apply a
[rebuild](ledger.md#inspect-and-recalculate), then sync and confirm delivery.

</details>

### Manual package

Package the current commit from a Git checkout.

```bash
git archive HEAD -- $(cat dashboard/deploy/client-files.txt) | gzip -9 > abacat-client.tar.gz
```

For one-time codes, extract to a permanent location and run `node bin/abacat.js connect`. Follow [Add a device](dashboard.md#add-a-device). The remaining steps are for SSH.

Copy the archive to the collector and extract it to a permanent directory as the collecting user.
With Node.js 24, run `node bin/abacat.js ledger sync` from that directory. To report to another device,
follow the [pairing and verification steps](ledger.md#peer-snapshots). Use `node bin/abacat.js` as the
collector's command entry point. From the collecting user's macOS desktop, run
`node bin/abacat.js ledger install-schedule` to enable scheduled collection and uploads.

To update, replace the application files in place and keep the ledger and peer configuration.
The scheduled job records absolute paths to Node.js and the ledger script.

## Updates and removal

**Update the local dashboard.** As the original user, disable login startup if enabled and stop the service.
For a ZIP installation, download the latest ZIP from the [quick start](../README.md#quick-start) and extract it to a new folder.
For a Git installation, run `git pull --ff-only` in the original checkout.
Run `node bin/abacat.js start` in the updated folder, sign in, and confirm your usage history. Re-enable login startup if needed.

**Remove a local installation.** [Disable login startup and stop the service](#daily-use). If you installed only the ZIP,
you can delete the extracted application folder. Usage history and dashboard settings remain in their default location.

**Installed CLI.** Update the checkout, run [validation](#validation), and use the command for your installation.

| Installation | Update command |
| --- | --- |
| Current user's `abacat` command | `./scripts/init.sh` |
| Shared command or first migration of a shared launcher | `./scripts/init.sh --global` |
| Code in a verified shared installation | `./scripts/init.sh --global --code-only` |

Keep `~/.ai/aiusage` and the `AIUSAGE_*` settings. [Back up the ledger](ledger.md#backup-and-recovery)
before applying schema or pricing changes.

<details>
<summary>Rename the checkout or update legacy commands</summary>

Rename the checkout before reinstalling. Once the old sibling directory is gone, the macOS user installer
repairs a matching collector still pointing to it. To reactivate a previously unloaded job, run the
suggested command from the collecting user's desktop. Update custom jobs and deployment paths,
and use `abacat` in scripts. The new commands recognize [standard SSH launcher paths](ledger.md#peer-snapshots).

</details>

<details>
<summary>Remove the CLI and clean up data</summary>

Add `--dry-run` to preview the uninstall.

- `./scripts/init.sh --uninstall` removes matching user launchers. Add `--global` for the shared launcher.
- Add `--purge` to also remove the user LaunchAgents, staged dashboard and pricing cache.
  With `--global`, this also removes the shared release directory.
- Adding `--purge-data` deletes `~/.ai/aiusage` (ledger, settings and dashboard state) and the external
  ledger specified by `AIUSAGE_LEDGER_DB`. Back up the data first. For an external `AIUSAGE_UI_DATA_DIR`,
  the installer removes only a verified private standalone `auth.sqlite3` and its empty directory.
  A failed safety check stops the uninstall.

For a system LaunchDaemon, follow the [boot setup rollback](dashboard-deploy.md#configuration-and-start-at-boot)
to return to login jobs before cleanup.

</details>

## Validation

Run `npm run verify` from the checkout root to check the documentation, run the tests and try an offline installation.
See the [contributing guide](../.github/CONTRIBUTING.md#send-a-change) for dashboard tests and prerequisites.
