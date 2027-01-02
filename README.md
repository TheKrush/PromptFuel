<p align="center">
  <img src="docs/images/promptfuel-readme-banner.png" alt="PromptFuel. Know how much fuel you have.">
</p>

# PromptFuel

**Know how much fuel you have.** Track AI coding assistant usage history and live quota status from the VS Code status bar.

## Install

Download the `prompt-fuel-<version>.vsix` attached to a [GitHub release](https://github.com/TheKrush/PromptFuel/releases), then run **Extensions: Install from VSIX...** in VS Code. You can also build it yourself with `npm install` and `npm run package`. Requires VS Code 1.94 or newer.

PromptFuel works with Claude and Codex accounts you are already signed in to, and optionally with Antigravity on Windows, on the machine where the VS Code extension host runs (including remote hosts such as WSL or SSH, which have their own sign-ins and state). Provider quota endpoints are unofficial and can change.

## Features

- **Unified source configuration** — a non-empty `promptFuel.sources` object is the complete source set. It replaces the default local Claude and Codex entries; omitted sources are not added automatically.
- **Live quota first** - the status bar and dashboard prioritize live 5h/7d quota when provider auth state and provider APIs are available.
- **Antigravity allowances (optional, Windows)** - the Gemini and Claude/GPT pools of a signed-in Antigravity CLI, as two separate sources that are never mixed with Claude or Codex.
- **OpenCode consumption (optional)** - totals that OpenCode recorded on this machine, in a dashboard tab of their own. They are never added to any subscription.
- **Status bar density** - choose the standard full-label display, compact short-label display, or summary attention display with `promptFuel.statusBarDensity`.
- **Usage overview** - **PromptFuel: Show Usage Overview** lists every source's windows, next reset, and credit balances in one quick pick, worst first; bind the status bar click to it with `promptFuel.statusBarClickAction`.
- **Codex and Claude live quota support** - PromptFuel can attempt live quota reads for configured providers from existing provider auth state.
- **Safe stale states** - when a live quota refresh fails after a prior success, PromptFuel can show cached/stale quota instead of raw errors, and says why the refresh failed: for example an expired sign-in, missing credentials, a rate limit or a network problem.
- **Local history secondary** - local Claude and Codex aggregate history remains visible in the dashboard and tooltip, but does not replace live quota as the primary status.
- **Dashboard tabs** - the dashboard includes Overview, Claude, Codex, Antigravity, OpenAI Analytics, OpenCode, Refills, and Bonus Fuel tabs, showing optional provider and consumption tabs only when their sources or settings are enabled. Provider tabs and overview cards show Codex credit balances with the balance's own observed time (marked stale when old), independent of quota freshness. The OpenAI Analytics tab shows provider-reported ChatGPT analytics separately from local session totals; it needs the Codex source for data and shows an unavailable state otherwise.
- **Combined dashboard usage by default** - Overview uses local history plus compatible machine snapshots when snapshot reading is enabled.
- **Range-driven history** - the History range controls the chart, summary cards, usage distribution, and model distribution below it.
- **Machine snapshots** - write a sanitized machine snapshot locally, optionally copy it to a shared snapshot folder, and read compatible snapshots from that folder.
- **Cross-machine imports** - read compatible snapshot files from other installs. Without `promptFuel.sources`, discovered machines are shown automatically; once it is set, only the remote sources listed there are shown.
- **Manual and auto refresh** - run **PromptFuel: Refresh Now** on demand, or use the configurable auto-refresh interval. 2 minutes is a good setting for fresh readings; 1 minute is often rate limited.
- **Gauge overview and sidebar** - remaining allowance, reset times, extra usage and credits at a glance, in the dashboard and in the optional Fuel sidebar view.
- **Fuel sidebar** - a persistent monitoring view for every enabled local and imported source: graphical progress bars, reset countdowns and reset times, Claude extra usage, and Codex credit balances with their own freshness, grouped by source with expansion that survives reloads.
- **Honest freshness** - a `~` after a percentage marks a reading that is old or was not measured; the tooltip shows the age of each source.
- **Refills** - see scheduled resets and the refills live readings actually confirmed, with optional notifications for 5-hour and weekly windows.
- **Bonus Fuel (optional)** - public announcements of extra or early quota resets, from [QuotaResets](https://quotaresets.com/).
- **Agent Instructions** - copy a short block that teaches your coding agent to read how much allowance is left and pace its work.
- **Graphical settings and setup guide** - run **PromptFuel: Settings** or **PromptFuel: Setup Guide**.

## Screenshots

Screenshots use the default dark theme and made-up demo data.

### Dashboard overview

Remaining allowance and reset times per source, then today's usage and the token trend.

![PromptFuel dashboard Overview tab: next refill and latest observed refill; remaining-allowance gauges with reset times for local Claude, Codex, Antigravity Gemini and Claude/GPT pools, plus imported laptop sources; today's messages, tokens, cache and API-equivalent estimate; and a one-month token trend chart colored by model](docs/images/promptfuel-dashboard-overview.png)

### Status bar quota monitor

See quota state from the VS Code status bar, including local providers and configured snapshot sources.

`promptFuel.statusBarDensity` selects the presentation:

| Density | Healthy source | Source that needs attention | 5h window missing |
| --- | --- | --- | --- |
| `standard` | Full label, every window, reset countdowns | The same | `5h missing` |
| `compact` | `shortLabel` and a percentage per window | The same | `5h ?` |
| `summary` | `shortLabel` and one colored dot | `shortLabel`, the worst window's percentage and its countdown | `5h missing` |

A source is healthy when both of its windows are current and at least 50% remains in the worse one. Only the 7d and 5h windows decide this, in every density and in the sidebar and dashboard: Claude extra usage and other meters never change a source's color, order or headline. In summary density extra usage is added at the end, as in `C 🟢 · Extra 19%`.

A window that the provider should report but did not is marked as missing, and the tooltip explains it. A window that your account does not have, or that the provider turned off, is left out and is not a problem.

The Claude extra usage meter can be left out of compact and summary density with `promptFuel.statusBarCompactShowExtraUsage`, and Codex credit balances with `promptFuel.statusBarCompactShowCredits`. Both are on by default, and neither affects standard density, tooltips, or the dashboard. An extra usage allowance that was never used is not shown; one that is used up is. Sources follow `promptFuel.sources` order and windows always render 7d before 5h. Hiding a source from the status bar with its `statusBar` field only hides display: collection, notifications, sync, and dashboard visibility are unaffected.

![PromptFuel status bar and tooltip: 7d and 5h remaining percentages, countdowns and reset times for Claude, Codex and an imported Codex laptop source, with Dashboard, Refresh, Agent Instructions and Settings links](docs/images/promptfuel-status-bar-tooltip.png)

### Fuel sidebar

The Fuel view is a persistent monitoring surface for every enabled local and imported source, designed to stay open in the primary or secondary sidebar. Each source is a collapsible group with its configured label, a headline from the worse of its 7d and 5h windows, and one row per quota window or usage meter: a graphical progress bar, the remaining percentage, the reset countdown (with the absolute reset time on hover), and a `~` mark when a reading is old or was not measured. Claude extra usage appears as its own row, Codex sources carry their credit balance with the balance's own observation time (stale balances are marked, never hidden while known), and unavailable windows render as an explicit unknown rather than zero.

Sources follow `promptFuel.sources` order and labels; a source hidden from the status bar with its `statusBar` field still appears in the sidebar, because that setting controls status bar presentation only. Each source also has an independent `sidebar` field for Fuel sidebar visibility, and the local/imported tag can be hidden for all sources with `promptFuel.sidebarShowSourceTags` (on by default). The Extra usage row is labeled `Extra` to fit narrow layouts, with the full description on hover. The sidebar renders from the same shared state as the status bar and dashboard: opening or revealing it never triggers a provider request, and updates arrive through the normal refresh pipeline. Expansion preferences persist across hides, reopens, and VS Code reloads. The footer keeps Refresh, Dashboard, and Settings actions one click away — Settings opens the graphical PromptFuel settings page — and the status bar click action is configurable with `promptFuel.statusBarClickAction`.

<img src="docs/images/promptfuel-fuel-sidebar.png" width="340" alt="PromptFuel Fuel sidebar: collapsible remaining-allowance groups with progress bars, countdowns, local and imported tags, Claude Extra usage and Codex credit balance across Claude, Codex, Antigravity pools and imported laptop sources">

### Antigravity & OpenCode tabs

When `antigravity-gemini` or `antigravity-claude-gpt` is enabled on Windows, the Antigravity tab shows live 5-hour and weekly allowance pools from the local Antigravity CLI alongside any imported Antigravity pool snapshots, kept separate from direct Claude and Codex subscriptions.

![PromptFuel Antigravity tab: live local AGY Gemini and AGY Claude/GPT 5-hour and 7-day allowance cards alongside an imported AGY Gemini laptop pool card](docs/images/promptfuel-antigravity.png)

When `promptFuel.opencode.enabled` is turned on, the OpenCode tab shows read-only aggregate session, token, and recorded-cost totals from the local OpenCode SQLite database (`node:sqlite`), without mixing those totals into subscription allowances or machine snapshots.

![PromptFuel OpenCode tab: read-only aggregate session counts, input/output/reasoning/cache token totals, recorded cost and observation range from the local OpenCode SQLite database](docs/images/promptfuel-opencode.png)

### Model distribution

Break down usage by provider and model, with token share, estimated API-equivalent cost, and configured rate-per-1M values.

![PromptFuel model distribution chart and table: provider, model, tokens, share, estimated API cost and rate per 1M for five Claude and Codex models](docs/images/promptfuel-model-distribution.png)

### Refills & Bonus Fuel

The Bonus Fuel tab displays only the non-empty buckets currently present in the QuotaResets feed (`Potentially available`, `Check availability` when eligibility or expiration is not fully stated in the public feed, or `Upcoming`, with `History` and `Dismissed` sections collapsed when present).

![PromptFuel Refills tab: upcoming resets across local Claude, Codex, Antigravity pools and imported laptop schedules, plus observed live Claude and Codex refills with used percentages before and after](docs/images/promptfuel-refills.png)

![PromptFuel Bonus Fuel tab: two example announcements listed under Potentially available, each with its plans, expiry date and a Check account button, and QuotaResets named as the source](docs/images/promptfuel-bonus-fuel.png)

### Settings

The page opens with the status bar, display and source controls shown here. Below them are the refresh interval, refill notifications, Bonus Fuel, OpenCode telemetry, usage meters, snapshot sharing and combined machine history.

![Top of the PromptFuel Settings page: status bar density and click action, then visibility and label controls for local Claude, Codex and Antigravity sources and for imported laptop sources, with sources found in the shared folder ready to add](docs/images/promptfuel-settings.png)

### Agent Instructions

![PromptFuel Agent Instructions page: compact snapshot folder, machine, provider and allowance choices, remaining-percentage thresholds, a preview of the instruction text and a Copy Agent Instructions button](docs/images/promptfuel-agent-instructions.png)

## Privacy & Data

- **Local history stays local.** Live quota reads may contact provider services using existing provider auth state for sources enabled in `promptFuel.sources`.
- **Sources are opt-in by individual source.** Each entry in a non-empty `promptFuel.sources` object can be independently enabled or disabled; omitting a source removes it from the configured set.
- **No raw prompts, responses, or transcripts are collected or displayed.**
- **No secrets, tokens, or API keys are stored by PromptFuel.**
- **No telemetry** is sent by PromptFuel.
- Local history parsing uses aggregate metadata only.
- Snapshot files are sanitized JSON; safe machine/source labels may be displayed, while local paths, filenames, usernames, and raw provider payloads are not product data.
- Live quota reads use existing provider OAuth state when available; PromptFuel does not provide its own auth UI.
- You can inspect PromptFuel's extension storage via **PromptFuel: Open Data Folder**.
- Refill history is kept locally (up to 200 entries or 90 days) and contains only percentages and times, no account identifiers.
- **Bonus Fuel is off by default.** When you enable it, PromptFuel requests `https://quotaresets.com/api/v1/events.json` about every 30 minutes and sends no usage or account data. Announcements are public reports, not statements about your account. Source: QuotaResets.
- **Agent Instructions** only copies text to your clipboard. PromptFuel never edits instruction files or runs agents. The copied text contains the snapshot folder path, which can include your user name.

### What PromptFuel reads and contacts

When live quota is enabled for a provider, PromptFuel reads that provider's existing auth file to obtain a bearer token, then contacts that provider's usage endpoint. No additional sign-in is required and PromptFuel does not store credentials.

#### Claude

- Reads: `~/.claude/.credentials.json` (or `$CLAUDE_CONFIG_DIR/.credentials.json` when that environment variable is set; the same directory provides the `projects/` tree scanned for local Claude history)
- Contacts: `api.anthropic.com/api/oauth/usage`

#### Codex

- Reads: `~/.codex/auth.json`, or `$CODEX_HOME/auth.json` when the `CODEX_HOME` environment variable is set to a non-empty value (the same selected home provides the `sessions/` tree scanned for local Codex history)
- Contacts: `chatgpt.com/backend-api/wham/usage`. When the response reports at least one OpenAI credit, the status bar and tooltip show the balance. Shared snapshots include it; a filesystem failure can leave an outdated balance in a snapshot until the next refresh. In compact and summary density the balance is shown by default and can be disabled with `promptFuel.statusBarCompactShowCredits`; a balance whose own observation is stale is shown with a `~` mark (for example ` · ~120cr`) rather than unmarked, and the tooltip and dashboard still show the detailed balance and age.
- Also contacts for the OpenAI Analytics dashboard tab (same bearer token, read-only, throttled to at most one fetch every 10 minutes; choosing a different date range fetches immediately, and re-requesting the same range is limited to once every 30 seconds):
  - `chatgpt.com/backend-api/wham/usage/plan_limit_history?days=N`
  - `chatgpt.com/backend-api/wham/usage/daily-token-usage-breakdown?start_date=…&end_date=…&group_by=day`
  - `chatgpt.com/backend-api/wham/analytics/daily-workspace-usage-counts?start_date=…&end_date=…&group_by=day&workspace_user=true`

PromptFuel sends each provider's own bearer token only to that provider's endpoint — no credentials are forwarded to any third party. The token is not persisted; only sanitized quota fields (window usage counts and reset times) are written to the extension's local cache, and the OpenAI Analytics cache stores only sanitized provider-reported usage fields (percentages, token counts, dates, statuses) — never the token or account identifier. Analytics results are shown in their own dashboard tab and are never added to the locally scanned Codex session totals.

OpenAI Analytics is local to the configured Codex account; existing shared snapshots do not publish Analytics, so they cannot supply a combined account view. Daily attribution shows each value as a share of the selected day; daily shares are not combined into selected-range token shares. API-equivalent estimates for Analytics remain unavailable because absolute token categories by model are not established; provider credits are not verified as monetary costs, and coverage of ChatGPT Instant is unverified. These limitations do not affect separate estimates based on supported local history.

These are unofficial, undocumented usage endpoints. They are not part of any public API contract and may change, be rate-limited, or become unavailable without notice. PromptFuel treats a failed quota read as a non-error and falls back to cached or local-history values; a failed analytics endpoint degrades only its own dashboard section and never affects the Codex or Claude dashboards.

#### Antigravity (off by default, Windows only)

- Runs: `%USERPROFILE%\.gemini\bin\agy.exe usage --json`, the installed Antigravity CLI, and only while `antigravity-gemini` or `antigravity-claude-gpt` is enabled in `promptFuel.sources`. No other program or location is tried.
- PromptFuel does not read Antigravity's credentials and does not contact its servers itself. The CLI uses its own sign-in.
- Only the remaining allowance and reset time of each pool are kept. The rest of the answer is discarded. A check that takes longer than 15 seconds is stopped, and other sources never wait for it.

#### OpenCode (off by default)

- Reads: `~/.local/share/opencode/opencode.db`, or the file named by `OPENCODE_DB`, and only while `promptFuel.opencode.enabled` is on. The database is opened read-only.
- Only totals are read: numbers of sessions, token counts, recorded cost and the first and last session time. Titles, messages and paths are not read, and nothing is sent anywhere or written to snapshots.
- Requires a VS Code version whose extension host includes `node:sqlite`; otherwise the tab says that it is unavailable.

#### Isolated VS Code environments and `CODEX_HOME`

PromptFuel resolves the Codex home from the `CODEX_HOME` environment variable when it is set to a non-empty value; otherwise the historical `~/.codex` default applies, so existing installs behave exactly as before. The selected home consistently drives Codex session scanning, correlated day-bucket accounting, session file watchers, authenticated Codex quota, and OpenAI Analytics authentication. A configured home that is missing or unreadable degrades to a safe not-configured state — PromptFuel never silently falls back to another environment's default home.

When `CODEX_HOME` points somewhere other than `~/.codex`, the status tooltip shows that path. If you expect it and it is missing, the environment's launcher did not set `CODEX_HOME` and PromptFuel is using the default.

Experimental support for separate Claude Code installations using `CLAUDE_CONFIG_DIR`. Validated with isolated synthetic directories; simultaneous live accounts have not yet been tested. Standard Claude installations remain fully supported. It works the same way as `CODEX_HOME`: it selects the sessions, credentials and quota cache, and the tooltip shows it when it is not `~/.claude`. Set it in the environment VS Code starts from; a value set only in Claude Code's own settings does not reach PromptFuel. A custom status line or hook that writes PromptFuel's `claude.json` for a non-default directory must include `"claudeConfigDir": "<that directory>"`, or the file is ignored (omit the field for the default). As with Codex, give each Claude directory its own VS Code user-data directory and machine label: history archived under a label stays with that label even if you later point it at a different directory.

To run two independent Codex environments on one machine (for example a primary VS Code install and an isolated secondary install):

- Give each VS Code environment its own `CODEX_HOME`, set by that environment's launcher before VS Code starts, and its own VS Code user-data directory. Each PromptFuel instance then scans and authenticates against its own Codex home while its state, caches, and archives stay in that instance's own storage.
- Set a distinct `promptFuel.snapshot.machineLabel` on each environment when snapshot writing is enabled. The label is the logical machine identity; hostnames are never used. Separate homes can use the same account or different accounts. Keep distinct accounts' quota separate; `promptFuel.snapshot.foldedMachines` is for machines that share the same accounts and whose histories should be combined.
- Optionally point both environments at the same `promptFuel.snapshot.path` folder to view the two labeled sources side by side, or leave it unset for fully independent views. Snapshot aggregation is unchanged: each label stays its own source unless an explicit fold says otherwise.
- If an environment should monitor only Codex, configure `promptFuel.sources` accordingly. A non-empty object is the complete source set, so omitting or disabling `claude` means PromptFuel does not scan Claude history, watch Claude session files, read Claude credentials, or publish Claude usage in that environment.

## Commands

| Command | Title |
| --- | --- |
| `promptFuel.openDashboard` | PromptFuel: Open Usage Dashboard |
| `promptFuel.refresh` | PromptFuel: Refresh Now |
| `promptFuel.showUsageOverview` | PromptFuel: Show Usage Overview |
| `promptFuel.openDataFolder` | PromptFuel: Open Data Folder |
| `promptFuel.upgradeSnapshotFiles` | PromptFuel: Validate Snapshot Files for Compatibility |
| `promptFuel.showAvailableUsageMeters` | PromptFuel: Show Available Usage Meters |
| `promptFuel.agentInstructions` | PromptFuel: Agent Instructions |
| `promptFuel.openSettings` | PromptFuel: Settings |
| `promptFuel.setup` | PromptFuel: Setup Guide |

Two further commands, `promptFuel.bonusFuel.getNotificationOwnership` and `promptFuel.bonusFuel.importState`, are hidden from the Command Palette. They let another notifier for the same feed hand its announcements over without duplicates.

## Refills

A refill is recorded only when a live reading from Claude or Codex confirms it; cached, local-session, Antigravity, and imported values never do. A reset time that has passed is shown as due until a live reading confirms the new window. Antigravity pools and imported machines show scheduled reset times only. Notifications are off by default (`promptFuel.refills.notifyFiveHour`, `promptFuel.refills.notifySevenDay`) and can be muted per window from the Refills tab.

Bonus Fuel is a separate opt-in public announcement feed from QuotaResets (`promptFuel.bonusFuel.enabled`, off by default). It never reads local account telemetry or Antigravity state; when `promptFuel.bonusFuel.providers` is empty, it follows whichever of OpenAI Codex and Anthropic Claude are enabled in `promptFuel.sources` (select Google Gemini or other feed providers explicitly in Settings or `promptFuel.bonusFuel.providers`).

## Agents and other tools

With `promptFuel.snapshot.enabled` on, PromptFuel also writes a [compact snapshot](docs/compact-snapshot.md): a small file of current measurements that agents and scripts can read. **PromptFuel: Agent Instructions** generates matching instructions with your own thresholds. Other tools can consume that file, but neither PromptFuel nor such a tool requires the other.

## Machine Snapshots

PromptFuel can write a sanitized snapshot for the current machine and read compatible snapshots from a configured folder. Shared snapshots do not expose local paths.

Set `promptFuel.snapshot.path` to a local or shared folder that contains compatible `*-latest.json` snapshot files. When the setting is empty, PromptFuel uses its default local snapshot/state behavior. When the setting is present, PromptFuel reads compatible snapshots from that folder. While `promptFuel.sources` is unset (or empty), remote machine sources found in the snapshot payloads are shown automatically; once it is set, only the sources listed there are shown, so a file left behind by another machine does not appear unless you list it.

Run `PromptFuel: Validate Snapshot Files for Compatibility` to check configured snapshot files and report compatible files or validation errors. The command keeps the historical `promptFuel.upgradeSnapshotFiles` command ID for backward compatibility and does not modify or migrate snapshot files.

Enable `promptFuel.snapshot.enabled` to write this machine's sanitized snapshot under PromptFuel's internal storage. If `promptFuel.snapshot.path` is set, the same sanitized latest snapshot and archive data are also copied to that folder. Set `promptFuel.snapshot.machineLabel` to a safe label such as `desktop`, `laptop`, `workstation`, or `build-agent`; this label is included in the snapshot payload and can appear in supported dashboard/status surfaces. Move existing workspace snapshot settings to user settings on each machine to keep sharing enabled. Use a dedicated folder controlled by trusted writers. Reserve the .promptfuel-tmp. prefix for staging. Monthly archives keep each day's fullest record: a day is never replaced by a smaller scan of the same day (for example after provider transcripts were removed), and an archive file that cannot be read or validated is left untouched, with a note in the PromptFuel log. To let PromptFuel recreate it, move or rename such a file out of the `YYYY-MM.json` path (user `.bak` and `.tmp` backups are preserved; automated cleanup removes only expired `.promptfuel-tmp.*` staging files).

### Easiest Remote Machine Setup

The easiest way to see remote-machine usage is to point every machine at the same shared snapshot folder with `promptFuel.snapshot.path`.

This folder can be any user-owned sync location, such as OneDrive, Google Drive, Dropbox, Syncthing, a network share, or another folder you already sync between machines. PromptFuel does not provide or require a hosted sync service.

On each machine, enable `promptFuel.snapshot.enabled`, set a safe `promptFuel.snapshot.machineLabel`, and set `promptFuel.snapshot.path` to that shared folder. Each machine writes its sanitized latest snapshot there, and the other machines discover it automatically.

Snapshots are aggregate-only JSON files. They may contain provider quota windows, safe daily history buckets, and model breakdowns for `claude` and/or `codex`, and the remaining Antigravity allowances; they must not include prompts, responses, transcripts, raw provider payloads, secrets, auth tokens, local paths, usernames, or source filenames.

Minimal machine snapshot example:

```json
{
  "schemaVersion": 1,
  "writerVersion": "0.8.0",
  "generatedAtEpochMs": 1767225600000,
  "machineLabel": "desktop",
  "providerUsage": [
    {
      "provider": "claude",
      "sourceLabel": "Claude",
      "sevenDayUsedPercent": 40,
      "fiveHourUsedPercent": 20,
      "lastUpdatedEpochMs": 1767225600000,
      "stale": false,
      "source": "localSession",
      "sourceConfidence": "apiEquivalentEstimate"
    }
  ]
}
```

Malformed snapshot files, unsupported schema versions, unknown providers, private source fields, raw paths, and secret-like payloads are ignored. Snapshot recent-window totals and history buckets are used only when the snapshot provides safe compatible fields.

Two optional fields were added in 1.1.0. Older versions ignore both:

- `notOfferedWindows` in a `providerUsage` entry lists windows (`"7d"`, `"5h"`) that the account does not have, so that another machine does not report them as missing.
- `quotaPools` lists the Antigravity pools of the machine, with a percentage, reset time, observation time and stale mark for each window. They are kept apart from `providerUsage`, so no version can mistake them for Claude or Codex. If a machine still runs an older PromptFuel under the same label, its writes leave the pools out until the newer one writes again.

### Remote Machine Sources

When `promptFuel.snapshot.path` points to a shared folder, PromptFuel reads compatible snapshots from other machines. List the remote sources you want as `machine/provider` entries in `promptFuel.sources` to control what appears in the dashboard and status bar; with no `promptFuel.sources` set, all of them are shown.

**Settings:**

- `promptFuel.sources` — complete source configuration. A non-empty object replaces the default local source set, so include `claude` and `codex` entries when you want to keep local providers. Each key is a source ID (e.g. `claude`, `codex`, `desktop/codex`, or `desktop/antigravity-gemini`). Controls enablement, display labels, and status bar visibility via `enabled`, `label`, `shortLabel`, `statusBar`, and `sidebar` fields.

You can also do this without editing JSON: **PromptFuel: Settings** lists the sources found in the shared folder with an **Add** button each, can add a machine that has not written a snapshot yet, and removes imported sources again.

> Warning: An empty `promptFuel.sources` object uses the default local providers. Within a non-empty source object, omit a local provider or include it with `"enabled": false` to disable it. Omitted local providers are not added automatically.

**Worked example:**

1. Machine **desktop** has `promptFuel.snapshot.enabled: true` and `promptFuel.snapshot.machineLabel: "desktop"`. It writes sanitized snapshots to the shared folder.
2. Machine **laptop** has `promptFuel.snapshot.path` set to the same shared folder. It discovers `desktop-latest.json` automatically.
3. On the laptop, configure the complete source set in `promptFuel.sources`, keeping local Claude and Codex alongside the desktop sources:
   ```json
   "promptFuel.sources": {
     "claude": { "enabled": true, "label": "Claude", "shortLabel": "C", "statusBar": true },
     "codex": { "enabled": true, "label": "Codex", "shortLabel": "X", "statusBar": true },
     "desktop/claude": { "enabled": true, "label": "Claude Home Desktop", "shortLabel": "CH", "statusBar": true },
     "desktop/codex": { "enabled": true, "label": "Codex Home Desktop", "shortLabel": "XH", "statusBar": false }
   }
   ```
   This keeps local Claude and Codex enabled, shows the desktop's Claude in both the dashboard and status bar, and its Codex in the dashboard only.
4. The `label` field provides friendlier display names instead of raw machine labels.

Remote sources appear alongside local providers in the dashboard with a "snapshot-backed" indicator showing their age. An Antigravity reading keeps its own time: it is marked as old when it is, even if the snapshot file is new.

### Folding Machines That Share Accounts

When several physical machines use the same Claude and Codex accounts, `promptFuel.snapshot.foldedMachines` counts the archived history of the extra machines as part of one logical machine instead of showing them as separate dashboard sources:

```json
"promptFuel.snapshot.foldedMachines": { "laptop": "desktop" }
```

The key is the folded machine's exact `promptFuel.snapshot.machineLabel` as written in its archive files (labels are matched exactly, case included; the archive folder name is the label with unsafe characters replaced by `_`); the value is the destination machine's exact label. Both machines' archives must be in the shared snapshot folder. Set the same mapping on every machine that should show the combined totals; each viewer then attributes the usage identically.

- Folding is applied only when dashboard and status views are built. It adds usage by provider, date, model, and token category, plus message and turn counts, and never writes folded totals into any archive, snapshot, or history cache. API-equivalent costs are computed from the combined model and token totals as usual.
- A folded machine is hidden as an independent source (including from remote quota groups and `promptFuel.sources` selections) and its quota percentages and allowances are never combined.
- The folded machine's archive is read as that machine's own history: for each date PromptFuel uses the fullest bucket it finds (by token total, then activity), never the sum of duplicates. Re-copying the same export changes nothing, an updated export with larger days supersedes the earlier one, and a smaller or partial export never reduces a day that a fuller one already provides. Folds that cannot take effect (for example a destination label that matches no machine) are reported in the PromptFuel log.
- A label can be a fold source or a fold destination, never both; self-references, chains, cycles, conflicting destinations, and a machine's own label as a source are ignored (with a note in the PromptFuel log).
- Removing the mapping restores the original totals. Nothing needs to be migrated back.
- The shared snapshot folder is trusted input. An archive file is attributed by the `machineLabel` written inside it, so anyone who can write to that folder can add usage to a folded machine; folding makes such data indistinguishable from the destination machine's own history. A folded bucket with any field above an upper limit is ignored so combined totals stay finite. If more than 240 archive files exist, the reader's existing cap applies and some archives may not load.

Before replacing a previously imported archive file with an updated export, run `node scripts/check-fold-import.cjs --candidate <new export> --existing <imported file>` (from a repository checkout, after `npm run compile`) to confirm the update is newer and does not shrink or drop already-imported usage, including per token category and per model. It accepts files or flat `YYYY-MM.json` directories, exits non-zero for unsafe or invalid input (including a mistyped `--existing`), and never writes.

## Current Limitations

- Live quota can be unavailable when provider quota data, provider auth state, or provider endpoints are unavailable.
- PromptFuel does not include its own provider sign-in flow.
- Antigravity is supported on Windows only, shows live allowances and scheduled reset times only, and has no usage history or confirmed refill detection.
- OpenCode totals cover everything recorded so far in the local SQLite database (`node:sqlite`), without a daily or per-model breakdown, and are not exported in machine snapshots.
- Separate Claude Code directories via `CLAUDE_CONFIG_DIR` remain experimental (validated with isolated synthetic directories; simultaneous live accounts have not yet been tested).
- Additional providers, in-dashboard snapshot upload, and Marketplace publish automation are not supported.
- Snapshot files are read from `promptFuel.snapshot.path`; there is no in-dashboard upload flow yet.
- Local history and snapshots are aggregate-only and may not include every provider-side detail.

## Settings

| Setting | Description | Default |
| --- | --- | --- |
| `promptFuel.sources` | Complete source configuration. A non-empty object replaces the default local source set; include `claude` and `codex` entries to keep them enabled. Add `antigravity-gemini` and `antigravity-claude-gpt` for Antigravity. An empty object uses the defaults. Each entry supports `enabled`, `label`, `shortLabel`, `statusBar`, and `sidebar` fields. | `{ "claude": { "enabled": true, "label": "Claude", "shortLabel": "C", "statusBar": true }, "codex": { "enabled": true, "label": "Codex", "shortLabel": "X", "statusBar": true } }` |
| `promptFuel.refreshIntervalMinutes` | Minimum interval in minutes for periodic refresh (local scanning and authenticated quota). | `5` |
| `promptFuel.statusBarDensity` | Status bar label density: `standard` uses full source labels and reset countdowns; `compact` uses source `shortLabel` values and compact quota windows; `summary` shows a healthy source as its `shortLabel` and a dot, and gives detail only for sources that need attention. | `"standard"` |
| `promptFuel.statusBarClickAction` | What clicking the PromptFuel status bar item opens: `dashboard` (the established behavior) or `overview` (a quick pick of every source's windows, next reset, and credit balances, with refresh and density actions). | `"dashboard"` |
| `promptFuel.sidebarShowSourceTags` | Show the local/imported tag next to each source in the Fuel sidebar. On by default; disable for a more compact header. Presentation only. | `true` |
| `promptFuel.statusBarCompactShowCredits` | Show the OpenAI credit balance suffix in compact and summary status bar density for local and imported Codex sources. On by default; disable to omit the suffix from those tiers. Standard density always shows it. A balance whose own observation is stale is shown with a `~` mark (for example ` · ~120cr`) instead of unmarked. Presentation only: acquisition, tracking, tooltip details, and the dashboard are unaffected. | `true` |
| `promptFuel.statusBarCompactShowExtraUsage` | Show the Claude extra usage meter in compact and summary status bar density. On by default; disable to omit the meter from those tiers. Standard density, the tooltip, and the dashboard always keep the meter, and the global `promptFuel.showExtraUsage` setting still applies everywhere. Presentation only. | `true` |
| `promptFuel.opencode.enabled` | Show the OpenCode consumption tab. The local OpenCode database is read, read-only, only while this is on. | `false` |
| `promptFuel.weekStartsOn` | First day of week for the historical "By Day of Week" breakdown. Affects display order only; totals and percentages are unaffected. | `"sunday"` |
| `promptFuel.snapshot.enabled` | Enable sanitized machine snapshot writing (user/machine settings only) | `false` |
| `promptFuel.snapshot.machineLabel` | Safe machine label included in snapshot payload and filename (user/machine settings only) | `""` |
| `promptFuel.snapshot.foldedMachines` | Maps folded machine labels to the machine they contribute to (for example `{ "laptop": "desktop" }`). History-only, derived at view time; hides the folded machine as a separate source. | `{}` |
| `promptFuel.snapshot.path` | Optional shared folder for reading compatible snapshots and copying this machine's written snapshot (user/machine settings only; must be an absolute directory path or `~/...` subfolder) | `""` |
| `promptFuel.showExtraUsage` | Show the Extra usage meter in the status bar, tooltip, and dashboard when a provider reports one. Applies to any provider that reports an extra usage meter, not only Claude. | `true` |
| `promptFuel.visibleUsageMeters` | Generic provider usage meters to display, listed by normalized meter ID. Empty hides all generic meters; `"*"` shows every generic meter currently reported. | `[]` |
| `promptFuel.refills.notifyFiveHour` | Notify when a 5-hour window refill is confirmed | `false` |
| `promptFuel.refills.notifySevenDay` | Notify when a weekly window refill is confirmed | `false` |
| `promptFuel.refills.fiveHourMinimumUsedPercent` | Minimum used before a 5-hour refill is worth a notification | `50` |
| `promptFuel.refills.sevenDayMinimumUsedPercent` | Minimum used before a weekly refill is worth a notification | `1` |
| `promptFuel.bonusFuel.enabled` | Read public reset announcements from QuotaResets (user settings only) | `false` |
| `promptFuel.bonusFuel.notifications` | Popup alerts and expiry reminders for Bonus Fuel (user settings only) | `false` |
| `promptFuel.bonusFuel.providers` | Announcement providers to follow; empty follows enabled sources | `[]` |
| `promptFuel.bonusFuel.expiryReminderDays` | Days before a banked offer expires to remind | `[7, 1]` |
| `promptFuel.bonusFuel.intervalMinutes` | Minutes between feed checks (minimum 15) | `30` |

### Usage meters

PromptFuel distinguishes three kinds of provider usage meter:

- **Primary quota windows** (5h / 7d) are first-class and always shown when the provider reports them; they are not controlled by either setting below.
- **Extra usage** has its own toggle, `promptFuel.showExtraUsage` (default `true`). This applies to any provider reporting an extra usage meter, not only Claude.
- **Every other meter a provider reports** is generic and hidden by default. Show one by adding its normalized ID to `promptFuel.visibleUsageMeters`, or use `"*"` to temporarily show every generic meter currently reported.

`"*"` covers generic meters only — it does not re-enable Extra usage when `promptFuel.showExtraUsage` is `false`.

Run `PromptFuel: Show Available Usage Meters` to see the current meter IDs. It lists hidden meters too, reads only already-loaded state, and does not trigger a provider request.

Example `settings.json` entries, where `meter-id` stands for a real ID from the discovery command:

```json
"promptFuel.visibleUsageMeters": []
```

```json
"promptFuel.visibleUsageMeters": ["meter-id"]
```

```json
"promptFuel.visibleUsageMeters": ["*"]
```

Providers may report additional undocumented meters. PromptFuel displays the provider's own reported values as-is; showing a meter does not mean PromptFuel knows what that provider field measures.

#### Claude's Opus meter

Earlier versions gave Claude's `seven_day_opus` field dedicated handling. It is now an ordinary generic meter, so it is hidden by default. To show it:

```json
"promptFuel.visibleUsageMeters": ["seven-day-opus"]
```

Earlier versions used a different ID for the same meter, so `seven-day-opus` alone may not cover everything you see:

- A quota cache written by an earlier version carries the older ID `claude-seven-day-opus` until the next live refresh replaces it.
- Machine snapshots written by an earlier version also carry the older ID. In a mixed-version setup, machines still on an earlier version keep reporting `claude-seven-day-opus` until they are updated, while updated machines report `seven-day-opus`.

List both IDs to cover every case:

```json
"promptFuel.visibleUsageMeters": ["seven-day-opus", "claude-seven-day-opus"]
```

## Development

```bash
npm install
npm run compile
```

Run unit tests:

```bash
npm run test:unit
```

Run smoke tests:

```bash
npm run smoke
```

Validate manifest:

```bash
npm run validate:manifest
```

Package VSIX:

```bash
npm run package
```

On Windows, `powershell -NoProfile -File .\tools\dev-validate-install.ps1` validates, packages, and installs into the default VS Code instance. To select an isolated instance, pass both `-UserDataDir` and `-ExtensionsDir` with its existing directories. Use `-ValidateTargetOnly` with the same arguments to preview the destination without building or installing. Packaging requires access to `@vscode/vsce` through npm; no Marketplace publication is needed.

Launch Extension Development Host from VS Code's Run & Debug panel (`F5`), or:

```bash
code --extensionDevelopmentPath=.
```

## Releases and Marketplace

GitHub Releases are published from `master` (or `release/*`) through the **Publish Package** GitHub Actions workflow (`workflow_dispatch` with `bump=minor` or `bump=patch`, or `[publish-package]` for patch releases), which bumps `package.json`, validates the build, packages `prompt-fuel-<version>.vsix`, tags `v<version>`, and attaches the VSIX to the GitHub Release. VS Code Marketplace publication remains manual: upload the release `.vsix` (or one built locally with `npm run package`) to the VS Code Marketplace publisher dashboard.

## Support

PromptFuel is free and open source. If it's useful to you, you can support its development on [Patreon](https://www.patreon.com/TheKrush) or leave a one-time tip on [Ko-fi](https://ko-fi.com/thekrush).

## License

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

This project is licensed under the [MIT License](https://opensource.org/licenses/MIT).

For the complete license text, see the [LICENSE](LICENSE) file in this repository.
