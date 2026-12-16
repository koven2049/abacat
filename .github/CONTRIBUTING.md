# Contributing

[简体中文](../docs/CONTRIBUTING.zh.md)

## Open an issue

Choose a template under **Issues → New issue**. Write in English or Chinese.

- For inconsistent totals, select **Usage discrepancy** and compare the same date range and devices.
- For installation, sync or widget questions, select **Setup and usage help**.
- For other requests, choose **Bug report**, **Feature request** or **New agent support**.

Report security issues [privately](SECURITY.md). Keep private logs, pairing codes and keys out of public issues.

## Send a change

1. Develop with Node.js 24. The minimum supported version is 22.15. Keep each change focused and exclude local configuration, ledgers and credentials.
2. Test with temporary ledgers, synthetic logs and loopback servers. For device or API bugs, reproduce the issue with a fixture and update the documentation in both languages.
3. Run the appropriate check locally before pushing.

| Scope | Command |
| --- | --- |
| General changes | `npm run verify` |
| Dashboard changes | `npm run verify:full` includes the standard checks and Chromium interactions. |

Before the first dashboard test, run `npm ci --ignore-scripts` followed by `npx playwright install chromium`. Review the packaged file list before a release.

[Architecture](../docs/architecture.md) · [Adding a provider](../docs/providers.md) · [API contract](../docs/api.md) · [Screenshots and benchmarks](../test/perf/README.md)
