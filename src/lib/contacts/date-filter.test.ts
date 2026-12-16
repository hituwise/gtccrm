import { describe, expect, it } from 'vitest';

import {
  addDays,
  dayInTimeZone,
  isValidDay,
  presetFilter,
  resolveDateBounds,
  zonedDayEndUtc,
  zonedDayStartUtc,
} from './date-filter';

describe('isValidDay', () => {
  it('accepts real calendar days only', () => {
    expect(isValidDay('2026-12-01')).toBe(true);
    expect(isValidDay('2026-02-30')).toBe(false);
    expect(isValidDay('01-12-2026')).toBe(false);
    expect(isValidDay('')).toBe(false);
  });
});

describe('addDays', () => {
  it('rolls over months and years', () => {
    expect(addDays('2026-12-01', 31)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
  });
});

describe('zoned day bounds', () => {
  it('uses IST midnight, not UTC', () => {
    // 2026-12-01 00:00 IST == 2026-11-30 18:30 UTC.
    expect(zonedDayStartUtc('2026-12-01', 'Asia/Kolkata')?.toISOString()).toBe(
      '2026-11-30T18:30:00.000Z'
    );
    expect(zonedDayEndUtc('2026-12-01', 'Asia/Kolkata')?.toISOString()).toBe(
      '2026-12-01T18:29:59.999Z'
    );
  });

  it('follows daylight saving in zones that have it', () => {
    // US DST starts 2026-03-08 and ends 2026-11-01.
    expect(
      zonedDayStartUtc('2026-03-08', 'America/New_York')?.toISOString()
    ).toBe('2026-03-08T05:00:00.000Z');
    expect(
      zonedDayStartUtc('2026-11-01', 'America/New_York')?.toISOString()
    ).toBe('2026-11-01T04:00:00.000Z');
  });
});

describe('resolveDateBounds', () => {
  it('returns null until the filter is complete', () => {
    expect(resolveDateBounds(null)).toBeNull();
    expect(
      resolveDateBounds({ field: 'lead_added', condition: 'after', from: '' })
    ).toBeNull();
    expect(
      resolveDateBounds({
        field: 'lead_added',
        condition: 'between',
        from: '2026-12-01',
      })
    ).toBeNull();
  });

  it('covers the whole selected day for before/after', () => {
    expect(
      resolveDateBounds(
        { field: 'lead_added', condition: 'after', from: '2026-12-01' },
        'Asia/Kolkata'
      )
    ).toEqual({ gte: '2026-11-30T18:30:00.000Z' });

    expect(
      resolveDateBounds(
        { field: 'lead_added', condition: 'before', from: '2026-12-01' },
        'Asia/Kolkata'
      )
    ).toEqual({ lte: '2026-12-01T18:29:59.999Z' });
  });

  it('swaps a reversed between range instead of returning nothing', () => {
    expect(
      resolveDateBounds(
        {
          field: 'tag_added',
          condition: 'between',
          from: '2026-12-10',
          to: '2026-12-01',
        },
        'Asia/Kolkata'
      )
    ).toEqual({
      gte: '2026-11-30T18:30:00.000Z',
      lte: '2026-12-10T18:29:59.999Z',
    });
  });
});

describe('dayInTimeZone', () => {
  it('reports the local day of an instant', () => {
    // 2026-11-30 19:00 UTC is already 1 Dec in India.
    expect(
      dayInTimeZone(new Date('2026-11-30T19:00:00Z'), 'Asia/Kolkata')
    ).toBe('2026-12-01');
  });
});

describe('presetFilter', () => {
  const now = new Date('2026-12-13T04:00:00Z');

  it('builds rolling windows from today', () => {
    expect(presetFilter('today', 'lead_added', 'Asia/Kolkata', now)).toEqual({
      field: 'lead_added',
      condition: 'after',
      from: '2026-12-13',
    });
    expect(presetFilter('last7', 'lead_added', 'Asia/Kolkata', now)).toEqual({
      field: 'lead_added',
      condition: 'after',
      from: '2026-12-07',
    });
    expect(presetFilter('last30', 'tag_added', 'Asia/Kolkata', now)).toEqual({
      field: 'tag_added',
      condition: 'after',
      from: '2026-11-14',
    });
  });

  it('treats older-than-30 as a before-date', () => {
    expect(presetFilter('older30', 'lead_added', 'Asia/Kolkata', now)).toEqual({
      field: 'lead_added',
      condition: 'before',
      from: '2026-11-13',
    });
  });
});
