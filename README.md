# Abacat

[![Release](https://img.shields.io/github/v/release/koven2049/abacat?label=release)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.15-339933.svg)](https://nodejs.org/)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Ubuntu-lightgrey.svg)](#quick-start)

English · [简体中文](README.zh.md)　|　[Quick start](#quick-start) · [When to choose Abacat](#when-to-choose-abacat) · [Multiple devices](#multiple-devices) · [Development and deployment](#development-and-deployment) · [More guides](#more-guides)

Abacat is a local-first usage ledger for AI coding tools. It tracks tokens from agents such as Codex and Claude Code, estimates costs at API rates, and works across your computers and phone: [compare cache reads and hit rates by model and agent](docs/dashboard.md#cache-analysis), then [inspect tokens, timing, and context for a session](docs/dashboard.md#session-analysis).

<div align="center">
  <video src="https://github.com/user-attachments/assets/6facf2f9-6009-41ef-ba41-c2d78849a6ba" width="520" controls muted autoplay loop playsinline></video>
</div>

![A desktop and a laptop are connected to the same Abacat dashboard host as usage collectors. The phone is connected to that dashboard as a viewer.](docs/images/device-overview.svg)

In this example, several computers and a phone share one dashboard. For a single computer, the dashboard and collector can run on the same machine.

**Each device keeps its own ledger, prompts, and code locally. Abacat collects no telemetry.**

[Live demo (anonymous sign-in)](https://abacat.koven2049.app) · [Preview the web dashboard](docs/images/web-demo.webp) · [Preview the mobile dashboard](docs/images/mobile-demo.webp)

## Quick start

**Start with the ZIP** to run the dashboard, connect another computer or view usage on your phone. Choose [source installation](#source-installation) to customize Abacat, manage versions with Git or run a dedicated Mac dashboard.

### Install with an AI assistant

On the target computer, send this request to an assistant with local file and terminal access, such as Codex or Claude Code.

```text
Install and start Abacat on this computer. Check for an existing installation and reuse it if possible.
For a new installation, extract the ZIP below and follow docs/agent-install.md inside it.
https://github.com/koven2049/abacat/archive/refs/heads/main.zip
Let me set the password locally. Report the dashboard URL and collection status when done.
```

Set the password on your computer when prompted. Keep it out of chat. [See examples and other setup options](docs/agent-install.md).

### Install the ZIP yourself

![Download and extract the ZIP, set up Node.js, start Abacat, then sign in to the dashboard.](docs/images/quick-start.svg)

Abacat runs on macOS, Windows, and Ubuntu without Git. Sign in to your computer with the account you use for your AI coding tools.

1. **[Download Abacat (ZIP)](https://github.com/koven2049/abacat/archive/refs/heads/main.zip)** and extract the entire archive to a permanent location. Open the extracted folder that contains both `bin` and `dashboard`.
2. **[Install Node.js 24](https://nodejs.org/en/download)** if you don't already have Node.js 22.15 or later.
3. **Start Abacat.** Open a terminal in the extracted folder, paste the following command, and press Enter.

   ```sh
   node bin/abacat.js start
   ```

4. **Sign in to the dashboard.** On first launch, enter a new password twice, pressing Enter each time. Open the displayed URL in a browser and sign in with that password.

Open **Usage** to see records from this computer. If there are no records yet, complete a conversation in a tool such as Codex or Claude Code on this computer and select **Collect now**.

Abacat collects usage at startup and every 15 minutes afterward. It keeps running when you close the terminal. After restarting your computer, run the same command in the original folder.

## When to choose Abacat

- **Local-first and private.** Ledgers, prompts, and code stay on your machines — no accounts, no cloud, no telemetry.
- **Multi-device by design.** Several computers report to one dashboard; phones view usage and can show Home Screen or Lock Screen widgets.
- **Agent-aware analytics.** Cache reads and hit rates by model and agent, per-session token, timing, and context breakdowns, priced at API rates.
- **Small footprint.** One Node.js process per device — no Docker, no database server, no browser extension.

Look elsewhere if you need hosted team dashboards, organization-wide budgets, or SSO: Abacat deliberately stays on your side of the network.

## Multiple devices

![Sign in to the dashboard. Pair another computer and confirm its upload, or scan a QR code to view usage or add a widget on your phone.](docs/images/multiple-devices.svg)

Suppose your office Mac already runs Abacat. Connect your laptop to see usage from both computers on one dashboard. You can [view usage on your phone](#view-usage-on-your-phone) without pairing another computer.

**First time using another device?** Open the dashboard’s HTTPS URL on the laptop or phone. If you can only open `http://127.0.0.1:8400` on the Mac, [set up access from other devices](docs/dashboard-deploy.md#configure-https) first.

### Add another computer

In this example, complete every step **on your laptop**. Connection Assistant comes with the Abacat ZIP. You don’t need a separate download or a second dashboard.

1. [Download Abacat (ZIP)](https://github.com/koven2049/abacat/archive/refs/heads/main.zip), extract it and [install Node.js 24](https://nodejs.org/en/download) if needed. Open a terminal in the folder containing `bin` and `dashboard`. Run this command to open Connection Assistant in your browser.

   ```sh
   node bin/abacat.js connect
   ```

2. Open another tab and sign in at the Mac’s HTTPS dashboard URL. Select **Usage → Add device**, review the sync settings, then select **Generate code** and **Copy connection details**.
3. Return to Connection Assistant and paste into **Dashboard URL**. Check the address and code that appear. Sync includes all history by default. Choose **From today** if preferred, then select **Connect**.

The assistant detects your computer name and supported agents. In **Manage → Devices**, check **Last received** for the laptop. [See the illustrated setup, sync options and first upload](docs/dashboard.md#add-a-device).

Computers reporting via [SSH](docs/maintenance.md#install-or-update-over-ssh) can keep their existing setup.

### View usage on your phone

On your computer, sign in to the dashboard over HTTPS and select **Scan on phone**. Choose the QR code for the feature you want.

- **View usage · Mobile dashboard** — Scan the code with your phone and sign in to view usage. You can [add the dashboard to your Home Screen](docs/dashboard.md#mobile-dashboard) or select **More → Open full dashboard** to use the full site.
- **Install widget · Scriptable** — Install Scriptable on your iPhone, then scan and import the script. Select **Get pairing code** on the computer. Run `Abacat` on your phone and enter the eight-digit code. Once the usage preview appears, [add a Home Screen or Lock Screen widget](docs/iphone-widget.md#scan-to-install).

## Development and deployment

![Set up Git and Node.js, clone the repository, then either run locally or host on a Mac. Sign in to the dashboard.](docs/images/development-flow.svg)

### Source installation

For development or dedicated hosting, install Git and Node.js 24 (minimum 22.15), then clone the repository. For everyday use, [start with the ZIP](#quick-start).

```sh
git clone https://github.com/koven2049/abacat.git abacat
cd abacat
```

### Choose how to run the dashboard

**Run locally.** In the project folder, run the following command to start the dashboard and collect usage on this computer.

```sh
node bin/abacat.js start
```

**Host on a Mac.** This option installs only the dashboard, which starts automatically at login. If switching from a local dashboard, disable startup at login if enabled and run `node bin/abacat.js stop` first.

Sign in to the Mac desktop and check that tar and rsync are available. Preview with `./manage.sh stage --dry-run` in the project folder, then run `./manage.sh init`. See the [hosting guide](docs/dashboard-deploy.md#first-installation).

### Sign in to the dashboard

On first launch, set and confirm a password when prompted. Open the displayed URL in your browser and sign in with that password.

## More guides

- **Local use** — [Installation and maintenance](docs/maintenance.md) · [Startup at login](docs/maintenance.md#daily-use) · [Troubleshooting](docs/maintenance.md#troubleshooting) · [Updates and removal](docs/maintenance.md#updates-and-removal)
- **Connect devices** — [Pair with a code](docs/dashboard.md#add-a-device) · [Lightweight Mac client](docs/maintenance.md#install-or-update-over-ssh) · [SSH sync](docs/ledger.md#peer-snapshots)
- **Remote access** — [Mac dashboard hosting](docs/dashboard-deploy.md) · [Configure HTTPS](docs/dashboard-deploy.md#configure-https) · [Mobile dashboard](docs/dashboard.md#mobile-dashboard) · [iPhone widgets](docs/iphone-widget.md)
- **Usage** — [Supported tools](docs/sources.md) · [Usage ledger](docs/ledger.md) · [Pricing](docs/pricing.md)
- **Developers** — [CLI](docs/maintenance.md#cli-entry) · [Read-only API](docs/api.md#external-read-only-https-api) · [Development and testing](.github/CONTRIBUTING.md)

[MIT License](LICENSE)
