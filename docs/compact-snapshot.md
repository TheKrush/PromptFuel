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
| `generatedAt` | When the file was written. Not when anything was measured. |
| `refreshIntervalSeconds` | The writer's configured refresh interval. Optional. |
| `providers[].provider` | `claude` or `codex`. One entry per provider account signed in on that machine. No account identifier is published. |
| `providers[].observedAt` | When the published percentages were measured (the oldest of them). Absent when nothing was measured. |
| `providers[].stale` | The writer considers the measurement out of date or has none. `false` is not a guarantee of freshness later: compare `observedAt` with the current time. |
| `providers[].source` | `authenticated`, `localSession`, `hook`, `cache`, `stale` or `unknown`. |
| `windows[]` | Subscription allowance windows, `5h` and `7d`. `usedPercent` and `remainingPercent` are absent when there is no measurement. |
| `resetsAt` | The reported reset time. Once it has passed, a reset is due, not confirmed. |
| `meters[]` | Other meters the provider reports, such as extra usage. PromptFuel does not verify what they mean and they are not subscription windows. |
| `recent[]` | Distinct non-stale measurements from the last 30 minutes, at most 12, oldest first. |

The file holds measurements only: no thresholds, advice, token counts, costs or credit balances. Treat a missing file, provider, window or percentage as unknown, not as zero usage. Readers should ignore unrecognized fields.
