/** Presentation of the cached feed for the Bonus Fuel tab. No `vscode` import. */

import {
  EventGroup,
  EventRecord,
  PROVIDER_LABELS,
  Stage,
  TYPE_LABELS,
  eligibilityText,
  expectedText,
  expiryDeadline,
  formatTime,
  groupEvents
} from './evaluate';
import { ID_PATTERN } from './feed';
import type { BonusFuelConfig, BonusFuelSnapshot } from './monitor';

/** Hardcoded so that no URL supplied by the feed is ever opened. */
export const USAGE_SETTINGS_URLS: Record<string, string> = {
  openai: 'https://chatgpt.com/codex/settings/usage',
  anthropic: 'https://claude.ai/settings/usage'
};
export const ATTRIBUTION_URL = 'https://quotaresets.com/';

export function eventUrl(slug: string): string | undefined {
  return ID_PATTERN.test(slug) ? `${ATTRIBUTION_URL}events/${slug}/` : undefined;
}

export type BonusFuelBucket = 'actionable' | 'checkAvailability' | 'upcoming' | 'history' | 'dismissed';
export type BonusFuelTone = 'urgent' | 'active' | 'uncertain' | 'upcoming' | 'expired' | 'retracted' | 'historical';

export interface BonusFuelItem {
  slug: string;
  /** All member slugs in this event group, used for group-wide dismiss and restore. */
  slugs: string[];
  provider: string;
  providerLabel: string;
  title: string;
  typeLabel: string;
  stage: Stage;
  statusLabel: string;
  tone: BonusFuelTone;
  isNew: boolean;
  isUpdated: boolean;
  eligibilityLabel: string;
  eligibilityUnknown: boolean;
  dateLabel: string;
  expiryLabel?: string;
  expiryUrgent?: boolean;
  expiryUnknown?: boolean;
  expectedLabel?: string;
  uncertaintyNote?: string;
  excerpt?: string;
  usageProvider?: string;
  /** Compact metadata summary for accessibility and backwards compatibility. */
  meta: string;
  dismissed: boolean;
  priorBucket?: Exclude<BonusFuelBucket, 'dismissed'>;
}

export interface BonusFuelSummary {
  actionableCount: number;
  checkAvailabilityCount: number;
  upcomingCount: number;
  historyCount: number;
  dismissedCount: number;
  newCount: number;
  headline: string;
  detail: string;
  tone: 'positive' | 'uncertain' | 'upcoming' | 'quiet';
}

export interface BonusFuelView {
  enabled: boolean;
  notifications: boolean;
  status: string;
  summary: BonusFuelSummary;
  /** Active confirmed offers with clear eligibility and an unexpired deadline. */
  actionable: BonusFuelItem[];
  /** Confirmed/recent items whose expiration, type, or eligibility is uncertain. */
  checkAvailability: BonusFuelItem[];
  /** Announced future events (unconfirmed). */
  upcoming: BonusFuelItem[];
  /** Expired, retracted, or older historical items (collapsed by default). */
  history: BonusFuelItem[];
  /** User-dismissed items (collapsed by default, restorable). */
  dismissed: BonusFuelItem[];
  /** Backwards-compatible aliases: active offers and historical announcements. */
  offers: BonusFuelItem[];
  recent: BonusFuelItem[];
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HISTORY_DAYS = 30;
const NEW_ANNOUNCEMENT_MS = 3 * DAY_MS;
const NEW_SEEN_MS = 2 * DAY_MS;
const RECENT_SEEN_CEILING_MS = 14 * DAY_MS;
const HARD_RESET_CHECK_WINDOW_MS = 7 * DAY_MS;
const NON_EXPIRING_CHECK_WINDOW_MS = 14 * DAY_MS;
const URGENT_EXPIRY_MS = 3 * DAY_MS;
const MAX_ITEMS = 25;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const latestActivity = (group: EventGroup): number =>
  Math.max(...group.members.map(member => Math.max(member.announcedAt, member.confirmedAt ?? 0)));

const earliestAnnounced = (group: EventGroup): number =>
  Math.min(...group.members.map(member => member.announcedAt));

const latestConfirmed = (group: EventGroup): number | undefined => {
  const times = group.members
    .filter(member => member.state !== 'retracted' && member.confirmedAt !== undefined)
    .map(member => member.confirmedAt as number);
  return times.length > 0 ? Math.max(...times) : undefined;
};

function formatShortDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function ownRecord(
  records: Readonly<Record<string, EventRecord>> | undefined,
  slug: string
): EventRecord | undefined {
  return records && Object.prototype.hasOwnProperty.call(records, slug) ? records[slug] : undefined;
}

function formatExpiryCountdown(expiresAt: string, now: number): { label: string; urgent: boolean } {
  const deadline = expiryDeadline(expiresAt);
  const diffMs = deadline - now;
  const dateOnly = DATE_ONLY_PATTERN.test(expiresAt);
  const datePart = dateOnly ? expiresAt : formatShortDate(deadline);
  if (diffMs <= 0) {
    return {
      label: dateOnly && -diffMs >= DAY_MS ? `Ending soon (${datePart})` : `Expires today (${datePart})`,
      urgent: true
    };
  }
  const hours = Math.ceil(diffMs / HOUR_MS);
  if (hours < 24) {
    return { label: `Expires in ${hours}h (${datePart})`, urgent: true };
  }
  const days = Math.ceil(diffMs / DAY_MS);
  return {
    label: `Expires in ${days}d (${datePart})`,
    urgent: diffMs <= URGENT_EXPIRY_MS
  };
}

function expectedTimestamp(group: EventGroup): number | undefined {
  const times = group.members.flatMap(member =>
    member.expectedAt !== undefined ? [member.expectedAt]
      : member.expectedOn !== undefined ? [Date.parse(member.expectedOn)] : []);
  return times.length > 0 ? Math.min(...times) : undefined;
}

function classifyGroup(
  group: EventGroup,
  eligibilityUnknown: boolean,
  now: number
): Exclude<BonusFuelBucket, 'dismissed'> | undefined {
  const { lead, stage, expiresAt } = group;
  const latest = latestActivity(group);
  const lapsed = stage === 'expired' && expiresAt ? Date.parse(expiresAt) : 0;
  const withinHistory = now - Math.max(latest, lapsed) <= HISTORY_DAYS * DAY_MS;

  if (stage === 'expired' || stage === 'retracted') {
    return withinHistory ? 'history' : undefined;
  }

  if (stage === 'announced') {
    const expectedEnds = group.members.flatMap(member =>
      member.expectedAt !== undefined ? [member.expectedAt + DAY_MS]
        : member.expectedOn !== undefined ? [Date.parse(member.expectedOn) + 1.5 * DAY_MS] : []);
    const open = withinHistory || !!expiresAt;
    const isUpcoming = expectedEnds.length > 0 ? expectedEnds.some(end => end > now) : open;
    return isUpcoming ? 'upcoming' : withinHistory ? 'history' : undefined;
  }

  // stage === 'confirmed'
  const isRedeemableOrBoost = lead.type === 'banked_reset' || lead.type === 'temporary_increase' || lead.type === 'usage_credit';
  if (isRedeemableOrBoost && expiresAt && !lead.typeUnknown && !eligibilityUnknown) {
    return 'actionable';
  }
  if (isRedeemableOrBoost && (expiresAt || (lead.type === 'banked_reset' && withinHistory) || now - latest <= NON_EXPIRING_CHECK_WINDOW_MS)) {
    return 'checkAvailability';
  }
  if (lead.typeUnknown && (expiresAt || now - latest <= NON_EXPIRING_CHECK_WINDOW_MS)) {
    return 'checkAvailability';
  }
  if (lead.type === 'hard_reset' && now - latest <= HARD_RESET_CHECK_WINDOW_MS) {
    return 'checkAvailability';
  }
  if (!isRedeemableOrBoost && lead.type !== 'hard_reset' && expiresAt) {
    return 'checkAvailability';
  }
  return withinHistory || !!expiresAt ? 'history' : undefined;
}

function buildUncertaintyNote(
  group: EventGroup,
  eligibilityUnknown: boolean,
  expiryUnknown: boolean
): string | undefined {
  const { lead, stage } = group;
  if (stage !== 'confirmed') return undefined;
  const reasons: string[] = [];
  if (lead.typeUnknown) reasons.push('Reset type (automatic vs. banked) not established');
  if (expiryUnknown) reasons.push('Expiration not stated');
  if (eligibilityUnknown) reasons.push('Eligibility not stated');
  if (reasons.length > 0) return `${reasons.join(' · ')} — verify on your account.`;
  if (lead.type === 'hard_reset') return 'Automatic reset reported — check your account to see if your window refreshed.';
  return undefined;
}

function buildItem(
  group: EventGroup,
  bucket: Exclude<BonusFuelBucket, 'dismissed'>,
  dismissed: boolean,
  records: Readonly<Record<string, EventRecord>> | undefined,
  now: number
): BonusFuelItem {
  const { lead, stage, expiresAt } = group;
  const slugs = [...new Set(group.members.map(member => member.slug))];
  const providerLabel = Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, lead.provider)
    ? PROVIDER_LABELS[lead.provider]
    : lead.provider;
  const typeLabel = lead.typeUnknown
    ? 'Reset (type unestablished)'
    : Object.prototype.hasOwnProperty.call(TYPE_LABELS, lead.type)
      ? TYPE_LABELS[lead.type]
      : 'Quota event';
  const rawEligibility = eligibilityText(lead);
  const eligibilityUnknown = !rawEligibility;
  const eligibilityLabel = rawEligibility || 'Eligibility not stated';

  const announcedAt = earliestAnnounced(group);
  const confirmedAt = latestConfirmed(group);
  const latest = latestActivity(group);
  const firstSeenAt = group.members.reduce<number | undefined>((earliest, member) => {
    const seen = ownRecord(records, member.slug)?.firstSeenAt;
    return typeof seen === 'number' && Number.isFinite(seen) && (earliest === undefined || seen < earliest) ? seen : earliest;
  }, undefined);

  const canHighlightNew = !dismissed && stage !== 'expired' && stage !== 'retracted' && bucket !== 'history';
  const isUpdated = canHighlightNew
    && stage === 'confirmed'
    && confirmedAt !== undefined
    && confirmedAt - announcedAt >= HOUR_MS
    && now - confirmedAt <= NEW_ANNOUNCEMENT_MS;
  const isNew = canHighlightNew && !isUpdated && (
    now - latest <= NEW_ANNOUNCEMENT_MS
    || (firstSeenAt !== undefined && now - firstSeenAt <= NEW_SEEN_MS && now - latest <= RECENT_SEEN_CEILING_MS)
  );

  const dateLabel = stage === 'confirmed' && confirmedAt !== undefined
    ? `Confirmed ${formatShortDate(confirmedAt)}`
    : `Announced ${formatShortDate(announcedAt)}`;

  const expectedLabel = stage === 'announced' ? expectedText(group) : undefined;

  let expiryLabel: string | undefined;
  let expiryUrgent = false;
  let expiryUnknown = false;
  if (stage === 'expired') {
    expiryLabel = expiresAt ? `Expired ${DATE_ONLY_PATTERN.test(expiresAt) ? expiresAt : formatShortDate(Date.parse(expiresAt))}` : 'Expired';
  } else if (expiresAt) {
    const countdown = formatExpiryCountdown(expiresAt, now);
    expiryLabel = countdown.label;
    expiryUrgent = countdown.urgent;
  } else if (stage === 'confirmed' && (lead.type === 'banked_reset' || lead.type === 'temporary_increase' || lead.type === 'usage_credit')) {
    expiryUnknown = true;
    expiryLabel = 'Expiration not stated';
  }

  const statusLabel = stage === 'announced'
    ? 'Unconfirmed'
    : stage === 'expired'
      ? 'Expired'
      : stage === 'retracted'
        ? 'Retracted'
        : bucket === 'actionable'
          ? (expiryUrgent ? 'Expiring soon' : 'Active')
          : bucket === 'checkAvailability'
            ? 'Check account'
            : 'Past';

  const tone: BonusFuelTone = stage === 'retracted'
    ? 'retracted'
    : stage === 'expired'
      ? 'expired'
      : stage === 'announced'
        ? 'upcoming'
        : bucket === 'actionable'
          ? (expiryUrgent ? 'urgent' : 'active')
          : bucket === 'checkAvailability'
            ? 'uncertain'
            : 'historical';

  const uncertaintyNote = bucket === 'checkAvailability'
    ? buildUncertaintyNote(group, eligibilityUnknown, expiryUnknown)
    : undefined;

  const meta = [
    providerLabel,
    typeLabel,
    statusLabel,
    eligibilityLabel,
    dateLabel,
    expectedLabel ? `Expected ${expectedLabel}` : '',
    expiryLabel ?? ''
  ].filter(Boolean).join(' · ');

  return {
    slug: lead.slug,
    slugs,
    provider: lead.provider,
    providerLabel,
    title: lead.title,
    typeLabel,
    stage,
    statusLabel,
    tone,
    isNew,
    isUpdated,
    eligibilityLabel,
    eligibilityUnknown,
    dateLabel,
    ...(expiryLabel ? { expiryLabel } : {}),
    ...(expiryUrgent ? { expiryUrgent: true } : {}),
    ...(expiryUnknown ? { expiryUnknown: true } : {}),
    ...(expectedLabel ? { expectedLabel } : {}),
    ...(uncertaintyNote ? { uncertaintyNote } : {}),
    ...(lead.excerpt ? { excerpt: lead.excerpt } : {}),
    ...(Object.prototype.hasOwnProperty.call(USAGE_SETTINGS_URLS, lead.provider) ? { usageProvider: lead.provider } : {}),
    meta,
    dismissed,
    priorBucket: bucket
  };
}

function buildSummary(
  actionable: readonly BonusFuelItem[],
  checkAvailability: readonly BonusFuelItem[],
  upcoming: readonly BonusFuelItem[],
  history: readonly BonusFuelItem[],
  dismissed: readonly BonusFuelItem[]
): BonusFuelSummary {
  const actionableCount = actionable.length;
  const checkAvailabilityCount = checkAvailability.length;
  const upcomingCount = upcoming.length;
  const historyCount = history.length;
  const dismissedCount = dismissed.length;
  const newCount = [...actionable, ...checkAvailability, ...upcoming].filter(item => item.isNew || item.isUpdated).length;
  const newSuffix = newCount > 0 ? ` · ${newCount} new` : '';

  if (actionableCount > 0) {
    const noun = actionableCount === 1 ? 'offer' : 'offers';
    return {
      actionableCount, checkAvailabilityCount, upcomingCount, historyCount, dismissedCount, newCount,
      headline: `${actionableCount} potentially available ${noun} to check${newSuffix}`,
      detail: 'Publicly reported active offers. Check your own provider account to confirm eligibility before relying on one.',
      tone: 'positive'
    };
  }
  if (checkAvailabilityCount > 0) {
    const noun = checkAvailabilityCount === 1 ? 'announcement needs' : 'announcements need';
    return {
      actionableCount, checkAvailabilityCount, upcomingCount, historyCount, dismissedCount, newCount,
      headline: `${checkAvailabilityCount} ${noun} an account check${newSuffix}`,
      detail: 'Eligibility, reset type, or expiration is not fully stated in the public feed — verify directly on your account.',
      tone: 'uncertain'
    };
  }
  if (upcomingCount > 0) {
    const noun = upcomingCount === 1 ? 'announcement' : 'announcements';
    return {
      actionableCount, checkAvailabilityCount, upcomingCount, historyCount, dismissedCount, newCount,
      headline: `No active offers right now · ${upcomingCount} upcoming ${noun}${newSuffix}`,
      detail: 'Upcoming announcements are unconfirmed until providers publish them.',
      tone: 'upcoming'
    };
  }
  return {
    actionableCount, checkAvailabilityCount, upcomingCount, historyCount, dismissedCount, newCount,
    headline: 'No active Bonus Fuel offers right now',
    detail: historyCount > 0 || dismissedCount > 0
      ? 'Past and dismissed announcements stay collapsed below.'
      : 'No current announcements match your monitored providers.',
    tone: 'quiet'
  };
}

function emptySummary(): BonusFuelSummary {
  return {
    actionableCount: 0,
    checkAvailabilityCount: 0,
    upcomingCount: 0,
    historyCount: 0,
    dismissedCount: 0,
    newCount: 0,
    headline: 'No active Bonus Fuel offers right now',
    detail: '',
    tone: 'quiet'
  };
}

/** `snapshot` is omitted while the feature is off, so nothing cached is read or shown. */
export function buildBonusFuelView(config: BonusFuelConfig, snapshot: BonusFuelSnapshot | undefined, now = Date.now()): BonusFuelView {
  const view: BonusFuelView = {
    enabled: config.enabled,
    notifications: config.notifications,
    status: '',
    summary: emptySummary(),
    actionable: [],
    checkAvailability: [],
    upcoming: [],
    history: [],
    dismissed: [],
    offers: [],
    recent: []
  };
  if (!config.enabled || !snapshot) return view;
  view.status = !snapshot.lastSuccessAt
    ? snapshot.failures > 0 ? 'The feed has not been reached yet.' : 'Waiting for the first check.'
    : `Checked ${formatTime(snapshot.lastSuccessAt)}${snapshot.failures > 0 ? '; later checks failed' : ''}.`;

  const records = snapshot.records;
  const groups = groupEvents(snapshot.events, now)
    .filter(group => config.providers.includes(group.lead.provider));

  interface Entry { group: EventGroup; item: BonusFuelItem; latest: number; expiryMs: number; expectedMs: number; }
  const buckets: Record<BonusFuelBucket, Entry[]> = {
    actionable: [],
    checkAvailability: [],
    upcoming: [],
    history: [],
    dismissed: []
  };

  for (const group of groups) {
    const isDismissed = group.members.some(member => ownRecord(records, member.slug)?.dismissed === true);
    const eligibilityUnknown = !eligibilityText(group.lead);
    const classified = classifyGroup(group, eligibilityUnknown, now);
    if (!classified) continue;
    const built = buildItem(group, classified, isDismissed, records, now);
    const entry: Entry = {
      group,
      item: built,
      latest: latestActivity(group),
      expiryMs: group.expiresAt ? expiryDeadline(group.expiresAt) : Number.MAX_SAFE_INTEGER,
      expectedMs: expectedTimestamp(group) ?? Number.MAX_SAFE_INTEGER
    };
    buckets[isDismissed ? 'dismissed' : classified].push(entry);
  }

  buckets.actionable.sort((a, b) => (a.expiryMs - b.expiryMs) || (b.latest - a.latest));
  buckets.checkAvailability.sort((a, b) =>
    (Number(b.item.isNew || b.item.isUpdated) - Number(a.item.isNew || a.item.isUpdated))
    || (a.expiryMs - b.expiryMs)
    || (b.latest - a.latest)
  );
  buckets.upcoming.sort((a, b) => (a.expectedMs - b.expectedMs) || (b.latest - a.latest));
  buckets.history.sort((a, b) => b.latest - a.latest);
  buckets.dismissed.sort((a, b) => b.latest - a.latest);

  view.actionable = buckets.actionable.slice(0, MAX_ITEMS).map(entry => entry.item);
  view.checkAvailability = buckets.checkAvailability.slice(0, MAX_ITEMS).map(entry => entry.item);
  view.upcoming = buckets.upcoming.slice(0, MAX_ITEMS).map(entry => entry.item);
  view.history = buckets.history.slice(0, MAX_ITEMS).map(entry => entry.item);
  view.dismissed = buckets.dismissed.slice(0, MAX_ITEMS).map(entry => entry.item);

  // Backwards-compatible aliases
  view.offers = [...view.actionable, ...view.checkAvailability];
  view.recent = view.history;
  view.summary = buildSummary(view.actionable, view.checkAvailability, view.upcoming, view.history, view.dismissed);

  return view;
}
