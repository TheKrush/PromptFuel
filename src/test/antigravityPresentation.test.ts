import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  antigravityMinimum,
  antigravityObservation,
  antigravityPoolStates,
  applyAntigravityAcquisitionToStates,
  currentAntigravityBuckets
} from '../providers/antigravityPresentation';
import { parseAntigravityCliQuota } from '../providers/antigravityQuota';
import { formatStatus } from '../display/format';
import { buildUsageDashboardModel, buildUsageProviders } from '../panel/usageDashboardModel';
import { buildFuelSidebarModel } from '../sidebar/fuelSidebarModel';
import { buildUsageOverviewItems } from '../usageOverview';
import { KNOWN_PROVIDERS } from '../types';

describe('Antigravity current quota presentation', () => {
  it('chooses minimum per explicit window and excludes expired allowances', () => {
    const now = 2_000_000;
    const observation = antigravityObservation({ status: 'partial', buckets: [
      { group: 1, bucket: 1, window: '5h', remainingPercent: 80, resetAtEpochSeconds: 3000 },
      { group: 2, bucket: 1, window: '5h', remainingPercent: 30, resetAtEpochSeconds: 1000 },
      { group: 2, bucket: 2, window: 'weekly', remainingPercent: 55 }
    ] }, now)!;
    assert.equal(observation.completeness, 'partial');
    assert.equal(antigravityMinimum(observation, '5h', now), undefined);
    assert.equal(antigravityMinimum(observation, 'weekly', now), undefined);
    assert.equal(currentAntigravityBuckets(observation, now).length, 2);
    const complete = { ...observation, completeness: 'complete' as const };
    assert.equal(antigravityMinimum(complete, '5h', now), undefined);
    assert.equal(antigravityMinimum(complete, 'weekly', now), 55);
  });

  it('does not invent an observation or missing window', () => {
    assert.equal(antigravityObservation({ status: 'invalid', buckets: [] }), undefined);
    const observation = antigravityObservation({ status: 'complete', buckets: [{ group: 1, bucket: 1, window: 'other', remainingPercent: 60 }] })!;
    assert.equal(antigravityMinimum(observation, 'weekly'), undefined);
  });

  it('projects independent Gemini and Claude/GPT pool states without reversing remaining/used or fabricating resets', () => {
    const now = 1_780_000_000_000;
    const summary = parseAntigravityCliQuota({
      status: 'SUCCESS',
      command: { data: { groups: [
        { name: 'Gemini Models', buckets: [
          { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.92, reset_time: '2030-01-04T00:00:00Z' },
          { id: 'gemini-5h', window: '5h', remaining_fraction: 0.93, reset_time: '2030-01-01T05:00:00Z' }
        ] },
        { name: 'Claude and GPT models', buckets: [
          { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.04, reset_time: '2030-01-04T01:00:00Z' },
          { id: '3p-5h', window: '5h', remaining_fraction: 1 }
        ] }
      ] } }
    });
    const pools = antigravityPoolStates(summary, now - 60_000, now);
    assert.equal(pools.length, 2);

    assert.equal(pools[0].pool, 'gemini');
    assert.equal(pools[0].label, 'Antigravity (Gemini)');
    assert.equal(pools[0].stale, false);
    assert.equal(pools[0].partial, false);
    assert.ok(Math.abs((pools[0].sevenDay?.usedPercentage ?? 0) - 8) < 1e-6);
    assert.ok(Math.abs((pools[0].fiveHour?.usedPercentage ?? 0) - 7) < 1e-6);

    assert.equal(pools[1].pool, 'claude-gpt');
    assert.equal(pools[1].label, 'Antigravity (Claude/GPT)');
    assert.ok(Math.abs((pools[1].sevenDay?.usedPercentage ?? 0) - 96) < 1e-6);
    assert.equal(pools[1].fiveHour?.usedPercentage, 0);
    assert.equal(pools[1].fiveHour?.resetsAtEpochSeconds, undefined, 'omitted reset_time is not fabricated');

    const agedPools = antigravityPoolStates(summary, now - 25 * 60_000, now);
    assert.equal(agedPools[0].stale, true, 'B1 freshness marks observations older than 20m stale');
  });

  it('integrates both Antigravity pools across status bar, sidebar, overview, and dashboard without touching Claude/Codex', () => {
    const now = Date.now();
    const summary = parseAntigravityCliQuota({
      status: 'SUCCESS',
      command: { data: { groups: [
        { name: 'Gemini Models', buckets: [
          { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.92, reset_time: '2030-01-04T00:00:00Z' },
          { id: 'gemini-5h', window: '5h', remaining_fraction: 0.93, reset_time: '2030-01-01T05:00:00Z' }
        ] },
        { name: 'Claude and GPT models', buckets: [
          { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.04, reset_time: '2030-01-04T01:00:00Z' },
          { id: '3p-5h', window: '5h', remaining_fraction: 1 }
        ] }
      ] } }
    });
    const statesMap = applyAntigravityAcquisitionToStates({ ok: true, summary, observedAtEpochMs: now - 30_000 }, {}, now);
    const states = [statesMap['antigravity-gemini']!, statesMap['antigravity-claude-gpt']!];

    const enabledSources = {
      ...KNOWN_PROVIDERS,
      'antigravity-gemini': { ...KNOWN_PROVIDERS['antigravity-gemini'], enabled: true },
      'antigravity-claude-gpt': { ...KNOWN_PROVIDERS['antigravity-claude-gpt'], enabled: true }
    };

    const compact = formatStatus(states, { displayMode: 'compact', statusMode: 'remaining', normalizedSources: enabledSources });
    assert.ok(compact.text.includes('AG '), `compact includes AG: ${compact.text}`);
    assert.ok(compact.text.includes('AC '), `compact includes AC: ${compact.text}`);

    const summaryMode = formatStatus(states, { displayMode: 'summary', statusMode: 'remaining', normalizedSources: enabledSources });
    assert.ok(summaryMode.text.includes('AG '), `AGY Gemini collapses to its short alias and dot: ${summaryMode.text}`);
    assert.ok(!summaryMode.text.includes('healthy'), `no redundant healthy count suffix: ${summaryMode.text}`);
    assert.ok(summaryMode.text.includes('AC '), `at-risk pool keeps short label: ${summaryMode.text}`);

    const providers = buildUsageProviders({ states, enabledProviders: ['antigravity-gemini', 'antigravity-claude-gpt'], normalizedSources: enabledSources });
    const sidebar = buildFuelSidebarModel(providers);
    assert.deepEqual(sidebar.sources.map(s => s.label), ['AGY Gemini', 'AGY Claude/GPT']);
    const overview = buildUsageOverviewItems(providers, 'compact');
    assert.equal(overview.filter(i => i.kind === 'source').length, 2);

    const dashboard = buildUsageDashboardModel({ states, enabledProviders: ['antigravity-gemini', 'antigravity-claude-gpt'], normalizedSources: enabledSources });
    assert.ok(dashboard.tabs.some(t => t.key === 'antigravity'), 'Antigravity tab is present');
    assert.equal(dashboard.tabs.some(t => t.key === 'claude' || t.key === 'codex'), false, 'native Claude/Codex tabs are not enabled');

    const failed = applyAntigravityAcquisitionToStates({ ok: false, category: 'timeout' }, statesMap, now + 1000);
    assert.equal(failed['antigravity-gemini']?.fiveHour !== undefined, true, 'last known valid window is preserved on transient timeout');
    assert.equal(failed['antigravity-gemini']?.error, 'Antigravity CLI timed out.');
  });
});
