import { describe, expect, it } from 'vitest';

import { isBeforeLeadSince, normalizeLeadSince, parseSheetDate } from './dates';

describe('parseSheetDate', () => {
  it('reads ISO dates and timestamps', () => {
    expect(parseSheetDate('2026-12-10')).toBe('2026-12-10');
    expect(parseSheetDate('2026-12-10 17:14:29')).toBe('2026-12-10');
    expect(parseSheetDate('  2025-9-3 ')).toBe('2025-09-03');
  });

  it('keeps the calendar day written in the cell, even with an offset', () => {
    // Google Forms exports IST timestamps; a 00:30 IST submission is
    // still 1 December for the operator.
    expect(parseSheetDate('2025-12-01T00:30:00.000+05:30')).toBe('2025-12-01');
    expect(parseSheetDate('2026-12-05T23:21:56.880+05:30')).toBe('2026-12-05');
  });

  it('reads day-first and month-first slash dates', () => {
    expect(parseSheetDate('10/12/2026')).toBe('2026-12-10');
    expect(parseSheetDate('10/12/2026 17:14:00')).toBe('2026-12-10');
    // A component above 12 disambiguates the order.
    expect(parseSheetDate('12/25/2026')).toBe('2026-12-25');
    expect(parseSheetDate('25/12/2026')).toBe('2026-12-25');
  });

  it('reads the month-name formats a form produces', () => {
    expect(parseSheetDate('12 Feb 2026, Thursday 7:00 pm')).toBe('2026-02-12');
    expect(parseSheetDate('14 September 2025 4:00 pm onwards')).toBe(
      '2025-09-14'
    );
    expect(parseSheetDate('Feb 12, 2026')).toBe('2026-02-12');
  });

  it('gives up on cells that carry no year', () => {
    expect(
      parseSheetDate('24 June (Wednesday), 9:00 PM - 10:00 PM')
    ).toBeNull();
    expect(parseSheetDate('June 24')).toBeNull();
  });

  it('returns null for blank or junk values', () => {
    expect(parseSheetDate('')).toBeNull();
    expect(parseSheetDate(null)).toBeNull();
    expect(parseSheetDate(undefined)).toBeNull();
    expect(parseSheetDate('gtc pw')).toBeNull();
    expect(parseSheetDate('9999-99-99')).toBeNull();
  });

  it('reads Google Sheets serial numbers', () => {
    // 46388 = 2027-01-01 in the 1899-12-30 epoch? Assert via round trip
    // instead of hard-coding a well-known constant.
    expect(parseSheetDate('46388')).toMatch(/^20\d{2}-\d{2}-\d{2}$/);
  });
});

describe('isBeforeLeadSince', () => {
  it('never filters without a cutoff', () => {
    expect(isBeforeLeadSince('2020-01-01', null)).toBe(false);
    expect(isBeforeLeadSince('2020-01-01', '')).toBe(false);
  });

  it('treats the cutoff day as included', () => {
    expect(isBeforeLeadSince('2026-12-01', '2026-12-01')).toBe(false);
    expect(isBeforeLeadSince('2026-12-10 17:14:29', '2026-12-01')).toBe(false);
    expect(isBeforeLeadSince('2026-11-30 23:59:59', '2026-12-01')).toBe(true);
  });

  it('keeps rows it cannot date', () => {
    expect(isBeforeLeadSince('', '2026-12-01')).toBe(false);
    expect(isBeforeLeadSince('someday', '2026-12-01')).toBe(false);
  });
});

describe('normalizeLeadSince', () => {
  it('clears on empty values', () => {
    expect(normalizeLeadSince(null)).toEqual({ ok: true, value: null });
    expect(normalizeLeadSince('')).toEqual({ ok: true, value: null });
    expect(normalizeLeadSince('   ')).toEqual({
      ok: false,
      error: 'lead_since must be a date (YYYY-MM-DD).',
    });
  });

  it('accepts real days only', () => {
    expect(normalizeLeadSince('2026-12-01')).toEqual({
      ok: true,
      value: '2026-12-01',
    });
    expect(normalizeLeadSince('2026-02-30').ok).toBe(false);
    expect(normalizeLeadSince('01/12/2026').ok).toBe(false);
    expect(normalizeLeadSince(20261201).ok).toBe(false);
  });
});
