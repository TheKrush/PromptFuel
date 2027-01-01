# Changelog

## Unreleased

**Changed:**

* The Fuel sidebar uses the same background and card colors as the dashboard.
* Refine dashboard tabs to follow the active VS Code theme more closely.
* Dashboard tabs wrap onto another row when the panel is narrow.
* Dashboard buttons use the VS Code font, one size, and the theme's button borders, so they stay visible in high-contrast themes.

**Fixed:**

* Fix the model distribution table running off the side of a narrow dashboard. It now uses two lines per model and shows every value.
* Fix the at-a-glance and quota issues tables at narrow widths, where values were cut off and column headings overlapped.

## 1.1.1

**Changed:**

* Snapshot sharing uses VS Code user settings. Move any workspace-level snapshot enablement, machine label, and export folder settings to your user settings on each machine to keep sharing enabled.

**Fixed:**

* Snapshot cleanup removes only expired PromptFuel staging files. It preserves backups, unrelated temporary files, and legacy temporary files. Snapshot exports also reject unsafe paths and symlinked export folders.
* Shared allowance snapshots validate machine identity, measurement times, and quota values before merging compact readings. Malformed or mismatched readings can no longer overwrite valid data or appear fresh.

## 1.1.0

**New:**

* **Summary status bar density:** a healthy source shows its short label and one colored dot. A source that is low, old or incomplete keeps its worst window, countdown and `~` mark.
* **Fuel sidebar:** a graphical view with a collapsible group for every local and imported source, progress bars, reset times, Claude extra usage and Codex credits. It replaces the text list and keeps the same view id.
* **Usage Overview:** `PromptFuel: Show Usage Overview` lists every source in a quick pick. `promptFuel.statusBarClickAction` can open it from the status bar.
* **Antigravity allowances (opt-in, Windows):** the Gemini and Claude/GPT pools of the installed Antigravity CLI, as separate sources in the status bar, tooltip, sidebar, Usage Overview and dashboard.
* **Antigravity on other machines:** the pools are part of the shared machine snapshot in a field of their own, so another machine can show them. 1.0.32 and older ignore the field.
* **OpenCode consumption (opt-in):** `promptFuel.opencode.enabled` adds a dashboard tab with session, token and cost totals from the local OpenCode database, read-only and never added to a subscription.
* **Settings page:** local and imported sources are separate lists. Imported sources can be added from what the shared folder contains, or before the machine has written anything, and removed again. Sidebar visibility per source, refill thresholds, Bonus Fuel details and the compact status bar options no longer need JSON.
* `promptFuel.statusBarCompactShowCredits` and `promptFuel.statusBarCompactShowExtraUsage` (both on) control credits and Claude extra usage in compact and summary density. `promptFuel.sidebarShowSourceTags` hides the local/imported tags.
* A fuel-drop icon for PromptFuel editor tabs.

**Changed:**

* A source is judged by its 7d and 5h windows only, in every density, the sidebar, the overview and the dashboard. Claude extra usage and other meters no longer change its color, order or headline. In summary density extra usage follows as `· Extra 19%`, and an allowance that was never used is not shown.
* A 7d or 5h window that the provider should have reported is marked as missing in every density (`5h ?` in compact, `5h missing` otherwise) and explained in the tooltip. A window that the account does not have is left out, also on other machines.
* A failed refresh names its reason: sign-in required, sign-in not found, waiting for Claude Code to renew an expired sign-in, refresh paused by a rate limit, service error, connection failed or an unreadable response. An expired or missing sign-in no longer causes a waiting period, so the next refresh after signing in works at once.
* Each old reading is marked with `~` by itself, and the tooltip gives its age.

**Fixed:**

* A Claude window at 1% or less was read as a fraction, so 1% used could appear as 100% used.
* A reset more than about 24 days away made PromptFuel refresh continuously.
* Every refresh button and command now asks for the same refresh.
* An Antigravity check no longer delays the other sources, and an answer that lacks a window keeps the last known value marked as old.
* Imported sources show reset countdowns in the sidebar, and changing the density applies to them at once.
* Codex credit balances show their own age on the dashboard, separate from the age of the quota.
* Invalid or future timestamps are never shown as fresh.

**Known limitations:**

* Antigravity has live allowances only (Windows only), without usage history or confirmed refill observations.
* Confirmed refill observations and notifications cover live local Claude and Codex readings only; Antigravity pools and imported snapshots show scheduled reset times only.
* Bonus Fuel reads public announcements from QuotaResets when enabled and does not inspect local account telemetry or Antigravity state.
* OpenCode totals have no daily or per-model breakdown and need a VS Code version that includes `node:sqlite`.
* If a machine runs an older PromptFuel under the same label, that version's snapshots leave the Antigravity pools out until the newer one writes again.

## 1.0.32

Know how much fuel you have.

**Included in this release:**

* A compact, measurement-only snapshot for coding agents and scripts, written beside the unchanged full snapshot when snapshot writing is on.
* Agent Instructions: generate and copy instructions with your own remaining-allowance thresholds.
* A gauge overview, graphical settings, a skippable setup guide for new installs and an optional Activity Bar view.
* A Refills tab with confirmed refills and opt-in 5-hour and weekly notifications.
* Bonus Fuel: opt-in public reset announcements from QuotaResets. Off by default.
* The Bonus Fuel tab groups offers as potentially available, to be checked or upcoming, keeps history collapsed, and lets you dismiss and restore items.
* The Activity Bar icon is now the fuel drop with a terminal prompt.
* A `~` after stale percentages, per-source freshness and command links in the tooltip, and dashboard tabs that follow enabled sources.
* Once `promptFuel.sources` is set, only the sources listed there are shown. A snapshot file left in the shared folder by another machine no longer appears as an imported machine; add `machine/provider` entries for the machines you want.
* Imported Codex cards show that machine's purchased credit balance, as the tooltip already did.

**Scope notes:**

* Refills are confirmed only from live provider readings; imported machines show schedules.
* Current offers are listed in the Bonus Fuel tab when it is first enabled; popups cover later announcements and later reminder thresholds.

## 1.0.31

PromptFuel recovers from interrupted quota responses, holds back less of each refresh for the Codex session scan, and tidies the credit display.

**Included in this release:**

* A quota response that was cut off partway could leave the request unsettled and stop later refreshes. It now ends as a failed request, and refreshing continues.
* The Codex session scan reads only the end of each recent session file and reuses its results for files that have not changed.
* A refresh now waits at most 750 ms for that scan before fetching quota, using the previous scan result while a slower one finishes.
* Added `diag` lines to the PromptFuel output channel with refresh and history phase timings, event-loop lag, HTTP status codes and a warning for work that is still running.
* The standard status bar shows Codex credits without a space, such as `438cr`. The compact status bar no longer shows credit amounts; tooltips and the dashboard still do.

**Scope notes:**

* The scan time limit cannot protect refresh timing while the VS Code extension host is blocked, and slowness of that kind has not been traced or shown to be fixed.
* Until a first scan finishes, Codex session details such as model and workspace can be missing. A scan that never finishes leaves them unchanged until the window is reloaded.
* Right after switching to the compact status bar, imported sources can show their previous text until the refresh completes.
* The diagnostic lines carry timings, counts and status codes only.

## 1.0.30

PromptFuel now prices usage from Claude Opus 5.6 and Claude Sonnet 5.6.

**Included in this release:**

* Added API-equivalent pricing for Claude Opus 5.6 and Claude Sonnet 5.6, plus an Opus 5.6 fast-mode entry for model IDs that name it. Without this, totals estimated their usage at the fallback rate for unrecognized Claude models and the model breakdown showed it as unpriced.
* Corrected the prompt-cache read rate in the Claude Opus 5.5 fast-mode entry, which was twice what the published cache multipliers give.

## 1.0.29

**Included in this release:**

* Experimental support for separate Claude Code installations using `CLAUDE_CONFIG_DIR`. Validated with isolated synthetic directories; simultaneous live accounts have not yet been tested. Standard Claude installations remain fully supported. The variable now selects Claude session history and watchers as well as credentials, and cached Claude quota is kept per directory. The tooltip shows the directory when it is not `~/.claude`.
* For a non-default directory, a status line or hook that writes `claude.json` must now include `claudeConfigDir`.
* Fixed the OpenAI Analytics Day selector resetting and closing when the dashboard refreshed.
* OpenAI Analytics daily attribution now shows each value as a share of the selected day.

## 1.0.28

OpenAI Analytics normalizes unrecognized provider identifiers into aggregate categories and rebuilds cached data before display.

**Included in this release:**

* Shows your OpenAI credit balance in the status bar and tooltip, for local and remote Codex accounts.
* The status tooltip shows the Codex home when `CODEX_HOME` points somewhere other than `~/.codex`.
* Added an **OpenAI Analytics** dashboard tab that shows provider-reported usage from three unofficial ChatGPT analytics endpoints, read with the existing Codex `~/.codex/auth.json` bearer token: `usage/plan_limit_history` (historical 5h/weekly allowance periods), `usage/daily-token-usage-breakdown` (relative attribution percentages by surface, model, feature, thread source, and turn trigger), and `analytics/daily-workspace-usage-counts` (the authoritative source for absolute token counts by reported client per day).
* The tab reports the current 5h/weekly allowance (from PromptFuel's own live Codex quota status, labeled Live, Cached, or Local by source, and Unavailable when none exists), total provider text tokens with uncached/cached/output breakdown, ChatGPT Web/Mobile Work vs Codex consumption by reported client, daily history, historical allowance periods (including provider-reported overage above 100%, shown as history only and never as the current allowance), and relative attribution by surface, model, feature, thread source (direct vs subagent), and turn trigger where the provider reports it. 7, 14, and 30 day ranges are selectable, with explicit freshness, coverage, empty, loading, and unavailable states.
* Provider-reported analytics are a separate data source: shown only in their own tab and never added to the locally scanned Codex session totals. Overlapping attribution dimensions (surface, model, feature, thread source, turn trigger) are never summed, and daily attribution percentages are never presented as absolute tokens. Basis-point values are converted to percentage points; reported values above 100% render as reported and are never clamped.
* Analytics fetches are read-only and throttled to at most one every 10 minutes (an explicit date-range change bypasses the throttle); results are cached to a sanitized local file. Each endpoint parses defensively and degrades independently to a status row, so a failed or reshaped analytics response never affects the Codex or Claude dashboards.
* Added environment-aware Codex home discovery: PromptFuel resolves the Codex home from the `CODEX_HOME` environment variable when it is set to a non-empty value and keeps `~/.codex` as the default otherwise, so independent VS Code environments on one machine can monitor their own Codex accounts. The selected home consistently drives Codex session scanning, correlated day-bucket accounting, session file watchers, authenticated Codex quota, and OpenAI Analytics authentication.

**Scope notes:**

* Selection is environment-based (`CODEX_HOME`), not a new setting or command: existing single-instance behavior is unchanged when `CODEX_HOME` is unset or empty. An explicitly configured home that is missing or unreadable degrades to a safe not-configured state and never falls back to another environment's default home. Per-instance VS Code storage, snapshot aggregation, and `promptFuel.sources` configuration are unchanged, except that the cached Codex quota and analytics files are stamped with an opaque fingerprint of the selected Codex home and ignored when it differs, so a changed `CODEX_HOME` never shows another home's cached figures; OpenAI Analytics requests are made only while the Codex source is enabled; the README documents isolated-environment setup, distinct `promptFuel.snapshot.machineLabel` identities, and Codex-only source configuration.
* No new settings or commands, and no credential collection: the tab reuses the existing Codex auth file in memory only. No token, authorization header, or account identifier reaches the view model, cache, logs, or tests; the account renders under a generic "ChatGPT account" label.
* No API-equivalent cost estimate is shown for these totals: the endpoints do not attribute absolute tokens to models with token categories, so that card stays unavailable with an explanation instead of manufacturing model-level counts. `credits` values are provider-reported credits, not currency.
* The three endpoints are unofficial and undocumented and may change without notice; each payload is parsed defensively against known shapes, and unrecognized responses surface as parse-error statuses rather than raw payloads.

## 1.0.27

**Included in this release:**

* Added GPT-6.3 Astra (`gpt-6.3-astra`) API-equivalent estimates effective 2026-12-11: $8.00 input, $40.00 output, $0.40 cached input, and $10.00 for 30-minute cache writes per million tokens.

**Scope notes:**

* Estimates use standard short-context rates; 12-hour cache writes, long-context (above 272K input tokens), Batch, Fast, background-processing, and regional modifiers are not represented. GPT-6 and GPT-6.2 Astra rows are unchanged. Subscription usage allowances are not reflected in API-equivalent estimates.

## 1.0.26

**Included in this release:**

* Added `promptFuel.snapshot.foldedMachines`, a `source label -> destination label` map that folds the archived history of machines sharing the same AI accounts into one logical dashboard machine. Folded usage is added by provider, date, model, token category, and message/turn count in derived dashboard, chart, model, cost, and status views, for both the destination machine's own local view and remote viewers of that machine.
* Folded machines are hidden as independent sources, including remote quota groups, and are never double counted if also configured as remote sources. Quota percentages and allowances are never combined.
* Folded totals are never written to archives, snapshots, or the history cache. Removing the mapping restores the original totals.
* Added `scripts/check-fold-import.cjs`, a read-only check that an updated export is newer and does not shrink or drop usage already imported.
* Fixed archived history being silently lost: a day's archived usage is no longer replaced by a smaller scan of the same day (for example after provider transcripts were partly removed), and the fuller whole-day record is kept and shown instead. Normal growth during the current day still updates the archive. Whole days are compared, never merged field by field, so usage is not double counted. A note in the PromptFuel log appears when a smaller record is ignored.
* Fixed an existing monthly archive that could not be read or validated being overwritten on the next refresh. Such a file is now left untouched, that month is skipped with a log note that names only the file, and other months keep updating. To let PromptFuel recreate it, move the file out of the archive folder (not to a `.bak` or `.tmp` name, which cleanup deletes).

**Scope notes:**

* Public settings grow from nine to ten; the manifest and surface smoke checks were updated deliberately.
* Invalid mappings are ignored and reported in the PromptFuel log: self-references, chains and cycles, conflicting destinations, and a viewer's own label as a fold source.
* Known limitation: because the fuller record is kept, a legitimate downward correction of a past day's totals (for example a scanner fix) does not lower the archived value (move that month's archive file out of the archive folder to rebuild it from the transcripts that remain), and if the current-day record was deleted at the source, an older larger value can temporarily undercount newer activity until the scan exceeds it. A wrong archive for this machine's label, such as one restored from a backup or written by another machine with the same label, is likewise kept until it is removed from every snapshot folder.

## 1.0.25

**Included in this release:**

* Added GPT-6.2 Astra (`gpt-6.2-astra`) API-equivalent estimates effective 2026-11-17: $8.00 input, $40.00 output, $0.40 cached input, and $10.00 for 30-minute cache writes per million tokens.
* Added GPT-6.2 Sol (`gpt-6.2-sol`) API-equivalent estimates effective 2026-11-17: $2.00 input, $10.00 output, $0.10 cached input, and $2.50 for 30-minute cache writes per million tokens.

**Scope notes:**

* Estimates use standard short-context rates. 12-hour cache writes, long-context (above 272K input tokens), Batch, Fast, Ultrafast, background-processing, and regional modifiers are not represented. Existing GPT-6 and GPT-6.1 rates are unchanged.

## 1.0.24

**Included in this release:**

* Added GPT-6.1 Terra (`gpt-6.1-terra`) API-equivalent estimates effective 2026-10-26: $1.00 input, $5.00 output, $0.05 cached input, and $1.25 for 30-minute cache writes per million tokens. Estimates use standard short-context rates; 12-hour cache writes and long-context or service-tier modifiers are not represented.

## 1.0.23

**Included in this release:**

* Added effective-dated API-equivalent pricing for Claude Haiku 5.5 (`claude-haiku-5-5`) at $0.10/1M input, $0.50/1M output, $0.125/1M 5-minute cache write, $0.20/1M 1-hour cache write, and $0.01/1M cache read, effective 2026-10-07. Before this change, Haiku 5.5 usage was not recognized and was estimated with the fallback Claude rate.
* Added an effective-dated Claude Sonnet 5.5 (`claude-sonnet-5-5`) row reflecting Anthropic's cache-read price reduction from $0.20/1M to $0.10/1M, effective 2026-10-07. All other Sonnet 5.5 rates are unchanged, and the earlier row is preserved so estimates dated before 2026-10-07 keep the $0.20/1M cache-read rate.
* Re-audited the Claude and OpenAI rate tables against the official provider pricing, model, deprecation, and changelog pages; no other rate changes were found since the previous refresh.

**Scope notes:**

* Claude Haiku 5.5 is priced in two bands: the rates above apply to requests whose prompt is up to 100,000 tokens, and requests with longer prompts (counting cache reads and writes) are billed at higher rates. PromptFuel estimates from aggregated per-model token totals and does not see per-request prompt length, so only the lower band is represented and Haiku 5.5 usage above the threshold is underestimated.
* Claude Mythos 5 and 5.1 are limited-availability and are not included, and no `claude-opus-5-fast` row is included because no verified effective date was found.
* Pricing remains API-equivalent estimates and does not model batch, flex, priority, ultrafast, long-context, or regional modifiers.

## 1.0.22

**Included in this release:**

* Added effective-dated API-equivalent pricing for Claude Fable 5.1 (`claude-fable-5-1`) at $10.00/1M input, $50.00/1M output, $12.50/1M 5-minute cache write, $20.00/1M 1-hour cache write, and $0.25/1M cache read, effective 2026-09-01. Cache reads on Fable 5.1 are priced lower than on Claude Fable 5.
* Added effective-dated API-equivalent pricing for Claude Sonnet 5.5 (`claude-sonnet-5-5`) at $2.00/1M input, $10.00/1M output, $2.50/1M 5-minute cache write, $4.00/1M 1-hour cache write, and $0.20/1M cache read, effective 2026-09-28.
* Added effective-dated OpenAI API pricing for GPT-6.1 Sol (`gpt-6.1-sol`) at $2.00/1M input, $10.00/1M output, $2.50/1M cache write, and $0.10/1M cached input, effective 2026-09-29. GPT-6 Sol remains a separate entry at its existing rates. As with the other GPT-6 models, the flat pricing schema represents only short-context pricing; requests above 272K input tokens have a separate long-context tariff.
* Corrected Claude Sonnet 5 pricing: the scheduled 2026-09-01 increase to $3.00/1M input and $15.00/1M output was cancelled by Anthropic, so Sonnet 5 stays at $2.00/1M input and $10.00/1M output. Estimates dated on or after 2026-09-01 were previously overstated.
* Updated the model notes for retired or deprecated Claude models (Opus 4, Opus 4.1, Sonnet 4, and Sonnet 4.5) to match current Anthropic lifecycle status. Their pricing is unchanged.

**Scope notes:**

* Claude Mythos 5.1 is restricted-access and is not currently included; inclusion criteria for restricted-access models have not been formally established.
* Pricing remains API-equivalent estimates and does not model batch, flex, priority, long-context, or regional modifiers.

## 1.0.21

**Included in this release:**

* Added effective-dated API-equivalent pricing for Claude Opus 5.5 (`claude-opus-5-5`) at $4.00/1M input, $20.00/1M output, $5.00/1M 5-minute cache write, $8.00/1M 1-hour cache write, and $0.20/1M cache read, plus the matching Fast-mode label at $8.00/1M input and $40.00/1M output, effective 2026-09-22.
* Added effective-dated OpenAI API pricing for GPT-6 Sol (`gpt-6-sol`) at $2.00/1M input, $10.00/1M output, $2.50/1M cache write, and $0.20/1M cached input, and GPT-6 Luna (`gpt-6-luna`) at $0.10/1M input, $0.50/1M output, $0.125/1M cache write, and $0.01/1M cached input, effective 2026-09-22. As with GPT-6 Astra, the flat pricing schema represents only short-context pricing; requests above 272K input tokens have a separate long-context tariff.

## 1.0.20

**Included in this release:**

* Large token and metric counts now display using B for billion-scale values (e.g. 1.5B) instead of continuing to display as thousands of millions (e.g. 1,500.0M), affecting both the TypeScript token count formatter and the webview metric number formatter.

## 1.0.19

**Included in this release:**

* Added API-equivalent pricing estimates for GPT-6 Astra (`gpt-6-astra`) at $10.00/1M input, $50.00/1M output, $1.00/1M cached input, effective 2026-09-03, sourced from official OpenAI API pricing. Long-context pricing above 272K input tokens is not represented by the flat pricing schema.
* Added effective-dated GPT-5.6 Terra price reduction ($2.00/1M input, $12.00/1M output, $0.20/1M cached input) effective 2026-07-30, and GPT-5.6 Luna price reduction ($0.20/1M input, $1.20/1M output, $0.02/1M cached input) effective 2026-07-30, using the existing scheduled-pricing mechanism. Historical rows (effective 2026-07-09) are preserved so earlier dates continue to estimate correctly.

## 1.0.18

**Included in this release:**

* Added two new settings governing which provider usage meters are displayed: `promptFuel.showExtraUsage` (default `true`) controls the Extra usage meter for any provider that reports one, and `promptFuel.visibleUsageMeters` (default `[]`, an empty array) opts in individual generic provider meters by their normalized ID, or accepts `"*"` to show every generic meter currently reported. `"*"` covers generic meters only and does not re-enable Extra usage when `promptFuel.showExtraUsage` is `false`. Primary quota windows (5h/7d) are unaffected by either setting.
* Added the `PromptFuel: Show Available Usage Meters` command, which lists every currently reported meter ID (including hidden ones) from already-loaded state, without triggering a provider request, and copies a selected ID to the clipboard for pasting into `promptFuel.visibleUsageMeters`.
* Changed generic provider usage meters — any meter that is not a primary 5h/7d window and not Extra usage — to be hidden by default and shown only when their normalized ID is listed in `promptFuel.visibleUsageMeters`. Extra usage keeps its existing value-based behavior of hiding at exactly 0% and when fully exhausted, unaffected by this change.
* Changed Claude's `seven_day_opus` field to no longer receive dedicated live handling; it now flows through the same generic meter parsing path as any other provider-reported field, which means it is hidden by default like any other generic meter. To keep showing it, set `"promptFuel.visibleUsageMeters": ["seven-day-opus"]`. Cached quota data and machine snapshots written by earlier versions still read correctly, but carry the older ID `claude-seven-day-opus` until a live refresh replaces them; list both IDs to cover cached, snapshot, and mixed-version cases.

## 1.0.17

**Included in this release:**

* Added effective-dated GPT-5.6 Sol promotional pricing ($4.00/1M input, $0.40/1M cached input, $20.00/1M output) effective 2026-08-21, using the existing scheduled-pricing mechanism. The pre-promotion row ($5.00/1M input, $0.50/1M cached input, $30.00/1M output, effective 2026-07-09) is preserved as historical pricing. The promotion is stated to remain available at least through 2026-11-21; no speculative reversion row was added. Pricing remains short-context only — requests above 272K input tokens have a separate long-context tariff not represented by this flat pricing schema.

## 1.0.16

**Included in this release:**

* Improved reset countdown formatting to omit empty time units and show the next meaningful unit instead — for example, `5d27m` instead of `5d0h`; exact-day and exact-hour values stay compact, and positive durations under one minute display as `<1m`.
* Hid Claude's Extra usage meter from the status bar and tooltips when it is fully exhausted, while preserving the existing behavior that also hides the meter when Extra usage has not been used yet. Extra usage remains visible while it has been partially consumed and still has quota remaining; other meters, including Codex, are unaffected.

## 1.0.15

**Included in this release:**

- Made startup snappier by publishing quota and reset status before the slower local history discovery and scanning work, so the status bar reflects usage right away; the Codex foreground path no longer waits for the full local session scan before showing its initial status.
- Added progressive history loading in stages — 1 day, 7 days, 30 days, 365 days, then all available history — with the dashboard noting when only part of the history window has loaded so far. The ALL chart still shows the most recent 12 months of the loaded history window to keep it readable.
- Persisted per-file history contributions across VS Code sessions so unchanged history files are reused instead of reparsed on every load; changed and deleted files are still detected and rescanned.
- Made warm refreshes efficient: when valid full history is already cached, a refresh re-checks the whole window in a single pass instead of replaying the full progressive sequence, reducing unnecessary dashboard and status work and avoiding briefly showing a narrow or partial history window during an ordinary refresh.
- Skipped building expensive dashboard models while the Usage dashboard is closed, kept the history-loading progress banner consistent and anchored to the bottom of the History section, and added a one-time notification when a genuine first history load finishes — not on every VS Code startup when a valid persisted cache already exists.
- Made reset countdowns more precise: minutes under an hour, hours and minutes under a day, and days and hours at a day or more (for example `1h55m` or `2d5h`), while partial remaining minutes are still rounded upward.
- Hid Claude's disabled or unused Extra usage meter from the status bar and tooltips when it is exactly 0%, while nonzero Extra usage remains visible; other meters, including Codex, are unaffected.
- Stopped treating live Codex tracing and context-window token counters as dated correlated usage history. Codex history buckets without turn or model evidence are now rejected when creating snapshots, reading self archives, importing remote/shared history, and building combined dashboard totals, preventing false large token totals with zero turns and no model attribution, including totals combined across shared machines.
- Ignored already-written malformed snapshot and archive data: the corrected behavior leaves it out of display and stops it from being perpetuated, and existing snapshot and archive files are not automatically rewritten or deleted. No manual data cleanup is required for normal corrected behavior once all participating machines are updated.

## 1.0.14

**Included in this release:**

- Fixed Overview and History API-equivalent estimates to keep valid provider contributions when another provider is unavailable, showing a partial estimate instead of marking the whole result Unavailable.
- Removed the separate Today dashboard section and its unused usage-scanner plumbing, consolidating Today into History's 1D range as the single live presentation.
- Replaced repeated source-provenance chips throughout each tab with one Data source summary per tab.
- Moved the Data source summary into a subdued footer at the bottom of the History section; Model Distribution still shows its own provenance note beside the chart whenever it genuinely differs from the tab's summary.
- Added Claude Opus 5 API-equivalent pricing data (`claude-opus-5`), using the same standard rates as Claude Opus 4.8.

## 1.0.13

**Included in this release:**

- Kept Codex seven-day quota updates independent when five-hour data is unavailable, so missing windows no longer block healthy quota data.
- Tracked quota freshness and cached recovery independently per window: fresh window evidence overrides obsolete stale state, while cached numeric values without trustworthy window timestamps remain stale after restart.
- Kept imported snapshot freshness tied to each snapshot's generation time and added conditional Quota issues rows for missing or stale windows while preserving the aligned At a glance layout.
- Replaced the synthetic 100% fallback for unavailable windows with an empty bar and `—`, omitted those windows from the compact status bar, retained `—` in tooltips, and kept status presentation free of persistent warning decoration.

## 1.0.12

**Included in this release:**

- Fixed Claude and Codex Model Distribution cards collapsing models beyond the top 5 into an "Other" bucket. All models used in the selected range are now shown individually.

## 1.0.11

**Included in this release:**

- Added API-equivalent pricing estimates for GPT-5.6 Sol, Terra, and Luna, including explicit cache-write rates.
- Added effective-date-aware pricing resolution so scheduled rate changes, including Claude Sonnet 5's transition from introductory to standard pricing, use the correct rates for each date.
- Hardened model pricing matching so dated model suffixes continue to resolve while prefix collisions such as `gpt-5.6-solar` do not resolve as `gpt-5.6-sol`.
- Fixed Claude and Codex provider-tab Model Distribution cards so selected ranges use range-specific model attribution instead of all-history data.
- Renamed the user-facing snapshot compatibility command from “upgrade” wording to validation wording while preserving its existing command ID; the command remains read-only.
- Clarified `promptFuel.sources`: a non-empty configuration replaces defaults, an empty object uses defaults, and providers omitted from a non-empty set are disabled unless explicitly included.

## 1.0.10

**Compatibility warning: snapshot files written by this version are not readable by older PromptFuel versions.**

**Included in this release:**

- Snapshot writers now include a `meters` array on each provider entry (generic per-window usage meters beyond the fixed five-hour/seven-day windows). Snapshot files containing `meters` will fail to parse on PromptFuel versions that predate this release.
- Machines that share a snapshot folder (`promptFuel.snapshot.path`) should update to this version together, or older readers on that folder will report snapshot validation errors for newer machines' files until they update.
- Fixed Codex token totals double-counting cached input. `cached_input_tokens` is a subset of `input_tokens`, not additional tokens on top of it, but the day-bucket scanner, snapshot writer, and dashboard current-turn breakdown were all folding the cached amount into cache-creation while still counting the full raw input, inflating displayed totals and cost estimates for every Codex session. Cached tokens are now mapped to cache-read and subtracted from input consistently across the live, snapshot, and 365-day history paths.
- Fixed a false "stale" indicator that could appear right after a fresh authenticated refresh. A failed refresh now only falls back to the cached quota as stale when that cached data is actually older than the stale threshold, instead of flagging any post-failure fallback as stale regardless of age.
- Added Claude Sonnet 5 introductory API pricing ($2 input / $10 output per MTok) to the model pricing estimates, used for Usage dashboard cost estimates.

## 1.0.9

Adds a range-aware Weekday distribution chart to the usage history dashboard.

**Included in this release:**

- Added a Weekday distribution chart to the history panel for each tab (Overview, Claude, Codex). The chart shows total token activity grouped by weekday for the currently selected range: 1D, 1W, 1M, 1Y, or ALL.
- Weekday bars stack by model/provider using the same color palette and tooltip system as the Token trend chart. Hovering a bar shows the weekday, range, total tokens, share percentage, message count, active days, and top model breakdown.
- Added `promptFuel.weekStartsOn` setting (enum: `sunday`, `monday`, `saturday`; default `sunday`). Changing this rotates the display order of weekday bars only; all totals and percentages are unaffected.
- Reordered the history panel so selected-range summary cards appear immediately after Token trend and before the Model distribution and Weekday distribution charts, improving the flow from time trend to totals to composition.

## 1.0.8

Improves usage chart tooltip readability.

**Included in this release:**

- Changed chart tooltip headers to show the date range as the primary header with the source/provenance text stacked underneath as a smaller subtitle, so long ranges such as `YYYY-MM-DD to YYYY-MM-DD` remain readable.
- Kept existing usage details in the tooltip, including total tokens, messages/turns, provider breakdowns, and top model rows.
- Added tooltip smoke coverage for full 1M and 1Y range labels, stacked header styling, and provider-tab source text.
- Fixed Usage dashboard model colors so token trend stacks, Model Distribution donut segments, legend rows, and tooltip payloads resolve colors by provider + model identity instead of each surface's local sort order.
- Replaced native Usage source/detail title tooltips with the dashboard's custom dark tooltip shell so provenance chips and related notes position above the target and stay clamped inside the webview.

## 1.0.7

Fixes self-archive history being omitted from the dashboard history charts.

**Included in this release:**

- Restored local machine archive history to the dashboard's provider history lane. When `promptFuel.snapshot.path` points at a shared snapshot folder and `promptFuel.snapshot.machineLabel` matches archived monthly files for the current machine, PromptFuel now supplements local Claude/Codex history from those archives without requiring a visible self remote source such as `workstation/claude`.
- Preserved selected remote snapshot behavior for other machines, such as `laptop/codex`, while filtering self snapshot IDs out of visible remote/status-bar surfaces.
- Added regression coverage for self-archive fill, same-day dedupe, local-history precedence, empty marker buckets, selected remote sources, disabled remote sources, and 1Y weekly chart bins.

## 1.0.6

Fixes the usage dashboard refreshing about once per second when idle.

**Included in this release:**

- Fixed the usage dashboard and status bar refreshing in a continuous ~1s loop regardless of activity. The state-directory file watcher matched `*.json`, which also caught `authenticated-quota-cache.json` — a file the extension rewrites on every refresh. That self-write retriggered the watcher, which scheduled another refresh, which rewrote the cache again, spinning indefinitely. The watcher now targets the external bridge state files explicitly (`claude.json`, `codex.json`, `codex-completed-turns.json`) and no longer reacts to the extension's own cache writes. Periodic refresh (`promptFuel.refreshIntervalMinutes`, default 5) and live updates from real provider/session file changes are unaffected.

## 1.0.5

Improves history refresh performance, hardens quota source tracking, expands CI validation, and adds README privacy disclosure.

**Included in this release:**

- Improved dashboard/history refresh performance by replacing repeated large Claude/Codex JSONL rescans with incremental per-file history aggregation.
- Changed Codex correlated history scanning to stream session files line-by-line instead of loading entire files into memory.
- Hardened quota source handling by carrying explicit `sourceKind` metadata instead of relying on display-label substring inference.
- Expanded CI compile validation to run the full smoke suite through `smoke:ci`.
- Added README disclosure for the Claude/Codex credential files PromptFuel reads, the provider usage endpoints contacted, sanitized quota-cache behavior, and the unofficial nature of those endpoints.
- Added incremental history cache tests for cold cache, warm cache, changed files, deleted files, day rollover, out-of-range records, and Codex variants.
- Added quota sourceKind regression tests to ensure display-label wording changes do not alter merge behavior.

## 1.0.4

Adds Claude Fable 5 to PromptFuel's API-equivalent pricing estimates.

**Included in this release:**

- Added first-party Anthropic `claude-fable-5` pricing at $10 input / $50 output per MTok, with $12.50 5-minute cache write, $20 1-hour cache write, and $1 cache hit / refresh per MTok.
- Added `anthropic/claude-fable-5` as an OpenRouter-style pricing alias that maps to the same Claude Fable 5 rates.

## 1.0.3

Getting package.json / package-lock.json correctly aligned.

## 1.0.2

Fixes Codex 5h quota showing 0% remaining after the first message in a fresh window.

**Included in this release:**

- Fixed a misidentification of Codex's `used_percent` field as a 0–1 fraction. The Codex API returns `used_percent` as a 0–100 value, but the parser was applying a fraction-conversion heuristic (`× 100`) to any value ≤ 1. Sending a single message into a fresh 5h window produces a `used_percent` near `1` (≈1% used), which the heuristic inflated to 100% used → 0% remaining. The fix clamps `used_percent` and `usedPercentage` directly to [0, 100] without scaling; the `utilization` field (a genuine 0–1 fraction) continues to be scaled. Applied to both the live authenticated-quota path and the local Codex session-log scanner.

## 1.0.1

Fixes a false-critical quota display when the server's reset time has already passed and a live refresh fails.

**Included in this release:**

- Fixed expired cached quota windows showing as critical / 0% remaining after a live refresh failure. When the provider's reset boundary is in the past, the stale usage value is no longer meaningful — the window is now treated as fully reset (0% used, 100% remaining) until a fresh value arrives from the server. The cached source label and incident indicator (e.g. network error) are preserved so the fallback state is still visible.
- Local heuristic sources (local session, status line, hook) with expired windows continue to be marked unavailable rather than reset, since they carry no authoritative reset boundary from the provider.

## 1.0.0

PromptFuel is ready for its public 1.0.0 release with a unified source configuration model, cleaner snapshot import behavior, CSV-backed model pricing estimates, and a more polished dashboard/status-bar surface.

**Included in this release:**

- Added `promptFuel.sources` as the canonical configuration for local providers and imported snapshot sources, including `label`, `shortLabel`, `enabled`, and `statusBar` controls.
- Added top-level `promptFuel.refreshIntervalMinutes` for periodic local scanning and authenticated quota refresh.
- Restored `promptFuel.statusBarDensity` for choosing `standard` or `compact` status bar display.
- Removed older scattered provider, authenticated-quota, snapshot-source, status-bar-source, and public threshold settings from the public configuration surface.
- Kept snapshot writer/reader settings separate as `promptFuel.snapshot.enabled`, `promptFuel.snapshot.machineLabel`, and `promptFuel.snapshot.path`.
- Updated source semantics so omitted local providers do not appear as unavailable in the dashboard or status bar.
- Improved imported snapshot source labels, including compact status-bar short labels and full labels in dashboard/tooltip views.
- Removed the unsupported `blocked` status-bar label while preserving raw 7d/5h remaining values.
- Simplified the status-bar tooltip and set the dashboard webview tab icon to the PromptFuel icon.
- Moved model pricing estimates to `data/model-pricing-estimates.csv`, loaded at extension startup and cached in memory.
- Updated the model distribution table with Provider, Model, Tokens, Share, Est. API Cost, and Rate / 1M columns, including right-aligned numeric fields and tighter model/provider spacing.
- Reduced hardcoded model pricing to fallback estimate behavior and documented the `codex-auto-review` alias mapping.
- Updated validation so `.\tools\dev-validate-install.ps1` runs unit tests as part of the dev package/install pass.
- Decoupled smoke coverage from brittle UI text where practical while preserving behavior checks for source filtering, snapshots, dashboard rendering, status text, and pricing.

**Breaking/config changes from 0.9.1:**

- Use `promptFuel.sources` instead of the removed provider/snapshot/status-bar source settings.
- Use top-level `promptFuel.refreshIntervalMinutes` instead of removed authenticated-quota refresh interval settings.
- Use `promptFuel.statusBarDensity` to choose standard or compact status bar display.
- Public quota threshold settings were removed; PromptFuel uses its built-in 6-level remaining-quota scale.
- API-equivalent cost estimates are approximate and based on PromptFuel's configured model-rate table. They are not actual billing records.

## 0.9.0

PromptFuel simplifies its dashboard rendering model by removing the Merged/Separate layout toggle, unifying the aggregate card path, and adding consistent contributor breakdowns across all tabs.

**Included in this release:**

- Removed the Merged / Separate dashboard layout toggle.
- Kept the existing Overview, Claude, and Codex tabs while simplifying the dashboard rendering model.
- Combined Overview Today cards into one aggregate provider-level card set.
- Unified the dashboard aggregate rendering path below At-a-glance.
- Added consistent contributor breakdowns:
  - Overview breaks down by provider: Claude / Codex.
  - Claude and Codex tabs break down by source: Local / remote alias.
- Aligned API-equivalent footer breakdowns with the metric cards.
- Preserved honest API-equivalent unavailable behavior: no fake partial dollar breakdowns.
- Improved At-a-glance quota rows with stable aligned columns.
- Aligned dashboard quota bar colors with the same threshold scale used by status bar indicators.
- Removed dead dashboard model-distribution render/test path.
- Retargeted dashboard smoke coverage to the live render path.

## 0.8.0

PromptFuel hardens its snapshot schema, surfaces remote Today activity counts, sharpens the quota display scale, and refactors the extension internals into focused modules.

**Included in this release:**

- Snapshot schema simplified to V1 as the sole supported baseline; the private V2–V4 upgrade chain is removed. Existing snapshot files can be migrated to V1 with the new `npm run maintenance:normalize-snapshot-schema` script (creates `.bak` backups; supports dry-run).
- Remote Today dashboard cards now show assistant-message and turn activity counts when the snapshot provides them, replacing the "Activity count not available from snapshot data" placeholder.
- Merged/Overview Today section suppresses empty provider groups when another provider has real local or remote data.
- Separate-view remote Today cards now populate correctly when a provider has no local today data but a remote snapshot does.
- Quota threshold display expanded to a 6-level scale: purple (91–100%), blue (71–90%), green (51–70%), yellow (31–50%), orange (11–30%), red (0–10%).
- Dashboard placeholder copy updated to neutral loading wording.
- `extension.ts` refactored into focused modules: `statusBar.ts` (status bar helpers), `watchers.ts` (file watchers and debounce timers), and `refreshController.ts` (refresh orchestration and history-scan cache). Runtime behavior is unchanged.
- Dashboard webview styles and scripts moved to media assets; inline injection removed.
- Token count formatting unified across status bar and dashboard (locale-independent output).
- Model usage contribution mapping centralized across Claude and Codex paths.
- CI workflow now gates on unit tests and dashboard smoke before packaging.
- Dead code, unreferenced imports, and unused variables removed.

**Scope notes:**

- PromptFuel continues to display aggregate usage only.
- PromptFuel does not display prompts, responses, transcripts, raw JSONL, local paths, usernames, secrets, tokens, or raw provider payloads.
- Snapshot imports and exports remain aggregate-only, with safe source labels permitted only after sanitization.
- Live quota remains independent from the selected dashboard usage source.
- Live authenticated quota refresh stays opt-in and makes no live calls when disabled.

## 0.7.0

PromptFuel rebuilds its usage engine and dashboard around a faster aggregation pipeline, combined per-metric cards, model-stacked history, configurable alert thresholds, and a reorganized cross-machine snapshot schema.

**Included in this release:**

- Usage aggregation rebuilt around day-bucket scanning for Claude and Codex, with per-model totals, provider pricing, and API-equivalent cost estimates.
- Dashboard at-a-glance redesigned as one compact row per source on a shared grid, showing 7d and 5h bars, reset time, and a current/snapshot/stale badge across local and remote lanes.
- Today and Overview merged into combined metric cards (Tokens, Input/Output, Cache, API-equivalent) that sum Claude and Codex with a per-provider breakdown line.
- History charts now use model-stacked bars across 1D, 1W, 1M, 1Y, and ALL ranges, with inline model-distribution sections per provider.
- `promptFuel.statusBarDensity` setting added (`standard`/`compact`) to control status bar countdown detail; countdown display simplified to a single highest unit (days, hours, or minutes).
- `promptFuel.lowRemainingPercent`, `promptFuel.warnRemainingPercent`, and `promptFuel.criticalRemainingPercent` settings added for configurable low, warning, and critical remaining-quota icons.
- `promptFuel.authenticatedQuota.refreshIntervalSeconds` renamed to `promptFuel.authenticatedQuota.refreshIntervalMinutes` (default 5, minimum 1).
- Snapshot settings reorganized under the `promptFuel.snapshot.*` namespace: a single `promptFuel.snapshot.path` replaces the separate import and export path settings, alongside `promptFuel.snapshot.enabled` and `promptFuel.snapshot.machineLabel` for the local snapshot writer.
- Remote snapshot lanes are now configured through `promptFuel.snapshot.remoteSources`, `promptFuel.snapshot.statusBarSources`, and `promptFuel.snapshot.remoteMachineLabels` for dashboard cards, status bar entries, and display aliases.
- Snapshot files upgraded to schema V4 (flattened machine label and writer version, source labels, always-written daily history buckets), with older schema 2 and 3 files upgraded automatically on read.
- `PromptFuel: Upgrade Snapshot Files to Current Schema` command added for migrating older snapshot files in place.
- Dashboard webview content security policy tightened: inline script execution replaced with a per-request nonce.
- Display defaults hardcoded (countdown display, combined status bar layout); the `promptFuel.configureClaudeHooks` command and unused separate-layout settings removed.
- Local install tooling hardened: `install.ps1` gains isolated-profile options and explicit exit-code checks, and `dev-validate-install.ps1` verifies the packaged entrypoint and runs the aggregate smoke suite.
- Smoke and unit coverage reorganized into focused suites for chart binning, tooltips, dashboards, model breakdowns, remote history merge, pricing, and snapshot read/write.

**Scope notes:**

- PromptFuel continues to display aggregate usage only.
- PromptFuel does not display prompts, responses, transcripts, raw JSONL, local paths, usernames, secrets, tokens, or raw provider payloads.
- Snapshot imports and exports remain aggregate-only, with safe source labels permitted only after sanitization.
- Live quota remains independent from the selected dashboard usage source.
- Live authenticated quota refresh stays opt-in and makes no live calls when disabled.

## 0.6.0

PromptFuel now adds configurable cross-machine snapshot imports/exports, model-level usage breakdowns, imported quota visibility, and a more range-driven dashboard experience.

**Included in this release:**

- `PromptFuel: Export Usage Snapshot` command added for writing aggregate-only snapshot files from local usage history.
- `promptFuel.snapshotImportPath` setting added for choosing a custom aggregate snapshot import folder.
- `promptFuel.snapshotExportPath` setting added for choosing a custom aggregate snapshot export folder.
- `promptFuel.localMachineLabel` setting added for stable exported machine labels and local-import deduplication.
- `promptFuel.snapshotImportLabels` setting added for allowlisting imported machine/source labels.
- Snapshot import support expanded for compatible schema 2 snapshots, including archive files, daily history buckets, model breakdowns, safe machine/source labels, and imported quota windows.
- Snapshot import deduplication now skips snapshots from the local machine label and respects the configured import allowlist.
- Snapshot source labels are sanitized, preserved, combined, and surfaced in dashboard and tooltip views when safe.
- Imported snapshot quota windows can now appear in the status bar, tooltip, and dashboard alongside live quota state.
- Dashboard usage source defaults to Combined, with Local only and Snapshots only modes still available.
- Dashboard history now uses range controls for 1W, 1M, 1Y, and ALL views, driving history bars, summary totals, usage distribution, and model distribution together.
- Dashboard charts now use model-stacked history bars, improved empty-bin handling, larger donut visuals, cleaner center labels, and clearer provider labels.
- Provider usage tabs now appear only when the selected source has data for that provider.
- Model usage aggregation added for Claude, Codex, imported snapshots, local-history windows, dashboard rows, and tooltip summaries.
- Claude local history parsing now tracks per-model aggregates and daily history buckets while ignoring incomplete malformed tail lines safely.
- Codex local history parsing now uses completed-turn deltas, turn/model context, timestamps, per-model aggregates, and daily history buckets.
- JSONL parsing now trims boundary NUL characters and shares line-break tail handling helpers.
- Live quota status bar and tooltip formatting polished with quota indicators, reset countdown alignment, snapshot quota rows, model summaries, and clearer parse-error wording.
- Snapshot validation hardened against forbidden content, unexpected fields, unsafe labels, unsupported schemas, unknown providers, and excessive imported file counts.
- Manifest validation expanded for the new command, settings, configured snapshot paths, package exclusions, and copy that avoids unimplemented API-estimate claims.
- README and contribution notes updated for combined dashboard usage, snapshot imports/exports, cross-machine labels, live quota defaults, and current privacy boundaries.

**Scope notes:**

- PromptFuel continues to display aggregate usage only.
- PromptFuel does not display prompts, responses, transcripts, raw JSONL, local paths, usernames, secrets, tokens, raw provider responses, or raw provider payloads.
- Snapshot imports and exports remain aggregate-only, with safe source labels permitted only after sanitization.
- Live quota remains independent from the selected dashboard usage source.
- `promptFuel.snapshotImportLabels` can restrict imported snapshots by machine/source label, and local-machine snapshots are skipped to avoid double-counting.
- Live quota can still be disabled with `promptFuel.liveQuotaEnabled: false`.

## 0.5.0

PromptFuel now centers live quota remaining values, reset countdowns, provider-isolated fallback states, and aggregate-only imported history as the release-ready experience.

**Included in this release:**

- Live quota visibility added for Claude and Codex in the status bar, tooltip, and dashboard.
- Live quota displays now emphasize remaining quota instead of used quota.
- Reset countdown labels added alongside live quota remaining values when provider reset times are available.
- Last-known-good quota caching added so prior quota data can remain visible as cached or stale when a provider is temporarily unavailable.
- Provider isolation added so one unavailable provider does not hide quota data from providers that are still working.
- Dashboard provider tabs added for Overview, Claude, and Codex.
- Dashboard local-history windows added for Today, Last 5h, Last 7d, and All local history.
- Dashboard source modes added for Local only, Snapshots only, and Combined usage views, with live quota kept independent from the selected history source.
- Aggregate-only snapshot imports added for external Claude and Codex usage totals.
- `PromptFuel: Open Snapshot Imports Folder` command added for discoverable snapshot import placement.
- Snapshot validation added for known providers and sanitized source labels.
- Tooltip and dashboard copy updated to distinguish live quota, cached/stale quota, unavailable quota, local history, and imported snapshots.
- Local history is now presented as secondary to live quota in status, tooltip, and dashboard copy.
- `promptFuel.displayMode` setting removed; PromptFuel now shows reset countdowns when reset timing is available.
- Manifest validation updated to reject `promptFuel.displayMode` if it is accidentally reintroduced.
- Package exclusions tightened so generated VSIX artifacts and local test output are not included in release packages.
- README and package description text updated for default-on live quota behavior and provider-auth expectations.

**Scope notes:**

- PromptFuel continues to display aggregate usage only.
- PromptFuel does not display prompts, responses, transcripts, raw JSONL, local paths, usernames, machine names, secrets, tokens, or raw provider responses.
- Imported snapshots remain aggregate-only and sanitized before being used in the dashboard.
- Live quota can be disabled with `promptFuel.liveQuotaEnabled: false`.

## 0.4.0

Live quota visibility is now PromptFuel's primary product path. The extension attempts live quota reads automatically, shows safe loading/unavailable/stale states, and keeps local history clearly secondary.

**Included in this release:**

- `promptFuel.liveQuotaEnabled` setting added and now defaults to `true` in the manifest and runtime defaults.
- Live quota status types, freshness labels, quota window helpers, and provider reader plumbing added.
- Authenticated quota adapter added for attempting provider quota reads from existing provider auth state.
- Refresh flow now runs live quota readers when enabled and preserves explicit opt-out.
- Status bar now prioritizes live quota remaining percentages and reset countdown labels when available.
- Status bar now shows safe live quota loading, unavailable, and disabled states instead of silently falling back to local history as the primary experience.
- Tooltip copy now separates live quota from local history, shows remaining quota only, and avoids local-history-only wording by default.
- Tooltip copy now reports snapshot import state instead of using stale fixed snapshot wording.
- Dashboard now includes live quota visibility, including loading, unavailable, cached/stale, remaining percentage, reset countdown, and disabled states.
- Dashboard now includes Overview, Claude, and Codex tabs.
- Dashboard local-history windows now include Today, Last 5h, Last 7d, and All local history.
- Dashboard source modes now include Local only, Snapshots only, and Combined, with live quota kept independent from the selected usage-history source.
- Imported snapshot support added for aggregate-only PromptFuel JSON snapshots.
- `PromptFuel: Open Snapshot Imports Folder` command added for discoverable snapshot import placement.
- Live quota UX copy polished for unavailable/auth-missing cases and sanitized errors.
- Manifest and package validation updated, including a check that `promptFuel.liveQuotaEnabled` defaults to `true`.
- `.vscodeignore` updated for package contents.
- README and contributor docs updated for live quota behavior, snapshot imports, source modes, privacy boundaries, and current validation workflows.
- Smoke coverage expanded for live quota status formatting, explicit opt-out, unavailable/error/stale states, remaining percentages, reset countdown labels, dashboard tabs, local-history windows, source modes, snapshot imports, CSP nonce checks, provider window parsing, and local history not masking live quota states.

**Scope notes:**

- PromptFuel still does not provide its own provider auth UI.
- Live quota can remain unavailable when provider quota data, existing provider auth, or provider endpoints are not available.
- Local history and imported snapshots remain aggregate-only and do not expose prompts, responses, transcripts, raw JSONL, file paths, usernames, machine names, secrets, or tokens.
- Dashboard charts, notifications, additional providers, and Marketplace publish automation remain post-MVP.

## 0.3.0

Dashboard with local usage history overview and per-provider cards. Status bar shows aggregate token counts with tooltip. Auto-refresh scheduler polls at configurable interval.

**Included in this release:**

- `src/panel/dashboardPanel.ts` — webview panel host for the dashboard
- `src/panel/dashboardModel.ts` — dashboard state model (local history snapshots, provider cards)
- `src/panel/dashboardHtml.ts` — dashboard HTML with CSP nonce, style CSP, message listener
- Dashboard refresh button wired to re-query local data
- `src/providers/claudeLocal.ts` — safe local Claude session parsing (aggregate usage metadata only)
- `src/providers/codexLocal.ts` — safe local Codex session parsing (aggregate usage metadata only)
- `src/providers/claudeUsageParser.ts` — Claude usage log parser
- `src/providers/codexUsageParser.ts` — Codex usage log parser
- `src/providers/readProviders.ts` — provider reader registry
- `src/core/providerReader.ts` — abstract provider reader interface
- `src/core/usageAggregate.ts` — aggregate usage types and merge logic
- `src/core/statusModel.ts` — status bar model with aggregate reader data
- `src/core/statusTooltip.ts` — status bar tooltip generation
- `src/core/refreshScheduler.ts` — auto-refresh scheduler with config reactiveness and dispose lifecycle
- `src/core/formatQuota.ts` — updated for aggregate states
- `src/core/quotaTypes.ts` — extended for aggregate usage
- `src/extension.ts` — dashboard command, status bar wiring, refresh command, auto-refresh lifecycle
- `src/config.ts` — config loader extended for refresh interval
- `src/core/configDefaults.ts` — defaults for `refreshIntervalSeconds`
- `package.json` — `promptFuel.refreshIntervalSeconds` setting
- `scripts/smoke-providers.cjs` — smoke tests for provider reader and usage parsing
- `scripts/smoke-core.cjs` — extended smoke tests for dashboard and scheduler
- `.vscodeignore` — updated for webview assets
- `assets/icon.png` — updated extension icon

**Scope notes:**

- Dashboard shows local history only. Cloud snapshots, authenticated provider data, and quota remaining are not yet included.
- Aggregate counts only. No prompts, responses, transcripts, raw JSONL, file paths, usernames, or machine names are displayed or stored.

## 0.2.0

Core model/config foundation. Provider usage import is not yet implemented.

**Included in this release:**

- `src/core/providers.ts` — provider IDs (`claude`, `codex`), labels, `isKnownProvider` guard
- `src/core/quotaTypes.ts` — quota window IDs (`5h`, `7d`), labels, `ProviderQuotaState` type
- `src/core/configDefaults.ts` — pure config defaults (no VS Code dependency; smokeable)
- `src/core/formatQuota.ts` — status bar text for `no-data`, `disabled`, `unknown` states
- `src/config.ts` — VS Code config loader under `promptFuel.*`
- `src/dataFolder.ts` — data folder path helper wrapping `context.globalStorageUri`
- `src/extension.ts` — status bar item wired with placeholder no-data status; refresh command updates bar; open data folder uses real extension storage URI
- `scripts/smoke-core.cjs` — pure-logic smoke tests (no VS Code dependency) covering provider validation, quota window labels, status text formatting, and config defaults
- `package.json` — added `promptFuel.refreshIntervalSeconds` setting; added `smoke:core` script

## 0.1.0

Initial skeleton. Marketplace identity reserved; extension is unpublished pending provider import implementation.

**Included in this release:**

- Extension scaffolding and TypeScript compilation pipeline
- Three registered commands (registered, placeholder output): `promptFuel.openDashboard`, `promptFuel.refresh`, `promptFuel.openDataFolder`
- Initial `promptFuel.enabledProviders` setting
- Marketplace metadata: icon, categories, gallery banner, keywords, repository/bugs/homepage links
- Manifest validation script (`npm run validate:manifest`)
- CI workflow: compile, lint, validate manifest, package VSIX
- `SUPPORT.md` and `SECURITY.md` included in VSIX

Provider usage import (Claude, Codex) is not yet implemented.
