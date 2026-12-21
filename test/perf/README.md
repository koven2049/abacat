# Dashboard checks and benchmarks

Run from the repository root. Each check starts a temporary loopback dashboard
with synthetic data and an isolated home directory.

```sh
npm ci --ignore-scripts
npx playwright install chromium
npm run test:browser
npm run bench
```

The smoke test covers sign-in, usage charts and date filters, prices, device
refresh, API tokens, single and bulk source checks, saved status lights
after reload and responsive layouts. It checks the
90-day chart labels, pointer selection, numeric wrapping, rate headers and
pagination arrows across desktop and narrow viewports. It also checks
Chromium installability, linked date ranges, wake lock transitions, refresh
failures, offline startup, reconnect and sign-out. A Pixel 7 browser profile
checks the Android dashboard, touch controls, seven-day trend and PWA installability.
This exercises Chromium emulation. Native widget rendering requires a device.
A loopback proxy simulates
the HTTPS origin for QR expiry, widget import, pairing, revocation and
appearance changes during a delayed first load. Check Home Screen installation,
wake lock, Scriptable import and [Lock Screen rendering](../../docs/iphone-widget.md)
on a physical iPhone.

To capture desktop and mobile reference screenshots in English and Chinese,
run `node test/perf/demo.js --readme /tmp/abacat-screens`. The command saves
PNG files with synthetic data. `tools-mcp[.zh].png` expands Playwright and GitHub
in the MCP breakdown. `tools-skills[.zh].png` shows the Skills breakdown and
diagnostics generated from the same synthetic tool activity. For all tested
views and a 1200 × 630 link preview, run
`node test/perf/demo.js --output /tmp/abacat-demo --og /tmp/abacat-preview.png`.

## Compare two revisions

Use a frozen checkout that supports all six views. Keep the machine, browser
version and background load consistent.

```sh
npm run bench -- --baseline /path/to/frozen-checkout --output /tmp/abacat-bench.json
node test/perf/bench/parity.js /path/to/frozen-checkout
```

[The benchmark](bench/run.js) takes ten cold Chromium samples per view and
revision, alternating order for paired runs. Both versions use the same date,
21,960 local records and two peer snapshots for desktop views. Mobile uses
the hourly demo fixture with three devices at 390 × 844. Fast 4G adds 20 ms latency and
limits download/upload to 4/3 Mibit/s. Timing ends at the first frame showing
the login, usage, management or prices view's `data-ready` element. The login
check also types into the password field. Mobile readiness requires a visible
total, an enabled time-range control and a rendered data point.

JSON goes to stdout unless `--output` is set. It includes per-resource sizes
and p50, p75 and p95 for ready time, request count and transfer bytes, including
navigation. Sources requires a visible card and enabled **Refresh all** and
**Add agent** buttons. The `viaUsage` scenario includes the cold Usage load,
then clicks Sources as soon as the total is visible. Both paths finish at the
same controls. Any candidate p75 above [its limit](bench/ceilings.json) causes
exit code 1. Visual parity requires identical text and at most 0.001% changed
pixels at desktop widths of 1280 and 2560 px and mobile widths of 375 and
430 px. Both checks require the normal CSP.
