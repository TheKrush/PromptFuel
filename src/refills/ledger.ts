import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { withFileLock, writeFileAtomic } from '../fileLock';
import type { ProviderUsageState } from '../types';
import { detectRefill, type RefillBaseline, type RefillEvent, type RefillProvider, type RefillReading } from './detector';

const MAX_EVENTS = 200;
const MAX_EVENT_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 512 * 1024;
const KINDS = new Set(['refill', 'rollover', 'early', 'lowered']);

export interface RefillLedger {
  schemaVersion: 1;
  baselines: Record<string, RefillBaseline>;
  events: RefillEvent[];
}

export function ledgerDirectory(stateDirectory: string): string {
  return path.join(stateDirectory, 'refills');
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function validBaseline(value: unknown): value is RefillBaseline {
  const item = value as RefillBaseline | undefined;
  return Boolean(item) && (item?.provider === 'claude' || item?.provider === 'codex')
    && typeof item.windowId === 'string' && finite(item.windowSeconds) && finite(item.used) && finite(item.observedAtMs)
    && (item.resetsAt === undefined || finite(item.resetsAt));
}

function validEvent(value: unknown): value is RefillEvent {
  const item = value as RefillEvent | undefined;
  return Boolean(item) && typeof item?.id === 'string' && KINDS.has(item.kind)
    && (item.provider === 'claude' || item.provider === 'codex') && typeof item.windowId === 'string'
    && typeof item.home === 'string'
    && finite(item.observedAtMs) && finite(item.previousObservedAtMs) && finite(item.used) && finite(item.previousUsed);
}

/** A missing, oversized or damaged ledger starts over silently. */
export async function readLedger(stateDirectory: string): Promise<RefillLedger> {
  const ledger: RefillLedger = { schemaVersion: 1, baselines: {}, events: [] };
  try {
    const file = path.join(ledgerDirectory(stateDirectory), 'ledger.json');
    if ((await fs.stat(file)).size > MAX_FILE_BYTES) return ledger;
    const raw = JSON.parse(await fs.readFile(file, 'utf-8')) as Partial<RefillLedger>;
    if (raw.schemaVersion !== 1) return ledger;
    for (const [key, value] of Object.entries(raw.baselines ?? {})) {
      if (validBaseline(value)) ledger.baselines[key] = value;
    }
    ledger.events = (Array.isArray(raw.events) ? raw.events : []).filter(validEvent);
  } catch {
    // Start over.
  }
  return ledger;
}

/** Readings from one successful live fetch, before any merge with cached or local state. */
export function liveReadings(provider: RefillProvider, state: ProviderUsageState, observedAtMs: number): RefillReading[] {
  const readings: RefillReading[] = [];
  const add = (windowId: string, windowSeconds: number | undefined, window: ProviderUsageState['fiveHour']) => {
    const used = window?.usedPercentage;
    if (!windowSeconds || !window || window.synthesized || !finite(used) || used < 0) return;
    readings.push({
      provider,
      windowId,
      windowSeconds,
      used: Math.min(used, 100),
      ...(finite(window.resetsAtEpochSeconds) ? { resetsAt: window.resetsAtEpochSeconds } : {}),
      observedAtMs
    });
  };
  const valid = (key: 'fiveHour' | 'sevenDay') =>
    !state.authenticatedWindows || state.authenticatedWindows[key]?.observation === 'valid';
  if (valid('fiveHour')) add('5h', 5 * 60 * 60, state.fiveHour);
  if (valid('sevenDay')) add('7d', 7 * 24 * 60 * 60, state.sevenDay);
  for (const meter of state.meters ?? []) add(`meter:${meter.id}`, meter.windowSeconds, meter.window);
  return readings;
}

export interface ObserveInput {
  provider: RefillProvider;
  /** Fingerprint of the provider home, so two homes never share a baseline. No account id is stored. */
  home: string;
  readings: RefillReading[];
  /** The signed-in account changed, so earlier baselines say nothing about this one. */
  rebaseline?: boolean;
}

/**
 * Records one live fetch and returns the events it added. The lock and the stored baselines mean a
 * second window observing the same transition adds nothing.
 */
export async function observeLiveQuota(stateDirectory: string, input: ObserveInput, nowMs = Date.now()): Promise<RefillEvent[]> {
  const dir = ledgerDirectory(stateDirectory);
  await fs.mkdir(dir, { recursive: true });
  const added = await withFileLock(path.join(dir, 'ledger.lock'), async () => {
    const ledger = await readLedger(stateDirectory);
    const prefix = `${input.home}/${input.provider}/`;
    for (const [key, baseline] of Object.entries(ledger.baselines)) {
      const expired = nowMs - baseline.observedAtMs > baseline.windowSeconds * 2000;
      if (expired || (input.rebaseline && key.startsWith(prefix))) delete ledger.baselines[key];
    }
    const events: RefillEvent[] = [];
    for (const reading of input.readings) {
      const key = `${prefix}${reading.windowId}`;
      const result = detectRefill(key, ledger.baselines[key], reading);
      ledger.baselines[key] = result.baseline;
      if (result.event) {
        const event = { ...result.event, home: input.home, id: createHash('sha256').update(result.event.id).digest('hex').slice(0, 24) };
        if (!ledger.events.some(item => item.id === event.id)) events.push(event);
      }
    }
    ledger.events = [...ledger.events, ...events]
      .filter(item => nowMs - item.observedAtMs <= MAX_EVENT_AGE_MS)
      .slice(-MAX_EVENTS);
    await writeFileAtomic(path.join(dir, 'ledger.json'), JSON.stringify(ledger));
    return events;
  });
  return added ?? [];
}
