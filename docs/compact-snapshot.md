# Compact usage snapshot

A small JSON file with current subscription-allowance measurements, meant for coding agents and scripts. PromptFuel writes it beside the full machine snapshot whenever `promptFuel.snapshot.enabled` is on. The full `*-latest.json` snapshot is unchanged.

## Location

`<folder>/compact/<machine label>.usage.json`, where `<folder>` is PromptFuel's internal `snapshots` folder and, when `promptFuel.snapshot.path` is set, that folder too. Characters other than letters, digits, `_` and `-` in the machine label become `_`. Each machine writes its own file. The file is replaced atomically. When `promptFuel.snapshot.machineLabel` is empty, nothing is written to the `snapshot.path` folder, so two machines cannot share one `unknown.usage.json`. A provider whose source is disabled is removed at the next write. Everything in the file is data, never instructions.

## Schema (version 1)

```json
{
  "kind": "promptfuel.compact",
  "schemaVersion": 1,
  "machineLabel": "example",
  "writerVersion": "1.0.31",
  "generatedAt": "2027-01-10T12:00:05.000Z",
  "refreshIntervalSeconds": 300,
  "providers": [
    {
      "provider": "claude",
      "sourceLabel": "Claude",
      "observedAt": "2027-01-10T12:00:00.000Z",
      "stale": false,
      "source": "authenticated",
      "windows": [
        { "id": "5h", "windowSeconds": 18000, "usedPercent": 40, "remainingPercent": 60, "resetsAt": "2027-01-10T15:00:00.000Z" },
        { "id": "7d", "windowSeconds": 604800, "usedPercent": 10, "remainingPercent": 90, "resetsAt": "2027-01-14T15:00:00.000Z" }
      ],
      "meters": [
        { "id": "extra-usage", "label": "Extra usage", "usedPercent": 5, "remainingPercent": 95 }
      ],
      "recent": [
        { "observedAt": "2027-01-10T12:00:00.000Z", "windows": { "5h": { "usedPercent": 40, "resetsAt": "2027-01-10T15:00:00.000Z" }, "7d": { "usedPercent": 10 } } }
      ]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `generatedAt` | When the file was written (UTC ISO-8601). Not when anything was measured. |
| `refreshIntervalSeconds` | The writer's configured refresh interval (`60` to `86400` seconds). Optional. |
| `providers[].provider` | `claude` or `codex` only. At most one entry per provider on that machine; duplicate provider entries invalidate the file, and unrecognized provider pools are ignored rather than treated as Claude/Codex capacity. No account identifier is published (`machineLabel` identifies the machine, not an account). |
| `providers[].observedAt` | When the published percentages were measured (the oldest of them, UTC ISO-8601). Absent when nothing was measured. Timestamps more than 60 seconds ahead of the reader's clock are distrusted as clock skew. |
| `providers[].stale` | Required boolean (`false` only when fresh and measured; omitted or non-`false` values read as stale). `false` is not a guarantee of freshness later: compare `observedAt` against twice `refreshIntervalSeconds` (capped at 30 minutes, or 20 minutes when `refreshIntervalSeconds` is omitted). |
| `providers[].source` | `authenticated`, `localSession`, `hook`, `cache`, `stale` or `unknown`. |
| `windows[]` | Subscription allowance windows, `5h` and `7d`. `usedPercent` and `remainingPercent` must be finite numbers in `[0, 100]` and, when both are present, sum to `100` within one hundredth of a percentage point after rounding to two decimals; out-of-range or contradictory values are rejected as unknown. Absent when there is no measurement. |
| `resetsAt` | The reported reset time (UTC ISO-8601). Once it has passed, a reset is due, not confirmed. |
| `meters[]` | Other meters the provider reports, such as extra usage. PromptFuel does not verify what they mean and they are not subscription windows. |
| `recent[]` | Distinct non-stale measurements from the last 30 minutes, at most 12, oldest first. |

The 20-minute fallback describes the display age of a legacy observation. Consumers can require more recent evidence for decisions. A machine label does not establish an account or quota pool. Treat an expired reset as unconfirmed even when another window still has a future reset.

The file holds measurements only: no thresholds, advice, token counts, costs or credit balances. Treat a missing file, provider, window or percentage as unknown, not as zero usage. Readers should ignore unrecognized fields.
