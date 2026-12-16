/**
 * Date-range filters shared by the Contacts list and the broadcast
 * audience step.
 *
 * Two dates can be filtered on:
 *
 *  - **Lead added** — `contacts.created_at`, i.e. when the contact
 *    entered the CRM (for sheet leads, the sync that imported them).
 *  - **Tag added** — `contact_tags.created_at` for one of the selected
 *    tags, i.e. when the lead entered that segment/nurture.
 *
 * Ranges are whole days in the viewer's timezone: "after 1 Dec" means
 * from 1 Dec 00:00 local, not UTC. Getting this wrong shifts a lead
 * into the previous/next day for anyone east or west of UTC, so all
 * boundary maths goes through {@link zonedDayStartUtc}.
 */

export type ContactDateField = 'lead_added' | 'tag_added';

export type DateCondition = 'before' | 'after' | 'between';

export interface ContactDateFilter {
  field: ContactDateField;
  condition: DateCondition;
  /** `YYYY-MM-DD` — the date for before/after, the start for between. */
  from: string;
  /** `YYYY-MM-DD` — only used by `between`. */
  to?: string;
}

/** ISO instants, inclusive on both ends. */
export interface DateBounds {
  gte?: string;
  lte?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Fallback zone for accounts without an explicit setting (India-first). */
export const DEFAULT_TIME_ZONE = 'Asia/Kolkata';

/** True for a real `YYYY-MM-DD` day (rejects 2026-02-30). */
export function isValidDay(value: string | null | undefined): boolean {
  const match = ISO_DAY.exec((value ?? '').trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** `YYYY-MM-DD` shifted by `days` (month/year rollover included). */
export function addDays(day: string, days: number): string {
  const base = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(base)) return day;
  return new Date(base + days * DAY_MS).toISOString().slice(0, 10);
}

/** The calendar day containing `instant`, as seen in `timeZone`. */
export function dayInTimeZone(
  instant: Date,
  timeZone = DEFAULT_TIME_ZONE
): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * Offset of `timeZone` at `instant`, in milliseconds east of UTC.
 * Positive for Asia/Kolkata (+05:30), negative for the Americas.
 */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  // `hour` is 24 at midnight in some engines; normalise it to 0.
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
    get('second')
  );
  return asUtc - instant;
}

/** First instant (UTC) of `day` in `timeZone`, or null for a bad day. */
export function zonedDayStartUtc(
  day: string,
  timeZone = DEFAULT_TIME_ZONE
): Date | null {
  if (!isValidDay(day)) return null;
  const base = Date.parse(`${day.trim()}T00:00:00Z`);
  // Two passes: the first estimate can land on the other side of a DST
  // change, where the offset differs by an hour.
  let offset = zoneOffsetMs(base, timeZone);
  offset = zoneOffsetMs(base - offset, timeZone);
  return new Date(base - offset);
}

/** Last instant (UTC) of `day` in `timeZone`, or null for a bad day. */
export function zonedDayEndUtc(
  day: string,
  timeZone = DEFAULT_TIME_ZONE
): Date | null {
  const start = zonedDayStartUtc(day, timeZone);
  if (!start) return null;
  const nextStart =
    zonedDayStartUtc(addDays(day, 1), timeZone) ??
    new Date(start.getTime() + DAY_MS);
  return new Date(nextStart.getTime() - 1);
}

/** A filter the user has finished configuring. */
export function isCompleteDateFilter(
  filter: ContactDateFilter | null | undefined
): filter is ContactDateFilter {
  if (!filter) return false;
  if (!isValidDay(filter.from)) return false;
  if (filter.condition === 'between') return isValidDay(filter.to);
  return true;
}

/**
 * Translate a filter into inclusive ISO bounds for a query, or null
 * when the filter is incomplete (i.e. no filter should be applied).
 *
 * `before` includes the whole chosen day, `after` starts at its 00:00,
 * and `between` tolerates reversed dates by swapping them.
 */
export function resolveDateBounds(
  filter: ContactDateFilter | null | undefined,
  timeZone = DEFAULT_TIME_ZONE
): DateBounds | null {
  if (!isCompleteDateFilter(filter)) return null;

  if (filter.condition === 'after') {
    const start = zonedDayStartUtc(filter.from, timeZone);
    return start ? { gte: start.toISOString() } : null;
  }

  if (filter.condition === 'before') {
    const end = zonedDayEndUtc(filter.from, timeZone);
    return end ? { lte: end.toISOString() } : null;
  }

  const first = filter.from;
  const second = filter.to ?? filter.from;
  const [startDay, endDay] = first <= second ? [first, second] : [second, first];
  const start = zonedDayStartUtc(startDay, timeZone);
  const end = zonedDayEndUtc(endDay, timeZone);
  if (!start || !end) return null;
  return { gte: start.toISOString(), lte: end.toISOString() };
}

/**
 * Quick picks used by both filter UIs. Returns a ready-made filter (or
 * null when the audience has no date field to apply it to).
 *
 *  - `today` / `last7` / `last30` are "on or after the day N-1".
 *  - `older30` is "before the day 30 days ago", i.e. 31+ days old.
 */
export type DatePreset = 'today' | 'last7' | 'last30' | 'older30';

export const DATE_PRESETS: DatePreset[] = [
  'today',
  'last7',
  'last30',
  'older30',
];

export function presetFilter(
  preset: DatePreset,
  field: ContactDateField,
  timeZone = DEFAULT_TIME_ZONE,
  now = new Date()
): ContactDateFilter {
  const today = dayInTimeZone(now, timeZone);
  if (preset === 'today') return { field, condition: 'after', from: today };
  if (preset === 'last7')
    return { field, condition: 'after', from: addDays(today, -6) };
  if (preset === 'last30')
    return { field, condition: 'after', from: addDays(today, -29) };
  return { field, condition: 'before', from: addDays(today, -30) };
}

/** The viewer's zone, falling back to the account default. */
export function resolveBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TIME_ZONE;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}
