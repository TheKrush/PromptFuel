import { formatCreditSuffix, formatRemoteProviderTooltip, quotaIndicatorForRemaining, STALE_MARK, SUMMARY_HEALTHY_REMAINING_PERCENT, type FormattedProviderStatus } from './display/format';
import type { ValidatedSnapshot } from './snapshot/readMachineSnapshots';
import { formatSourceLabel, parsePerWindowReset } from './snapshot/remoteSourceHelper';
import type { DisplayMode, ProviderName, SourceConfigEntry } from './types';
import { formatAgeLabel, formatCountdown } from './usageTime';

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
    const snapshotStale = vs.stale;
    for (const sp of vs.snapshot.providerUsage ?? []) {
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
      const staleMark = snapshotStale ? STALE_MARK : '';

      const sevenDay = sp.sevenDayUsedPercent;
      const fiveHour = sp.fiveHourUsedPercent;

      const hasSevenDay = typeof sevenDay === 'number' && sevenDay >= 0;
      const hasFiveHour = typeof fiveHour === 'number' && fiveHour >= 0;
      const resetInfo = parsePerWindowReset(
        sp.sevenDayResetAtEpochSeconds,
        sp.fiveHourResetAtEpochSeconds
      );
      const sevenDayResetEpoch = resetInfo.sevenDayResetEpoch;
      const fiveHourResetEpoch = resetInfo.fiveHourResetEpoch;

      if (hasSevenDay) {
        const remaining = Math.max(0, 100 - sevenDay);
        const emoji = quotaIndicatorForRemaining(remaining);
        if (displayMode === 'standard' && sevenDayResetEpoch) {
          windows.push(`${formatCountdown(sevenDayResetEpoch)} ${emoji}${Math.round(remaining)}%${staleMark}`);
        } else {
          windows.push(`${emoji}${Math.round(remaining)}%${staleMark}`);
        }
      }
      if (hasFiveHour) {
        const remaining = Math.max(0, 100 - (fiveHour as number));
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
      if (displayMode === 'summary') {
        // One segment for the worst window. A healthy, fresh source collapses to its dot
        // (credits stay in the tooltip); anything at-risk, stale, or windowless keeps detail.
        const worst = [
          ...(hasSevenDay ? [{ remaining: Math.max(0, 100 - (sevenDay as number)), resetEpoch: sevenDayResetEpoch }] : []),
          ...(hasFiveHour ? [{ remaining: Math.max(0, 100 - (fiveHour as number)), resetEpoch: fiveHourResetEpoch }] : [])
        ].sort((left, right) => left.remaining - right.remaining)[0];
        if (worst && worst.remaining >= SUMMARY_HEALTHY_REMAINING_PERCENT && !snapshotStale) {
          text = `${statusBarLabel} ${quotaIndicatorForRemaining(worst.remaining)}`;
          summaryCollapsed = true;
        } else if (worst) {
          const staleSuffix = snapshotStale ? STALE_MARK : '';
          const resetPrefix = worst.resetEpoch ? `${formatCountdown(worst.resetEpoch)} ` : '';
          text = `${statusBarLabel} ${resetPrefix}${quotaIndicatorForRemaining(worst.remaining)}${Math.round(worst.remaining)}%${staleSuffix}${creditsSuffix}`;
        } else {
          text = `${statusBarLabel} unavailable${creditsSuffix}`;
        }
      } else {
        text = (windows.length > 0
          ? `${statusBarLabel} ${windows.join(windowSeparator)}`
          : `${statusBarLabel} unavailable`) + creditsSuffix;
      }

      const snapshotAgeMs = vs.snapshot.generatedAtEpochMs;
      const ageStr = formatAgeLabel(snapshotAgeMs, true);

      const tooltip = formatRemoteProviderTooltip({
        label: tooltipLabel,
        provider: sp.provider as ProviderName,
        openAiCredits: sp.openAiCredits,
        sevenDayRemainingPercent: hasSevenDay ? Math.max(0, 100 - (sevenDay as number)) : undefined,
        fiveHourRemainingPercent: hasFiveHour ? Math.max(0, 100 - (fiveHour as number)) : undefined,
        sevenDayResetEpochSeconds: sevenDayResetEpoch,
        fiveHourResetEpochSeconds: fiveHourResetEpoch,
        stale: snapshotStale,
        staleReason: vs.staleReason,
        snapshotAgeLabel: ageStr,
        snapshotEpochMs: snapshotAgeMs
      });

      items.push({
        provider: sp.provider,
        text,
        tooltip,
        severity: snapshotStale ? 'warning' : 'normal',
        ...(summaryCollapsed ? { summaryCollapsed: true } : {}),
        remoteQuotaData: {
          label: tooltipLabel,
          provider: sp.provider,
          openAiCredits: sp.openAiCredits,
          sevenDayRemainingPercent: hasSevenDay ? Math.max(0, 100 - (sevenDay as number)) : undefined,
          fiveHourRemainingPercent: hasFiveHour ? Math.max(0, 100 - (fiveHour as number)) : undefined,
          sevenDayResetEpochSeconds: sevenDayResetEpoch,
          fiveHourResetEpochSeconds: fiveHourResetEpoch,
          stale: snapshotStale,
          snapshotAgeLabel: ageStr
        }
      });
    }
  }

  return items;
}
