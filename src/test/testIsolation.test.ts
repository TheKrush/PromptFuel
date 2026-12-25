import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as childProcess from 'node:child_process';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveClaudeCredentialsPath } from '../claudeHome';
import { resolveCodexAuthPath } from '../codexHome';
import { resolveOpenCodeDatabasePath } from '../providers/opencodeSessionUsage';

// Guards scripts/isolate-test-env.cjs: if the preload stops applying, tests could read real sign-ins.
describe('test isolation', () => {
  it('resolves every provider location inside the temporary test home', () => {
    const home = process.env.PROMPTFUEL_TEST_HOME;
    assert.ok(home, 'run the suite through npm run test:unit');
    assert.equal(os.homedir(), home);
    for (const location of [resolveClaudeCredentialsPath(), resolveCodexAuthPath(), resolveOpenCodeDatabasePath()]) {
      assert.ok(location.startsWith(home + path.sep), location);
    }
  });

  it('refuses the network and foreign programs', () => {
    assert.throws(() => https.request('https://example.invalid/'), /Blocked by test isolation/);
    assert.throws(() => http.request('http://example.invalid/'), /Blocked by test isolation/);
    assert.throws(() => childProcess.spawn('agy.exe', ['usage', '--json']), /Blocked by test isolation/);
  });
});
