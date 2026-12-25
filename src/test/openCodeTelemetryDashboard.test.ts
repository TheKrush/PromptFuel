import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  OPENCODE_BASIS_NOTE,
  buildOpenCodeTelemetryDashboard
} from '../panel/dashboard/openCodeTelemetryDashboard';
import { formatCount, formatUsd } from '../panel/dashboard/format';
import {
  OPENCODE_UNAVAILABLE_REASONS,
  type OpenCodeSessionUsageResult,
  type OpenCodeSessionUsageSummary
} from '../providers/opencodeSessionUsage';
import { buildUsageDashboardModel } from '../panel/usageDashboardModel';
import { SETTING_KEYS, validSettingUpdate } from '../panel/settingsModel';
import type { ProviderUsageState } from '../types';
import { openDashboardPage } from './support/dashboardHarness';
import { activateExtension } from './support/extensionHarness';
import { openSetupPage } from './support/setupHarness';

const now = Date.now();
const resetEpoch = Math.floor((now + 90 * 60 * 1000) / 1000);

function providerState(provider: 'claude' | 'codex'): ProviderUsageState {
  return {
    provider,
    fiveHour: { usedPercentage: 30, resetsAtEpochSeconds: resetEpoch },
    sevenDay: { usedPercentage: 40, resetsAtEpochSeconds: resetEpoch },
    source: 'test snapshot',
    lastUpdatedEpochMs: now,
    stale: false
  };
}

function okSummary(overrides: Partial<OpenCodeSessionUsageSummary> = {}): OpenCodeSessionUsageSummary {
  return {
    status: 'ok',
    observedAtEpochMs: now - 5 * 60 * 1000,
    sessionCount: 4,
    parentSessionCount: 3,
    subagentSessionCount: 1,
    archivedSessionCount: 1,
    sessionsWithoutModelInfoCount: 1,
    totals: {
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      reasoningTokens: 50_000,
      cacheReadTokens: 4_000_000,
      cacheWriteTokens: 0,
      reportedCostUsd: 15.84
    },
    earliestSessionStartEpochMs: now - 86_400_000,
    newestSessionStartEpochMs: now,
    ...overrides
  };
}

function readRepoFile(...segments: string[]): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', ...segments), 'utf8');
}

describe('OpenCode telemetry dashboard builder', () => {
  it('builds an available model with seven independent counter cards', () => {
    const model = buildOpenCodeTelemetryDashboard(okSummary());
    assert.equal(model.available, true);
    assert.equal(model.cards.length, 7);
    const keys = model.cards.map(card => card.key);
    assert.deepEqual(keys, [
      'opencode-sessions',
      'opencode-input',
      'opencode-output',
      'opencode-reasoning',
      'opencode-cache-read',
      'opencode-cache-write',
      'opencode-cost'
    ]);
    const byKey = new Map(model.cards.map(card => [card.key, card]));
    assert.equal(byKey.get('opencode-input')?.value, formatCount(1_000_000));
    assert.equal(byKey.get('opencode-output')?.value, formatCount(200_000));
    assert.equal(byKey.get('opencode-reasoning')?.value, formatCount(50_000));
    assert.equal(byKey.get('opencode-cache-read')?.value, formatCount(4_000_000));
    assert.equal(byKey.get('opencode-cache-write')?.value, formatCount(0));
    assert.equal(byKey.get('opencode-cost')?.value, formatUsd(15.84));
    assert.equal(byKey.get('opencode-cost')?.value, '$15.84');
    const sessions = byKey.get('opencode-sessions');
    assert.equal(sessions?.value, formatCount(4));
    assert.ok(sessions?.detail?.includes('top-level'), 'session breakdown counts top-level sessions');
    assert.ok(sessions?.detail?.includes('subagents'));
    assert.ok(sessions?.detail?.includes('archived'));
    assert.ok(sessions?.detail?.includes('without model info'));
    assert.ok(model.cards.every(card => !/total/i.test(card.label)), 'no combined-total card exists');
    assert.ok(byKey.get('opencode-cache-read')?.detail?.includes('not billable'), 'cached volume is never labeled billable');
  });

  it('keeps observation recency honest through the shared age formatter', () => {
    const fresh = buildOpenCodeTelemetryDashboard(okSummary());
    assert.equal(fresh.observedLabel, 'observed 5m ago');
    const unknown = buildOpenCodeTelemetryDashboard(okSummary({ observedAtEpochMs: Number.NaN }));
    assert.equal(unknown.observedLabel, 'observation time unknown');
  });

  it('reports empty databases as real zeros', () => {
    const model = buildOpenCodeTelemetryDashboard(okSummary({
      sessionCount: 0,
      parentSessionCount: 0,
      subagentSessionCount: 0,
      archivedSessionCount: 0,
      sessionsWithoutModelInfoCount: 0,
      totals: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reportedCostUsd: 0 },
      earliestSessionStartEpochMs: undefined,
      newestSessionStartEpochMs: undefined
    }));
    assert.equal(model.available, true, 'a zero-session database is available data, not an error');
    assert.equal(model.cards.length, 7);
    const byKey = new Map(model.cards.map(card => [card.key, card]));
    assert.equal(byKey.get('opencode-sessions')?.value, formatCount(0));
    assert.equal(byKey.get('opencode-input')?.value, formatCount(0));
    assert.equal(byKey.get('opencode-cost')?.value, '$0.00', 'zero cost is a real zero, not unknown');
  });

  it('maps every fixed failure category to a human label without data leakage', () => {
    for (const reason of OPENCODE_UNAVAILABLE_REASONS) {
      const result: OpenCodeSessionUsageResult = { status: 'unavailable', reason, observedAtEpochMs: now };
      const model = buildOpenCodeTelemetryDashboard(result);
      assert.equal(model.available, false, `${reason} renders unavailable`);
      assert.ok(model.reasonLabel && model.reasonLabel.length > 0, `${reason} carries a human label`);
      assert.deepEqual(model.cards, [], `${reason} produces no counter cards`);
      assert.equal(model.observedLabel, 'observation time unknown');
      const serialized = JSON.stringify(model);
      assert.ok(!serialized.includes(':\\\\') && !serialized.includes('c:\\'), `${reason} label carries no paths`);
    }
    for (const status of ['unsupported-runtime', 'unsupported-schema'] as const) {
      const model = buildOpenCodeTelemetryDashboard({ status, reason: 'session-table-missing', observedAtEpochMs: now });
      assert.equal(model.available, false);
      assert.deepEqual(model.cards, []);
    }
  });

  it('carries the harness separation and independence note', () => {
    assert.ok(OPENCODE_BASIS_NOTE.includes('execution harness'), 'OpenCode is identified as a harness, not a provider');
    assert.ok(OPENCODE_BASIS_NOTE.includes('never added into one total'), 'component independence is stated');
    assert.ok(OPENCODE_BASIS_NOTE.includes('subscription allowances'), 'separation from subscription accounting is stated');
    assert.equal(buildOpenCodeTelemetryDashboard(okSummary()).basisNote, OPENCODE_BASIS_NOTE);
  });
});

describe('OpenCode telemetry dashboard tab wiring', () => {
  const telemetry = buildOpenCodeTelemetryDashboard(okSummary());

  it('adds the OpenCode tab only when the telemetry model is present', () => {
    const withTelemetry = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')],
      openCodeTelemetry: telemetry
    });
    const tab = withTelemetry.tabs.find(entry => entry.key === 'opencode');
    assert.ok(tab, 'the OpenCode tab exists when telemetry is wired in');
    assert.equal(tab.label, 'OpenCode');
    assert.equal(tab.provider, undefined, 'the tab is not a claude/codex provider tab');
    assert.equal(withTelemetry.openCodeTelemetry, telemetry);

    const withoutTelemetry = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')]
    });
    assert.equal(withoutTelemetry.tabs.some(entry => entry.key === 'opencode'), false, 'the tab is absent while the setting is off');
    assert.equal(withoutTelemetry.openCodeTelemetry, undefined);
  });

  it('keeps existing provider accounting untouched by the OpenCode view model', () => {
    const withTelemetry = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')],
      openCodeTelemetry: telemetry
    });
    const withoutTelemetry = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')]
    });
    assert.deepEqual(
      withTelemetry.providers.map(provider => provider.provider),
      withoutTelemetry.providers.map(provider => provider.provider),
      'provider rows are identical with and without OpenCode telemetry'
    );
    assert.deepEqual(withTelemetry.details.cards, withoutTelemetry.details.cards, 'detail cards are identical with and without OpenCode telemetry');
    assert.ok(!JSON.stringify(withTelemetry.providers).includes('opencode'), 'OpenCode data never enters provider rows');
  });

  it('omits the tab from provider-scoped models', () => {
    const scoped = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')],
      scopedToProvider: 'codex',
      openCodeTelemetry: telemetry
    });
    assert.equal(scoped.tabs.some(entry => entry.key === 'opencode'), false);
  });
});

describe('OpenCode telemetry settings and rendering contract', () => {
  it('accepts only boolean opt-in writes for opencode.enabled', () => {
    assert.ok(SETTING_KEYS.includes('opencode.enabled'), 'the settings page may write opencode.enabled');
    assert.ok(validSettingUpdate('opencode.enabled', true));
    assert.ok(validSettingUpdate('opencode.enabled', false));
    assert.equal(validSettingUpdate('opencode.enabled', 'yes'), false);
    assert.equal(validSettingUpdate('opencode.enabled', 1), false);
  });

  it('contributes the setting disabled by default', () => {
    const pkg = JSON.parse(readRepoFile('package.json'));
    const setting = pkg.contributes.configuration.properties['promptFuel.opencode.enabled'];
    assert.equal(setting.type, 'boolean');
    assert.equal(setting.default, false, 'OpenCode telemetry is opt-in');
  });

  it('fills its tab with the totals, their age and where they come from', () => {
    const page = openDashboardPage();
    page.show(buildUsageDashboardModel({ states: [providerState('claude')], openCodeTelemetry: buildOpenCodeTelemetryDashboard(okSummary()) }));
    page.open('opencode');
    const telemetry = buildOpenCodeTelemetryDashboard(okSummary());
    for (const card of telemetry.cards) assert.ok(page.text().includes(`${card.label} ${card.value}`), card.label);
    assert.match(page.text(), /Read-only from local OpenCode session records; .*5m ago/);
    assert.ok(page.text().includes(OPENCODE_BASIS_NOTE));
    page.open('claude');
    assert.doesNotMatch(page.text(), /OpenCode/);
  });

  it('says why there is nothing to show, without treating the reason as markup', () => {
    const page = openDashboardPage();
    const telemetry = buildOpenCodeTelemetryDashboard({ status: 'unavailable', reason: 'database-not-found', observedAtEpochMs: now } as OpenCodeSessionUsageResult);
    page.show(buildUsageDashboardModel({ states: [], openCodeTelemetry: telemetry }));
    page.open('opencode');
    assert.ok(page.text().includes(telemetry.reasonLabel!));
    page.show(buildUsageDashboardModel({ states: [], openCodeTelemetry: { ...telemetry, reasonLabel: '<img src=x>' } }));
    assert.doesNotMatch(page.html(), /<img/);
    assert.ok(page.text().includes('<img src=x>'));
  });

  it('is turned on from the settings page, and nothing opens the database before that', async () => {
    let reads = 0;
    const extension = await activateExtension({
      settings: {},
      modules: { './providers/opencodeSessionUsage': load => ({ ...load() as object, readOpenCodeSessionUsage: () => { reads++; return okSummary(); } }) }
    });
    try {
      await extension.run('promptFuel.openDashboard');
      await extension.controller.refreshManually();
      const shown = () => extension.panel('promptFuelPanel').last('usageDashboardModel')?.model;
      assert.equal(reads, 0);
      assert.equal(shown().openCodeTelemetry, undefined);

      await extension.run('promptFuel.openSettings');
      const host = extension.panel('promptFuelSetup');
      const settings = openSetupPage();
      await host.send(settings.posted[0]);
      for (const message of host.posted) settings.receive(message);
      assert.match(settings.text(), /never added to Claude, Codex, or Antigravity subscription totals/);
      const request = settings.change(settings.control('Show the OpenCode consumption dashboard tab'), true);
      await host.send(request);
      assert.equal(extension.settings['opencode.enabled'], true);
      await extension.controller.refreshManually();
      assert.ok(reads > 0);
      assert.equal(shown().openCodeTelemetry.available, true);
    } finally {
      await extension.dispose();
    }
  });
});
