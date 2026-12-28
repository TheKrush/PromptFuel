import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Dirent } from 'node:fs';
import { normalizeConfiguredSnapshotPath } from '../configSources';

const DEFAULT_TEMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SNAPSHOT_OWNED_TEMP_PREFIX = '.promptfuel-tmp.';

export type SnapshotCleanupDirRole = 'root' | 'archive' | 'compact';

export interface SnapshotCleanupOptions {
  nowEpochMs?: number;
  tempFileMaxAgeMs?: number;
}

export interface SnapshotCleanupResult {
  deleted: string[];
}

export interface SnapshotTempPathOptions {
  pid?: number;
  nowEpochMs?: number;
  nonce?: string;
}

const OWNED_TEMP_ENVELOPE_RE = /^\.promptfuel-tmp\.(.+)\.(\d+)\.(\d+)\.([0-9a-f]{8})$/;
const ROOT_TARGET_RE = /^[a-zA-Z0-9_-]+-latest\.json$/;
const ARCHIVE_TARGET_RE = /^\d{4}-(0[1-9]|1[0-2])\.json$/;
const COMPACT_TARGET_RE = /^[a-zA-Z0-9_-]{1,64}\.usage\.json$/;
const MACHINE_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Generates a PromptFuel-owned temporary staging path inside the target file's directory.
 * Only files matching this exact writer-generated contract are eligible for automated cleanup.
 */
export function createSnapshotTempFilePath(
  targetFilePath: string,
  options: SnapshotTempPathOptions = {}
): string {
  const dir = path.dirname(targetFilePath);
  const base = path.basename(targetFilePath);
  const pid = options.pid ?? process.pid;
  const now = options.nowEpochMs ?? Date.now();
  const nonce = options.nonce && /^[0-9a-f]{8}$/.test(options.nonce)
    ? options.nonce
    : randomBytes(4).toString('hex');
  return path.join(dir, `${SNAPSHOT_OWNED_TEMP_PREFIX}${base}.${pid}.${now}.${nonce}`);
}

export function isOwnedSnapshotTempFileName(
  fileName: string,
  role: SnapshotCleanupDirRole
): boolean {
  const match = OWNED_TEMP_ENVELOPE_RE.exec(fileName);
  if (!match) {
    return false;
  }
  const targetName = match[1];
  switch (role) {
    case 'root':
      return ROOT_TARGET_RE.test(targetName);
    case 'archive':
      return ARCHIVE_TARGET_RE.test(targetName);
    case 'compact':
      return COMPACT_TARGET_RE.test(targetName);
    default:
      return false;
  }
}

export async function assertNotSymbolicLinkTarget(filePath: string): Promise<void> {
  try {
    const stats = await fs.lstat(filePath);
    if (stats.isSymbolicLink()) {
      throw new Error('Refusing snapshot operation on symbolic link target');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return;
    }
    throw error;
  }
}

async function safeReadDir(dirPath: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isRealPathStrictlyInside(parentRealPath: string, childRealPath: string): boolean {
  const rel = path.relative(parentRealPath, childRealPath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function isContainedRealDirectory(dirPath: string, rootRealPath: string): Promise<boolean> {
  try {
    const stats = await fs.lstat(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return false;
    }
    const real = await fs.realpath(dirPath);
    return isRealPathStrictlyInside(rootRealPath, real);
  } catch {
    return false;
  }
}

interface ScopedCleanupDir {
  dirPath: string;
  role: SnapshotCleanupDirRole;
}

async function collectSnapshotCleanupDirs(rootDir: string): Promise<ScopedCleanupDir[]> {
  const normalizedRoot = normalizeConfiguredSnapshotPath(rootDir);
  if (!normalizedRoot) {
    return [];
  }

  let rootRealPath: string;
  try {
    const rootStats = await fs.lstat(normalizedRoot);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      return [];
    }
    rootRealPath = await fs.realpath(normalizedRoot);
  } catch {
    return [];
  }

  const dirs: ScopedCleanupDir[] = [{ dirPath: normalizedRoot, role: 'root' }];

  const archiveRoot = path.join(normalizedRoot, 'archive');
  if (await isContainedRealDirectory(archiveRoot, rootRealPath)) {
    const machineEntries = await safeReadDir(archiveRoot);
    for (const machineEntry of machineEntries) {
      if (machineEntry.isSymbolicLink() || !MACHINE_SEGMENT_RE.test(machineEntry.name)) {
        continue;
      }
      const machineDir = path.join(archiveRoot, machineEntry.name);
      if (await isContainedRealDirectory(machineDir, rootRealPath)) {
        dirs.push({ dirPath: machineDir, role: 'archive' });
      }
    }
  }

  const compactRoot = path.join(normalizedRoot, 'compact');
  if (await isContainedRealDirectory(compactRoot, rootRealPath)) {
    dirs.push({ dirPath: compactRoot, role: 'compact' });
  }

  return dirs;
}

async function cleanupCandidateFile(
  filePath: string,
  fileName: string,
  role: SnapshotCleanupDirRole,
  nowEpochMs: number,
  tempFileMaxAgeMs: number,
  deleted: string[]
): Promise<void> {
  if (!isOwnedSnapshotTempFileName(fileName, role)) {
    return;
  }

  try {
    const stats = await fs.lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
      return;
    }

    if (!Number.isFinite(stats.mtimeMs) || nowEpochMs - stats.mtimeMs < tempFileMaxAgeMs) {
      return;
    }

    await fs.unlink(filePath);
    deleted.push(filePath);
  } catch (error) {
    console.debug(`PromptFuel: failed to clean stale snapshot temp file ${fileName}`, error);
  }
}

export async function cleanupSnapshotFiles(
  rootDir: string,
  options: SnapshotCleanupOptions = {}
): Promise<SnapshotCleanupResult> {
  const nowEpochMs = options.nowEpochMs ?? Date.now();
  const tempFileMaxAgeMs = options.tempFileMaxAgeMs ?? DEFAULT_TEMP_FILE_MAX_AGE_MS;
  const deleted: string[] = [];

  const dirs = await collectSnapshotCleanupDirs(rootDir);
  for (const { dirPath, role } of dirs) {
    const entries = await safeReadDir(dirPath);
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !isOwnedSnapshotTempFileName(entry.name, role)) {
        continue;
      }
      await cleanupCandidateFile(
        path.join(dirPath, entry.name),
        entry.name,
        role,
        nowEpochMs,
        tempFileMaxAgeMs,
        deleted
      );
    }
  }

  return { deleted };
}

export async function cleanupTempSnapshotFile(tmpPath: string): Promise<void> {
  try {
    await fs.unlink(tmpPath);
  } catch {
    // Best effort only; callers should preserve the original write failure.
  }
}

/** Claim the staging name before writing or taking responsibility for its cleanup. */
export async function writeSnapshotAtomic(
  filePath: string,
  contents: string,
  revise?: () => Promise<string | undefined>
): Promise<void> {
  await assertNotSymbolicLinkTarget(filePath);
  const tmpPath = createSnapshotTempFilePath(filePath);
  const handle = await fs.open(tmpPath, 'wx');
  try {
    try {
      await fs.writeFile(handle, contents, 'utf-8');
      const revised = await revise?.();
      if (revised !== undefined) {
        await handle.truncate(0);
        const bytes = Buffer.from(revised);
        const { bytesWritten } = await handle.write(bytes, 0, bytes.length, 0);
        if (bytesWritten !== bytes.length) throw new Error('Incomplete snapshot correction');
      }
    } finally {
      await handle.close();
    }
    await assertNotSymbolicLinkTarget(filePath);
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}
