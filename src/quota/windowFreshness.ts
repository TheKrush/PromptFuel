import type { AuthenticatedQuotaWindowKey, AuthenticatedQuotaWindowState, LimitWindow, ProviderUsageState } from '../types';
import { isStale } from '../usageTime';

/** A persisted successful observation remains fresh until its own next poll, not merely until a cache read. */
export function quotaWindowIsFresh(
  state: ProviderUsageState | undefined,
  key: AuthenticatedQuotaWindowKey,
  window: LimitWindow | undefined,
  now = Date.now()
): boolean {
  const observation: AuthenticatedQuotaWindowState | undefined = state?.authenticatedWindows?.[key];
  const lastLive = observation?.lastLiveEpochMs ?? window?.sourceUpdatedEpochMs;
  return Boolean(window && (window.sourceKind === 'authenticated' || window.sourceKind === 'cache')
    && observation?.observation === 'valid' && state?.authenticatedStatus === 'success'
    && lastLive !== undefined && lastLive <= now && !isStale(lastLive, now)
    && state.nextAuthenticatedRefreshEpochMs !== undefined && now <= state.nextAuthenticatedRefreshEpochMs
    && (window.resetsAtEpochSeconds === undefined || window.resetsAtEpochSeconds * 1000 > now));
}
