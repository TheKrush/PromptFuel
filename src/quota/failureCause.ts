/** Why a live quota reading is unavailable, decided from typed status fields only. No `vscode` import, no I/O. */

import { isAntigravityProvider, type AuthenticatedQuotaStatus, type ProviderName, type ProviderUsageState } from '../types';

export type QuotaFailureCause =
  | 'token_expired'
  | 'credentials_missing'
  | 'auth_rejected'
  | 'rate_limited'
  | 'server_error'
  | 'network_error'
  | 'invalid_response'
  | 'executable_missing'
  | 'unsupported_platform';

export interface QuotaFailure {
  cause: QuotaFailureCause;
  httpStatus?: number;
  /** Present only while a network backoff is actually running. */
  retryAtEpochMs?: number;
}

type FailureFields = Pick<ProviderUsageState, 'authenticatedStatus' | 'authenticatedHttpStatus' | 'authenticatedBackoffUntilEpochMs'>;

/** Decided on this machine before any request, so nothing was sent and there is nothing to back off from. */
const LOCAL_STATUSES: ReadonlySet<AuthenticatedQuotaStatus> = new Set([
  'token_expired', 'credentials_missing', 'not_configured', 'executable_missing', 'unsupported_platform'
]);

export function isLocalStatus(status: AuthenticatedQuotaStatus | undefined): boolean {
  return status !== undefined && LOCAL_STATUSES.has(status);
}

export function quotaFailureFromState(state: FailureFields, nowEpochMs = Date.now()): QuotaFailure | undefined {
  const cause = causeFromStatus(state.authenticatedStatus, state.authenticatedHttpStatus);
  if (!cause) {
    return undefined;
  }
  const retryAt = state.authenticatedBackoffUntilEpochMs;
  return {
    cause,
    ...(state.authenticatedHttpStatus !== undefined ? { httpStatus: state.authenticatedHttpStatus } : {}),
    ...(!isLocalStatus(state.authenticatedStatus) && retryAt !== undefined && retryAt > nowEpochMs ? { retryAtEpochMs: retryAt } : {})
  };
}

function causeFromStatus(status: AuthenticatedQuotaStatus | undefined, httpStatus: number | undefined): QuotaFailureCause | undefined {
  switch (status) {
    case 'token_expired':
    case 'credentials_missing':
    case 'executable_missing':
    case 'unsupported_platform':
    case 'network_error':
      return status;
    case 'auth_expired':
      return 'auth_rejected';
    case 'http_error':
      return httpStatus === 429 ? 'rate_limited' : 'server_error';
    case 'parse_error':
      return 'invalid_response';
    default:
      // Includes `not_configured` (never signed in is a choice, not a failure) and `backoff`, which
      // only older saved state still carries and which never said what went wrong.
      return undefined;
  }
}

/**
 * Whether saved state shows that this provider was signed in before. Statuses that need a token to
 * reach, or any quota that only an authenticated refresh can produce, are the evidence.
 */
export function wasPreviouslyAuthenticated(saved: ProviderUsageState | undefined): boolean {
  if (!saved) {
    return false;
  }
  const status = saved.authenticatedStatus;
  if (status !== undefined && status !== 'not_configured' && status !== 'disabled' && status !== 'skipped') {
    return true;
  }
  return Boolean(saved.fiveHour || saved.sevenDay || saved.meters?.length || saved.authenticatedWindows);
}

interface FailureWording {
  /** Where the person signs in. */
  product: string;
  /** Who answers the quota request. */
  service: string;
}

function wordingFor(provider: ProviderName): FailureWording {
  if (provider === 'claude') return { product: 'Claude Code', service: 'Claude' };
  if (provider === 'codex') return { product: 'Codex', service: 'OpenAI' };
  return { product: 'Antigravity', service: 'Antigravity' };
}

/** All user-facing wording for a failed live refresh. */
export function describeQuotaFailure(failure: QuotaFailure, provider: ProviderName): { label: string; detail: string } {
  const { product, service } = wordingFor(provider);
  const status = failure.httpStatus === undefined ? '' : ` (HTTP ${failure.httpStatus})`;
  const retry = failure.retryAtEpochMs === undefined
    ? ''
    : ` PromptFuel will retry at ${new Date(failure.retryAtEpochMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
  const viaCli = isAntigravityProvider(provider);

  switch (failure.cause) {
    case 'token_expired':
      return {
        label: `Waiting for ${product}`,
        detail: `The ${product} access token has expired. It renews when ${product} runs, so open ${product} or send a message. Sign in again only if that does not help.`
      };
    case 'credentials_missing':
      return {
        label: 'Sign-in not found',
        detail: `The ${product} sign-in that PromptFuel used before is no longer there. Sign in to ${product} again, or turn this source off in PromptFuel settings.`
      };
    case 'auth_rejected':
      return {
        label: 'Sign-in required',
        detail: viaCli
          ? `The ${product} CLI reported that sign-in is required. Sign in to ${product} again.`
          : `${service} rejected the saved sign-in${status}. Sign in to ${product} again.`
      };
    case 'rate_limited':
      return { label: 'Refresh paused', detail: `${service} received too many requests${status}.${retry}` };
    case 'server_error':
      return { label: 'Service error', detail: `${service} could not answer the quota request${status}.${retry}` };
    case 'network_error':
      return viaCli
        ? { label: 'Refresh failed', detail: `The ${product} CLI did not finish.${retry}` }
        : { label: 'Connection failed', detail: `${service} could not be reached.${retry}` };
    case 'invalid_response':
      return { label: 'Unreadable response', detail: `${service} answered without recognizable quota data.${retry}` };
    case 'executable_missing':
      return { label: `${product} not found`, detail: `The ${product} CLI is not installed in its usual location.` };
    case 'unsupported_platform':
      return { label: 'Not supported here', detail: `${product} quota is available on Windows only.` };
  }
}
