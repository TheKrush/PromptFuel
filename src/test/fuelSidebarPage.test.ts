import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FuelSidebarModel, FuelSidebarSource, FuelSidebarWindow } from '../sidebar/fuelSidebarModel';
import { activateExtension } from './support/extensionHarness';
import type { FakeElement } from './support/fakeDom';
import { openSidebar } from './support/sidebarHarness';

function source(overrides: Partial<FuelSidebarSource> = {}): FuelSidebarSource {
  return { id: 'claude', label: 'Claude', kind: 'local', provider: 'claude', stale: false, available: true, summaryStale: false, windows: [], ...overrides };
}

function model(...sources: FuelSidebarSource[]): FuelSidebarModel {
  return { generatedAtIso: new Date().toISOString(), showSourceTags: true, sources };
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe('fuel sidebar sources', () => {
  const window = (overrides: Partial<FuelSidebarWindow>): FuelSidebarWindow => ({ key: 'sevenDay', label: '7d', remainingPercent: 60, stale: false, missing: false, ...overrides });
  const cells = (row: FakeElement) => row.children.map(cell => cell.textContent);

  it('list every window with its value and when it resets', () => {
    const page = openSidebar();
    page.show(model(source({ windows: [
      window({ resetLabel: 'in 2d 3h', resetIso: '2030-01-02T03:04:05Z', level: 'green' }),
      window({ key: 'fiveHour', label: '5h', remainingPercent: 12.4, stale: true, healthDetail: 'Last updated 3h ago.' }),
      window({ key: 'meter:extra_usage', label: 'Extra', fullLabel: 'Extra usage', remainingPercent: undefined, missing: true, resetLabel: 'in 1h' })
    ] })));
    const rows = page.root.all('fuel-window');
    assert.deepEqual(rows.map(cells), [
      ['7d', '', '60%', 'in 2d 3h'],
      ['5h ~', '', '12%', ''],
      ['Extra', '', '\u2014', '']
    ]);
    assert.equal(rows[0].title, `Resets ${new Date('2030-01-02T03:04:05Z').toLocaleString()}`);
    assert.equal(rows[1].title, 'Last updated 3h ago.');
    assert.equal(rows[2].title, 'Extra usage', 'the full name stays available on hover');
    assert.deepEqual(rows.map(row => row.one('fuel-bar-fill').style.width), ['60%', '12.4%', undefined]);
  });

  it('show credits with their own age mark', () => {
    const page = openSidebar();
    page.show(model(source({ credits: { balance: 1247, stale: true } as FuelSidebarSource['credits'] })));
    assert.match(page.root.one('fuel-credits').textContent, /^Credits ~~1,?247crstale balance$/);
  });

  it('collapse to their headline, and stay collapsed when new data arrives and after a reload', () => {
    const page = openSidebar();
    const shown = model(source({ windows: [window({})], summaryRemainingPercent: 60 }), source({ id: 'codex', label: 'Codex', windows: [window({})] }));
    page.show(shown);
    page.root.all('fuel-group-header')[0].click();
    page.show(shown);
    assert.deepEqual(page.sources().map(group => group.all('fuel-window').length), [0, 1]);
    assert.equal(page.sources()[0].one('fuel-summary').textContent, '60%');
    const reloaded = openSidebar(page.savedState());
    reloaded.show(shown);
    assert.deepEqual(reloaded.sources().map(group => group.all('fuel-window').length), [0, 1]);
  });
});

describe('fuel sidebar actions', () => {
  it('reach the extension and do what their buttons say', async () => {
    const page = openSidebar();
    const extension = await activateExtension({ trackRefreshes: true });
    try {
      for (const [id, name] of [['fuelRefreshBtn', 'Refresh'], ['fuelDashboardBtn', 'dashboard'], ['fuelSettingsBtn', 'settings']] as const) {
        assert.match(extension.sidebar.html, new RegExp(`<button[^>]*id="${id}"[^>]*>[^<]*${name}`, 'i'), id);
        extension.executed.length = 0;
        extension.refreshes.length = 0;
        page.button(id).click();
        await extension.sidebar.send(page.posted.at(-1));
        assert.deepEqual(
          [extension.executed.filter(command => command.startsWith('promptFuel.')), extension.refreshes.filter(entry => entry.manual).length],
          { fuelRefreshBtn: [[], 1], fuelDashboardBtn: [['promptFuel.openDashboard'], 0], fuelSettingsBtn: [['promptFuel.openSettings'], 0] }[id], id);
      }
    } finally {
      await extension.dispose();
    }
  });
});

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
