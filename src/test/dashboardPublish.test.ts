import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// The dashboard hides a tab whose data is absent from a publish, so every publish must carry both.
describe('dashboard publishes', () => {
  it('always include refills and Bonus Fuel', () => {
    for (const file of ['extension.ts', 'refreshController.ts']) {
      const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', file), 'utf8');
      const calls = source.split('buildUsageDashboardModel({').slice(1);
      assert.ok(calls.length > 0, file);
      for (const call of calls) {
        const options = call.slice(0, call.indexOf('openaiAnalytics:'));
        assert.match(options, /refills: getRefillContext\(\),/, file);
        assert.match(options, /bonusFuel: getBonusFuelView\(\),/, file);
      }
    }
  });
});
