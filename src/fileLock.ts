import * as nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';

const ATTEMPTS = 20;
const RETRY_DELAY_MS = 50;
const STALE_LOCK_MS = 30_000;

/**
 * Runs `work` while holding an exclusive-create lock file, so several VS Code windows do not
 * interleave a read-modify-write of one file. Returns undefined without running `work` when the
 * lock stays busy; callers treat that as "skip this round". A lock left by a crashed window is
 * taken over once it is older than STALE_LOCK_MS.
 */
export async function withFileLock<T>(lockPath: string, work: () => Promise<T>): Promise<T | undefined> {
  let denied: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      await (await fs.open(lockPath, 'wx')).close();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows reports EPERM while a released lock is still being deleted, so it is retried.
      if (code !== 'EEXIST' && code !== 'EPERM') throw error;
      denied = code === 'EPERM' ? error : undefined;
      if (code === 'EPERM' || !removeStaleLockSync(lockPath, STALE_LOCK_MS)) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
      }
      continue;
    }
    try {
      return await work();
    } finally {
      await fs.rm(lockPath, { force: true }).catch(() => undefined);
    }
  }
  // Still denied after every attempt: a real permission problem, not a busy lock.
  if (denied) throw denied;
  return undefined;
}

/**
 * Removes a lock left by a crashed window. A guard file lets one caller at a time judge and remove
 * it, so a second caller cannot delete the fresh lock that replaced it. Returns true if removed.
 */
export function removeStaleLockSync(lockPath: string, staleMs: number): boolean {
  const guard = `${lockPath}.takeover`;
  const age = (file: string) => Date.now() - nodeFs.statSync(file).mtimeMs;
  try {
    if (age(lockPath) <= staleMs) return false;
    try {
      nodeFs.writeFileSync(guard, '', { flag: 'wx' });
    } catch {
      // Someone else is taking over; clear only a guard that was itself abandoned.
      if (age(guard) > staleMs) nodeFs.rmSync(guard, { force: true });
      return false;
    }
    try {
      if (age(lockPath) <= staleMs) return false;
      nodeFs.rmSync(lockPath, { force: true });
      return true;
    } finally {
      nodeFs.rmSync(guard, { force: true });
    }
  } catch {
    return false;
  }
}

/** Temp-file-and-rename write; the temp name is unique per process and call. */
export async function writeFileAtomic(filePath: string, contents: string): Promise<void> {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.writeFile(tmpPath, contents, 'utf-8');
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
