import * as fs from 'node:fs/promises';
import type { OpenAiCredits } from '../types';
import { sanitizeOpenAiCredits } from './openAiCredits';

export interface AuthRevision { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }

// Metadata only. Neither the path nor the revision is persisted or logged.
export async function readAuthRevision(file: string): Promise<AuthRevision | undefined> {
  try {
    const s = await fs.stat(file);
    if (!s.isFile() || ![s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].every(Number.isFinite)) return undefined;
    return { dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs };
  } catch { return undefined; }
}

export function sameAuthRevision(a: AuthRevision | undefined, b: AuthRevision | undefined): boolean {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs);
}

export function createCreditObservation() {
  let account: string | undefined;
  let revision: AuthRevision | undefined;
  let credits: OpenAiCredits | undefined;
  let generation = 0;
  return {
    invalidate(): void { generation++; account = undefined; revision = undefined; credits = undefined; },
    begin(): number { return generation; },
    observeAccount(value: string | undefined): boolean {
      const changed = !value || (account !== undefined && value !== account);
      if (changed) { generation++; credits = undefined; revision = undefined; }
      account = value;
      return changed;
    },
    complete(start: number, before: AuthRevision | undefined, after: AuthRevision | undefined, value: OpenAiCredits | undefined): void {
      if (start !== generation || !account || !sameAuthRevision(before, after)) { this.invalidate(); return; }
      revision = after;
      credits = sanitizeOpenAiCredits(value);
    },
    current(now: AuthRevision | undefined, cached = false): OpenAiCredits | undefined {
      if (!sameAuthRevision(revision, now)) { this.invalidate(); return undefined; }
      return sanitizeOpenAiCredits(credits, cached);
    }
  };
}
