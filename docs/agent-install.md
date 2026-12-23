# Install Abacat with an AI assistant

[简体中文](agent-install.zh.md) · [Home](../README.md)

## Choose an installation method

Start with the [request on the home page](../README.md#install-with-an-ai-assistant). **Use the ZIP first**, including when you want to sync multiple computers or view usage on your phone.

For other tasks, send the assistant a link to this guide along with the matching request below.

| Goal | Example request |
| --- | --- |
| Connect to a dashboard | My office Mac already hosts the dashboard. Open Connection Assistant on this laptop and help me verify the first sync. |
| View usage on a phone | Set up phone access to the dashboard on this computer. Prefer my existing private network and keep background collection running. |
| Customize Abacat | I want to change the cost calculations. Follow the source installation instructions in the README to clone the repository and keep my current installation. |
| Host a dedicated dashboard | Host the dashboard on this Mac. Preview the installation before enabling startup at login. |

Enter passwords, one-time codes and system approvals in your own terminal or browser. Keep them out of chat.

## Instructions for the AI assistant

### Check the existing environment

1. Identify the goal. For a general installation request, run the local dashboard from the ZIP. Installing Abacat does not require publishing to GitHub.
2. Use the account that runs the coding tools. Look for an existing installation and startup settings. For development or dedicated hosting, [follow the source instructions](#when-source-installation-is-needed). Preserve ledgers, passwords, device authorizations and local changes. Identify a running dashboard before starting another instance.
3. Supported platforms are macOS, Windows and Ubuntu. Check `node --version`. Prefer [Node.js 24](https://nodejs.org/en/download), minimum 22.15. Keep the [entire ZIP from the README](../README.md#install-the-zip-yourself) extracted in a permanent user-owned folder. Reuse the extracted files if present.
4. Run `node bin/abacat.js --runtime-check` in the folder containing `bin` and `dashboard`. Running the ZIP requires no Git, administrator privileges or `npm install`. For an existing dashboard on another computer, skip to [connecting devices](#connecting-devices).

### Start and verify the local dashboard

Run `node bin/abacat.js status --json` first. If the dashboard is running and healthy, reuse its URL. For older installations without `--json`, check `node bin/abacat.js status`. For a new or stopped dashboard, run the following command.

```sh
node bin/abacat.js start
```

Let the user set and confirm the initial password in an interactive terminal on their computer. If your session cannot accept private input, open a terminal in the folder for the user or give them one command with the actual folder and startup command. Resume verification afterward. Never set a default password or put credentials in chat, arguments, environment variables or temporary files.

Run `node bin/abacat.js status --json` again. Check that `state` is `running` and `healthy` is `true`. Only `collection.status` of `succeeded` confirms collection. Recheck pending jobs shortly and report any failures separately. `url` is the dashboard URL. `localUrl` is the local address. Verify remote access separately on another device.

If another application occupies the port, leave it running and use `node bin/abacat.js start --port 0` to select a free port.

Report the installation folder, actual URL, collection status and how to start again. Use verified values in place of the example below.

> The dashboard is running at `http://127.0.0.1:8400` on this computer. The first collection succeeded. Usage updates every 15 minutes. After a reboot, run `node bin/abacat.js start` in the installation folder.

If usage is empty, check whether the current account has used a supported tool. Follow [troubleshooting](maintenance.md#troubleshooting) before considering a different installation. Preserve existing data.

### Connecting devices

New devices report through HTTPS pairing codes only. Do not run `abacat peers setup` or configure `peers.json` or SSH sync; those are for maintaining legacy pairings.

- **Another computer.** Run `node bin/abacat.js connect` on the new computer and leave the assistant open. Let the user follow the [illustrated pairing guide](dashboard.md#add-a-device) to sign in, choose the sync scope and paste connection details. Run `node bin/abacat.js connect status` and have the user verify **Last received** on the dashboard. No second dashboard is needed.
- **Phone access.** Check for an existing HTTPS URL. If needed, follow the [illustrated HTTPS guide](dashboard-deploy.md#configure-https) to confirm network scope and port before configuring the local dashboard URL. Preserve background collection and check startup at login. Never enable public access without authorization. Let the user verify sign-in on their phone.

### When source installation is needed

Follow [source installation](../README.md#source-installation) to clone into a separate directory. For development, follow the [contributing guide](../.github/CONTRIBUTING.md) to verify changes. Leave the running version in place unless asked to switch.

Only for [dedicated Mac hosting](dashboard-deploy.md#first-installation), preview the destination and revision with `./manage.sh stage --dry-run` in the Git checkout. Confirm an active desktop login, run `./manage.sh init` and verify health and startup mode with `./manage.sh status`. Configure collection separately on the host.
