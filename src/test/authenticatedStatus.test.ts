import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildUsageDashboardModel } from '../panel/usageDashboardModel';
import type { ProviderUsageState } from '../types';

function makeProviderState(overrides: Partial<ProviderUsageState> = {}): ProviderUsageState {
  return {
    provider: 'claude',
    source: 'local statusLine/hook state',
    stale: false,
    lastUpdatedEpochMs: Date.now(),
    ...overrides
  };
}

function dashboardProvider(overrides: Partial<ProviderUsageState> = {}) {
  const model = buildUsageDashboardModel({ states: [makeProviderState(overrides)], enabledProviders: ['claude'] });
  const provider = model.providers.find(p => p.provider === 'claude');
  assert.ok(provider, 'claude provider present');
  return provider;
}

describe('authenticated status presentation', () => {
  it('reports no failure while signed in, switched off or never configured', () => {
    for (const authenticatedStatus of [undefined, 'success', 'disabled', 'not_configured', 'skipped'] as const) {
      const provider = dashboardProvider({ authenticatedStatus, authenticatedError: 'Authenticated refresh is disabled.' });
      assert.equal(provider.failure, undefined, String(authenticatedStatus));
      assert.equal(provider.error, undefined, String(authenticatedStatus));
    }
  });

  it('describes a failed refresh from its typed status and never from its raw message', () => {
    for (const authenticatedStatus of ['http_error', 'network_error', 'auth_expired', 'parse_error', 'token_expired', 'credentials_missing'] as const) {
      const provider = dashboardProvider({ authenticatedStatus, authenticatedError: 'raw internal text' });
      assert.ok(provider.failure?.label && provider.failure.detail, authenticatedStatus);
      assert.doesNotMatch(JSON.stringify(provider), /raw internal text/);
    }
  });

  it('keeps local provider errors visible even when authenticated refresh is skipped', () => {
    const provider = dashboardProvider({
      authenticatedStatus: 'skipped',
      authenticatedError: 'Manual authenticated refresh is disabled.',
      error: 'Corrupt local state file'
    });

    assert.equal(provider.error, 'Corrupt local state file');
    assert.equal(provider.failure, undefined);
  });
});
