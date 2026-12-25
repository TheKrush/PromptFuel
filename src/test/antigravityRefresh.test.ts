import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createControllerHarness, type ControllerHarness } from './support/controllerHarness';
import { activateExtension } from './support/extensionHarness';
import { cliAnswer, createFakeAntigravityCli, settle, type FakeAntigravityCli } from './support/fakeAntigravityCli';

const MINUTE = 60_000;
const CLAUDE = { claude: { enabled: true, label: 'Claude', shortLabel: 'C' } };
const POOLS = {
  'antigravity-gemini': { enabled: true, label: 'AGY Gemini', shortLabel: 'AG' },
  'antigravity-claude-gpt': { enabled: true, label: 'AGY Claude/GPT', shortLabel: 'AC' }
};
const ALL = { ...CLAUDE, ...POOLS };
const claudeReply = (used: number) => ({ status: 200, body: {
  five_hour: { utilization: used, resets_at: '2090-01-01T00:00:00Z' },
  seven_day: { utilization: used, resets_at: '2090-01-01T00:00:00Z' }
} });
const FULL = cliAnswer({ gemini: { weekly: { remaining: 0.6 }, '5h': { remaining: 0.7 } }, claudeGpt: { weekly: { remaining: 0.2 }, '5h': { remaining: 1 } } });

async function withController(
  settings: Record<string, unknown>,
  run: (harness: ControllerHarness, cli: FakeAntigravityCli) => Promise<void>
): Promise<void> {
  const cli = createFakeAntigravityCli();
  const harness = await createControllerHarness({ settings, modules: cli.modules });
  try {
    await harness.writeClaudeCredentials({ claudeAiOauth: { accessToken: 'synthetic', expiresAt: Date.now() + 90 * 24 * 60 * MINUTE } });
    harness.setReply(claudeReply(10));
    await run(harness, cli);
  } finally {
    await harness.dispose();
  }
}

describe('Antigravity checks in the refresh cycle', () => {
  it('never run while both pools are off, however the refresh was requested', async () => {
    await withController({ sources: CLAUDE }, async (harness, cli) => {
      await harness.controller.refreshNow({ trigger: 'startup', allowAuthenticated: true });
      await harness.controller.refreshManually();
      await harness.controller.refreshNow({ trigger: 'reset', bypassAuthenticatedPollDelay: true, bypassAuthenticatedBackoff: true });
      await settle();
      assert.equal(cli.runs.length, 0);
    });
  });

  it('hold up no other source, and are published when the answer comes', async () => {
    await withController({ sources: ALL }, async (harness, cli) => {
      await harness.controller.refreshManually();
      assert.equal(cli.runs[0]?.finished, false, 'the CLI is still running');
      assert.equal(harness.state('claude')?.sevenDay?.usedPercentage, 10);
      assert.match(harness.status.text, /Claude .*90%/);
      assert.equal(harness.state('antigravity-gemini'), undefined, 'nothing is claimed before the first answer');

      await cli.answer(FULL);
      assert.equal(harness.state('antigravity-gemini')?.sevenDay?.usedPercentage, 40);
      assert.equal(harness.state('antigravity-claude-gpt')?.sevenDay?.usedPercentage, 80);
      assert.match(harness.status.text, /Claude .*90%.*AGY Gemini .*60%.*AGY Claude\/GPT .*20%/);
    });
  });

  it('keep the last known reading on screen while the next one runs, and never run twice at once', async () => {
    await withController({ sources: ALL }, async (harness, cli) => {
      await harness.controller.refreshManually();
      await cli.answer(FULL);
      harness.advance(6 * MINUTE);
      await harness.controller.refreshManually();
      await harness.controller.refreshManually();
      assert.equal(cli.runs.length, 2);
      assert.match(harness.status.text, /AGY Gemini .*60%/);
      await cli.answer(cliAnswer({ gemini: { weekly: { remaining: 0.5 }, '5h': { remaining: 0.4 } } }));
      assert.equal(harness.state('antigravity-gemini')?.fiveHour?.usedPercentage, 60);
    });
  });

  it('do not bring back older readings of other sources when they finish during a newer cycle', async () => {
    await withController({ sources: ALL }, async (harness, cli) => {
      await harness.controller.refreshManually();
      harness.setReply(claudeReply(75));
      harness.settings.sources = { ...ALL, claude: { ...CLAUDE.claude, label: 'Renamed' } };
      const from = harness.shown.length;
      const newer = harness.controller.refreshManually();
      await Promise.all([newer, cli.answer(FULL)]);
      await settle();
      const shown = harness.shown.slice(from);
      assert.ok(shown.some(text => text.includes('AGY')));
      assert.deepEqual(shown.filter(text => text.includes('AGY') && !text.includes('Renamed')), [], 'the answer is never added to the previous cycle');
      assert.equal(harness.state('claude')?.sevenDay?.usedPercentage, 75);
      assert.match(harness.status.text, /Renamed .*25%.*AGY Gemini .*60%/);
    });
  });

  it('drop an answer that arrives after the pools were turned off', async () => {
    await withController({ sources: ALL }, async (harness, cli) => {
      await harness.controller.refreshManually();
      harness.settings.sources = CLAUDE;
      await harness.controller.refreshNow({ trigger: 'config' });
      const shown = harness.status.text;
      await cli.answer(FULL);
      assert.equal(harness.status.text, shown);
      assert.deepEqual(harness.controller.getLatestUsageState().providerStates.map(state => state.provider), ['claude']);
    });
  });

  it('publish only the pool that is on', async () => {
    await withController({ sources: { ...CLAUDE, 'antigravity-gemini': POOLS['antigravity-gemini'] } }, async (harness, cli) => {
      await harness.controller.refreshManually();
      await cli.answer(FULL);
      assert.deepEqual(harness.controller.getLatestUsageState().providerStates.map(state => state.provider), ['claude', 'antigravity-gemini']);
    });
  });

  it('stop the process and publish nothing once the extension shuts down', async () => {
    await withController({ sources: ALL }, async (harness, cli) => {
      await harness.controller.refreshManually();
      const shown = harness.status.text;
      harness.controller.disposeRefreshController();
      await settle();
      assert.equal(cli.runs[0].killed, true);
      assert.equal(harness.status.text, shown);
      assert.equal(harness.state('antigravity-gemini'), undefined);
    });
  });

  it('back off after a failure, longer each time, and keep the last reading', async () => {
    await withController({ sources: ALL }, async (harness, cli) => {
      await harness.controller.refreshManually();
      await cli.answer(FULL);
      const startsAnotherRun = async () => {
        const before = cli.runs.length;
        await harness.controller.refreshManually();
        await settle();
        return cli.runs.length > before;
      };
      assert.equal(await startsAnotherRun(), true);
      await cli.fail();
      const failed = harness.state('antigravity-gemini');
      assert.equal(failed?.authenticatedStatus, 'network_error');
      assert.equal(failed?.sevenDay?.usedPercentage, 40);
      assert.ok((failed?.authenticatedBackoffUntilEpochMs ?? 0) > harness.now());

      harness.advance(50_000);
      assert.equal(await startsAnotherRun(), false, 'still backing off');
      harness.advance(15_000);
      assert.equal(await startsAnotherRun(), true, 'one minute after the first failure');
      await cli.fail();
      harness.advance(65_000);
      assert.equal(await startsAnotherRun(), false, 'the second failure waits longer');
      harness.advance(60_000);
      assert.equal(await startsAnotherRun(), true);
      await cli.answer(FULL);
      assert.equal(harness.state('antigravity-gemini')?.authenticatedStatus, 'success');
      assert.equal(harness.state('antigravity-gemini')?.authenticatedBackoffUntilEpochMs, undefined);
    });
  });

  it('name each cause, log it without CLI output, and look again at once after a local one', async () => {
    await withController({ sources: ALL }, async (harness, cli) => {
      cli.installed = false;
      await harness.controller.refreshNow({ trigger: 'timer' });
      await settle();
      assert.equal(harness.state('antigravity-gemini')?.authenticatedStatus, 'executable_missing');
      assert.match(harness.status.tooltip, /Antigravity not found/);
      await harness.controller.refreshNow({ trigger: 'timer' });
      await settle();
      const lines = () => harness.logs.filter(line => line.includes('Antigravity refresh'));
      assert.equal(lines().length, 1, 'an unchanged local cause is logged once');
      assert.match(lines()[0], /failed category=missing_executable durationMs=\d+$/);

      cli.installed = true;
      await harness.controller.refreshNow({ trigger: 'timer' });
      await settle();
      assert.equal(cli.runs.length, 1, 'no wait after a cause that ran nothing');
      await cli.fail('Error: please sign in. token=secret-token');
      assert.equal(harness.state('antigravity-gemini')?.authenticatedStatus, 'auth_expired');
      harness.advance(10 * MINUTE);
      await harness.controller.refreshManually();
      await cli.answer(FULL);
      assert.match(lines()[1], /failed category=auth_required exitCode=1/);
      assert.match(lines()[2], /completed answer=complete geminiWindows=2 claudeGptWindows=2/);
      assert.equal(harness.logs.some(line => line.includes('secret')), false);
    });
  });

  it('keep judging a kept reading while the CLI stays missing', async () => {
    await withController({ sources: ALL }, async (harness, cli) => {
      await harness.controller.refreshManually();
      const reset = new Date(harness.now() + 8 * MINUTE).toISOString();
      await cli.answer(cliAnswer({ gemini: { weekly: { remaining: 0.6, reset }, '5h': { remaining: 0, reset } } }));
      cli.installed = false;
      harness.advance(6 * MINUTE);
      await harness.controller.refreshNow({ trigger: 'timer' });
      await settle();
      assert.equal(harness.state('antigravity-gemini')?.stale, false);
      harness.advance(3 * MINUTE);
      await harness.controller.refreshNow({ trigger: 'timer' });
      await settle();
      assert.equal(harness.state('antigravity-gemini')?.stale, true, 'its reset has passed, so the 0% is no longer current');
      assert.match(harness.status.text, /AGY Gemini .*0%~/);
    });
  });

  it('leave Antigravity out of the machine snapshot', async () => {
    const cli = createFakeAntigravityCli();
    const harness = await createControllerHarness({ settings: { sources: ALL }, modules: cli.modules });
    try {
      const folder = path.join(harness.root, 'shared');
      Object.assign(harness.settings, { 'snapshot.enabled': true, 'snapshot.path': folder, 'snapshot.machineLabel': 'TEST' });
      await harness.controller.refreshManually();
      await cli.answer(FULL);
      await harness.controller.refreshNow({ trigger: 'timer' });
      const files = (await fs.readdir(folder, { recursive: true })).filter(file => file.endsWith('.json'));
      assert.ok(files.length > 0, 'a snapshot was written');
      for (const file of files) {
        assert.doesNotMatch(await fs.readFile(path.join(folder, file), 'utf8'), /antigravity/i, file);
      }
    } finally {
      await harness.dispose();
    }
  });
});

describe('dashboard publishes', () => {
  it('leave a refresh the dashboard asked for to the dashboard, then add the late Antigravity answer', async () => {
    const cli = createFakeAntigravityCli();
    const extension = await activateExtension({ settings: { sources: POOLS }, modules: cli.modules });
    try {
      // Joins the startup refresh, so that it is over before anything is counted.
      await extension.controller.refreshNow({ trigger: 'timer' });
      await extension.run('promptFuel.openDashboard');
      await extension.controller.refreshNow({ trigger: 'timer' });
      const page = extension.panel('promptFuelPanel');
      const broadcasts = async (act: () => Promise<unknown>) => {
        page.posted.length = 0;
        await act();
        await extension.controller.refreshNow({ trigger: 'timer', suppressPanelBroadcast: true });
        await settle();
        return page.posted.filter(message => message.background === true).length;
      };
      assert.equal(await broadcasts(() => extension.controller.refreshNow({ trigger: 'timer' })), 1, 'a timer refresh reaches an open dashboard');
      assert.equal(await broadcasts(() => extension.controller.refreshManually('dashboard')), 0, 'the dashboard shows its own result');
      assert.equal(await broadcasts(() => cli.answer(FULL)), 1, 'the late answer reaches the dashboard');
      const model = page.last('usageDashboardModel')?.model;
      assert.deepEqual(model.providers.map((provider: { provider: string }) => provider.provider), Object.keys(POOLS));
    } finally {
      await extension.dispose();
    }
  });

  it('always carry refills and Bonus Fuel, because the page hides a tab whose data is absent', async () => {
    const extension = await activateExtension();
    try {
      await extension.run('promptFuel.openDashboard');
      const page = extension.panel('promptFuelPanel');
      await extension.controller.refreshNow({ trigger: 'timer' });
      await page.send({ command: 'refreshUsage' });
      await settle();
      await extension.controller.refreshNow({ trigger: 'timer' });
      const models = page.posted.filter(message => message.command === 'usageDashboardModel').map(message => message.model);
      assert.ok(models.length >= 2, `${models.length} publishes`);
      for (const model of models) {
        assert.ok(model.refills, 'refills');
        assert.ok(model.bonusFuel, 'Bonus Fuel');
      }
    } finally {
      await extension.dispose();
    }
  });

  it('load history only for the sources that are on', async () => {
    const read: string[] = [];
    const spied = (load: () => unknown) => {
      const original = load() as typeof import('../providers/historyCache');
      return {
        ...original,
        readClaudeHistoryIncremental: (...args: Parameters<typeof original.readClaudeHistoryIncremental>) => { read.push('claude'); return original.readClaudeHistoryIncremental(...args); },
        readCodexHistoryIncremental: (...args: Parameters<typeof original.readCodexHistoryIncremental>) => { read.push('codex'); return original.readCodexHistoryIncremental(...args); }
      };
    };
    for (const provider of ['claude', 'codex']) {
      read.length = 0;
      const harness = await createControllerHarness({
        settings: { sources: { claude: { enabled: provider === 'claude' }, codex: { enabled: provider === 'codex' } } },
        modules: { './providers/historyCache': spied }
      });
      try {
        await harness.controller.refreshNow({ allowAuthenticated: false });
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual([...new Set(read)], [provider]);
      } finally {
        await harness.dispose();
      }
    }
  });
});
