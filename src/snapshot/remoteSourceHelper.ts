import { defaultProviderLabel, type ProviderName } from '../types';

export function getDisplayAlias(
  machineLabel: string,
  aliasMap: Record<string, string>
): string {
  return aliasMap[machineLabel] ?? machineLabel;
}

export function formatSourceLabel(
  provider: ProviderName,
  machineLabel: string,
  aliasMap: Record<string, string>
): string {
  const providerLabel = defaultProviderLabel(provider);
  const alias = getDisplayAlias(machineLabel, aliasMap);
  return `${providerLabel} ${alias}`;
}

export interface PerWindowResetInfo {
  sevenDayResetEpoch?: number;
  fiveHourResetEpoch?: number;
  hasPerWindowReset: boolean;
}

export function parsePerWindowReset(
  sevenDayResetAtEpochSeconds: number | undefined,
  fiveHourResetAtEpochSeconds: number | undefined
): PerWindowResetInfo {
  const info: PerWindowResetInfo = { hasPerWindowReset: false };

  if (sevenDayResetAtEpochSeconds !== undefined || fiveHourResetAtEpochSeconds !== undefined) {
    info.hasPerWindowReset = true;
    info.sevenDayResetEpoch = sevenDayResetAtEpochSeconds;
    info.fiveHourResetEpoch = fiveHourResetAtEpochSeconds;
    return info;
  }

  return info;
}
