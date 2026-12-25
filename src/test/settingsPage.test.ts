import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { activateExtension, type ExtensionHarness } from './support/extensionHarness';
import { openSetupPage, type SetupPage } from './support/setupHarness';

/** The real settings page and the real extension host, joined by their messages. */
async function withSettingsPage(
  settings: Record<string, unknown>,
  run: (page: SetupPage, extension: ExtensionHarness, sync: () => Promise<void>) => Promise<void>
): Promise<void> {
  const extension = await activateExtension({ settings });
  try {
    const folder = path.join(extension.root, 'shared');
    await fs.mkdir(folder, { recursive: true });
    for (const [machine, provider, ageMs] of [['WATCHER', 'codex', 0], ['WATCHER', 'claude', 0], ['LAPTOP', 'codex', 5 * 60 * 60 * 1000]] as const) {
      const file = path.join(folder, `${machine}-latest.json`);
      const existing = await fs.readFile(file, 'utf8').then(JSON.parse, () => undefined);
      const generatedAtEpochMs = Date.now() - ageMs;
      await fs.writeFile(file, JSON.stringify({
        schemaVersion: 1, writerVersion: 'test', generatedAtEpochMs, machineLabel: machine,
        providerUsage: [...(existing?.providerUsage ?? []), { provider, sourceLabel: `${machine} ${provider}`, source: 'authenticated', sourceConfidence: 'snapshotOnly', stale: false, lastUpdatedEpochMs: generatedAtEpochMs, sevenDayUsedPercent: 25, fiveHourUsedPercent: 10 }]
      }));
    }
    extension.settings['snapshot.path'] = folder;
    await extension.controller.refreshNow({ trigger: 'config', allowAuthenticated: false });
    await extension.run('promptFuel.openSettings');
    const host = extension.panel('promptFuelSetup');
    const page = openSetupPage();
    let sent = 0;
    let received = 0;
    const sync = async () => {
      while (sent < page.posted.length) await host.send(page.posted[sent++]);
      await new Promise(resolve => setImmediate(resolve));
      while (received < host.posted.length) page.receive(host.posted[received++]);
    };
    await sync();
    await run(page, extension, sync);
  } finally {
    await extension.dispose();
  }
}

type Stored = Record<string, Record<string, unknown>>;
const sources = (extension: ExtensionHarness) => extension.settings.sources as Stored | undefined;

describe('imported sources on the settings page', () => {
  it('are offered as found, without claiming they are already shown', async () => {
    await withSettingsPage({ sources: undefined }, async (page, extension) => {
      assert.match(page.text(), /Found: WATCHER\/codex/);
      assert.match(page.text(), /Found: LAPTOP\/codex \(old snapshot\)/);
      assert.doesNotMatch(page.text(), /WATCHER\/codex enabled/);
      assert.equal(extension.controller.getLatestUsageState().selectedRemoteProviders.length, 0);
      assert.equal(sources(extension), undefined);
    });
  });

  it('can be added one by one with distinct short labels, and the others stay on offer', async () => {
    await withSettingsPage({ sources: undefined }, async (page, extension, sync) => {
      page.button('Add WATCHER/codex').click();
      await sync();
      page.button('Add WATCHER/claude').click();
      await sync();
      const stored = sources(extension)!;
      assert.deepEqual([stored['WATCHER/codex'].shortLabel, stored['WATCHER/claude'].shortLabel], ['WX', 'WC']);
      assert.equal(stored.claude.enabled, true, 'local sources keep their defaults');
      assert.equal(stored['antigravity-gemini'].enabled, false);
      assert.match(page.text(), /Imported source: WATCHER\/codex \(up to date\)/);
      assert.match(page.text(), /Found: LAPTOP\/codex/);
      assert.equal(page.hasButton('Add WATCHER/codex'), false);
    });
  });

  it('change one field at a time', async () => {
    await withSettingsPage({ sources: { claude: { enabled: true }, 'WATCHER/codex': { enabled: false, label: 'Watcher', statusBar: false } } }, async (page, extension, sync) => {
      const row = page.root.all('row').find(entry => entry.textContent.includes('Watcher enabled'))!;
      page.change(page.control('Show in Fuel sidebar', row), false);
      await sync();
      assert.deepEqual(sources(extension)!['WATCHER/codex'], { enabled: false, label: 'Watcher', statusBar: false, sidebar: false });
    });
  });

  it('can be removed without touching the snapshot file, and are then offered again', async () => {
    await withSettingsPage({ sources: { claude: { enabled: true }, 'WATCHER/codex': { enabled: true } } }, async (page, extension, sync) => {
      const file = path.join(extension.root, 'shared', 'WATCHER-latest.json');
      const before = await fs.readFile(file, 'utf8');
      page.button('Remove WATCHER/codex').click();
      await sync();
      assert.equal('WATCHER/codex' in sources(extension)!, false);
      assert.equal(sources(extension)!.claude.enabled, true);
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.match(page.text(), /Found: WATCHER\/codex/);
    });
  });

  it('say when no snapshot exists for a source that was added in advance', async () => {
    await withSettingsPage({ sources: { claude: { enabled: true } } }, async (page, _extension, sync) => {
      page.control('Machine label').value = 'FUTURE';
      page.button('Add imported source').click();
      await sync();
      assert.match(page.text(), /FUTURE\/codex \(no snapshot found\)/);
    });
  });
});

describe('Bonus Fuel details on the settings page', () => {
  it('store the followed providers, reminder days and interval', async () => {
    await withSettingsPage({ 'bonusFuel.providers': ['openai'], 'bonusFuel.expiryReminderDays': [7, 1], 'bonusFuel.intervalMinutes': 30 }, async (page, extension, sync) => {
      assert.equal(page.control('OpenAI Codex').checked, true);
      page.change(page.control('Google Gemini'), true);
      await sync();
      assert.deepEqual(extension.settings['bonusFuel.providers'], ['openai', 'gemini']);
      page.change(page.control('OpenAI Codex'), false);
      await sync();
      assert.deepEqual(extension.settings['bonusFuel.providers'], ['gemini']);
      assert.equal(page.control('Remind me this many days before an offer expires').value, '7, 1');
      page.change(page.control('Remind me this many days before an offer expires'), '14, 3');
      await sync();
      assert.deepEqual(extension.settings['bonusFuel.expiryReminderDays'], [14, 3]);
      page.change(page.control('Check every (minutes, 15 or more)'), '45');
      await sync();
      assert.equal(extension.settings['bonusFuel.intervalMinutes'], 45);
      assert.doesNotMatch(page.text(), /was not saved/);
    });
  });

  it('say when a value was refused, and show what is stored', async () => {
    await withSettingsPage({ 'bonusFuel.intervalMinutes': 30, 'bonusFuel.expiryReminderDays': [7, 1] }, async (page, extension, sync) => {
      for (const [label, value] of [['Check every (minutes, 15 or more)', '5'], ['Remind me this many days before an offer expires', '7, soon']]) {
        page.change(page.control(label), value);
        await sync();
        assert.match(page.text(), /That change was not saved/, label);
      }
      assert.equal(page.control('Check every (minutes, 15 or more)').value, 30);
      assert.deepEqual(extension.settings['bonusFuel.expiryReminderDays'], [7, 1]);
    });
  });
});

describe('combined machine history on the settings page', () => {
  const combine = (page: SetupPage, source: string, destination: string) => {
    page.control('History of').value = source;
    page.control('Counts as').value = destination;
    page.button('Combine history').click();
  };

  it('adds and removes entries', async () => {
    await withSettingsPage({}, async (page, extension, sync) => {
      combine(page, 'laptop', 'desktop');
      await sync();
      assert.deepEqual(extension.settings['snapshot.foldedMachines'], { laptop: 'desktop' });
      assert.match(page.text(), /laptop counts as desktop/);
      page.button('Stop counting laptop').click();
      await sync();
      assert.deepEqual(extension.settings['snapshot.foldedMachines'], {});
    });
  });

  it('refuses an entry that the folding rules would ignore', async () => {
    const stored = { laptop: 'desktop' };
    await withSettingsPage({ 'snapshot.foldedMachines': stored, 'snapshot.machineLabel': 'HERE' }, async (page, extension, sync) => {
      for (const [source, destination] of [['desktop', 'server'], ['server', 'laptop'], ['HERE', 'desktop'], ['same', 'same'], ['', 'desktop']]) {
        combine(page, source, destination);
        await sync();
        assert.match(page.text(), /That change was not saved/, `${source} to ${destination}`);
        assert.deepEqual(extension.settings['snapshot.foldedMachines'], stored);
      }
    });
  });

  it('shows an entry edited by hand that is ignored, and can remove it', async () => {
    await withSettingsPage({ 'snapshot.foldedMachines': { a: 'b', b: 'c' } }, async (page, extension, sync) => {
      assert.match(page.text(), /b counts as c \(ignored/);
      page.button('Stop counting b').click();
      await sync();
      assert.deepEqual(extension.settings['snapshot.foldedMachines'], { a: 'b' });
      assert.doesNotMatch(page.text(), /ignored: it/);
    });
  });
});
