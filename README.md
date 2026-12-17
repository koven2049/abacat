# Abacat

[![Release](https://img.shields.io/github/v/release/koven2049/abacat?label=release)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.15-339933.svg)](https://nodejs.org/)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Ubuntu-lightgrey.svg)](#quick-start)

English · [简体中文](README.zh.md)　|　[Quick start](#quick-start) · [Multiple devices](#multiple-devices) · [Development and deployment](#development-and-deployment) · [More guides](#more-guides)

Abacat tracks token usage locally for AI coding tools such as Codex and Claude Code and estimates costs at API rates. Compare usage across computers, check [cache hit rates](docs/dashboard.md#cache-analysis), and explore [individual sessions](docs/dashboard.md#session-analysis) in one dashboard.

**Your prompts and code stay on your computer. Abacat requires no account and collects no telemetry.**

[Live demo (anonymous sign-in)](https://abacat.koven2049.app) · [Desktop preview](docs/images/web-demo.webp) · [Mobile preview](docs/images/mobile-demo.webp)

<div align="center">
  <video src="https://github.com/user-attachments/assets/6facf2f9-6009-41ef-ba41-c2d78849a6ba" width="520" controls muted autoplay loop playsinline></video>
</div>

![Run the dashboard on one computer, sync usage from others, and view it on a phone or widget.](docs/images/device-overview.svg)

## Quick start

**Start with the ZIP.** You don’t need Git. Sign in with the account you use for your AI coding tools and choose one method below.

### Install with an AI assistant

Send this request to an assistant that can run commands on your computer, such as Codex or Claude Code. Keep passwords and pairing codes out of chat.

```text
Install and start Abacat locally. Check for an existing installation and reuse it if possible.
For a new installation, extract this ZIP and follow docs/agent-install.md inside it.
https://github.com/koven2049/abacat/archive/refs/heads/main.zip
Let me set the password locally. Report the dashboard URL and collection status.
```

### Install the ZIP yourself

![Extract the ZIP → Set up Node.js → Start Abacat → Sign in](docs/images/quick-start.svg)

1. **[Download Abacat (ZIP)](https://github.com/koven2049/abacat/archive/refs/heads/main.zip)** and extract the entire archive to a permanent location.
2. **[Install Node.js 24](https://nodejs.org/en/download)** if you don’t already have version 22.15 or later.
3. **Start Abacat.** Open a terminal in the extracted folder containing `bin` and `dashboard` and run the following command.

   ```sh
   node bin/abacat.js start
   ```

4. **Sign in.** On first launch, set and confirm your password. Open the URL shown in the terminal, sign in, and select **Usage**.

Abacat collects usage at startup and every 15 minutes afterward. You can close the terminal. After a restart, run the same command again or [enable startup at login](docs/maintenance.md#daily-use).

## Multiple devices

![Pair another computer to sync usage or scan a QR code to view it on your phone.](docs/images/multiple-devices.svg)

If your Mac hosts the dashboard, your laptop and phone need its **HTTPS URL**. If you only have the local address `http://127.0.0.1:8400`, [set up HTTPS first](docs/dashboard-deploy.md#configure-https).

### Add another computer

On your laptop, follow the first two [manual installation steps](#install-the-zip-yourself). In the extracted folder, run this command to open the ZIP’s built-in Connection Assistant in your browser.

```sh
node bin/abacat.js connect
```

In another tab, sign in to the Mac dashboard. Under **Usage → Add device**, generate a code and copy the connection details. Paste them into **Dashboard URL** in the assistant and select **Connect**. A **Last received** time under **Manage → Devices** confirms the first sync. [Illustrated pairing guide](docs/dashboard.md#add-a-device)

### View usage on your phone

Select **Scan on phone** on the desktop dashboard. You can skip pairing another computer.

- **View usage** — Scan to sign in to the [mobile dashboard](docs/dashboard.md#mobile-dashboard). Select **More → Open full dashboard** for the full site.
- **Install widget** — Use Scriptable on your iPhone to [add a Home Screen or Lock Screen widget](docs/iphone-widget.md#scan-to-install).

## Development and deployment

![Prepare Git and Node.js → Clone → Run locally or host on a Mac → Sign in](docs/images/development-flow.svg)

### Source installation

To customize Abacat, update with Git, or host a dedicated Mac dashboard, install Git and Node.js 24, then clone the repository.

```sh
git clone https://github.com/koven2049/abacat.git abacat
cd abacat
```

For local use, run `node bin/abacat.js start`. For dedicated hosting, follow the [Mac hosting guide](docs/dashboard-deploy.md#first-installation) to preview the installation before running `./manage.sh init`.

## More guides

- **Setup** — [AI installation examples](docs/agent-install.md) · [Troubleshooting](docs/maintenance.md#troubleshooting) · [Updates and removal](docs/maintenance.md#updates-and-removal)
- **Usage** — [Supported tools](docs/sources.md) · [Usage ledger](docs/ledger.md) · [Pricing](docs/pricing.md)
- **Developers** — [CLI](docs/maintenance.md#cli-entry) · [SSH sync](docs/ledger.md#peer-snapshots) · [Read-only API](docs/api.md#external-read-only-https-api) · [Development and testing](.github/CONTRIBUTING.md)
