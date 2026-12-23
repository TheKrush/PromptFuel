import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { ledgerDirectory } from './ledger';
import type { RefillEvent } from './detector';

const FIVE_HOUR_MAX_AGE_MS = 30 * 60 * 1000;
const SEVEN_DAY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CLAIM_RETENTION_MS = 100 * 24 * 60 * 60 * 1000;

export interface RefillAlertPrefs {
  fiveHour: boolean;
  sevenDay: boolean;
  fiveHourMinimumUsedPercent: number;
  sevenDayMinimumUsedPercent: number;
  mutedInWindow: boolean;
}

export function shouldNotify(event: RefillEvent, prefs: RefillAlertPrefs, nowMs = Date.now()): boolean {
  if (prefs.mutedInWindow || (event.kind !== 'refill' && event.kind !== 'early')) return false;
  const fiveHour = event.windowId === '5h';
  if (!fiveHour && event.windowId !== '7d') return false;
  if (!(fiveHour ? prefs.fiveHour : prefs.sevenDay)) return false;
  const minimum = fiveHour ? prefs.fiveHourMinimumUsedPercent : prefs.sevenDayMinimumUsedPercent;
  if (event.previousUsed < Math.max(minimum, 0) || event.previousUsed <= 0) return false;
  // Age counts from when the window refilled, not from when it was noticed.
  const refilledAtMs = event.kind === 'refill' && event.previousResetsAt !== undefined
    ? event.previousResetsAt * 1000
    : event.observedAtMs;
  return nowMs - refilledAtMs <= (fiveHour ? FIVE_HOUR_MAX_AGE_MS : SEVEN_DAY_MAX_AGE_MS);
}

/**
 * Claims an alert with an exclusive-create file so at most one window shows it. A crash after the
 * claim can lose an alert but never repeat it.
 */
export async function claimAlert(stateDirectory: string, eventId: string): Promise<boolean> {
  const dir = path.join(ledgerDirectory(stateDirectory), 'claims');
  await fs.mkdir(dir, { recursive: true });
  for (const name of await fs.readdir(dir)) {
    const file = path.join(dir, name);
    const stat = await fs.stat(file).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > CLAIM_RETENTION_MS) await fs.rm(file, { force: true });
  }
  try {
    await (await fs.open(path.join(dir, eventId.replace(/[^a-f0-9]/g, '')), 'wx')).close();
    return true;
  } catch {
    return false;
  }
}

export function refillMessage(event: RefillEvent, providerLabel: string): string {
  const window = event.windowId === '5h' ? '5-hour' : 'weekly';
  return event.kind === 'early'
    ? `PromptFuel: ${providerLabel} ${window} usage dropped before its scheduled reset. This can be an early refill or a change of account.`
    : `PromptFuel: ${providerLabel} ${window} allowance has refilled.`;
}
