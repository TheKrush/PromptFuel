export type AntigravityProviderName = 'antigravity-gemini' | 'antigravity-claude-gpt';
export type ProviderName = 'claude' | 'codex' | AntigravityProviderName;

export interface OpenAiCredits {
  balance?: number;
  unlimited?: boolean;
  fundingSource?: 'credits' | 'subscription';
  observedAtEpochMs: number;
  availability: 'live' | 'cached' | 'stale';
}

export type DisplayMode = 'compact' | 'standard' | 'summary';

export interface SourceConfigEntry {
  enabled: boolean;
  label: string;
  shortLabel: string;
  statusBar: boolean;
  /** Fuel sidebar visibility, independent of status bar visibility. Presentation only; defaults to true when unset. */
  sidebar?: boolean;
}

export const KNOWN_PROVIDERS: Record<string, SourceConfigEntry> = {
  claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true, sidebar: true },
  codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true, sidebar: true },
  'antigravity-gemini': { enabled: false, label: 'AGY Gemini', shortLabel: 'AG', statusBar: true, sidebar: true },
  'antigravity-claude-gpt': { enabled: false, label: 'AGY Claude/GPT', shortLabel: 'AC', statusBar: true, sidebar: true }
};

export const LOCAL_PROVIDER_IDS = new Set<string>(['claude', 'codex', 'antigravity-gemini', 'antigravity-claude-gpt']);

export function isAntigravityProvider(provider: ProviderName): provider is AntigravityProviderName {
  return provider === 'antigravity-gemini' || provider === 'antigravity-claude-gpt';
}

export function defaultProviderLabel(provider: ProviderName): string {
  return KNOWN_PROVIDERS[provider]?.label ?? provider;
}

export function defaultProviderShortLabel(provider: ProviderName): string {
  return KNOWN_PROVIDERS[provider]?.shortLabel ?? provider.charAt(0).toUpperCase();
}

export interface LimitWindow {
  usedPercentage?: number;
  resetsAtEpochSeconds?: number;
  sourceKind?: QuotaSourceKind;
  sourceLabel?: string;
  sourceUpdatedEpochMs?: number;
  sourceAuthorityRank?: number;
  /** The percentage was filled in by PromptFuel (expired or implausible window), not measured. */
  synthesized?: boolean;
}

export type QuotaSourceKind = 'authenticated' | 'statusLine' | 'hook' | 'localSession' | 'cache' | 'stale' | 'unknown';

export type AuthenticatedQuotaWindowKey = 'fiveHour' | 'sevenDay';

export type AuthenticatedQuotaWindowObservation =
  | 'valid'
  | 'absent'
  | 'null'
  | 'unsupported'
  | 'disabled'
  | 'malformed';

export type AuthenticatedQuotaWindowAvailability = 'live' | 'cached' | 'stale' | 'unavailable';

export interface AuthenticatedQuotaWindowState {
  observation: AuthenticatedQuotaWindowObservation;
  availability: AuthenticatedQuotaWindowAvailability;
  lastLiveEpochMs?: number;
}

export type UsageMeterScope = 'account' | 'model' | 'modelFamily' | 'unknown';

export interface UsageMeter {
  id: string;
  label: string;
  scope: UsageMeterScope;
  windowSeconds?: number;
  window: LimitWindow;
  rollup?: boolean;
  temporary?: boolean;
  expiresAtEpochSeconds?: number;
}

export interface ProviderUsageState {
  provider: ProviderName;
  openAiCredits?: OpenAiCredits;
  fiveHour?: LimitWindow;
  sevenDay?: LimitWindow;
  meters?: UsageMeter[];
  model?: string;
  sessionId?: string;
  workspace?: string;
  sourceKind?: QuotaSourceKind;
  source?: string;
  lastUpdatedEpochMs?: number;
  lastLocalUpdateEpochMs?: number;
  lastAuthenticatedRefreshEpochMs?: number;
  nextAuthenticatedRefreshEpochMs?: number;
  authenticatedBackoffUntilEpochMs?: number;
  authenticatedStatus?: AuthenticatedQuotaStatus;
  authenticatedHttpStatus?: number;
  authenticatedError?: string;
  authenticatedWindows?: Partial<Record<AuthenticatedQuotaWindowKey, AuthenticatedQuotaWindowState>>;
  lastRequestId?: string;
  lastUsageTimestamp?: string;
  lastEntrypoint?: string;
  stale?: boolean;
  error?: string;
  diagnosticSeverity?: 'info' | 'warning' | 'error';
  tracing?: UsageTracing;
  diagnostics?: ProviderDiagnostics;
  ignoredQuotaSource?: string;
}

/**
 * The last cause, never whether a retry is pending: `authenticatedBackoffUntilEpochMs` alone says
 * that. `quota/failureCause.ts` turns these into what people see.
 */
export type AuthenticatedQuotaStatus =
  | 'disabled'
  /** No sign-in, and no sign of an earlier one. */
  | 'not_configured'
  /** No sign-in now, although this provider was signed in before. No request was sent. */
  | 'credentials_missing'
  /** The saved access token is at or near its expiry. No request was sent. */
  | 'token_expired'
  /** The Antigravity CLI is not installed where it is expected. Nothing was run. */
  | 'executable_missing'
  /** The Antigravity CLI is available on Windows only. Nothing was run. */
  | 'unsupported_platform'
  /** Written by 1.0.32 and earlier; still read from saved state, no longer produced. */
  | 'backoff'
  | 'success'
  | 'http_error'
  | 'network_error'
  /** The provider rejected the sign-in. */
  | 'auth_expired'
  | 'parse_error'
  | 'skipped';

export interface UsageTracing {
  totalCostUsd?: number;
  totalDurationMs?: number;
  totalApiDurationMs?: number;
  totalLinesAdded?: number;
  totalLinesRemoved?: number;
  contextUsedPercentage?: number;
  contextRemainingPercentage?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCachedInputTokens?: number;
  totalReasoningOutputTokens?: number;
  totalTokens?: number;
  currentInputTokens?: number;
  currentOutputTokens?: number;
  currentCachedInputTokens?: number;
  currentReasoningOutputTokens?: number;
  currentTotalTokens?: number;
  currentCacheCreationInputTokens?: number;
  currentCacheReadInputTokens?: number;
  currentEphemeral1hCacheCreationInputTokens?: number;
  currentEphemeral5mCacheCreationInputTokens?: number;
}

export interface ProviderDiagnostics {
  sessionsPath?: string;
  sessionFilesFound?: number;
  sessionFilesInspected?: number;
  recordsRead?: number;
  newestSessionTimestamp?: string;
  usageFieldsFound?: boolean;
  quotaFieldsFound?: boolean;
}
