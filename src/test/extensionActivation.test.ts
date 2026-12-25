import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { activateExtension } from './support/extensionHarness';

describe('refresh entry points', () => {
  it('all ask for the same manual refresh', async () => {
    const extension = await activateExtension({ trackRefreshes: true });
    try {
      await extension.run('promptFuel.refresh');
      const requested = async (act: () => Promise<unknown>) => {
        extension.refreshes.length = 0;
        await act();
        await new Promise(resolve => setImmediate(resolve));
        return extension.refreshes;
      };
      assert.deepEqual(await requested(() => extension.run('promptFuel.refresh')), [{ manual: 'manual' }], 'command');
      assert.deepEqual(await requested(() => extension.sidebar.send({ command: 'refresh' })), [{ manual: 'manual' }], 'sidebar');
      extension.pickNext('Refresh Now');
      assert.deepEqual(await requested(() => extension.run('promptFuel.showUsageOverview')), [{ manual: 'manual' }], 'overview');
      await extension.run('promptFuel.setup');
      assert.deepEqual(await requested(() => extension.panel('promptFuelSetup').send({ command: 'refresh' })), [{ manual: 'manual' }], 'setup page');
      await extension.run('promptFuel.openDashboard');
      assert.deepEqual(await requested(() => extension.panel('promptFuelPanel').send({ command: 'refreshUsage' })), [{ manual: 'dashboard' }], 'dashboard');
    } finally {
      await extension.dispose();
    }
  });
});
