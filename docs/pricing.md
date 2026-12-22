# Pricing and overrides

[简体中文](pricing.zh.md) · [Home](../README.md)

The dashboard displays USD as an API-equivalent estimate. Reported charge
fields are retained where the provider supplies them. A missing model price
shows as unavailable or partial. Credits and request-only tiers are counted
separately.

## First-time pricing

New installations can display 181 offline entries, including provider-specific
rates, model versions and estimates. Upgrades keep the existing cache. To add
new entries, choose **Prices → Refresh all**. Abacat downloads the public
catalog and matches providers and models locally. The catalog request needs
no model API key and sends no conversation or model list.

1. Select **Needs pricing** to find missing rates, incomplete
   rates or estimates to review.
2. Select **Set price** to enter input and output rates in USD per million
   tokens. Enter 0 for a free rate and select **Save**. Manual rates take precedence and survive
   refresh. Or select **Link**, check the target's rates and choose **Link selected model**.
   A link follows the target's rates and preserves the original model ID and
   usage. Relink it or save manual rates to remove the link.
3. To reprice eligible past entries, select **Recalculate** and wait for
   **Ledger recalculated**. Client-reported charges and past revisions are
   preserved. See [Inspect and recalculate](ledger.md#inspect-and-recalculate)
   for previews and scope filters.

The bundled estimates link `auto` to `qwen3.6-plus` and `codex-auto-review`
to `gpt-5.3-codex-spark`. Choose **Link** to change the target if your routing
differs. Review rows marked **Check estimate** before relying on their costs.

<details>
<summary>Price cache location and recovery</summary>

The user cache defaults to `~/.cache/aiusage/pricing-cache.json`. Set
`XDG_CACHE_HOME` to change the cache directory or `AIUSAGE_PRICING_CACHE` to
choose a specific file. Without a cache, Abacat reads the bundled seed. A
malformed cache is reported as an error, so a broken file cannot silently turn
missing rates into zero. Repair or restore a cache with invalid rates, dated
periods, or multipliers before refreshing it.

</details>

### Refresh behavior

**Refresh all**, row **Refresh** and `node lib/update-price.js [MODEL]` query
LiteLLM. Refreshing a linked model checks its target. Omit the model argument
to scan local usage and ledger entries that support catalog pricing, including
live and archived Codex sessions. If the cache changes, the command syncs the
account's ledger if present.

Refresh matches valid rates by provider and model name. GPT models can also
match the same name with an `openai/` prefix. If the catalog is unavailable or
has no match, usable local rates stay in place and bundled rates can fill gaps.
The command exits nonzero if it cannot fetch the catalog. Downloads are limited
to 16 MiB and redirects are rejected.

When a provider omits cache rates or tiers, known values are kept. A new
undated quote that conflicts with an active dated rate applies from the UTC date
it was fetched. Earlier rates still apply to earlier entries. Effective dates
must be in ascending UTC order and fast-mode multipliers must be finite and
positive. Scheduled collection fills gaps and waits 24 hours before retrying
models with no quote in a fetched catalog.

## Cache hit rate

Hit rate divides cache reads by all input tokens, including uncached input, cache reads, and cache writes.
For a group, sum the token counts before dividing. A dash indicates no input.
Ledger costs already include cache rates. Cache analysis flags missing counts from older devices.

## Rate sources

Public seed entries use these sources. Provider-key aliases and estimates are
described in the entry's `source` when applicable.

| Seed or refresh source | Provenance |
| --- | --- |
| Expanded offline rates | [LiteLLM catalog at `d72be33`](https://github.com/BerriAI/litellm/blob/d72be3331a65d61fbbc286a91ffda9a44a1deb56/model_prices_and_context_window.json), 2026-12-22. Provider prefixes distinguish rates for the same model on different services. |
| GPT family rates and effective schedules | [OpenAI model reference](https://developers.openai.com/api/docs/models) and the source URL on individual entries. |
| Claude Fable 5 | [LiteLLM catalog at `3b40ac9`](https://github.com/BerriAI/litellm/blob/3b40ac987fb4fe08061b67dda91b286dc41bee28/model_prices_and_context_window.json), base rates checked 2026-12-10. |
| GLM and DeepSeek seed | [Z.ai model reference](https://docs.bigmodel.cn/cn/guide/models/text/glm-5.3) and [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing), original checks in September and October 2026 respectively. |
| Live refresh | [LiteLLM public model catalog](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json), checked when a refresh runs. |

Provider invoices govern billing. A local override is appropriate for an
account-specific quote, which should stay out of the public seed.
