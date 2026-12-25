import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AntigravityFailureCategory } from '../providers/antigravityAcquisition';
import { applyAntigravityAcquisitionToStates, type AntigravityStates } from '../providers/antigravityPresentation';
import { parseAntigravityCliQuota } from '../providers/antigravityQuota';
import { quotaFailureFromState } from '../quota/failureCause';
import { formatStatus } from '../display/format';
import { buildUsageDashboardModel, buildUsageProviders } from '../panel/usageDashboardModel';
import { buildFuelSidebarModel } from '../sidebar/fuelSidebarModel';
import { buildUsageOverviewItems } from '../usageOverview';
import { KNOWN_PROVIDERS, type ProviderName } from '../types';
import { cliAnswer } from './support/fakeAntigravityCli';

const MINUTE = 60_000;
const RESET = '2090-01-01T00:00:00Z';
const PROVIDERS: ProviderName[] = ['antigravity-gemini', 'antigravity-claude-gpt'];
const SOURCES = {
  ...KNOWN_PROVIDERS,
  'antigravity-gemini': { ...KNOWN_PROVIDERS['antigravity-gemini'], enabled: true },
  'antigravity-claude-gpt': { ...KNOWN_PROVIDERS['antigravity-claude-gpt'], enabled: true }
};

type Answer = Parameters<typeof cliAnswer>[0];
const HEALTHY: Answer = {
  gemini: { weekly: { remaining: 0.92, reset: RESET }, '5h': { remaining: 0.93, reset: RESET } },
  claudeGpt: { weekly: { remaining: 0.9, reset: RESET }, '5h': { remaining: 1 } }
};
const apply = (answer: Answer, previous: AntigravityStates = {}, observedAt = Date.now(), now = observedAt) =>
  applyAntigravityAcquisitionToStates({ ok: true, summary: parseAntigravityCliQuota(cliAnswer(answer)), observedAtEpochMs: observedAt }, previous, now, { nextRefreshEpochMs: now + 5 * MINUTE });
const status = (states: AntigravityStates) =>
  formatStatus(PROVIDERS.map(provider => states[provider as 'antigravity-gemini']!), { displayMode: 'summary', statusMode: 'remaining', normalizedSources: SOURCES });
const statusText = (states: AntigravityStates) => status(states).text;
const dashboard = (states: AntigravityStates) =>
  buildUsageProviders({ states: Object.values(states), enabledProviders: PROVIDERS, normalizedSources: SOURCES });

describe('Antigravity pool states', () => {
  it('keep the pools independent and convert remaining to used without inventing resets', () => {
    const states = apply({ ...HEALTHY, claudeGpt: { weekly: { remaining: 0.04, reset: RESET }, '5h': { remaining: 1 } } });
    const gemini = states['antigravity-gemini']!;
    const claudeGpt = states['antigravity-claude-gpt']!;
    assert.ok(Math.abs(gemini.sevenDay!.usedPercentage! - 8) < 1e-6);
    assert.ok(Math.abs(gemini.fiveHour!.usedPercentage! - 7) < 1e-6);
    assert.ok(Math.abs(claudeGpt.sevenDay!.usedPercentage! - 96) < 1e-6);
    assert.equal(claudeGpt.fiveHour!.usedPercentage, 0);
    assert.equal(claudeGpt.fiveHour!.resetsAtEpochSeconds, undefined);
    assert.equal(gemini.stale, false);
  });

  it('reach the status bar, sidebar, overview and dashboard without adding Claude or Codex', () => {
    const states = apply({ ...HEALTHY, claudeGpt: { weekly: { remaining: 0.04, reset: RESET }, '5h': { remaining: 1 } } });
    assert.match(statusText(states), /AG \S+ .*AC .*4%/u);
    const providers = dashboard(states);
    assert.deepEqual(buildFuelSidebarModel(providers).sources.map(source => source.label), ['AGY Gemini', 'AGY Claude/GPT']);
    assert.equal(buildUsageOverviewItems(providers, 'compact').filter(item => item.kind === 'source').length, 2);
    const tabs = buildUsageDashboardModel({ states: Object.values(states), enabledProviders: PROVIDERS, normalizedSources: SOURCES }).tabs.map(tab => tab.key);
    assert.ok(tabs.includes('antigravity'));
    assert.equal(tabs.includes('claude') || tabs.includes('codex'), false);
  });

  it('call a reading old after 20 minutes', () => {
    const now = Date.now();
    assert.equal(apply(HEALTHY, {}, now - 25 * MINUTE, now)['antigravity-gemini']!.stale, true);
  });
});

describe('partial Antigravity answers', () => {
  const earlier = Date.now() - 6 * MINUTE;
  const now = earlier + 5 * MINUTE;

  it('keep a pool the answer left out, as an old reading with a named cause', () => {
    const states = apply({ gemini: HEALTHY.gemini, claudeGpt: { weekly: {}, '5h': {} } }, apply(HEALTHY, {}, earlier), now);
    const kept = states['antigravity-claude-gpt']!;
    assert.ok(Math.abs(kept.sevenDay!.usedPercentage! - 10) < 1e-6);
    assert.equal(kept.sevenDay!.sourceUpdatedEpochMs, earlier, 'its own observation time');
    assert.equal(kept.lastUpdatedEpochMs, earlier);
    assert.equal(quotaFailureFromState(kept)?.cause, 'invalid_response');
    const [gemini, claudeGpt] = dashboard(states);
    assert.equal(gemini.stale, false);
    assert.equal(claudeGpt.stale, true);
    assert.deepEqual(claudeGpt.windows.map(window => window.health), ['stale', 'stale']);
    assert.match(statusText(states), /AC .*90%.+/u, 'old, so its percentage stays visible instead of a healthy dot');
  });

  it('keep one omitted window as old, beside the current one', () => {
    const states = apply({ ...HEALTHY, gemini: { weekly: { remaining: 0.8, reset: RESET } } }, apply(HEALTHY, {}, earlier), now);
    const gemini = states['antigravity-gemini']!;
    assert.equal(gemini.authenticatedStatus, 'success');
    assert.ok(Math.abs(gemini.sevenDay!.usedPercentage! - 20) < 1e-6);
    assert.equal(gemini.fiveHour!.sourceUpdatedEpochMs, earlier);
    const [provider] = dashboard(states);
    assert.deepEqual(provider.windows.map(window => [window.key, window.health]), [['sevenDay', undefined], ['fiveHour', 'stale']]);
    assert.match(statusText(states), /AG .*80%/u, 'not collapsed to a healthy dot');
  });

  it('mark and date the old window in the tooltip, although the other one is current', () => {
    const before = apply({ ...HEALTHY, gemini: { weekly: { remaining: 0.9 }, '5h': { remaining: 0.02 } } }, {}, now - 3 * 60 * MINUTE);
    const tooltip = status(apply({ ...HEALTHY, gemini: { weekly: { remaining: 0.8 } } }, before, now)).tooltip;
    assert.match(tooltip, /AGY Gemini \| 7d \| \S+ \| \*\*80%\*\*/u);
    assert.match(tooltip, /AGY Gemini \| 5h \| \S+ \| \*\*2%~\*\*/u);
    assert.match(tooltip, /Updated: AGY Gemini [^·]*\(5h 3h\d\dm ago\)/);
  });

  it('call a value that was never reported missing, never zero and never healthy', () => {
    const states = apply({ gemini: { weekly: { remaining: 0.8 }, '5h': {} } }, {}, now);
    assert.equal(states['antigravity-gemini']!.fiveHour, undefined);
    assert.match(statusText(states), /AG .*80%.*5h missing/u);
    const absent = states['antigravity-claude-gpt'];
    assert.ok(absent, 'a pool that is on always has a state');
    assert.equal(absent.sevenDay ?? absent.fiveHour, undefined);
    assert.match(statusText(states), /AC unavailable/u);
  });

  it('stop showing an omitted reading once its allowance has reset', () => {
    const reset = new Date(earlier + 2 * MINUTE).toISOString();
    const before = apply({ ...HEALTHY, gemini: { ...HEALTHY.gemini, '5h': { remaining: 0.1, reset } } }, {}, earlier);
    const states = apply({ ...HEALTHY, gemini: { weekly: HEALTHY.gemini!.weekly } }, before, now);
    assert.equal(states['antigravity-gemini']!.fiveHour, undefined);
    assert.equal(states['antigravity-gemini']!.authenticatedWindows!.fiveHour!.availability, 'unavailable');
  });

  it('recover fully with the next complete answer', () => {
    const partial = apply({ gemini: HEALTHY.gemini }, apply(HEALTHY, {}, earlier), now);
    const recovered = apply(HEALTHY, partial, now);
    assert.deepEqual(recovered, apply(HEALTHY, {}, now));
  });
});

describe('failed Antigravity checks', () => {
  const observed = Date.now();
  const fail = (category: AntigravityFailureCategory, previous: AntigravityStates, now = observed + MINUTE) =>
    applyAntigravityAcquisitionToStates({ ok: false, category }, previous, now, { backoffUntilEpochMs: now + MINUTE });

  it('name every cause', () => {
    const causes: Record<Exclude<AntigravityFailureCategory, 'cancelled'>, string> = {
      missing_executable: 'executable_missing',
      unsupported_platform: 'unsupported_platform',
      auth_required: 'auth_rejected',
      invalid_json: 'invalid_response',
      invalid_schema: 'invalid_response',
      timeout: 'network_error',
      non_zero_exit: 'network_error',
      spawn_error: 'network_error',
      oversized_output: 'network_error'
    };
    for (const [category, cause] of Object.entries(causes)) {
      for (const state of Object.values(fail(category as AntigravityFailureCategory, {}))) {
        assert.equal(quotaFailureFromState(state, observed)?.cause, cause, category);
        assert.equal(state.stale, true);
        assert.equal(state.sevenDay, undefined);
      }
    }
  });

  it('keep the last reading at its own age', () => {
    const states = apply(HEALTHY, {}, observed);
    const recent = fail('timeout', states)['antigravity-gemini']!;
    assert.equal(recent.stale, false);
    assert.equal(recent.sevenDay!.sourceUpdatedEpochMs, observed);
    assert.equal(recent.authenticatedWindows!.sevenDay!.availability, 'cached');
    const old = fail('timeout', states, observed + 30 * MINUTE)['antigravity-gemini']!;
    assert.equal(old.stale, true);
    assert.ok(Math.abs(old.sevenDay!.usedPercentage! - 8) < 1e-6);
  });

  it('do not treat a passed reset as a refill', () => {
    const reset = new Date(observed + 30_000).toISOString();
    const before = apply({ ...HEALTHY, gemini: { weekly: { remaining: 0.9, reset }, '5h': { remaining: 0.9, reset } } }, {}, observed);
    const states = fail('timeout', before);
    assert.equal(states['antigravity-gemini']!.stale, true);
    assert.deepEqual(dashboard(states)[0].windows.map(window => window.health), ['stale', 'stale']);
  });
});
