# Third-party notices

The bundled price table includes selected rates from the
[LiteLLM catalog at `d72be33`](https://github.com/BerriAI/litellm/blob/d72be3331a65d61fbbc286a91ffda9a44a1deb56/model_prices_and_context_window.json).
The base rates for `claude-fable-5` match LiteLLM's
[model catalog at `3b40ac9`](https://github.com/BerriAI/litellm/blob/3b40ac987fb4fe08061b67dda91b286dc41bee28/model_prices_and_context_window.json).
The catalog outside LiteLLM's enterprise directory is MIT-licensed, copyright
© 2023 Berri AI. The MIT permission notice and warranty disclaimer in
[LICENSE](LICENSE) also apply to these rates. See the [upstream license](https://github.com/BerriAI/litellm/blob/d72be3331a65d61fbbc286a91ffda9a44a1deb56/LICENSE).
Abacat extracts rates into its own format and carries local, labeled estimates.

Earlier aiusage revisions bundled `ccusage` and `@ccusage/codex` under the MIT
license, copyright © ryoppippi. The Claude distribution included a local patch
for usage accounting. The current runtime reads those logs directly. See the
[upstream ccusage license](https://github.com/ryoppippi/ccusage/blob/main/LICENSE).

Playwright is a development tool under the
[Apache License 2.0](https://github.com/microsoft/playwright/blob/main/LICENSE).
It is not installed by the Abacat wrapper.

The dashboard includes the QR encoder from
[uqr 0.1.3](https://github.com/unjs/uqr/tree/v0.1.3), copyright © Project Nayuki
and © 2023 Anthony Fu. The encoder in [dashboard/vendor/uqr.cjs](dashboard/vendor/uqr.cjs)
retains the [MIT license](https://github.com/unjs/uqr/blob/v0.1.3/LICENSE).
It comes from `dist/index.cjs` in the npm release, with the rendering functions
and unused exports omitted.
