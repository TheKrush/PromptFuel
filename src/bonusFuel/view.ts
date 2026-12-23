/** Presentation of the cached feed for the Bonus Fuel tab. No `vscode` import. */

import { EventGroup, PROVIDER_LABELS, TYPE_LABELS, eligibilityText, expectedText, formatExpiry, formatTime, groupEvents } from './evaluate';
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

export interface BonusFuelItem {
  slug: string;
  title: string;
  meta: string;
  excerpt?: string;
  usageProvider?: string;
}

export interface BonusFuelView {
  enabled: boolean;
  notifications: boolean;
  status: string;
  offers: BonusFuelItem[];
  upcoming: BonusFuelItem[];
  recent: BonusFuelItem[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_DAYS = 30;
const MAX_ITEMS = 25;

const latestActivity = (group: EventGroup): number =>
  Math.max(...group.members.map(member => Math.max(member.announcedAt, member.confirmedAt ?? 0)));

function item(group: EventGroup): BonusFuelItem {
  const { lead, stage, expiresAt } = group;
  const type = lead.typeUnknown ? 'type not established' : TYPE_LABELS[lead.type] ?? 'quota event';
  const eligibility = eligibilityText(lead);
  const expected = stage === 'announced' ? expectedText(group) : undefined;
  return {
    slug: lead.slug,
    title: lead.title,
    meta: [
      PROVIDER_LABELS[lead.provider] ?? lead.provider,
      type,
      stage === 'announced' ? 'announced, unconfirmed' : stage,
      eligibility ? `eligibility: ${eligibility}` : '',
      expected ? `expected ${expected}` : '',
      expiresAt ? `expires ${formatExpiry(expiresAt)}` : lead.type === 'banked_reset' ? 'expiration not stated' : ''
    ].filter(Boolean).join(' · '),
    ...(lead.excerpt ? { excerpt: lead.excerpt } : {}),
    ...(USAGE_SETTINGS_URLS[lead.provider] ? { usageProvider: lead.provider } : {})
  };
}

/** `snapshot` is omitted while the feature is off, so nothing cached is read or shown. */
export function buildBonusFuelView(config: BonusFuelConfig, snapshot: BonusFuelSnapshot | undefined, now = Date.now()): BonusFuelView {
  const view: BonusFuelView = {
    enabled: config.enabled,
    notifications: config.notifications,
    status: '',
    offers: [],
    upcoming: [],
    recent: []
  };
  if (!config.enabled || !snapshot) return view;
  view.status = !snapshot.lastSuccessAt
    ? snapshot.failures > 0 ? 'The feed has not been reached yet.' : 'Waiting for the first check.'
    : `Checked ${formatTime(snapshot.lastSuccessAt)}${snapshot.failures > 0 ? '; later checks failed' : ''}.`;

  const groups = groupEvents(snapshot.events, now)
    .filter(group => config.providers.includes(group.lead.provider))
    .sort((a, b) => latestActivity(b) - latestActivity(a));
  for (const group of groups) {
    const lapsed = group.stage === 'expired' && group.expiresAt ? Date.parse(group.expiresAt) : 0;
    const recent = now - Math.max(latestActivity(group), lapsed) <= HISTORY_DAYS * DAY_MS;
    const open = recent || !!group.expiresAt;
    const expected = group.members.flatMap(member =>
      member.expectedAt !== undefined ? [member.expectedAt + DAY_MS]
        : member.expectedOn !== undefined ? [Date.parse(member.expectedOn) + 1.5 * DAY_MS] : []);
    const upcoming = expected.length > 0 ? expected.some(end => end > now) : open;
    const target = group.stage === 'confirmed' && group.lead.type === 'banked_reset' && open ? view.offers
      : group.stage === 'announced' && upcoming ? view.upcoming
        : recent || (group.stage === 'confirmed' && group.expiresAt) ? view.recent : undefined;
    if (target && target.length < MAX_ITEMS) target.push(item(group));
  }
  return view;
}
