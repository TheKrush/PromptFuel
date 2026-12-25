import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FuelSidebarModel, FuelSidebarSource } from '../sidebar/fuelSidebarModel';
import { openSidebar } from './support/sidebarHarness';

function source(overrides: Partial<FuelSidebarSource> = {}): FuelSidebarSource {
  return { id: 'claude', label: 'Claude', kind: 'local', provider: 'claude', stale: false, available: true, summaryStale: false, windows: [], ...overrides };
}

function model(...sources: FuelSidebarSource[]): FuelSidebarModel {
  return { generatedAtIso: new Date().toISOString(), showSourceTags: true, sources };
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe('fuel sidebar failure footer', () => {
  it('shows the wording it is given, with the age of the last good reading', () => {
    const page = openSidebar();
    for (const failureLabel of ['Waiting for Claude Code', 'Refresh paused', 'Connection failed']) {
      page.show(model(source({ failureLabel, failureDetail: 'HTTP 429 sign-in timed out', lastUpdatedIso: minutesAgo(12), stale: true })));
      const footer = page.root.one('fuel-updated');
      assert.equal(footer.textContent, `${failureLabel} \u00B7 12m ago ~`);
      assert.ok(footer.classList.contains('fuel-updated-error'));
      assert.match(footer.title, /^HTTP 429 sign-in timed out\nLast updated /);
    }
  });

  it('shows a failure even when there was never a reading, instead of an empty-source note', () => {
    const page = openSidebar();
    page.show(model(source({ available: false, failureLabel: 'Sign-in not found', failureDetail: 'Why.' })));
    assert.equal(page.root.one('fuel-updated').textContent, 'Sign-in not found');
    assert.equal(page.root.all('fuel-unavailable').length, 0);
  });

  it('keeps the plain update line for a source without a failure', () => {
    const page = openSidebar();
    page.show(model(source({ lastUpdatedIso: minutesAgo(3) })));
    const footer = page.root.one('fuel-updated');
    assert.equal(footer.textContent, 'Updated 3m ago');
    assert.ok(!footer.classList.contains('fuel-updated-error'));
  });

  it('explains an empty source on hover', () => {
    const page = openSidebar();
    page.show(model(source({ available: false, unavailableDetail: 'No local state yet.' })));
    const note = page.root.one('fuel-unavailable');
    assert.equal(note.textContent, 'No quota values reported');
    assert.equal(note.title, 'No local state yet.');
  });
});
