import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applySourceUpdate, shouldOfferOnboarding, validSettingUpdate } from '../panel/settingsModel';
import { buildSidebarRows, gaugeText } from '../sidebar/rows';

describe('settings writes', () => {
  it('accepts only allowlisted keys with valid values', () => {
    assert.ok(validSettingUpdate('statusBarDensity', 'compact'));
    assert.ok(validSettingUpdate('statusBarDensity', 'summary'));
    assert.ok(!validSettingUpdate('statusBarDensity', 'huge'));
    assert.ok(validSettingUpdate('statusBarCompactShowCredits', true));
    assert.ok(!validSettingUpdate('statusBarCompactShowCredits', 'yes'));
    assert.ok(validSettingUpdate('statusBarCompactShowExtraUsage', false));
    assert.ok(!validSettingUpdate('statusBarCompactShowExtraUsage', 'nope'));
    assert.ok(!validSettingUpdate('refreshIntervalMinutes', 0));
    for (const key of ['sources', 'snapshot.foldedMachines', '__proto__', 'constructor']) {
      assert.ok(!validSettingUpdate(key, {}), key);
    }
  });

  it('always writes the complete source set', () => {
    const fromDefaults = applySourceUpdate(undefined, 'codex', 'enabled', false);
    assert.equal(fromDefaults?.claude.enabled, true);
    assert.equal(fromDefaults?.codex.enabled, false);
    const partial = applySourceUpdate({ claude: { enabled: true }, 'other/codex': { label: 'Other' } }, 'claude', 'label', 'Work');
    assert.equal(partial?.codex.enabled, false, 'an omitted provider stays disabled');
    assert.equal(partial?.['other/codex'].label, 'Other');
    assert.equal(partial?.claude.label, 'Work');
    assert.equal(applySourceUpdate(undefined, 'other', 'enabled', true), undefined);
    assert.equal(applySourceUpdate(undefined, 'codex', 'enabled', 'yes'), undefined);
  });

  it('offers onboarding only to a brand new install', () => {
    assert.equal(shouldOfferOnboarding({ seen: false, hasPriorState: false }), true);
    assert.equal(shouldOfferOnboarding({ seen: false, hasPriorState: true }), false);
    assert.equal(shouldOfferOnboarding({ seen: true, hasPriorState: false }), false);
  });
});

describe('sidebar rows', () => {
  it('shows gauges, the next reset and commands without a dashboard', () => {
    const now = Date.now();
    const rows = buildSidebarRows([{
      provider: 'claude',
      lastUpdatedEpochMs: now,
      fiveHour: { usedPercentage: 30, resetsAtEpochSeconds: now / 1000 + 3600 }
    }], () => 'Claude', [], now);
    assert.match(rows[0].description ?? '', /▰▰▰▰▰▰▰▱▱▱ 70% left/);
    assert.equal(rows[1].description, 'unknown');
    assert.ok(rows.some(row => row.label === 'Next refill'));
    assert.ok(rows.some(row => row.command === 'promptFuel.agentInstructions'));
    assert.match(gaugeText({ usedPercentage: 0, synthesized: true }, now, now), /~/);
  });
});
