import {
  AuthenticatedQuotaWindowAvailability,
  AuthenticatedQuotaWindowKey,
  AuthenticatedQuotaWindowState,
  LimitWindow,
  ProviderUsageState,
  QuotaSourceKind,
  UsageMeter
} from '../types';
import { isStale, RESET_EXPIRY_GRACE_MS } from '../usageTime';

const AUTHORITY_RANK: Record<QuotaSourceKind, number> = {
  authenticated: 400,
  statusLine: 300,
  hook: 300,
  localSession: 200,
  cache: 100,
  stale: 0,
  unknown: 0
};

const FRESH_WINDOW_TOLERANCE_S = 120;
const FIVE_HOUR_WINDOW_S = 5 * 60 * 60;
const SEVEN_DAY_WINDOW_S = 7 * 24 * 60 * 60;

export interface QuotaMergeOptions {
  freshResetToleranceSeconds?: number;
}

interface MergeWindowResult {
  window?: LimitWindow;
  ignored?: string;
}

interface MergeMetersResult {
  meters?: UsageMeter[];
  ignored: string[];
}

export function mergeLocalAndAuthenticated(
  local: ProviderUsageState,
  authenticated: ProviderUsageState | undefined,
  options?: QuotaMergeOptions
): ProviderUsageState {
  const localWithMetadata = annotateStateWindows(local, options);
  if (!authenticated) {
    return localWithMetadata;
  }
  if (!stateHasQuota(authenticated) && !authenticated.openAiCredits) {
    // Nothing to merge, but the reason there is nothing must outlive this refresh cycle.
    return {
      ...localWithMetadata,
      lastAuthenticatedRefreshEpochMs: authenticated.lastAuthenticatedRefreshEpochMs,
      nextAuthenticatedRefreshEpochMs: authenticated.nextAuthenticatedRefreshEpochMs,
      authenticatedStatus: authenticated.authenticatedStatus,
      authenticatedHttpStatus: authenticated.authenticatedHttpStatus,
      authenticatedError: authenticated.authenticatedError
    };
  }

  const authenticatedWithMetadata = annotateStateWindows(authenticated, options);
  const fiveHour = chooseQuotaWindow(localWithMetadata.fiveHour, authenticatedWithMetadata.fiveHour);
  const sevenDay = chooseQuotaWindow(localWithMetadata.sevenDay, authenticatedWithMetadata.sevenDay);
  const meters = mergeQuotaMeters(localWithMetadata.meters, authenticatedWithMetadata.meters);
  const quotaWindows = [fiveHour.window, sevenDay.window, ...(meters.meters ?? []).map(meter => meter.window)];
  const ignored = unique([
    fiveHour.ignored,
    sevenDay.ignored,
    ...meters.ignored
  ].filter((value): value is string => Boolean(value)));
  const quotaSource = summarizeQuotaSource(quotaWindows, localWithMetadata.source);
  const lastQuotaUpdate = Math.max(
    ...quotaWindows.map(window => window?.sourceUpdatedEpochMs ?? 0),
    localWithMetadata.lastUpdatedEpochMs ?? 0,
    authenticatedWithMetadata.lastUpdatedEpochMs ?? 0
  );

  return {
    ...localWithMetadata,
    openAiCredits: authenticatedWithMetadata.openAiCredits,
    fiveHour: fiveHour.window,
    sevenDay: sevenDay.window,
    meters: meters.meters,
    source: quotaSource,
    lastUpdatedEpochMs: lastQuotaUpdate || localWithMetadata.lastUpdatedEpochMs,
    lastAuthenticatedRefreshEpochMs: authenticated.lastAuthenticatedRefreshEpochMs,
    nextAuthenticatedRefreshEpochMs: authenticated.nextAuthenticatedRefreshEpochMs,
    authenticatedStatus: authenticated.authenticatedStatus,
    authenticatedHttpStatus: authenticated.authenticatedHttpStatus,
    authenticatedError: authenticated.authenticatedError,
    authenticatedWindows: selectedAuthenticatedWindowStates(authenticatedWithMetadata, fiveHour.window, sevenDay.window),
    stale: mergedQuotaIsStale(quotaWindows, localWithMetadata.stale),
    error: quotaWindows.some(window => Boolean(window)) ? undefined : localWithMetadata.error,
    ignoredQuotaSource: ignored.length > 0 ? ignored.join('; ') : localWithMetadata.ignoredQuotaSource
  };
}

export function mergeAuthenticatedQuotaSuccess(
  current: ProviderUsageState | undefined,
  authenticated: ProviderUsageState,
  options?: QuotaMergeOptions
): ProviderUsageState {
  const localUpdated = current?.lastLocalUpdateEpochMs ?? current?.lastUpdatedEpochMs;
  const base = current ?? { provider: authenticated.provider };
  const annotated = annotateStateWindows({
    ...authenticated,
    source: 'live authenticated refresh',
    stale: false
  }, options);

  if (authenticated.authenticatedWindows) {
    const fiveHour = mergeAuthenticatedPrimaryWindow('fiveHour', current, annotated);
    const sevenDay = mergeAuthenticatedPrimaryWindow('sevenDay', current, annotated);

    return {
      ...base,
      openAiCredits: annotated.openAiCredits,
      fiveHour: fiveHour.window,
      sevenDay: sevenDay.window,
      meters: annotated.meters ?? nonExpiredMeters(current?.meters),
      source: 'live authenticated refresh',
      lastUpdatedEpochMs: authenticated.lastUpdatedEpochMs,
      lastLocalUpdateEpochMs: localUpdated,
      lastAuthenticatedRefreshEpochMs: authenticated.lastAuthenticatedRefreshEpochMs,
      nextAuthenticatedRefreshEpochMs: authenticated.nextAuthenticatedRefreshEpochMs,
      authenticatedStatus: authenticated.authenticatedStatus,
      authenticatedHttpStatus: authenticated.authenticatedHttpStatus,
      authenticatedError: undefined,
      authenticatedBackoffUntilEpochMs: undefined,
      authenticatedWindows: {
        fiveHour: fiveHour.state,
        sevenDay: sevenDay.state
      },
      stale: false,
      error: undefined,
      ignoredQuotaSource: undefined
    };
  }

  return {
    ...base,
    openAiCredits: annotated.openAiCredits,
    fiveHour: annotated.fiveHour ?? nonExpiredWindow(current?.fiveHour),
    sevenDay: annotated.sevenDay ?? nonExpiredWindow(current?.sevenDay),
    meters: annotated.meters ?? nonExpiredMeters(current?.meters),
    source: 'live authenticated refresh',
    lastUpdatedEpochMs: authenticated.lastUpdatedEpochMs,
    lastLocalUpdateEpochMs: localUpdated,
    lastAuthenticatedRefreshEpochMs: authenticated.lastAuthenticatedRefreshEpochMs,
    nextAuthenticatedRefreshEpochMs: authenticated.nextAuthenticatedRefreshEpochMs,
    authenticatedStatus: authenticated.authenticatedStatus,
    authenticatedHttpStatus: authenticated.authenticatedHttpStatus,
    authenticatedError: undefined,
    authenticatedBackoffUntilEpochMs: undefined,
    authenticatedWindows: undefined,
    stale: false,
    error: undefined,
    ignoredQuotaSource: undefined
  };
}

export function mergeAuthenticatedFailure(
  current: ProviderUsageState | undefined,
  failure: ProviderUsageState,
  /** Undefined when no request was sent, so no retry is pending. */
  backoffUntil: number | undefined,
  options?: QuotaMergeOptions
): ProviderUsageState {
  const hasQuota = stateHasQuota(current);
  const state = annotateStateWindows(current ?? { provider: failure.provider, source: 'authenticated quota provider', stale: true }, options);
  const fallback = annotateAuthenticatedFallbackWindows(state);

  return {
    ...fallback,
    openAiCredits: undefined,
    lastAuthenticatedRefreshEpochMs: failure.lastAuthenticatedRefreshEpochMs ?? state.lastAuthenticatedRefreshEpochMs,
    nextAuthenticatedRefreshEpochMs: failure.nextAuthenticatedRefreshEpochMs,
    authenticatedStatus: failure.authenticatedStatus,
    authenticatedHttpStatus: failure.authenticatedHttpStatus,
    authenticatedError: failure.authenticatedError,
    authenticatedWindows: fallbackAuthenticatedWindowStates(state, fallback),
    authenticatedBackoffUntilEpochMs: backoffUntil,
    diagnostics: state.diagnostics,
    stale: mergedQuotaIsStale(
      [fallback.fiveHour, fallback.sevenDay, ...(fallback.meters ?? []).map(meter => meter.window)],
      fallback.stale
    ),
    diagnosticSeverity: state.diagnosticSeverity ?? failure.diagnosticSeverity,
    error: hasQuota ? undefined : state.error ?? failure.authenticatedError,
    lastUpdatedEpochMs: state.lastUpdatedEpochMs
  };
}

interface AuthenticatedPrimaryWindowMergeResult {
  window?: LimitWindow;
  state: AuthenticatedQuotaWindowState;
}

function mergeAuthenticatedPrimaryWindow(
  key: AuthenticatedQuotaWindowKey,
  current: ProviderUsageState | undefined,
  authenticated: ProviderUsageState
): AuthenticatedPrimaryWindowMergeResult {
  const observation = authenticated.authenticatedWindows?.[key];
  const liveWindow = authenticated[key];
  if (!observation) {
    return {
      window: liveWindow ?? nonExpiredWindow(current?.[key]),
      state: {
        observation: 'absent',
        availability: 'unavailable'
      }
    };
  }

  if (observation.observation === 'valid' && liveWindow) {
    const lastLiveEpochMs = liveWindow.sourceUpdatedEpochMs
      ?? observation.lastLiveEpochMs;
    return {
      window: liveWindow,
      state: {
        observation: 'valid',
        availability: isStale(lastLiveEpochMs) ? 'stale' : 'live',
        ...(lastLiveEpochMs ? { lastLiveEpochMs } : {})
      }
    };
  }

  const fallback = nonExpiredWindow(current?.[key]);
  const fallbackState = fallbackAuthenticatedWindowState(
    observation,
    current?.authenticatedWindows?.[key],
    fallback
  );
  if (!fallbackState) {
    return {
      window: fallback,
      state: {
        observation: 'absent',
        availability: 'unavailable'
      }
    };
  }

  return {
    window: fallback
      ? annotateAuthenticatedFallbackWindow(fallback, fallbackState.availability, fallbackState.lastLiveEpochMs)
      : undefined,
    state: fallbackState
  };
}

function fallbackAuthenticatedWindowStates(
  current: ProviderUsageState,
  fallback: ProviderUsageState
): Partial<Record<AuthenticatedQuotaWindowKey, AuthenticatedQuotaWindowState>> | undefined {
  if (!current.authenticatedWindows) {
    return undefined;
  }

  return {
    fiveHour: fallbackAuthenticatedWindowState(
      current.authenticatedWindows.fiveHour,
      current.authenticatedWindows.fiveHour,
      fallback.fiveHour
    ),
    sevenDay: fallbackAuthenticatedWindowState(
      current.authenticatedWindows.sevenDay,
      current.authenticatedWindows.sevenDay,
      fallback.sevenDay
    )
  };
}

function fallbackAuthenticatedWindowState(
  observation: AuthenticatedQuotaWindowState | undefined,
  previous: AuthenticatedQuotaWindowState | undefined,
  window: LimitWindow | undefined
): AuthenticatedQuotaWindowState | undefined {
  if (!observation) {
    return undefined;
  }

  if (window && !isAuthenticatedDerivedWindow(window)) {
    return {
      observation: observation.observation,
      availability: 'unavailable'
    };
  }

  const lastLiveEpochMs = previous?.lastLiveEpochMs
    ?? window?.sourceUpdatedEpochMs;
  return {
    observation: observation.observation,
    availability: window ? fallbackAvailability(lastLiveEpochMs) : 'unavailable',
    ...(lastLiveEpochMs !== undefined ? { lastLiveEpochMs } : {})
  };
}

function fallbackAvailability(lastLiveEpochMs: number | undefined): AuthenticatedQuotaWindowAvailability {
  return isStale(lastLiveEpochMs) ? 'stale' : 'cached';
}

function isAuthenticatedDerivedWindow(window: LimitWindow): boolean {
  return window.sourceKind === 'authenticated'
    || window.sourceKind === 'cache'
    || window.sourceKind === 'stale';
}

function selectedAuthenticatedWindowStates(
  authenticated: ProviderUsageState,
  fiveHour: LimitWindow | undefined,
  sevenDay: LimitWindow | undefined
): Partial<Record<AuthenticatedQuotaWindowKey, AuthenticatedQuotaWindowState>> | undefined {
  if (!authenticated.authenticatedWindows) {
    return undefined;
  }

  const selected: Partial<Record<AuthenticatedQuotaWindowKey, AuthenticatedQuotaWindowState>> = {};
  selectAuthenticatedWindowState(selected, 'fiveHour', authenticated, fiveHour);
  selectAuthenticatedWindowState(selected, 'sevenDay', authenticated, sevenDay);

  return Object.keys(selected).length > 0 ? selected : undefined;
}

function selectAuthenticatedWindowState(
  selected: Partial<Record<AuthenticatedQuotaWindowKey, AuthenticatedQuotaWindowState>>,
  key: AuthenticatedQuotaWindowKey,
  authenticated: ProviderUsageState,
  selectedWindow: LimitWindow | undefined
): void {
  const state = authenticated.authenticatedWindows?.[key];
  const authenticatedWindow = authenticated[key];
  if (!state) {
    return;
  }

  if (authenticatedWindow && selectedWindow === authenticatedWindow) {
    selected[key] = state;
    return;
  }

  // An explicitly classified broken observation has no window to compare by
  // identity, but must still reach the dashboard. Do not treat two unrelated
  // undefined legacy fields as a selected observation.
  if (!authenticatedWindow && !selectedWindow && state.observation !== 'valid') {
    selected[key] = state;
  }
}

export function annotateStateWindows(state: ProviderUsageState, options?: QuotaMergeOptions): ProviderUsageState {
  const sourceKind = inferSourceKind(state);
  const sourceUpdatedEpochMs = inferSourceUpdatedEpochMs(state);
  const sourceAuthorityRank = AUTHORITY_RANK[sourceKind];
  const sourceLabel = sourceLabelForKind(sourceKind, state.source);
  const fiveHourSourceUpdatedEpochMs = primaryWindowSourceUpdatedEpochMs(state, 'fiveHour', sourceKind, sourceUpdatedEpochMs);
  const sevenDaySourceUpdatedEpochMs = primaryWindowSourceUpdatedEpochMs(state, 'sevenDay', sourceKind, sourceUpdatedEpochMs);

  return {
    ...state,
    fiveHour: annotateWindow(state.fiveHour, sourceKind, sourceLabel, fiveHourSourceUpdatedEpochMs, sourceAuthorityRank, options, FIVE_HOUR_WINDOW_S),
    sevenDay: annotateWindow(state.sevenDay, sourceKind, sourceLabel, sevenDaySourceUpdatedEpochMs, sourceAuthorityRank, options, SEVEN_DAY_WINDOW_S),
    meters: annotateMeters(state.meters, sourceKind, sourceLabel, sourceUpdatedEpochMs, sourceAuthorityRank, options)
  };
}

function primaryWindowSourceUpdatedEpochMs(
  state: ProviderUsageState,
  key: AuthenticatedQuotaWindowKey,
  sourceKind: QuotaSourceKind,
  providerSourceUpdatedEpochMs: number | undefined
): number | undefined {
  const window = state[key];
  const authenticatedWindow = state.authenticatedWindows?.[key];
  const authenticatedDerived = state.provider === 'codex'
    && window !== undefined
    && (isAuthenticatedDerivedWindow(window) || (sourceKind === 'authenticated' && Boolean(authenticatedWindow)));

  return authenticatedDerived
    ? window?.sourceUpdatedEpochMs ?? authenticatedWindow?.lastLiveEpochMs
    : providerSourceUpdatedEpochMs;
}

function annotateAuthenticatedFallbackWindows(state: ProviderUsageState): ProviderUsageState {
  const fiveHourState = fallbackAuthenticatedWindowState(
    state.authenticatedWindows?.fiveHour,
    state.authenticatedWindows?.fiveHour,
    state.fiveHour
  );
  const sevenDayState = fallbackAuthenticatedWindowState(
    state.authenticatedWindows?.sevenDay,
    state.authenticatedWindows?.sevenDay,
    state.sevenDay
  );
  const fiveHour = annotateAuthenticatedFallbackWindow(
    state.fiveHour,
    fiveHourState?.availability,
    fiveHourState?.lastLiveEpochMs
  );
  const sevenDay = annotateAuthenticatedFallbackWindow(
    state.sevenDay,
    sevenDayState?.availability,
    sevenDayState?.lastLiveEpochMs
  );
  const meters = annotateAuthenticatedFallbackMeters(state.meters);
  const labels = unique([
    fiveHour?.sourceLabel,
    sevenDay?.sourceLabel,
    ...(meters ?? []).map(meter => meter.window.sourceLabel)
  ].filter((value): value is string => Boolean(value)));

  return {
    ...state,
    fiveHour,
    sevenDay,
    meters,
    source: labels.length === 1 ? labels[0] : labels.length > 1 ? 'mixed quota sources' : state.source
  };
}

function annotateAuthenticatedFallbackWindow(
  window: LimitWindow | undefined,
  availability?: AuthenticatedQuotaWindowAvailability,
  lastLiveEpochMs?: number
): LimitWindow | undefined {
  if (!window) {
    return undefined;
  }
  if (availability !== 'cached' && availability !== 'stale') {
    if (window.sourceKind !== 'authenticated') {
      return window;
    }
    availability = 'cached';
  }
  if (window.sourceKind !== 'authenticated' && window.sourceKind !== 'cache' && window.sourceKind !== 'stale') {
    return window;
  }

  return annotateExpiredFallbackWindow({
    ...window,
    sourceKind: availability === 'stale' ? 'stale' : 'cache',
    sourceLabel: availability === 'stale' ? 'stale cached quota snapshot' : 'cached quota snapshot',
    sourceUpdatedEpochMs: window.sourceUpdatedEpochMs ?? lastLiveEpochMs,
    sourceAuthorityRank: AUTHORITY_RANK.authenticated - 1
  });
}

function annotateAuthenticatedFallbackMeters(meters: UsageMeter[] | undefined): UsageMeter[] | undefined {
  if (!meters || meters.length === 0) {
    return undefined;
  }

  const annotated = meters
    .map(meter => {
      const window = annotateAuthenticatedFallbackWindow(meter.window);
      return window ? { ...meter, window } : undefined;
    })
    .filter((meter): meter is UsageMeter => Boolean(meter));

  return annotated.length > 0 ? annotated : undefined;
}

function chooseQuotaWindow(local: LimitWindow | undefined, authenticated: LimitWindow | undefined): MergeWindowResult {
  if (!local) {
    return { window: authenticated };
  }
  if (!authenticated) {
    return { window: local };
  }

  const localRank = local.sourceAuthorityRank ?? 0;
  const authRank = authenticated.sourceAuthorityRank ?? 0;
  const localUpdated = local.sourceUpdatedEpochMs ?? 0;
  const authUpdated = authenticated.sourceUpdatedEpochMs ?? 0;
  const resetFreshnessChoice = chooseByResetFreshness(local, authenticated);
  if (resetFreshnessChoice) {
    return resetFreshnessChoice;
  }

  if (authRank > localRank) {
    return {
      window: authenticated,
      ignored: localWindowIgnored(local)
    };
  }

  if (authRank < localRank) {
    if (authRank <= AUTHORITY_RANK.cache && localUpdated > authUpdated) {
      return {
        window: local,
        ignored: cachedWindowIgnored(authenticated)
      };
    }

    return {
      window: authenticated,
      ignored: localWindowIgnored(local)
    };
  }

  if (authUpdated >= localUpdated) {
    return {
      window: authenticated,
      ignored: localUpdated > 0 ? localWindowIgnored(local) : undefined
    };
  }

  return {
    window: local,
    ignored: cachedWindowIgnored(authenticated)
  };
}

function annotateWindow(
  window: LimitWindow | undefined,
  sourceKind: QuotaSourceKind,
  sourceLabel: string,
  sourceUpdatedEpochMs: number | undefined,
  sourceAuthorityRank: number,
  options?: QuotaMergeOptions,
  windowDurationSeconds?: number
): LimitWindow | undefined {
  if (!window) {
    return undefined;
  }

  return clearSuspiciousFreshExhaustedWindow(
    annotateExpiredFallbackWindow({
      ...window,
      sourceKind: window.sourceKind ?? sourceKind,
      sourceLabel: window.sourceLabel ?? sourceLabel,
      sourceUpdatedEpochMs: window.sourceUpdatedEpochMs ?? sourceUpdatedEpochMs,
      sourceAuthorityRank: window.sourceAuthorityRank ?? sourceAuthorityRank
    }),
    options,
    windowDurationSeconds
  );
}

function annotateMeters(
  meters: UsageMeter[] | undefined,
  sourceKind: QuotaSourceKind,
  sourceLabel: string,
  sourceUpdatedEpochMs: number | undefined,
  sourceAuthorityRank: number,
  options?: QuotaMergeOptions
): UsageMeter[] | undefined {
  if (!meters || meters.length === 0) {
    return undefined;
  }

  const annotated = meters
    .map(meter => {
      const window = annotateWindow(
        meter.window,
        sourceKind,
        sourceLabel,
        sourceUpdatedEpochMs,
        sourceAuthorityRank,
        options,
        meter.windowSeconds
      );
      return window ? { ...meter, window } : undefined;
    })
    .filter((meter): meter is UsageMeter => Boolean(meter));

  return annotated.length > 0 ? annotated : undefined;
}

function mergeQuotaMeters(localMeters: UsageMeter[] | undefined, authenticatedMeters: UsageMeter[] | undefined): MergeMetersResult {
  const orderedIds = unique([
    ...(authenticatedMeters ?? []).map(meter => meter.id),
    ...(localMeters ?? []).map(meter => meter.id)
  ]);
  const merged: UsageMeter[] = [];
  const ignored: string[] = [];

  for (const id of orderedIds) {
    const localMeter = localMeters?.find(meter => meter.id === id);
    const authenticatedMeter = authenticatedMeters?.find(meter => meter.id === id);

    if (!localMeter && authenticatedMeter) {
      merged.push(authenticatedMeter);
      continue;
    }
    if (localMeter && !authenticatedMeter) {
      merged.push(localMeter);
      continue;
    }
    if (!localMeter || !authenticatedMeter) {
      continue;
    }

    const choice = chooseQuotaWindow(localMeter.window, authenticatedMeter.window);
    if (choice.ignored) {
      ignored.push(choice.ignored);
    }
    if (!choice.window) {
      continue;
    }

    const selectedMeter = choice.window === localMeter.window ? localMeter : authenticatedMeter;
    merged.push({
      ...selectedMeter,
      window: choice.window
    });
  }

  return {
    meters: merged.length > 0 ? merged : undefined,
    ignored: unique(ignored)
  };
}

function annotateExpiredFallbackWindow(window: LimitWindow): LimitWindow {
  if (!isExpiredWindow(window)) {
    return window;
  }

  // cache/stale: the provider's reset boundary is authoritative — treat the expired window as fully reset (0% used).
  // localSession/statusLine/hook: local heuristics with no authoritative reset boundary — mark unknown instead.
  if (window.sourceKind === 'cache' || window.sourceKind === 'stale') {
    return {
      ...window,
      usedPercentage: 0,
      synthesized: true,
      sourceLabel: expiredSourceLabel(window),
      sourceAuthorityRank: Math.min(window.sourceAuthorityRank ?? AUTHORITY_RANK.cache, AUTHORITY_RANK.cache)
    };
  }

  if (window.sourceKind === 'localSession' || window.sourceKind === 'statusLine' || window.sourceKind === 'hook') {
    return {
      ...window,
      usedPercentage: undefined
    };
  }

  return window;
}

function clearSuspiciousFreshExhaustedWindow(
  window: LimitWindow,
  options?: QuotaMergeOptions,
  windowDurationSeconds?: number
): LimitWindow {
  const tolerance = options?.freshResetToleranceSeconds ?? FRESH_WINDOW_TOLERANCE_S;
  if (tolerance <= 0) {
    return window;
  }

  if (window.usedPercentage === undefined || window.resetsAtEpochSeconds === undefined) {
    return window;
  }
  if (window.usedPercentage < 99) {
    return window;
  }

  const timeUntilResetSeconds = window.resetsAtEpochSeconds - Date.now() / 1000;
  if (timeUntilResetSeconds <= 0) {
    return window;
  }

  const knownDurations = uniqueNumbers([windowDurationSeconds, FIVE_HOUR_WINDOW_S, SEVEN_DAY_WINDOW_S]);
  const matchesFreshReset = knownDurations.some(
    duration => Math.abs(timeUntilResetSeconds - duration) <= tolerance
  );

  if (!matchesFreshReset) {
    return window;
  }

  return {
    ...window,
    usedPercentage: 0,
    synthesized: true
  };
}

function expiredSourceLabel(window: LimitWindow): string {
  const label = window.sourceLabel ?? sourceLabelForKind(window.sourceKind ?? 'cache', undefined);
  return label.toLowerCase().startsWith('expired ') ? label : `expired ${label}`;
}

function chooseByResetFreshness(local: LimitWindow, authenticated: LimitWindow): MergeWindowResult | undefined {
  const localExpired = isExpiredWindow(local);
  const authenticatedExpired = isExpiredWindow(authenticated);

  if (authenticatedExpired && isPostResetCandidate(local, authenticated)) {
    return {
      window: local,
      ignored: expiredWindowIgnored(authenticated)
    };
  }

  if (localExpired && isPostResetCandidate(authenticated, local)) {
    return {
      window: authenticated,
      ignored: expiredWindowIgnored(local)
    };
  }

  return undefined;
}

function isPostResetCandidate(candidate: LimitWindow, expired: LimitWindow): boolean {
  const expiredResetMs = resetEpochMs(expired);
  if (expiredResetMs === undefined) {
    return false;
  }

  const candidateResetMs = resetEpochMs(candidate);
  if (candidateResetMs !== undefined && candidateResetMs > expiredResetMs + RESET_EXPIRY_GRACE_MS) {
    return true;
  }

  const candidateUpdated = candidate.sourceUpdatedEpochMs ?? 0;
  return candidateUpdated > expiredResetMs + RESET_EXPIRY_GRACE_MS;
}

function nonExpiredWindow(window: LimitWindow | undefined): LimitWindow | undefined {
  return window && !isExpiredWindow(window) ? window : undefined;
}

function nonExpiredMeters(meters: UsageMeter[] | undefined): UsageMeter[] | undefined {
  if (!meters || meters.length === 0) {
    return undefined;
  }

  const filtered = meters
    .map(meter => {
      const window = nonExpiredWindow(meter.window);
      return window ? { ...meter, window } : undefined;
    })
    .filter((meter): meter is UsageMeter => Boolean(meter));

  return filtered.length > 0 ? filtered : undefined;
}

function isExpiredWindow(window: LimitWindow): boolean {
  const resetMs = resetEpochMs(window);
  return resetMs !== undefined && resetMs + RESET_EXPIRY_GRACE_MS < Date.now();
}

function resetEpochMs(window: LimitWindow): number | undefined {
  const reset = window.resetsAtEpochSeconds;
  if (typeof reset !== 'number' || !Number.isFinite(reset) || reset <= 0) {
    return undefined;
  }
  return Math.floor(reset) * 1000;
}

function expiredWindowIgnored(window: LimitWindow): string | undefined {
  if (!window.sourceLabel) {
    return undefined;
  }
  return `${window.sourceLabel} ignored: expired reset window`;
}

function inferSourceKind(state: ProviderUsageState): QuotaSourceKind {
  if (state.sourceKind) {
    const kind = state.sourceKind;
    if (kind === 'authenticated') {
      if (state.authenticatedStatus === 'success' && !state.stale) {
        return 'authenticated';
      }
      return state.stale ? 'cache' : 'authenticated';
    }
    if (state.stale && kind !== 'cache' && kind !== 'stale') {
      return 'stale';
    }
    return kind;
  }
  // Legacy fallback: substring inference for states without an explicit sourceKind
  const source = (state.source ?? '').toLowerCase();
  if (state.authenticatedStatus === 'success' && !state.stale) {
    return 'authenticated';
  }
  if (source.includes('authenticated')) {
    return state.stale ? 'cache' : 'authenticated';
  }
  if (source.includes('cache')) {
    return 'cache';
  }
  if (state.stale) {
    return 'stale';
  }
  if (source.includes('statusline')) {
    return 'statusLine';
  }
  if (source.includes('hook')) {
    return 'hook';
  }
  if (source.includes('session') || source.includes('bridge') || source.includes('local')) {
    return 'localSession';
  }
  return 'unknown';
}

function inferSourceUpdatedEpochMs(state: ProviderUsageState): number | undefined {
  if (inferSourceKind(state) === 'authenticated') {
    return state.lastAuthenticatedRefreshEpochMs ?? state.lastUpdatedEpochMs;
  }
  return state.lastUpdatedEpochMs ?? state.lastAuthenticatedRefreshEpochMs;
}

function sourceLabelForKind(kind: QuotaSourceKind, fallback: string | undefined): string {
  switch (kind) {
    case 'authenticated':
      return 'live authenticated refresh';
    case 'statusLine':
      return 'Claude statusLine/hook quota';
    case 'hook':
      return 'Claude hook quota';
    case 'localSession':
      return 'local session snapshot';
    case 'cache':
      return 'cached quota snapshot';
    case 'stale':
      return 'stale local snapshot';
    default:
      return fallback ?? 'unknown source';
  }
}

function summarizeQuotaSource(windows: Array<LimitWindow | undefined>, fallback: string | undefined): string {
  const labels = unique(windows.map(window => window?.sourceLabel).filter((value): value is string => Boolean(value)));
  if (labels.length === 0) {
    return fallback ?? 'unknown source';
  }
  if (labels.length === 1) {
    return labels[0];
  }
  return 'mixed quota sources';
}

function mergedQuotaIsStale(windows: Array<LimitWindow | undefined>, fallback: boolean | undefined): boolean | undefined {
  const present = windows.filter((window): window is LimitWindow => Boolean(window));
  if (present.length === 0) {
    return fallback;
  }
  const timestamps = present
    .map(window => window.sourceUpdatedEpochMs)
    .filter((timestamp): timestamp is number => typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0);
  return timestamps.length > 0 ? timestamps.every(timestamp => isStale(timestamp)) : fallback;
}

function localWindowIgnored(window: LimitWindow): string | undefined {
  if (!window.sourceLabel) {
    return undefined;
  }
  return `${window.sourceLabel} ignored: older/lower authority`;
}

function cachedWindowIgnored(window: LimitWindow): string | undefined {
  if (!window.sourceLabel) {
    return undefined;
  }
  return `${window.sourceLabel} ignored: older/lower authority`;
}

function stateHasQuota(state: ProviderUsageState | undefined): boolean {
  return Boolean(state?.fiveHour || state?.sevenDay || state?.meters?.length);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function uniqueNumbers(values: Array<number | undefined>): number[] {
  return [...new Set(values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0))];
}
