import { formatCreditSuffix, formatRemoteProviderTooltip, formatSummarySegment, quotaIndicatorForRemaining, STALE_MARK, type FormattedProviderStatus, type OwnWindowTimes } from './display/format';
import { evaluatePrimaryHealth } from './quota/primaryHealth';
import { importedQuotaPools } from './snapshot/quotaPools';
import type { ValidatedSnapshot } from './snapshot/readMachineSnapshots';
import { formatSourceLabel } from './snapshot/remoteSourceHelper';
import type { DisplayMode, OpenAiCredits, ProviderName, SourceConfigEntry } from './types';
import { formatAgeLabel, formatCountdown } from './usageTime';

interface ImportedWindow {
  usedPercent?: number;
  resetAtEpochSeconds?: number;
  stale: boolean;
}

interface ImportedQuota {
  provider: ProviderName;
  sevenDay: ImportedWindow;
  fiveHour: ImportedWindow;
  stale: boolean;
  observedAtEpochMs: number;
  openAiCredits?: OpenAiCredits;
  windowTimes?: OwnWindowTimes;
}

/** Claude and Codex readings share the snapshot's age; each Antigravity window has its own. */
function importedQuotas(imported: ValidatedSnapshot): ImportedQuota[] {
  const { stale, snapshot } = imported;
  return [
    ...(snapshot.providerUsage ?? []).map((usage): ImportedQuota => ({
      provider: usage.provider,
      sevenDay: { usedPercent: usage.sevenDayUsedPercent, resetAtEpochSeconds: usage.sevenDayResetAtEpochSeconds, stale },
      fiveHour: { usedPercent: usage.fiveHourUsedPercent, resetAtEpochSeconds: usage.fiveHourResetAtEpochSeconds, stale },
      stale,
      observedAtEpochMs: snapshot.generatedAtEpochMs,
      openAiCredits: usage.openAiCredits
    })),
    ...importedQuotaPools(imported).map((pool): ImportedQuota => ({
      provider: pool.provider,
      sevenDay: pool.sevenDay ?? { stale: false },
      fiveHour: pool.fiveHour ?? { stale: false },
      stale: pool.stale,
      observedAtEpochMs: pool.observedAtEpochMs,
      windowTimes: { ...(pool.sevenDay ? { sevenDay: pool.sevenDay } : {}), ...(pool.fiveHour ? { fiveHour: pool.fiveHour } : {}) }
    }))
  ];
}

export function buildRemoteStatusBarItems(
  snapshots: ReadonlyArray<ValidatedSnapshot>,
  statusBarSourceIds: string[],
  aliasMap: Record<string, string>,
  displayMode: DisplayMode,
  normalizedSources?: Record<string, SourceConfigEntry>,
  compactShowCredits = true
): FormattedProviderStatus[] {
  if (!statusBarSourceIds || statusBarSourceIds.length === 0) {
    return [];
  }

  const sourceSet = new Set(statusBarSourceIds);
  const items: FormattedProviderStatus[] = [];

  for (const vs of snapshots) {
    const machineLabel = vs.snapshot.machineLabel;
    for (const sp of importedQuotas(vs)) {
      const sourceId = `${machineLabel}/${sp.provider}`;
      if (!sourceSet.has(sourceId)) {
        continue;
      }

      const sourceEntry = normalizedSources?.[sourceId];
      const fallbackLabel = formatSourceLabel(sp.provider, machineLabel, aliasMap);
      const statusBarLabel = sourceEntry
        ? (displayMode === 'standard' ? sourceEntry.label : sourceEntry.shortLabel)
        : fallbackLabel;
      const tooltipLabel = sourceEntry?.label ?? fallbackLabel;
      const windows: string[] = [];

      const sevenDay = sp.sevenDay.usedPercent;
      const fiveHour = sp.fiveHour.usedPercent;

      const hasSevenDay = typeof sevenDay === 'number' && sevenDay >= 0;
      const hasFiveHour = typeof fiveHour === 'number' && fiveHour >= 0;
      const sevenDayResetEpoch = sp.sevenDay.resetAtEpochSeconds;
      const fiveHourResetEpoch = sp.fiveHour.resetAtEpochSeconds;

      if (hasSevenDay) {
        const remaining = Math.max(0, 100 - sevenDay);
        const staleMark = sp.sevenDay.stale ? STALE_MARK : '';
        const emoji = quotaIndicatorForRemaining(remaining);
        if (displayMode === 'standard' && sevenDayResetEpoch) {
          windows.push(`${formatCountdown(sevenDayResetEpoch)} ${emoji}${Math.round(remaining)}%${staleMark}`);
        } else {
          windows.push(`${emoji}${Math.round(remaining)}%${staleMark}`);
        }
      }
      if (hasFiveHour) {
        const remaining = Math.max(0, 100 - (fiveHour as number));
        const staleMark = sp.fiveHour.stale ? STALE_MARK : '';
        const emoji = quotaIndicatorForRemaining(remaining);
        if (displayMode === 'standard' && fiveHourResetEpoch) {
          windows.push(`${formatCountdown(fiveHourResetEpoch)} ${emoji}${Math.round(remaining)}%${staleMark}`);
        } else {
          windows.push(`${emoji}${Math.round(remaining)}%${staleMark}`);
        }
      }

      const windowSeparator = ' · ';
      const creditsSuffix = formatCreditSuffix(sp.provider === 'codex' ? sp.openAiCredits : undefined, displayMode, compactShowCredits);
      let text: string;
      let summaryCollapsed = false;
      const health = evaluatePrimaryHealth([
        { key: 'sevenDay', remainingPercent: hasSevenDay ? 100 - sevenDay : undefined, stale: sp.sevenDay.stale, resetsAtEpochSeconds: sevenDayResetEpoch },
        { key: 'fiveHour', remainingPercent: hasFiveHour ? 100 - fiveHour : undefined, stale: sp.fiveHour.stale, resetsAtEpochSeconds: fiveHourResetEpoch }
      ]);
      if (displayMode === 'summary') {
        const summary = formatSummarySegment(statusBarLabel, health);
        summaryCollapsed = summary.collapsed;
        text = summary.text + (summary.collapsed ? '' : creditsSuffix);
      } else {
        text = (windows.length > 0
          ? `${statusBarLabel} ${windows.join(windowSeparator)}`
          : `${statusBarLabel} unavailable`) + creditsSuffix;
      }

      const snapshotAgeMs = sp.observedAtEpochMs;
      const ageStr = formatAgeLabel(snapshotAgeMs, true);

      const tooltip = formatRemoteProviderTooltip({
        label: tooltipLabel,
        provider: sp.provider,
        openAiCredits: sp.openAiCredits,
        sevenDayRemainingPercent: hasSevenDay ? Math.max(0, 100 - (sevenDay as number)) : undefined,
        fiveHourRemainingPercent: hasFiveHour ? Math.max(0, 100 - (fiveHour as number)) : undefined,
        sevenDayResetEpochSeconds: sevenDayResetEpoch,
        fiveHourResetEpochSeconds: fiveHourResetEpoch,
        stale: sp.stale,
        staleReason: vs.staleReason,
        snapshotAgeLabel: ageStr,
        snapshotEpochMs: snapshotAgeMs,
        windowTimes: sp.windowTimes
      });

      items.push({
        provider: sp.provider,
        text,
        tooltip,
        severity: sp.stale ? 'warning' : 'normal',
        ...(summaryCollapsed ? { summaryCollapsed: true } : {}),
        remoteQuotaData: {
          label: tooltipLabel,
          provider: sp.provider,
          openAiCredits: sp.openAiCredits,
          sevenDayRemainingPercent: hasSevenDay ? Math.max(0, 100 - (sevenDay as number)) : undefined,
          fiveHourRemainingPercent: hasFiveHour ? Math.max(0, 100 - (fiveHour as number)) : undefined,
          sevenDayResetEpochSeconds: sevenDayResetEpoch,
          fiveHourResetEpochSeconds: fiveHourResetEpoch,
          stale: sp.stale,
          snapshotAgeLabel: ageStr,
          ...(sp.windowTimes ? { windowTimes: sp.windowTimes } : {})
        }
      });
    }
  }

  return items;
}
