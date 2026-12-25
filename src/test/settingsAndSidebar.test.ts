import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { applySourceUpdate, shouldOfferOnboarding, validSettingUpdate } from '../panel/settingsModel';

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
    const sidebarHidden = applySourceUpdate({ claude: { enabled: true } }, 'claude', 'sidebar', false);
    assert.equal(sidebarHidden?.claude.sidebar, false, 'the sidebar field is writable');
    assert.equal(sidebarHidden?.claude.enabled, true, 'existing explicit fields are kept; unset fields stay for the resolver to default');
    assert.equal(applySourceUpdate(undefined, 'claude', 'sidebar', 'no'), undefined, 'non-boolean sidebar values are rejected');
    assert.ok(validSettingUpdate('statusBarClickAction', 'overview'));
    assert.ok(!validSettingUpdate('statusBarClickAction', 'menu'));
    assert.ok(validSettingUpdate('sidebarShowSourceTags', false));
    assert.ok(!validSettingUpdate('sidebarShowSourceTags', 'no'));
  });

  it('supports opting into Antigravity pools and editing imported source preferences without mutating snapshots', () => {
    const enabledGemini = applySourceUpdate(undefined, 'antigravity-gemini', 'enabled', true);
    assert.equal(enabledGemini?.['antigravity-gemini'].enabled, true);
    assert.equal(enabledGemini?.['antigravity-claude-gpt'].enabled, false, 'pools remain independently opt-in');

    const imported = applySourceUpdate({ claude: { enabled: true }, codex: { enabled: true } }, 'workstation/codex', 'label', 'Codex Work');
    assert.equal(imported?.['workstation/codex'].label, 'Codex Work');
    assert.equal(imported?.['workstation/codex'].enabled, true);
    assert.equal(applySourceUpdate(undefined, '../codex', 'enabled', false), undefined);
    assert.equal(applySourceUpdate(undefined, 'workstation/other', 'enabled', false), undefined);
    assert.equal(applySourceUpdate(undefined, 'other', 'enabled', true), undefined);
  });

  it('offers onboarding only to a brand new install', () => {
    assert.equal(shouldOfferOnboarding({ seen: false, hasPriorState: false }), true);
    assert.equal(shouldOfferOnboarding({ seen: false, hasPriorState: true }), false);
    assert.equal(shouldOfferOnboarding({ seen: true, hasPriorState: false }), false);
  });

  it('exposes compact credit and extra usage toggles on the graphical settings page', () => {
    const setupJs = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'setupPanel.js'), 'utf8');
    assert.ok(setupJs.includes("'statusBarCompactShowCredits'"), 'setupPanel.js renders the compact credit toggle');
    assert.ok(setupJs.includes("'statusBarCompactShowExtraUsage'"), 'setupPanel.js renders the compact extra usage toggle');
    assert.ok(setupJs.includes("'Add imported source'"), 'setupPanel.js exposes the supported imported-source addition control');
    assert.ok(setupJs.includes("post('setSource'"), 'imported-source addition uses the validated setSource handler');
  });
});
