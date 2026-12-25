import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseAntigravityCliQuota, type AntigravityQuotaSummary } from './antigravityQuota';

export const ANTIGRAVITY_CLI_ARGS: readonly string[] = Object.freeze(['usage', '--json']);
/** 15s bounds the ~2.7s live CLI call (5.5x headroom) while staying well inside refresh intervals. */
export const ANTIGRAVITY_TIMEOUT_MS = 15_000;
/** 256 KiB stdout cap (~128x the ~2 KiB live JSON payload) prevents unbounded memory growth. */
export const ANTIGRAVITY_MAX_STDOUT_BYTES = 256 * 1024;
/** 32 KiB stderr cap for safe failure classification without retaining raw logs. */
export const ANTIGRAVITY_MAX_STDERR_BYTES = 32 * 1024;

export type AntigravityDiscoveryResult =
  | { ok: true; executablePath: string }
  | { ok: false; reason: 'unsupported_platform' | 'missing_executable' };

export type AntigravityFailureCategory =
  | 'unsupported_platform'
  | 'missing_executable'
  | 'auth_required'
  | 'timeout'
  | 'cancelled'
  | 'oversized_output'
  | 'non_zero_exit'
  | 'invalid_json'
  | 'invalid_schema'
  | 'spawn_error';

export type AntigravityAcquisitionResult =
  | { ok: true; summary: AntigravityQuotaSummary; observedAtEpochMs: number }
  | { ok: false; category: AntigravityFailureCategory; exitCode?: number };

export type AntigravitySpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    shell: false;
    windowsHide: true;
    stdio: ['ignore', 'pipe', 'pipe'];
  }
) => ChildProcess;

export interface AntigravityAcquisitionDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  stat?: (targetPath: string) => Promise<{ isFile(): boolean }>;
  spawnProcess?: AntigravitySpawnFn;
  now?: () => number;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
}

/**
 * Resolves the Windows-native Antigravity CLI at `%USERPROFILE%\.gemini\bin\agy.exe`.
 * Never reads workspace settings, never searches PATH, and never inspects hub files.
 */
export async function resolveAntigravityCliPath(
  deps: Pick<AntigravityAcquisitionDeps, 'platform' | 'env' | 'homedir' | 'stat'> = {}
): Promise<AntigravityDiscoveryResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    return { ok: false, reason: 'unsupported_platform' };
  }

  const env = deps.env ?? process.env;
  const userProfile = typeof env.USERPROFILE === 'string' ? env.USERPROFILE.trim() : '';
  const home = userProfile.length > 0 && path.win32.isAbsolute(userProfile)
    ? userProfile
    : (deps.homedir ?? os.homedir)();

  const executablePath = path.win32.join(home, '.gemini', 'bin', 'agy.exe');
  const statFn = deps.stat ?? fs.stat;
  try {
    const info = await statFn(executablePath);
    if (!info.isFile()) {
      return { ok: false, reason: 'missing_executable' };
    }
    return { ok: true, executablePath };
  } catch {
    return { ok: false, reason: 'missing_executable' };
  }
}

export interface AntigravityAcquirer {
  acquire(signal?: AbortSignal): Promise<AntigravityAcquisitionResult>;
  dispose(): void;
}

/**
 * Creates a single-flight bounded Antigravity CLI acquirer. Concurrent callers coalesce onto the
 * active subprocess instead of spawning overlapping `agy.exe` processes. Cancelling one caller
 * never aborts unrelated waiters; the subprocess is terminated only when all waiters abort or
 * `dispose()` is called, and subprocess ownership is retained until termination settles.
 */
export function createAntigravityAcquirer(deps: AntigravityAcquisitionDeps = {}): AntigravityAcquirer {
  let inFlight: Promise<AntigravityAcquisitionResult> | undefined;
  let internalAbort: AbortController | undefined;
  let activeWaiters = 0;
  let disposed = false;

  const acquire = (signal?: AbortSignal): Promise<AntigravityAcquisitionResult> => {
    if (disposed || signal?.aborted) {
      return Promise.resolve({ ok: false, category: 'cancelled' });
    }
    if (!inFlight) {
      internalAbort = new AbortController();
      const run = runSingleAcquisition(deps, internalAbort.signal).finally(() => {
        inFlight = undefined;
        internalAbort = undefined;
        activeWaiters = 0;
      });
      inFlight = run;
    }

    activeWaiters += 1;
    const sharedRun = inFlight;
    if (!signal) {
      return sharedRun;
    }
    return new Promise(resolve => {
      let waiterDone = false;
      const onAbort = () => {
        if (waiterDone) return;
        waiterDone = true;
        activeWaiters = Math.max(0, activeWaiters - 1);
        if (activeWaiters === 0) {
          internalAbort?.abort();
        }
        resolve({ ok: false, category: 'cancelled' });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void sharedRun.then(result => {
        if (waiterDone) return;
        waiterDone = true;
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      });
    });
  };

  const dispose = (): void => {
    disposed = true;
    internalAbort?.abort();
  };

  return { acquire, dispose };
}

export async function acquireAntigravityQuota(
  deps: AntigravityAcquisitionDeps = {},
  signal?: AbortSignal
): Promise<AntigravityAcquisitionResult> {
  if (signal?.aborted) {
    return { ok: false, category: 'cancelled' };
  }
  return runSingleAcquisition(deps, signal);
}

async function runSingleAcquisition(
  deps: AntigravityAcquisitionDeps,
  signal?: AbortSignal
): Promise<AntigravityAcquisitionResult> {
  const discovery = await resolveAntigravityCliPath(deps);
  if (!discovery.ok) {
    return { ok: false, category: discovery.reason };
  }
  if (signal?.aborted) {
    return { ok: false, category: 'cancelled' };
  }

  const spawnFn: AntigravitySpawnFn = deps.spawnProcess ?? ((command, args, options) => spawn(command, args, options));
  const timeoutMs = deps.timeoutMs ?? ANTIGRAVITY_TIMEOUT_MS;
  const maxStdoutBytes = deps.maxStdoutBytes ?? ANTIGRAVITY_MAX_STDOUT_BYTES;
  const maxStderrBytes = deps.maxStderrBytes ?? ANTIGRAVITY_MAX_STDERR_BYTES;
  const nowFn = deps.now ?? Date.now;

  return new Promise<AntigravityAcquisitionResult>(resolve => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let oversized = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    let child: ChildProcess;
    try {
      child = spawnFn(discovery.executablePath, ANTIGRAVITY_CLI_ARGS, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch {
      resolve({ ok: false, category: 'spawn_error' });
      return;
    }

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
    };

    const finish = (result: AntigravityAcquisitionResult) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const terminateChild = () => {
      try {
        if (!child.killed) {
          child.kill();
        }
      } catch {
        // Ignore termination errors if the process already exited.
      }
    };

    const onAbort = () => {
      cancelled = true;
      terminateChild();
      // If the process already exited or has no PID, settle immediately; otherwise retain
      // ownership until 'close'/'error' confirms termination (with a 1s safety bound).
      if (child.exitCode !== null || child.signalCode !== null) {
        finish({ ok: false, category: 'cancelled' });
      } else {
        setTimeout(() => finish({ ok: false, category: 'cancelled' }), 1000).unref();
      }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
      if (child.exitCode !== null || child.signalCode !== null) {
        finish({ ok: false, category: 'timeout' });
      } else {
        setTimeout(() => finish({ ok: false, category: 'timeout' }), 1000).unref();
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      stdoutBytes += buf.length;
      if (stdoutBytes > maxStdoutBytes) {
        oversized = true;
        terminateChild();
        if (child.exitCode !== null || child.signalCode !== null) {
          finish({ ok: false, category: 'oversized_output' });
        } else {
          setTimeout(() => finish({ ok: false, category: 'oversized_output' }), 1000).unref();
        }
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      stderrBytes += buf.length;
      if (stderrBytes <= maxStderrBytes) {
        stderrChunks.push(buf);
      }
    });

    child.once('error', () => {
      finish({ ok: false, category: 'spawn_error' });
    });

    child.once('close', code => {
      if (settled) {
        return;
      }
      if (cancelled) {
        finish({ ok: false, category: 'cancelled' });
        return;
      }
      if (timedOut) {
        finish({ ok: false, category: 'timeout' });
        return;
      }
      if (oversized) {
        finish({ ok: false, category: 'oversized_output' });
        return;
      }

      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');

      if (code !== 0) {
        const combined = `${stderrText}\n${stdoutText}`;
        if (/sign\s*in|authenticate|unauthorized/i.test(combined)) {
          finish({ ok: false, category: 'auth_required', ...(typeof code === 'number' ? { exitCode: code } : {}) });
          return;
        }
        finish({ ok: false, category: 'non_zero_exit', ...(typeof code === 'number' ? { exitCode: code } : {}) });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(stdoutText);
      } catch {
        finish({ ok: false, category: 'invalid_json' });
        return;
      }

      const summary = parseAntigravityCliQuota(parsed);
      if (summary.status === 'invalid') {
        finish({ ok: false, category: 'invalid_schema' });
        return;
      }

      finish({
        ok: true,
        summary,
        observedAtEpochMs: nowFn()
      });
    });
  });
}
