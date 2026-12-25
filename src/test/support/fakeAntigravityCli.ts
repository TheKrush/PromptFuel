import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import type { AntigravityAcquisitionDeps } from '../../providers/antigravityAcquisition';

export type Pool = Partial<Record<'weekly' | '5h', { remaining?: number; reset?: string }>>;

/** The CLI's answer. Leave a pool, a window or `remaining` out to make the answer partial. */
export function cliAnswer(pools: { gemini?: Pool; claudeGpt?: Pool }): unknown {
  const buckets = (prefix: string, pool: Pool = {}) => Object.entries(pool).map(([window, value]) => ({
    id: `${prefix}-${window}`,
    window,
    ...(value?.remaining === undefined ? {} : { remaining_fraction: value.remaining }),
    ...(value?.reset === undefined ? {} : { reset_time: value.reset })
  }));
  return {
    conversation_id: 'secret-conversation',
    status: 'SUCCESS',
    command: { data: { groups: [
      { name: 'Gemini Models', buckets: buckets('gemini', pools.gemini) },
      { name: 'Claude and GPT models', buckets: buckets('3p', pools.claudeGpt) }
    ] } }
  };
}

export interface FakeAntigravityCli {
  /** Every run that was started. */
  runs: Array<{ killed: boolean; finished: boolean }>;
  installed: boolean;
  platform: NodeJS.Platform;
  /** Ends the running process. */
  answer(payload: unknown): Promise<void>;
  fail(stderr?: string): Promise<void>;
  /** For `createControllerHarness`: the real acquirer on top of this fake process. */
  modules: Record<string, (original: () => unknown) => unknown>;
}

export const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

/** Stands in for `agy.exe` below the real acquisition code, so nothing is ever started. */
export function createFakeAntigravityCli(): FakeAntigravityCli {
  const processes: Array<{ child: ChildProcess; stdout: PassThrough; stderr: PassThrough; run: FakeAntigravityCli['runs'][number] }> = [];
  const end = async (code: number, stdout: string, stderr: string) => {
    const process = processes.find(entry => !entry.run.finished);
    if (!process) throw new Error('the Antigravity CLI is not running');
    process.run.finished = true;
    process.stdout.end(stdout);
    process.stderr.end(stderr);
    await settle();
    process.child.emit('close', code);
    await settle();
  };
  const cli: FakeAntigravityCli = {
    runs: [],
    installed: true,
    platform: 'win32',
    answer: payload => end(0, JSON.stringify(payload), ''),
    fail: (stderr = 'unexpected') => end(1, '', stderr),
    modules: {
      './providers/antigravityAcquisition': load => {
        const original = load() as typeof import('../../providers/antigravityAcquisition');
        const deps: AntigravityAcquisitionDeps = {
          get platform() { return cli.platform; },
          env: { USERPROFILE: 'C:\\Users\\synthetic-user' },
          stat: async () => {
            if (!cli.installed) throw new Error('ENOENT');
            return { isFile: () => true };
          },
          spawnProcess: () => {
            const run = { killed: false, finished: false };
            const child = new EventEmitter() as ChildProcess;
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            Object.assign(child, {
              stdout, stderr, exitCode: null, signalCode: null,
              kill: () => {
                run.killed = true;
                run.finished = true;
                setImmediate(() => child.emit('close', null));
                return true;
              }
            });
            cli.runs.push(run);
            processes.push({ child, stdout, stderr, run });
            return child;
          }
        };
        return { ...original, createAntigravityAcquirer: () => original.createAntigravityAcquirer(deps) };
      }
    }
  };
  return cli;
}
