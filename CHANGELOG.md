# Changelog

## [0.6.16] - 2026-12-27

### Added

- `/kimi-settings` account info now displays the plan version (`v1` / `v2`) from `/me` `goods_version` alongside the plan tier name (e.g. `Allegro (Lv 27, v1)`, `Pro (Lv 20, v2)`, or `plan v2` when no tier name is present).

### Changed

- `/kimi-settings` now renders a dedicated inline custom TUI panel (`ctx.ui.custom`) with themed header & scope switcher (`Tab`), responsive color-coded usage bars, grouped aligned settings with effective source badges and override warnings, inline tool/protocol/region/thinking cycling (`Space`/`←→`/`p`), inline upload threshold editing (`Enter`), mouse support, and instant open with async usage/account refresh (`r`), falling back cleanly to `ctx.ui.select` when `ctx.ui.custom` is unavailable.

### Fixed

- `/kimi-settings` usage display now matches upstream `kimi-code`: plan quota percentages use `Math.round` instead of `Math.ceil`, the monthly `kimi X% · code Y%` breakdown is always shown when `limit_month_total` is present (defaulting missing `limit_month_code` to `0` and computing the remainder from unrounded ratios), past or current `reset_time` values render `Reset`, and zero-amount (`balance.amount <= 0`) booster wallets are omitted while depleted wallets (`amount > 0`, `amountLeft: 0`) still render `Balance: $0.00`.

## [0.6.15] - 2026-12-27

### Added

- Oh My Pi (omp) 19+ support. `/kimi-settings` now uses the portable selector and input dialogs shared by Pi and omp, and tool renderers use host-neutral ANSI text utilities instead of the removed legacy TUI component API.

### Fixed

- A Kimi 401 of the form `k3-256k supports only 256K context` is treated as context overflow, not an auth failure — including the flattened `401 {json}` / `401: {json}` shapes pi-ai actually emits. Extra text (`Upgrade your plan…`) still stays a login failure (upstream kimi-code #7269).
- A spent Kimi plan is hard quota exhaustion on HTTP 403 usage-limit phrasing **or** `exceeded_current_quota_error` (429 or 403). A 401 that only mentions usage limits stays a login failure (upstream kimi-code #6838).
- Boolean JSON Schema property schemas (`true` / `false`, as emitted by schemars) are rewritten to `{}` or dropped before the request — including inside `$defs` / `definitions`, pruning dropped names from `required`, and covering mid-conversation tool additions — so Kimi no longer 400s the whole session (upstream kimi-code #6858).
- OpenAI-completions `compat` flags now match pi-ai's K3-style vs non-effort split (including `supportsDeveloperRole: false`): `kimi-for-coding` and K3 effort models get K3-style compat flags (including mid-conversation tool additions and `requiresReasoningContentOnAssistantMessages`); non-effort models (`kimi-for-coding-highspeed`, `k3.2-flash`) do not (they 400 on tool-bearing mid-convo system messages). Discovery metadata without `supportEfforts` wins over the K3 id heuristic, and omitting `options.reasoning` no longer sends an unrequested `thinking: { type: "disabled" }`.
- Discovered `wireModelId` is rewritten for every selected model, not only `kimi-for-coding`.

## [0.6.14] - 2026-11-15

### Changed

- Upgraded `@earendil-works/pi-ai` / `pi-coding-agent` / `pi-tui` to `^1.5.0`. This resolves all npm audit findings (undici, minimatch, brace-expansion advisories) and picks up pi's streaming and rendering performance fixes.
- Tool parameter schemas (`moonshot_search`, `moonshot_fetch`, `kimi_datasource`) now use `@earendil-works/pi-schema` builders instead of TypeBox, following pi 1.5.0's migration. The generated JSON Schema is unchanged.

### Security

- Device-code login now rejects verification URLs that are not `http:`/`https:`, mirroring pi 1.5.0's fix for built-in OAuth providers. A malicious or buggy authorization server can no longer hand pi a `file:` or custom-scheme URL to open.

### Added

- The `/kimi-coding` settings dialog now reports pi as blocked on user input (OSC 7501 program status) while it is open, so supporting terminals show the correct waiting state.
- This changelog: pi 1.5.0 shows extension update notes on the next launch after an update.
- The `/kimi-settings` dialog now exposes **Keep thinking** (`model.thinkingKeep`: `default` / `all` / `last` / `none`), controlling the `thinking.keep` value sent to the Kimi API — i.e. how much reasoning history the server retains across turns. The wire and config plumbing already existed; this makes it adjustable without editing JSON.
- `kimi_datasource` now syncs its data-source catalog from the official plugin marketplace (`/coding/v1/plugins/marketplace`) with a lazy 24h disk cache (`~/.kimi-code/kimi-datasource-catalog.json`). The bundled snapshot moves from 12 to 35 sources (adds `china_*`, `who`/`fao`/`oecd`/`fred`, `chembl`/`pubchem`/`pdb`/`uniprot` and other science sources, `dongcai`/`cls`/`finance_research`), `data_source_name` is no longer a closed enum so server-side additions are never rejected by a stale client schema, and unknown names trigger one forced catalog refresh before being rejected with the current source list.
- Model discovery now prefers the unified `/models` schema (`limit.context`, `reasoning.type`/`reasoning.effort.valid`/`default`, `modalities.input`) that the official kimi-code client switched to in #4209, keeping the legacy flat fields (`context_length`, `supports_reasoning`, `think_efforts`, ...) as fallback while the server still sends both.
- Kimi's hard quota exhaustion (HTTP 429 with `exceeded_current_quota_error`) is now rewritten into actionable guidance — it is not a transient rate limit and retries will keep failing — pointing at `/kimi-settings` for usage, mirroring upstream kimi-code #4477/#4703. Plain transient 429s are untouched.
