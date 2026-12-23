/** Fetching and validation of the public QuotaResets feed. Everything in it is untrusted data. */

export const FEED_URL = 'https://quotaresets.com/api/v1/events.json';

const FETCH_TIMEOUT_MS = 15 * 1000;
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
export const MAX_FEED_EVENTS = 1000;

export type FeedState = 'likely' | 'confirmed' | 'expired' | 'retracted';
const FEED_STATES: readonly string[] = ['likely', 'confirmed', 'expired', 'retracted'];

export interface FeedEvent {
  slug: string;
  /** Shared by the announcement and confirmation records of one real-world event. */
  groupId: string;
  provider: string;
  type: string;
  /** The feed does not know whether the reset is automatic or banked. */
  typeUnknown?: boolean;
  state: FeedState;
  title: string;
  cohort: string;
  plans: string[];
  excerpt?: string;
  announcedAt: number;
  confirmedAt?: number;
  expectedAt?: number;
  expectedOn?: string;
  timeZone?: string;
  /** ISO timestamp, or a bare YYYY-MM-DD when the source named no time. */
  expiresAt?: string;
}

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,199}$/;
export const TOKEN_PATTERN = /^[a-z0-9_-]{1,40}$/;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VALIDATOR_PATTERN = /^[\x20-\x7e]{1,200}$/;

/**
 * Strips control characters and the characters VS Code uses to build links inside notification
 * messages (`[label](command:...)`), then collapses whitespace and truncates.
 */
export function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function parseEvent(raw: unknown): FeedEvent | undefined {
  const r = object(raw);
  if (!r) return undefined;
  const { slug, provider, type, state } = r;
  if (typeof slug !== 'string' || !ID_PATTERN.test(slug)) return undefined;
  if (typeof provider !== 'string' || !TOKEN_PATTERN.test(provider)) return undefined;
  if (typeof type !== 'string' || !TOKEN_PATTERN.test(type)) return undefined;
  if (typeof state !== 'string' || !FEED_STATES.includes(state)) return undefined;
  const announcedAt = timestamp(r.announcedAt);
  if (announcedAt === undefined) return undefined;

  const expiresAt = typeof r.expiresAt === 'string' && timestamp(r.expiresAt) !== undefined ? cleanText(r.expiresAt, 40) : undefined;
  const expectedOn = typeof r.expectedOn === 'string' && DATE_ONLY_PATTERN.test(r.expectedOn) ? r.expectedOn : undefined;

  return {
    slug,
    groupId: typeof r.resetId === 'string' && ID_PATTERN.test(r.resetId) ? r.resetId : slug,
    provider,
    type,
    ...(r.typeUnknown === true ? { typeUnknown: true } : {}),
    state: state as FeedState,
    title: cleanText(r.title, 120) || 'Untitled event',
    cohort: cleanText(r.cohort, 120),
    plans: Array.isArray(r.plans) ? r.plans.slice(0, 8).map(plan => cleanText(plan, 30)).filter(Boolean) : [],
    excerpt: cleanText(object(r.source)?.excerpt, 280) || undefined,
    announcedAt,
    confirmedAt: timestamp(r.confirmedAt),
    expectedAt: timestamp(r.expectedAt),
    expectedOn,
    timeZone: cleanText(object(r.timingSource)?.timeZone, 40) || undefined,
    expiresAt
  };
}

/** Skips individual bad records; throws when the document as a whole is not the expected feed. */
export function parseFeed(text: string): FeedEvent[] {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error('feed is not valid JSON');
  }
  const data = (document as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error('feed has no data array');
  const events = data.map(parseEvent).filter((event): event is FeedEvent => event !== undefined);
  if (events.length === 0) throw new Error('feed contains no recognizable events');
  // The newest announcements are the ones kept.
  return events.length > MAX_FEED_EVENTS
    ? [...events].sort((a, b) => b.announcedAt - a.announcedAt).slice(0, MAX_FEED_EVENTS)
    : events;
}

export interface FeedValidators {
  etag?: string;
  lastModified?: string;
}

export interface FeedResponse extends FeedValidators {
  /** Absent when the server answered 304 Not Modified. */
  events?: FeedEvent[];
}

export class FeedHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterMs: number | undefined) {
    super(`feed request failed with HTTP ${status}`);
  }
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

export async function fetchFeed(
  signal: AbortSignal,
  validators: FeedValidators = {},
  fetchImpl: typeof fetch = fetch
): Promise<FeedResponse> {
  const timeout = new AbortController();
  const abort = (): void => timeout.abort();
  const timer = setTimeout(abort, FETCH_TIMEOUT_MS);
  signal.addEventListener('abort', abort);
  try {
    if (signal.aborted) abort();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (validators.etag && VALIDATOR_PATTERN.test(validators.etag)) headers['if-none-match'] = validators.etag;
    if (validators.lastModified && VALIDATOR_PATTERN.test(validators.lastModified)) headers['if-modified-since'] = validators.lastModified;
    const response = await fetchImpl(FEED_URL, { signal: timeout.signal, redirect: 'error', headers });
    if (response.status === 304) return { ...validators };
    if (!response.ok) throw new FeedHttpError(response.status, parseRetryAfter(response.headers.get('retry-after')));
    if (!response.body) throw new Error('feed response was empty');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_FEED_BYTES) throw new Error('feed response is too large');
      chunks.push(chunk);
    }
    return {
      events: parseFeed(Buffer.concat(chunks).toString('utf8')),
      etag: response.headers.get('etag') ?? undefined,
      lastModified: response.headers.get('last-modified') ?? undefined
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
