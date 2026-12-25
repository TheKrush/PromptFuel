import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import {
  ANTIGRAVITY_CLI_ARGS,
  createAntigravityAcquirer,
  resolveAntigravityCliPath,
  type AntigravityAcquisitionDeps,
  type AntigravitySpawnFn
} from '../providers/antigravityAcquisition';

function makeFakeChild(): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  killedRef: { killed: boolean };
} {
  const emitter = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const killedRef = { killed: false };
  const streams = emitter as unknown as { stdout: PassThrough; stderr: PassThrough };
  streams.stdout = stdout;
  streams.stderr = stderr;
  Object.defineProperty(emitter, 'killed', { get: () => killedRef.killed });
  emitter.kill = (() => {
    killedRef.killed = true;
    return true;
  }) as ChildProcess['kill'];
  return { child: emitter, stdout, stderr, killedRef };
}

const VALID_PAYLOAD = JSON.stringify({
  conversation_id: 'secret-conv-should-not-leak',
  status: 'SUCCESS',
  command: {
    data: {
      groups: [
        { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '2030-01-04T00:00:00Z' }] },
        { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 1 }] }
      ]
    }
  }
});

const acquireAntigravityQuota = (deps: AntigravityAcquisitionDeps) => createAntigravityAcquirer(deps).acquire();

describe('Antigravity trusted executable discovery', () => {
  it('rejects non-Windows platforms cleanly', async () => {
    const result = await resolveAntigravityCliPath({ platform: 'linux', homedir: () => '/home/user' });
    assert.deepEqual(result, { ok: false, reason: 'unsupported_platform' });
  });

  it('resolves %USERPROFILE%\\.gemini\\bin\\agy.exe on win32 without workspace overrides', async () => {
    let checkedPath = '';
    const result = await resolveAntigravityCliPath({
      platform: 'win32',
      env: { USERPROFILE: 'C:\\Users\\synthetic-user' },
      stat: async target => {
        checkedPath = target;
        return { isFile: () => true };
      }
    });
    assert.equal(checkedPath, path.win32.join('C:\\Users\\synthetic-user', '.gemini', 'bin', 'agy.exe'));
    assert.deepEqual(result, { ok: true, executablePath: checkedPath });
  });

  it('returns missing_executable when file is absent or not a regular file', async () => {
    const missing = await resolveAntigravityCliPath({
      platform: 'win32',
      env: { USERPROFILE: 'C:\\Users\\synthetic-user' },
      stat: async () => { throw new Error('ENOENT'); }
    });
    assert.deepEqual(missing, { ok: false, reason: 'missing_executable' });

    const dir = await resolveAntigravityCliPath({
      platform: 'win32',
      env: { USERPROFILE: 'C:\\Users\\synthetic-user' },
      stat: async () => ({ isFile: () => false })
    });
    assert.deepEqual(dir, { ok: false, reason: 'missing_executable' });
  });
});

describe('Antigravity bounded subprocess acquisition (G2)', () => {
  const baseDeps = {
    platform: 'win32' as const,
    env: { USERPROFILE: 'C:\\Users\\synthetic-user' },
    stat: async () => ({ isFile: () => true }),
    now: () => 1_780_000_000_000
  };

  it('uses fixed args, shell:false, windowsHide:true, and closed stdin', async () => {
    let capturedArgs: readonly string[] = [];
    let capturedOptions: Record<string, unknown> | undefined;
    const spawnProcess: AntigravitySpawnFn = (_cmd, args, options) => {
      capturedArgs = args;
      capturedOptions = options;
      const { child, stdout } = makeFakeChild();
      queueMicrotask(() => {
        stdout.end(VALID_PAYLOAD);
        child.emit('close', 0);
      });
      return child;
    };

    const res = await acquireAntigravityQuota({ ...baseDeps, spawnProcess });
    assert.equal(res.ok, true);
    assert.deepEqual(capturedArgs, ANTIGRAVITY_CLI_ARGS);
    assert.equal(capturedOptions?.shell, false);
    assert.equal(capturedOptions?.windowsHide, true);
    assert.deepEqual(capturedOptions?.stdio, ['ignore', 'pipe', 'pipe']);
    if (res.ok) {
      assert.equal(res.observedAtEpochMs, 1_780_000_000_000);
      assert.equal(res.summary.buckets.length, 2);
    }
  });

  it('sanitizes auth failures, non-zero exits, invalid JSON, and invalid schema', async () => {
    const runWith = (code: number, stdoutText: string, stderrText = '') => acquireAntigravityQuota({
      ...baseDeps,
      spawnProcess: () => {
        const { child, stdout, stderr } = makeFakeChild();
        queueMicrotask(() => {
          if (stderrText) stderr.end(stderrText);
          if (stdoutText) stdout.end(stdoutText);
          child.emit('close', code);
        });
        return child;
      }
    });

    const auth = await runWith(1, '', 'Error: Please sign in to view account usage. token=secret');
    assert.deepEqual(auth, { ok: false, category: 'auth_required', exitCode: 1 });
    assert.equal(JSON.stringify(auth).includes('secret'), false);

    assert.deepEqual(await runWith(2, '', 'unexpected failure'), { ok: false, category: 'non_zero_exit', exitCode: 2 });
    assert.deepEqual(await runWith(0, '{bad json'), { ok: false, category: 'invalid_json' });
    assert.deepEqual(await runWith(0, '{"status":"ERROR"}'), { ok: false, category: 'invalid_schema' });
  });

  it('bounds stdout size and terminates oversized subprocesses', async () => {
    let killed = false;
    const res = await acquireAntigravityQuota({
      ...baseDeps,
      maxStdoutBytes: 32,
      spawnProcess: () => {
        const { child, stdout, killedRef } = makeFakeChild();
        queueMicrotask(() => {
          stdout.write('x'.repeat(64));
          killed = killedRef.killed;
        });
        return child;
      }
    });
    assert.deepEqual(res, { ok: false, category: 'oversized_output' });
    assert.equal(killed, true);
  });

  it('stops the process on timeout and when disposed', async () => {
    let killedOnTimeout = false;
    const timedOut = await acquireAntigravityQuota({
      ...baseDeps,
      timeoutMs: 15,
      spawnProcess: () => {
        const { child, killedRef } = makeFakeChild();
        setTimeout(() => { killedOnTimeout = killedRef.killed; }, 30);
        return child;
      }
    });
    assert.deepEqual(timedOut, { ok: false, category: 'timeout' });
    await new Promise(r => setTimeout(r, 35));
    assert.equal(killedOnTimeout, true);

    let running: ReturnType<typeof makeFakeChild> | undefined;
    const acquirer = createAntigravityAcquirer({
      ...baseDeps,
      spawnProcess: () => {
        running = makeFakeChild();
        return running.child;
      }
    });
    const acquired = acquirer.acquire();
    while (!running) await new Promise(resolve => setImmediate(resolve));
    acquirer.dispose();
    assert.equal(running.killedRef.killed, true);
    running.child.emit('close', null);
    assert.deepEqual(await acquired, { ok: false, category: 'cancelled' });
  });

  it('coalesces concurrent acquisition requests into one subprocess', async () => {
    let spawnCount = 0;
    const acquirer = createAntigravityAcquirer({
      ...baseDeps,
      spawnProcess: () => {
        spawnCount += 1;
        const { child, stdout } = makeFakeChild();
        setTimeout(() => {
          stdout.end(VALID_PAYLOAD);
          child.emit('close', 0);
        }, 15);
        return child;
      }
    });

    const [a, b] = await Promise.all([acquirer.acquire(), acquirer.acquire()]);
    assert.equal(spawnCount, 1);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    acquirer.dispose();
    assert.deepEqual(await acquirer.acquire(), { ok: false, category: 'cancelled' });
  });

  it('starts nothing when it is disposed before the executable is found', async () => {
    let spawned = false;
    const acquirer = createAntigravityAcquirer({ ...baseDeps, spawnProcess: () => { spawned = true; return makeFakeChild().child; } });
    const acquired = acquirer.acquire();
    acquirer.dispose();
    assert.deepEqual(await acquired, { ok: false, category: 'cancelled' });
    assert.equal(spawned, false);
  });

  it('rejects an answer that names no known pool', async () => {
    const result = await acquireAntigravityQuota({
      ...baseDeps,
      spawnProcess: () => {
        const { child, stdout } = makeFakeChild();
        queueMicrotask(() => {
          stdout.end(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ buckets: [{ id: 'renamed', window: '5h', remaining_fraction: 0.5 }] }] } } }));
          child.emit('close', 0);
        });
        return child;
      }
    });
    assert.deepEqual(result, { ok: false, category: 'invalid_schema' });
  });
});
