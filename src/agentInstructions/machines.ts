import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { isStale } from '../usageTime';
import { COMPACT_DIR_NAME, COMPACT_FILE_SUFFIX, compactFileName, readCompactSnapshot } from '../snapshot/compactSnapshot';

const MAX_MACHINES = 20;

export type MachineReadiness = 'ok' | 'stale' | 'missing';

export interface CompactMachine {
  fileName: string;
  label: string;
  isSelf: boolean;
  readiness: MachineReadiness;
}

/** The shared snapshot folder when configured, otherwise PromptFuel's own snapshot folder. */
export function resolveCompactDir(snapshotPath: string, stateDirectory: string): string {
  return path.join(snapshotPath ? path.resolve(snapshotPath) : path.join(stateDirectory, 'snapshots'), COMPACT_DIR_NAME);
}

/** `listedMachines` limits other machines to those named in `promptFuel.sources`; omit it when the user set none. */
export async function listCompactMachines(compactDir: string, machineLabel: string, nowEpochMs = Date.now(), listedMachines?: string[]): Promise<CompactMachine[]> {
  const selfName = compactFileName(machineLabel || 'unknown');
  const names = await fs.readdir(compactDir).catch((): string[] => []);
  const listed = listedMachines && new Set(listedMachines.map(compactFileName));
  const files = names
    .filter(name => /^[a-zA-Z0-9_-]{1,64}\.usage\.json$/.test(name) && name !== selfName && (!listed || listed.has(name)))
    .sort();
  const machines: CompactMachine[] = [];
  for (const fileName of [selfName, ...files].slice(0, MAX_MACHINES)) {
    const snapshot = await readCompactSnapshot(path.join(compactDir, fileName), nowEpochMs);
    const readiness: MachineReadiness = !snapshot
      ? 'missing'
      : snapshot.providers.some(provider => !provider.stale && provider.observedAt && !isStale(Date.parse(provider.observedAt), nowEpochMs))
        ? 'ok'
        : 'stale';
    machines.push({
      fileName,
      // The label ends up in copied instruction text, so another machine's file cannot put prose there.
      label: (snapshot?.machineLabel ?? (fileName === selfName ? machineLabel || 'unknown' : fileName.slice(0, -COMPACT_FILE_SUFFIX.length)))
        .replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 48),
      isSelf: fileName === selfName,
      readiness
    });
  }
  return machines;
}
