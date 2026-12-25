import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { formatStatus } from '../display/format';
import { buildUsageDashboardModel } from '../panel/usageDashboardModel';
import { describeQuotaFailure, isLocalStatus, quotaFailureFromState, wasPreviouslyAuthenticated, type QuotaFailureCause } from '../quota/failureCause';
import type { AuthenticatedQuotaStatus, ProviderName, ProviderUsageState } from '../types';
import { createControllerHarness, type ControllerHarness, type QuotaReply } from './support/controllerHarness';

const TOKEN = 'synthetic-secret-token';
const MINUTE = 60_000;

describe('quota failure causes', () => {
  it('derives the cause from typed fields only', () => {
    const cases: Array<[AuthenticatedQuotaStatus | undefined, number | undefined, QuotaFailureCause | undefined]> = [
      ['token_expired', undefined, 'token_expired'],
      ['credentials_missing', undefined, 'credentials_missing'],
      ['auth_expired', 401, 'auth_rejected'],
      ['auth_expired', undefined, 'auth_rejected'],
      ['http_error', 429, 'rate_limited'],
      ['http_error', 500, 'server_error'],
      ['network_error', undefined, 'network_error'],
      ['parse_error', 200, 'invalid_response'],
      ['executable_missing', undefined, 'executable_missing'],
      ['unsupported_platform', undefined, 'unsupported_platform'],
      ['success', 200, undefined],
      ['not_configured', undefined, undefined],
      ['disabled', undefined, undefined],
      ['skipped', undefined, undefined],
      ['backoff', undefined, undefined],
      [undefined, undefined, undefined]
    ];
    for (const [authenticatedStatus, authenticatedHttpStatus, cause] of cases) {
      const state = { authenticatedStatus, authenticatedHttpStatus, authenticatedError: 'HTTP 429 sign-in timed out backoff' };
      assert.equal(quotaFailureFromState(state)?.cause, cause, `${authenticatedStatus} ${authenticatedHttpStatus}`);
    }
  });

  it('offers a retry time only while a network backoff is running', () => {
    const at = (authenticatedStatus: AuthenticatedQuotaStatus, until: number) =>
      quotaFailureFromState({ authenticatedStatus, authenticatedBackoffUntilEpochMs: until }, 1000)?.retryAtEpochMs;
    assert.equal(at('network_error', 2000), 2000);
    assert.equal(at('network_error', 1000), undefined);
    assert.equal(at('token_expired', 2000), undefined);
  });

  it('words every cause for every provider without leaking placeholders or impossible advice', () => {
    const causes: QuotaFailureCause[] = ['token_expired', 'credentials_missing', 'auth_rejected', 'rate_limited', 'server_error',
      'network_error', 'invalid_response', 'executable_missing', 'unsupported_platform'];
    const products: Array<[ProviderName, string]> = [['claude', 'Claude'], ['codex', 'Codex|OpenAI'], ['antigravity-gemini', 'Antigravity'], ['antigravity-claude-gpt', 'Antigravity']];
    for (const [provider, product] of products) {
      const labels = causes.map(cause => {
        const { label, detail } = describeQuotaFailure({ cause }, provider);
        assert.match(detail, new RegExp(product), `${provider} ${cause}`);
        assert.doesNotMatch(label + detail, /undefined|null|retry at/, `${provider} ${cause}`);
        return label;
      });
      assert.equal(new Set(labels).size, causes.length, `${provider} causes stay distinguishable`);
    }
  });

  it('includes the status and retry time when they are known', () => {
    const retryAtEpochMs = Date.UTC(2026, 0, 1, 15, 42);
    const time = new Date(retryAtEpochMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const { label, detail } = describeQuotaFailure({ cause: 'rate_limited', httpStatus: 429, retryAtEpochMs }, 'claude');
    assert.equal(label, 'Refresh paused');
    assert.ok(detail.includes('HTTP 429') && detail.includes(time), detail);
  });

  it('separates never signed in from signed in before', () => {
    const saved = (fields: Partial<ProviderUsageState>) => wasPreviouslyAuthenticated({ provider: 'claude', ...fields });
    assert.equal(wasPreviouslyAuthenticated(undefined), false);
    assert.equal(saved({}), false);
    assert.equal(saved({ authenticatedStatus: 'not_configured' }), false);
    assert.equal(saved({ authenticatedStatus: 'success' }), true);
    assert.equal(saved({ authenticatedStatus: 'auth_expired' }), true);
    assert.equal(saved({ authenticatedStatus: 'credentials_missing' }), true);
    assert.equal(saved({ authenticatedStatus: 'not_configured', sevenDay: { usedPercentage: 4 } }), true);
  });
});

describe('failed refreshes through the controller', () => {
  let harness: ControllerHarness;
  beforeEach(async () => { harness = await createControllerHarness(); });
  afterEach(() => harness.dispose());

  const credentials = (expiresInMs?: number) => ({
    claudeAiOauth: { accessToken: TOKEN, ...(expiresInMs === undefined ? {} : { expiresAt: harness.now() + expiresInMs }) }
  });
  const quota = (sevenDay = 20, fiveHour = 30): QuotaReply => ({
    status: 200,
    body: {
      five_hour: { utilization: fiveHour, resets_at: new Date(harness.now() + 4 * 60 * MINUTE).toISOString() },
      seven_day: { utilization: sevenDay, resets_at: new Date(harness.now() + 100 * 60 * MINUTE).toISOString() }
    }
  });
  const automatic = () => harness.controller.refreshNow({ allowAuthenticated: true });
  const cause = () => quotaFailureFromState(harness.state('claude') ?? {}, harness.now())?.cause;
  const signedInOnce = async () => {
    await harness.writeClaudeCredentials(credentials());
    harness.setReply(quota());
    await automatic();
    assert.equal(harness.requests.length, 1);
    assert.equal(cause(), undefined);
  };

  it('sends nothing with an expired token, keeps the last reading, and recovers on the next automatic refresh', async () => {
    await signedInOnce();
    const before = harness.state('claude')!;
    harness.advance(6 * MINUTE);
    await harness.writeClaudeCredentials(credentials(-1));
    await automatic();
    await automatic();

    const expired = harness.state('claude')!;
    assert.equal(harness.requests.length, 1, 'an expired token is never sent');
    assert.equal(cause(), 'token_expired');
    assert.equal(expired.sevenDay?.usedPercentage, 20);
    assert.equal(expired.sevenDay?.sourceUpdatedEpochMs, before.sevenDay?.sourceUpdatedEpochMs, 'the old reading keeps its own time');
    assert.equal(expired.lastUpdatedEpochMs, before.lastUpdatedEpochMs);
    assert.equal(expired.authenticatedBackoffUntilEpochMs, undefined);
    assert.match(harness.status.tooltip, /Claude: Waiting for Claude Code\. /);
    assert.doesNotMatch(harness.status.tooltip, /Some live quota data is incomplete/);

    await harness.writeClaudeCredentials(credentials(60 * MINUTE));
    harness.setReply(quota(25));
    await automatic();
    assert.equal(harness.requests.length, 2, 'the renewed token is used at once, with no wait');
    assert.equal(cause(), undefined);
    assert.equal(harness.state('claude')?.sevenDay?.usedPercentage, 25);
  });

  it('does not count local failures toward the next network backoff', async () => {
    await harness.writeClaudeCredentials(credentials(-1));
    for (let cycle = 0; cycle < 5; cycle++) await automatic();
    await harness.writeClaudeCredentials(credentials());
    harness.setReply({ status: 500 });
    await automatic();
    const until = harness.state('claude')!.authenticatedBackoffUntilEpochMs!;
    assert.ok(until - harness.now() <= 61_000, 'the first network failure still gets the first, shortest wait');
  });

  it('treats a token within a minute of expiry as expired', async () => {
    harness.setReply(quota());
    await harness.writeClaudeCredentials(credentials(60_000));
    await automatic();
    assert.equal(harness.requests.length, 0);
    await harness.writeClaudeCredentials(credentials(75_000));
    await automatic();
    assert.equal(harness.requests.length, 1);
  });

  it('stays quiet when Claude was never signed in, and starts working once it is', async () => {
    for (const content of [undefined, '{ not json', { claudeAiOauth: {} }]) {
      if (content !== undefined) await harness.writeClaudeCredentials(content);
      await automatic();
      assert.equal(harness.state('claude')?.authenticatedStatus, 'not_configured');
      assert.equal(cause(), undefined);
      assert.doesNotMatch(harness.status.tooltip, /not found|incomplete/i);
    }
    assert.equal(harness.requests.length, 0);
    await signedInOnce();
  });

  it('reports a sign-in that disappears, across restarts, until it returns', async () => {
    await signedInOnce();
    harness.advance(6 * MINUTE);
    for (const lose of [() => harness.removeClaudeCredentials(), () => harness.writeClaudeCredentials('{ not json')]) {
      await lose();
      await automatic();
      assert.equal(cause(), 'credentials_missing');
    }
    harness.restart();
    await automatic();
    assert.equal(cause(), 'credentials_missing');
    assert.match(harness.status.tooltip, /Claude: Sign-in not found\. /);
    assert.equal(harness.requests.length, 1);

    await harness.writeClaudeCredentials(credentials());
    await automatic();
    assert.equal(harness.requests.length, 2);
    assert.equal(cause(), undefined);
  });

  it('names each network failure and keeps the name while waiting', async () => {
    const cases: Array<[QuotaReply, QuotaFailureCause]> = [
      [{ status: 401 }, 'auth_rejected'],
      [{ status: 403 }, 'auth_rejected'],
      [{ status: 429 }, 'rate_limited'],
      [{ status: 500 }, 'server_error'],
      ['drop', 'network_error'],
      [{ status: 200, body: 'not json' }, 'invalid_response'],
      [{ status: 200, body: { unrelated: true } }, 'invalid_response']
    ];
    await harness.writeClaudeCredentials(credentials());
    for (const [reply, expected] of cases) {
      harness.advance(31 * MINUTE);
      harness.setReply(reply);
      const sent = harness.requests.length;
      await automatic();
      assert.equal(cause(), expected);
      await automatic();
      assert.equal(harness.requests.length, sent + 1, `${expected} waits before trying again`);
      assert.equal(cause(), expected, `${expected} is still named during the wait`);
      assert.ok(quotaFailureFromState(harness.state('claude')!, harness.now())?.retryAtEpochMs, `${expected} shows when it retries`);
    }
  });

  it('never shortens a rate limit, even for a manual refresh with an expired window', async () => {
    await signedInOnce();
    harness.advance(5 * 60 * MINUTE);
    harness.setReply({ status: 429, headers: { 'retry-after': '1200' } });
    await automatic();
    assert.equal(harness.requests.length, 2);

    harness.advance(2 * MINUTE);
    await harness.controller.refreshManually();
    await harness.controller.refreshNow({ trigger: 'reset', allowAuthenticated: true, bypassAuthenticatedPollDelay: true, bypassAuthenticatedBackoff: true });
    assert.equal(harness.requests.length, 2);
    assert.equal(cause(), 'rate_limited');

    // The token expiring meanwhile neither ends the wait nor replaces its reason.
    const until = harness.state('claude')!.authenticatedBackoffUntilEpochMs;
    await harness.writeClaudeCredentials(credentials(-1));
    await automatic();
    assert.equal(cause(), 'rate_limited');
    assert.equal(harness.state('claude')!.authenticatedBackoffUntilEpochMs, until);

    harness.advance(19 * MINUTE);
    await automatic();
    assert.equal(cause(), 'token_expired');
    assert.equal(harness.requests.length, 2);
  });

  it('still lets a manual refresh past an ordinary failure once a window has expired', async () => {
    await signedInOnce();
    harness.advance(5 * 60 * MINUTE);
    harness.setReply({ status: 500 });
    await automatic();
    await automatic();
    assert.equal(harness.requests.length, 2);
    await harness.controller.refreshManually();
    assert.equal(harness.requests.length, 3);
  });

  it('does not turn a reset months away into a request loop', async () => {
    await harness.writeClaudeCredentials(credentials());
    harness.setReply({ status: 200, body: {
      five_hour: { utilization: 10, resets_at: '2090-01-01T00:00:00Z' },
      seven_day: { utilization: 20, resets_at: '2090-01-01T00:00:00Z' }
    } });
    await automatic();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(harness.requests.length, 1);
  });

  it('loads state saved by 1.0.32', async () => {
    const { claudeHomeFingerprint } = require('../claudeHome') as typeof import('../claudeHome');
    const stateDirectory = path.join(harness.root, 'state');
    fs.mkdirSync(stateDirectory, { recursive: true });
    for (const authenticatedStatus of ['backoff', 'auth_expired']) {
      fs.writeFileSync(path.join(stateDirectory, 'authenticated-quota-cache.json'), JSON.stringify({
        claudeHomeId: claudeHomeFingerprint(),
        providers: [{
          provider: 'claude', authenticatedStatus, sourceKind: 'authenticated', lastUpdatedEpochMs: harness.now() - MINUTE,
          sevenDay: { usedPercentage: 40, resetsAtEpochSeconds: Math.floor(harness.now() / 1000) + 3600, sourceKind: 'authenticated', sourceUpdatedEpochMs: harness.now() - MINUTE }
        }]
      }));
      harness.restart();
      await harness.controller.refreshNow({ allowAuthenticated: false });
      assert.equal(harness.state('claude')?.sevenDay?.usedPercentage, 40, authenticatedStatus);
    }
  });

  it('logs the cause once, says whether a request was sent, and never logs the credential', async () => {
    await harness.writeClaudeCredentials(credentials(-1));
    for (let cycle = 0; cycle < 4; cycle++) await automatic();
    const outcomes = harness.logs.filter(line => line.includes('Authenticated refresh completed'));
    assert.equal(outcomes.length, 1, 'an unchanged local cause is not repeated every cycle');
    assert.match(outcomes[0], /outcome=token_expired request=none/);

    await harness.writeClaudeCredentials(credentials());
    harness.setReply({ status: 500 });
    await automatic();
    assert.match(harness.logs.filter(line => line.includes('Authenticated refresh completed')).at(-1)!, /outcome=http_error request=sent http=500/);
    const everything = harness.logs.join('\n');
    assert.ok(!everything.includes(TOKEN));
    assert.ok(!everything.includes('.credentials.json'));
  });
});

describe('failure presentation', () => {
  it('lists a failed refresh in the tooltip once, beside the source it belongs to', () => {
    const at = Date.now() - 5 * MINUTE;
    const window = { usedPercentage: 10, resetsAtEpochSeconds: Math.floor(Date.now() / 1000) + 3600, sourceKind: 'cache' as const, sourceUpdatedEpochMs: at };
    const states: ProviderUsageState[] = [
      { provider: 'claude', authenticatedStatus: 'token_expired', sevenDay: window, fiveHour: window, lastUpdatedEpochMs: at },
      { provider: 'codex', authenticatedStatus: 'success', sevenDay: window, fiveHour: window, lastUpdatedEpochMs: at }
    ];
    const { tooltip } = formatStatus(states, { displayMode: 'standard', statusMode: 'remaining' });
    assert.equal(tooltip.match(/Waiting for Claude Code/g)?.length, 1);
    assert.doesNotMatch(tooltip, /Codex: /);
  });

  it('dates a failed source by its last good reading, not by the attempt', () => {
    const at = Date.now() - 45 * MINUTE;
    const { tooltip } = formatStatus([{
      provider: 'claude', authenticatedStatus: 'http_error', authenticatedHttpStatus: 500, lastAuthenticatedRefreshEpochMs: Date.now(), lastUpdatedEpochMs: at,
      sevenDay: { usedPercentage: 10, sourceKind: 'cache', sourceUpdatedEpochMs: at }
    }], { displayMode: 'standard', statusMode: 'remaining' });
    assert.match(tooltip, /Updated 45m ago/);
  });

  it('gives the dashboard the same wording', () => {
    const model = buildUsageDashboardModel({ states: [{ provider: 'claude', authenticatedStatus: 'auth_expired', authenticatedHttpStatus: 401 }], enabledProviders: ['claude'] });
    const failure = model.providers[0].failure!;
    assert.deepEqual({ label: failure.label, detail: failure.detail }, describeQuotaFailure({ cause: 'auth_rejected', httpStatus: 401 }, 'claude'));
  });

  it('treats exactly the causes decided before a request as local', () => {
    for (const status of ['token_expired', 'credentials_missing', 'not_configured'] as const) assert.equal(isLocalStatus(status), true, status);
    for (const status of ['success', 'http_error', 'network_error', 'auth_expired', 'parse_error', 'disabled'] as const) assert.equal(isLocalStatus(status), false, status);
  });
});
