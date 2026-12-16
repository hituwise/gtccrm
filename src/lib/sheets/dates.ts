/**
 * Lead-date parsing for sheet rows.
 *
 * A source can carry a `lead_since` day; rows we can positively date
 * *before* that day are skipped so a historical sheet doesn't dump years
 * of old leads into a fresh nurture sequence.
 *
 * Values come straight out of a Google Sheets CSV export, so the format
 * follows the spreadsheet's locale — everything from
 * `2026-12-10 17:14:29` to `12 Feb 2026, Thursday 7:00 pm`. Parsing is
 * deliberately forgiving, and always resolves to the *calendar date as
 * written in the sheet* (never shifted by the timezone in the cell), so
 * a cutoff of `2026-12-01` means "1 December on the form", not 05:30
 * IST that morning.
 */

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

/** `YYYY-MM-DD`, or null when the value has no usable date. */
export type SheetDateKey = string;

function build(year: number, month: number, day: number): SheetDateKey | null {
  if (!Number.isInteger(year) || !Number.isInteger(month)) return null;
  if (!Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (year < 1900 || year > 2200) return null;
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

function monthNumber(name: string): number | null {
  return MONTHS[name.toLowerCase().replace(/\.$/, '')] ?? null;
}

/**
 * Parse a sheet cell into a `YYYY-MM-DD` calendar date.
 *
 * Returns null when the cell is empty or unrecognizable — callers treat
 * those as "cannot prove it is old", i.e. the row is imported.
 */
export function parseSheetDate(
  raw: string | null | undefined
): SheetDateKey | null {
  const value = String(raw ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  if (!value) return null;

  // 2026-12-10 / 2026-12-10 17:14:29 / 2026-12-05T23:21:56.880+05:30
  // The date part is taken literally, which keeps the sheet's own
  // calendar day even when the cell carries an offset.
  let match = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]|$)/);
  if (match) return build(Number(match[1]), Number(match[2]), Number(match[3]));

  // 10/12/2026 or 12/10/2026. Day-first is the default; a component
  // above 12 disambiguates, and month-first is accepted for US sheets.
  match = value.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})(?:\s|$)/);
  if (match) {
    const first = Number(match[1]);
    const second = Number(match[2]);
    const year = Number(match[3]);
    if (first > 12 && second <= 12) return build(year, second, first);
    if (second > 12 && first <= 12) return build(year, first, second);
    return build(year, second, first);
  }

  // 12 Feb 2026, Thursday 7:00 pm  /  14 September 2025 4:00 pm onwards
  // 24 June (Wednesday), 9:00 PM    -> no year, so unusable.
  match = value.match(/^(\d{1,2})[ -]([A-Za-z]{3,9})\.?[ ,-]+(\d{4})?/);
  if (match) {
    const month = monthNumber(match[2]);
    if (month == null) return null;
    const year = match[3] ? Number(match[3]) : NaN;
    if (!Number.isFinite(year)) return null;
    return build(year, month, Number(match[1]));
  }

  // Feb 12, 2026
  match = value.match(/^([A-Za-z]{3,9})\.?[ -](\d{1,2}),?[ -](\d{4})/);
  if (match) {
    const month = monthNumber(match[1]);
    if (month == null) return null;
    return build(Number(match[3]), month, Number(match[2]));
  }

  // Google Sheets serial date (days since 1899-12-30).
  if (/^\d{5}(?:\.\d+)?$/.test(value)) {
    const serial = Number(value);
    if (serial > 20000 && serial < 80000) {
      const ms = Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000;
      return new Date(ms).toISOString().slice(0, 10);
    }
  }

  // Bare epoch milliseconds / seconds (form bridges sometimes send these).
  if (/^\d{10,13}$/.test(value)) {
    const numeric = Number(value);
    const ms = value.length === 10 ? numeric * 1000 : numeric;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  }

  return null;
}

/** True when the row's date is provably before the cutoff. */
export function isBeforeLeadSince(
  raw: string | null | undefined,
  leadSince: string | null | undefined
): boolean {
  if (!leadSince) return false;
  const date = parseSheetDate(raw);
  if (!date) return false; // unusable date: keep the row
  return date < leadSince;
}

/**
 * Validate a cutoff coming from the UI/API. `null` or `''` clears it.
 */
export function normalizeLeadSince(
  value: unknown
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value == null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') {
    return { ok: false, error: 'lead_since must be a date (YYYY-MM-DD).' };
  }
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return { ok: false, error: 'lead_since must be a date (YYYY-MM-DD).' };
  }
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== trimmed
  ) {
    return { ok: false, error: `"${trimmed}" is not a valid date.` };
  }
  return { ok: true, value: trimmed };
}
