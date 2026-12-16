# iPhone and iPad widgets

[简体中文](iphone-widget.zh.md) · [Dashboard](dashboard.md)

## Scan to install

Install [Scriptable](https://apps.apple.com/app/id1405459188) on a device that can
reach your [HTTPS dashboard](dashboard-deploy.md) and trusts its certificate.

1. Sign in on your computer and click **Scan on phone**. Scan **Install widget ·
   Scriptable** within five minutes. Open `Abacat.scriptable` in Scriptable and
   confirm the import.
2. On the computer, click **Get pairing code**. Run `Abacat` in Scriptable, enter
   the eight digits and tap **Pair**. The usage preview confirms the connection.
   Keep the one-time code private and enter it within five minutes. Pairing a
   new device replaces the existing pairing.
3. Add a Scriptable widget and select `Abacat`.
   - **Lock Screen** — Touch and hold the background, then tap **Customize →
     Lock Screen → Add Widgets**. Add the Scriptable rectangle below the clock,
     tap it, select `Abacat`, and tap **Done**.
   - **Home Screen** — Touch and hold the background, then tap **Edit → Add Widget**.
     Choose Scriptable and a size. Touch and hold the new widget, choose **Edit Widget**
     and set **Script** to `Abacat`.

**From the mobile dashboard.** Sign in and open **More → Lock Screen widget**.
Use **Share to Scriptable** or **Download script** to import the file. If import fails,
use **Copy script**, tap **+** in Scriptable, paste and name it `Abacat`. Choose
**Get pairing code → Copy code → Run Abacat**, paste the code and tap **Pair**.
The dashboard shows **Paired** when you return. To switch devices from this menu,
tap **Unpair** before generating a new code.

## Update a paired phone

Copy the new script from **More → Lock Screen widget → Copy script** or from the
file downloaded via the widget QR code. Replace the contents of the existing
script and keep its name and dashboard address to preserve the pairing and
widgets. If iCloud has already synced the script, open it directly. Run `Abacat`
and select a size to check the preview.

## What each size shows

All sizes show token usage across all visible devices in the dashboard's time
zone. When rankings are on, the widget shows today's top agent and the model
with the most tokens within that agent. Anyone who can see the Lock Screen can
see the displayed names and counts.

| Size | Contents |
| --- | --- |
| Lock Screen rectangle and small Home Screen | Today's total, latest sync, and the leading agent and model with counts if enabled |
| Medium | Adds the agent's share of today's total and the model's share of that agent |
| Large | Adds hourly tokens, today's peak, and the last seven days with their total |
| Extra large, landscape | Side-by-side charts, daily labels, latest hour, active hours, yesterday's total, and peak day |
| Extra large, portrait | The same details with vertically stacked charts |

[Scriptable sizes](https://scriptable.app/docs/reference/listwidget/) vary by
device and OS. Landscape extra large is available on iPad. The portrait preview
requires iOS 27 or later and a supported display setting. Inline shows the total
and time or status. Circular shows the total. System tinting can change the main
widget gradient. The Lock Screen uses the wallpaper and system text color.

## Refresh and troubleshoot

The script requests a refresh after 15 minutes. iOS schedules it. To check
already collected usage now, tap the widget or preview it in Scriptable.

| What you see | What to check |
| --- | --- |
| **Pairing failed. Retry.** | Use the newest code. If rate-limited, wait before retrying. Generate a new code after five minutes or a server restart. |
| **Couldn’t load widget setup** | Tap **Reopen dashboard** and try again. |
| **Waiting** or **Last updated** | **Waiting** means no visible device has synced today. **Last updated** shows the latest sync among visible devices. Check each device in **Manage → Devices**. |
| **Enable rankings on dashboard** | Open **More → Lock Screen widget** and tap **Show rankings**. |
| `—` or a gap | Data may be missing, the name may be private or unrecognized, or model attribution may be incomplete. A short tick means the device reported zero. |
| **Stale** or **Refresh failed** | Check connectivity. Offline, the script can show only the last summary from the current dashboard day. |
| **Pair again in Scriptable** | A `401` or `403` clears the saved credential and summary. Check the [HTTPS proxy rules](dashboard-deploy.md#iphone-lock-screen-widget), then pair again. |

## Privacy and unpairing

To revoke access, tap **More → Lock Screen widget → Unpair** on the mobile
dashboard. Each dashboard accepts one pairing at a time. Changing the
administrator password or signing out all sessions also revokes widget access.
Signing out of the current session or removing the widget keeps the pairing.
To hide figures still on screen, remove the widget.

Pairing codes from the dashboard enable rankings. To stop sharing the names
and counts, tap **Hide rankings** under **More → Lock Screen widget**. The server
stops sending them immediately, and the widget clears them on its next successful
refresh.

The script contains the dashboard address. Scriptable generates a widget
credential and stores it and the latest summary in Keychain. The server saves
only the credential digest. The credential covers only visible devices and
grants access to today's summary and hourly totals, seven daily totals through
today, and the two authorized leaders.

To reconnect, get a new code and run the script. Choose **Pair again** if
prompted. If the dashboard address changed, import the script from the new
address first.
