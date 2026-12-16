import { describe, expect, it } from 'vitest';

import {
  detectColumnMap,
  mapSheetRow,
  mergeColumnMap,
  normalizeHeader,
  resolveContactName,
  sliceTable,
  validateColumnMap,
} from './columns';

describe('normalizeHeader', () => {
  it('lowercases and strips punctuation and spaces', () => {
    expect(normalizeHeader('  Phone Number ')).toBe('phonenumber');
    expect(normalizeHeader('\uFEFFE-mail Address')).toBe('emailaddress');
    expect(normalizeHeader('"Company"')).toBe('company');
  });
});

describe('detectColumnMap', () => {
  it('maps common lead-sheet headers', () => {
    expect(
      detectColumnMap([
        'Full Name',
        'WhatsApp Number',
        'Email ID',
        'School',
        'Labels',
      ])
    ).toEqual({
      phone: 'WhatsApp Number',
      name: 'Full Name',
      email: 'Email ID',
      company: 'School',
      tags: 'Labels',
    });
  });

  it('leaves missing roles unmapped', () => {
    expect(detectColumnMap(['Phone', 'Budget'])).toEqual({ phone: 'Phone' });
  });

  it('recognises abbreviated phone headers', () => {
    expect(detectColumnMap(['Name', 'WhatsApp No.', 'Phone No'])).toEqual({
      phone: 'WhatsApp No.',
      name: 'Name',
    });
  });

  it('prefers the first matching header', () => {
    expect(detectColumnMap(['Mobile', 'Phone'])).toEqual({ phone: 'Mobile' });
  });

  it('maps a timestamp header to the lead date', () => {
    expect(detectColumnMap(['Name', 'Mobile', 'Time Stamp'])).toEqual({
      phone: 'Mobile',
      name: 'Name',
      date: 'Time Stamp',
    });
  });

  it('leaves a bare "Date" column alone', () => {
    // Lead sheets often carry a session date here, not the day the lead
    // arrived — mapping it would filter on the wrong column.
    expect(detectColumnMap(['Name', 'Mobile', 'Date'])).toEqual({
      phone: 'Mobile',
      name: 'Name',
    });
  });
});

describe('sliceTable', () => {
  it('uses the configured header row and pads short rows', () => {
    const table = sliceTable(
      [
        ['Lead export'],
        ['Name', 'Phone', 'Email'],
        ['Ada', '911111111111'],
        ['', '', ''],
        ['Bob', '912222222222', 'bob@example.com'],
      ],
      2
    );

    expect(table.headers).toEqual(['Name', 'Phone', 'Email']);
    expect(table.rows).toEqual([
      ['Ada', '911111111111', ''],
      ['Bob', '912222222222', 'bob@example.com'],
    ]);
  });

  it('drops trailing blank header columns', () => {
    const table = sliceTable([['Name', 'Phone', '', '  ']], 1);
    expect(table.headers).toEqual(['Name', 'Phone']);
  });

  it('returns no headers when the header row is missing', () => {
    expect(sliceTable([], 1)).toEqual({ headers: [], rows: [], headerRow: 1 });
  });
});

describe('mapSheetRow', () => {
  const headers = ['Name', 'Phone', 'Email', 'Budget', 'Tags'];
  const map = { phone: 'Phone', name: 'Name', email: 'Email', tags: 'Tags' };

  it('maps contact fields and keeps unmapped columns as extras', () => {
    const row = mapSheetRow(
      ['Ada', '911111111111', 'ada@example.com', '5000', 'vip, webinar'],
      headers,
      map,
      true
    );
    expect(row).toEqual({
      phone: '911111111111',
      name: 'Ada',
      email: 'ada@example.com',
      company: undefined,
      tagNames: ['vip', 'webinar'],
      extras: { Budget: '5000' },
    });
  });

  it('skips extras when disabled', () => {
    const row = mapSheetRow(
      ['Ada', '911111111111', 'ada@example.com', '5000', ''],
      headers,
      map,
      false
    );
    expect(row.extras).toEqual({});
  });

  it('deduplicates tag names case-insensitively', () => {
    const row = mapSheetRow(
      ['Ada', '911111111111', '', '', 'VIP, vip; Webinar'],
      headers,
      map,
      false
    );
    expect(row.tagNames).toEqual(['VIP', 'Webinar']);
  });

  it('reads the first of duplicate headers', () => {
    const row = mapSheetRow(
      ['Ada', '911111111111', 'second'],
      ['Name', 'Phone', 'Name'],
      { phone: 'Phone', name: 'Name' },
      false
    );
    expect(row.name).toBe('Ada');
  });

  it('returns the mapped date and keeps it out of extras', () => {
    const row = mapSheetRow(
      ['Ada', '911111111111', '2026-12-10 17:14:29', '5000'],
      ['Name', 'Phone', 'Time Stamp', 'Budget'],
      { phone: 'Phone', name: 'Name', date: 'Time Stamp' },
      true
    );
    expect(row.date).toBe('2026-12-10 17:14:29');
    expect(row.extras).toEqual({ Budget: '5000' });
  });
});

describe('validateColumnMap', () => {
  it('requires a phone column', () => {
    expect(validateColumnMap(['Name'], { name: 'Name' })).toEqual([
      'Choose which column holds the phone number.',
    ]);
  });

  it('flags headers that are no longer in the sheet', () => {
    const issues = validateColumnMap(['Phone'], {
      phone: 'Phone',
      name: 'Gone',
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('Gone');
  });

  it('accepts a complete mapping', () => {
    expect(
      validateColumnMap(['Phone', 'Name'], { phone: 'Phone', name: 'Name' })
    ).toEqual([]);
  });
});

describe('mergeColumnMap', () => {
  it('seeds a new source from header detection', () => {
    expect(
      mergeColumnMap(['Phone', 'Name'], null, null, { autoDetect: true })
    ).toEqual({ phone: 'Phone', name: 'Name' });
  });

  it('applies patches over the saved mapping', () => {
    expect(
      mergeColumnMap(
        ['Phone', 'Name'],
        { phone: 'Phone' },
        { name: 'Name' },
        { autoDetect: true }
      )
    ).toEqual({ phone: 'Phone', name: 'Name' });
    // Auto-detection only fills headers that exist; the patch wins.
    expect(
      mergeColumnMap(
        ['Phone', 'Name', 'Email'],
        { phone: 'Phone' },
        { name: 'Name' },
        { autoDetect: true }
      )
    ).toEqual({ phone: 'Phone', name: 'Name', email: 'Email' });
  });

  it('removes explicitly cleared columns', () => {
    expect(
      mergeColumnMap(
        ['Phone', 'Name'],
        { phone: 'Phone', name: 'Name' },
        { name: null }
      )
    ).toEqual({ phone: 'Phone' });
  });

  it('does not detect new columns on a non-create merge', () => {
    expect(mergeColumnMap(['Phone', 'Name'], { phone: 'Phone' }, null)).toEqual(
      { phone: 'Phone' }
    );
  });
});

describe('resolveContactName', () => {
  it('fills a blank name', () => {
    expect(resolveContactName(null, 'Priya Sharma')).toBe('Priya Sharma');
    expect(resolveContactName('   ', 'Priya Sharma')).toBe('Priya Sharma');
  });

  it('replaces the WhatsApp profile label with the sheet name', () => {
    expect(resolveContactName('Spreading The Light', 'Sayeed Anwar')).toBe(
      'Sayeed Anwar'
    );
    expect(resolveContactName('monika88678', 'Monika kataria')).toBe(
      'Monika kataria'
    );
  });

  it('leaves an unchanged name alone, ignoring case and padding', () => {
    expect(resolveContactName('Praveena Singh', 'Praveena Singh')).toBeNull();
    expect(resolveContactName(' praveena singh ', 'Praveena Singh')).toBeNull();
  });

  it('never downgrades a more complete stored name', () => {
    expect(resolveContactName('Deepa Bisht', 'Deepa')).toBeNull();
    expect(resolveContactName('Manjari Kulkarni', 'Manjari')).toBeNull();
    expect(resolveContactName('Rakesh Kumar Nanda', 'Rakesh')).toBeNull();
  });

  it('still replaces a label that merely contains the words', () => {
    expect(resolveContactName('Epoxy_elegance_byfareha', 'Fareha')).toBe(
      'Fareha'
    );
    expect(resolveContactName('monika88678', 'Monika kataria')).toBe(
      'Monika kataria'
    );
    expect(resolveContactName('Spreading The Light', 'Sayeed Anwar')).toBe(
      'Sayeed Anwar'
    );
  });

  it('never clears a stored name with a blank cell', () => {
    expect(resolveContactName('Priya Sharma', '')).toBeNull();
    expect(resolveContactName('Priya Sharma', undefined)).toBeNull();
  });
});
