/** Pure decision logic: which feed changes are worth telling the operator about. */

import { FeedEvent } from './feed';

export type Stage = 'announced' | 'confirmed' | 'expired' | 'retracted';

export interface EventRecord {
  stage: Stage;
  type: string;
  /** The operator has been told about this event, so a later retraction is worth reporting. */
  notified?: boolean;
  /** `<expiresAt>|<days>` keys already reminded, so a moved expiry reminds again. */
  reminded?: string[];
  muted?: boolean;
  /** Hidden by the user from active Bonus Fuel sections (persisted and restorable). */
  dismissed?: boolean;
  /** Epoch ms when PromptFuel first recorded this event. */
  firstSeenAt?: number;
}

export interface Alert {
  kind: 'new' | 'confirmed' | 'retracted' | 'reminder';
  message: string;
  provider?: string;
  /** Slug for the QuotaResets detail page. */
  slug?: string;
  /** Records to mute when the operator declines further expiry reminders. */
  muteSlugs?: string[];
}

export interface EvaluateOptions {
  providers: readonly string[];
  reminderDays: readonly number[];
  /**
   * First successful check: record everything and announce nothing. Current offers are visible in the
   * tab, and reminder windows already open count as seen, so enabling never repeats an alert another
   * notifier may already have shown.
   */
  baseline: boolean;
  now: number;
}

export interface EvaluateResult {
  records: Record<string, EventRecord>;
  alerts: Alert[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Events older than this that show up for the first time are treated as backfilled history. */
const RECENT_MS = 14 * DAY_MS;
const STAGE_RANK: Record<Stage, number> = { retracted: 0, announced: 1, confirmed: 2, expired: 3 };
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI Codex',
  anthropic: 'Anthropic Claude',
  gemini: 'Google Gemini',
  xai: 'xAI Grok',
  'xai-bot': 'xAI Grok Bot',
  meta: 'Meta Muse'
};

export const TYPE_LABELS: Record<string, string> = {
  banked_reset: 'banked reset',
  hard_reset: 'automatic reset',
  temporary_increase: 'temporary increase',
  usage_credit: 'usage credit'
};

/** Earliest instant the benefit could lapse. A bare date is read as the start of that day. */
export function expiryDeadline(expiresAt: string): number {
  return Date.parse(expiresAt);
}

/** A bare date is over only once it has ended in every time zone. */
export function hasExpired(expiresAt: string, now: number): boolean {
  const slack = DATE_ONLY_PATTERN.test(expiresAt) ? 36 * 60 * 60 * 1000 : 0;
  return Date.parse(expiresAt) + slack <= now;
}

export function formatTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function formatExpiry(expiresAt: string): string {
  return DATE_ONLY_PATTERN.test(expiresAt) ? `${expiresAt} (time zone not stated)` : formatTime(Date.parse(expiresAt));
}

export interface EventGroup {
  members: FeedEvent[];
  lead: FeedEvent;
  stage: Stage;
  expiresAt?: string;
}

export function groupEvents(events: readonly FeedEvent[], now: number): EventGroup[] {
  const byId = new Map<string, FeedEvent[]>();
  for (const event of events) {
    const members = byId.get(event.groupId);
    if (members) members.push(event);
    else byId.set(event.groupId, [event]);
  }
  return [...byId.values()].map(members => {
    const newestFirst = [...members].sort((a, b) => b.announcedAt - a.announcedAt);
    const has = (state: FeedEvent['state']): boolean => members.some(member => member.state === state);
    // A banked offer's expiry must not be replaced by that of another record in the group.
    const standing = newestFirst.filter(member => member.state !== 'retracted');
    const banked = standing.filter(member => member.type === 'banked_reset');
    const expiresAt = (banked.length > 0 ? banked : standing).find(member => member.expiresAt)?.expiresAt;
    // A withdrawn confirmation outranks the announcement record that stays `likely` beside it.
    const withdrawn = members.some(member => member.state === 'retracted' && member.confirmedAt !== undefined);
    let stage: Stage = has('confirmed') ? 'confirmed' : has('expired') ? 'expired' : has('likely') && !withdrawn ? 'announced' : 'retracted';
    if (stage !== 'retracted' && expiresAt && hasExpired(expiresAt, now)) stage = 'expired';
    const wanted = stage === 'announced' ? 'likely' : stage;
    // A redeemable offer must not hide behind a newer record of another type in the same group.
    const candidates = newestFirst.filter(member => member.state === wanted);
    const lead = candidates.find(member => member.type === 'banked_reset') ?? candidates[0] ?? newestFirst[0];
    return { members, lead, stage, expiresAt };
  });
}

export function eligibilityText(event: FeedEvent): string {
  const plans = event.plans.filter(plan => !/^(not stated|unspecified)/i.test(plan));
  return [plans.join(', '), /^scope not stated$/i.test(event.cohort) ? '' : event.cohort].filter(Boolean).join('; ');
}

export function expectedText({ lead, members }: EventGroup): string | undefined {
  const timed = [lead, ...members].find(member => member.expectedAt !== undefined || member.expectedOn);
  if (!timed) return undefined;
  if (timed.expectedAt !== undefined) return formatTime(timed.expectedAt);
  return `${timed.expectedOn}${timed.timeZone ? ` (${timed.timeZone})` : ''}`;
}

export function describeEvent(group: EventGroup): string {
  const { lead, stage, expiresAt } = group;
  const status = stage === 'announced' ? 'announced (unconfirmed)' : stage;
  const type = lead.typeUnknown ? 'reset (automatic or banked not established)' : TYPE_LABELS[lead.type] ?? 'quota event';
  const parts = [`${PROVIDER_LABELS[lead.provider] ?? lead.provider} ${type} ${status}: ${lead.title}`];
  const eligibility = eligibilityText(lead);
  if (eligibility) parts.push(`Eligibility: ${eligibility}`);
  const expected = stage === 'announced' ? expectedText(group) : undefined;
  if (expected) parts.push(`Expected: ${expected}`);
  if (expiresAt) parts.push(`Expires: ${formatExpiry(expiresAt)}`);
  else if (lead.type === 'banked_reset') parts.push('Expiration not stated');
  return parts.map(part => part.replace(/[.\s]+$/, '')).join('. ') + '.';
}

/** Every alert carries the attribution the feed's terms require. */
export const ACCOUNT_CAVEAT = 'Public announcement only; check your own account. Source: QuotaResets.';

const ownRecord = (records: Readonly<Record<string, EventRecord>>, slug: string): EventRecord | undefined =>
  Object.prototype.hasOwnProperty.call(records, slug) ? records[slug] : undefined;

export function evaluate(
  events: readonly FeedEvent[],
  previous: Readonly<Record<string, EventRecord>>,
  options: EvaluateOptions
): EvaluateResult {
  const { providers, reminderDays, baseline, now } = options;
  const records: Record<string, EventRecord> = { ...previous };
  const alerts: Alert[] = [];

  for (const group of groupEvents(events, now)) {
    const { lead, stage, members, expiresAt } = group;
    const known = members.map(member => ownRecord(previous, member.slug)).filter((record): record is EventRecord => !!record);
    const priorStage = known.reduce<Stage | undefined>(
      (best, record) => best === undefined || STAGE_RANK[record.stage] > STAGE_RANK[best] ? record.stage : best, undefined);
    let notified = known.some(record => record.notified);
    const muted = known.some(record => record.muted);
    const dismissed = known.some(record => record.dismissed);
    const reminded = new Set(known.flatMap(record => record.reminded ?? []));
    const latest = Math.max(...members.map(member => Math.max(member.announcedAt, member.confirmedAt ?? 0)));
    const priorFirstSeenAt = known.reduce<number | undefined>(
      (earliest, record) => typeof record.firstSeenAt === 'number' && Number.isFinite(record.firstSeenAt)
        && (earliest === undefined || record.firstSeenAt < earliest)
        ? record.firstSeenAt
        : earliest,
      undefined
    );
    const firstSeenAt = priorFirstSeenAt ?? (priorStage === undefined ? (baseline ? Math.min(now, latest) : now) : undefined);
    const monitored = providers.includes(lead.provider);
    const live = stage === 'announced' || stage === 'confirmed';
    const detail = { provider: lead.provider, slug: lead.slug };
    let kind: Alert['kind'] | undefined;

    if (!baseline && monitored) {
      const current = now - latest <= RECENT_MS || (!!expiresAt && !hasExpired(expiresAt, now));
      if (priorStage === undefined) {
        if (live && current) kind = 'new';
      } else if (priorStage === 'announced' && stage === 'confirmed') {
        if (current) kind = 'confirmed';
      } else if (live && (priorStage === 'retracted' || priorStage === 'expired')) {
        // Reinstated, or extended past its earlier end date.
        if (current) kind = 'new';
      } else if (stage === 'retracted' && priorStage !== 'retracted') {
        if (notified) kind = 'retracted';
      } else if (live && lead.type === 'banked_reset' && known.every(record => record.type !== 'banked_reset')) {
        // A correction from automatic to banked means there is now something to redeem.
        kind = 'new';
      }
    }

    // Days whose reminder window has opened. They are all consumed by a single alert.
    const due = monitored && live && expiresAt && lead.type === 'banked_reset'
      ? reminderDays.filter(days => now >= expiryDeadline(expiresAt) - days * DAY_MS && !reminded.has(`${expiresAt}|${days}`))
      : [];
    due.forEach(days => reminded.add(`${expiresAt}|${days}`));

    if (kind && !dismissed) {
      const retracted = kind === 'retracted' ? ' The tracker withdrew or corrected this claim.' : '';
      alerts.push({ kind, ...detail, message: `${describeEvent(group)}${retracted} ${ACCOUNT_CAVEAT}` });
      notified = true;
    } else if (!baseline && due.length > 0 && !muted && !dismissed) {
      alerts.push({
        kind: 'reminder',
        ...detail,
        muteSlugs: members.map(member => member.slug),
        message: `Expiring soon, if not already redeemed: ${describeEvent(group)} ${ACCOUNT_CAVEAT}`
      });
      notified = true;
    }

    for (const member of members) {
      records[member.slug] = {
        stage,
        type: lead.type,
        ...(notified ? { notified } : {}),
        ...(reminded.size > 0 ? { reminded: [...reminded] } : {}),
        ...(muted ? { muted } : {}),
        ...(dismissed ? { dismissed } : {}),
        ...(firstSeenAt !== undefined ? { firstSeenAt } : {})
      };
    }
  }

  return { records, alerts };
}
