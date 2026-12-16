import { describe, expect, it } from 'vitest';

import { buildCsvExportUrl, parseSheetRef } from './url';

describe('parseSheetRef', () => {
  it('reads the tab id from a hash fragment', () => {
    expect(
      parseSheetRef(
        'https://docs.google.com/spreadsheets/d/abc123/edit#gid=456'
      )
    ).toEqual({ spreadsheetId: 'abc123', gid: '456' });
  });

  it('reads the tab id from the query string', () => {
    expect(
      parseSheetRef(
        'https://docs.google.com/spreadsheets/d/abc123/edit?gid=789#gid=789'
      )
    ).toEqual({ spreadsheetId: 'abc123', gid: '789' });
  });

  it('accepts sheets.google.com and export URLs', () => {
    expect(
      parseSheetRef('https://sheets.google.com/spreadsheets/d/abc123/edit')
    ).toEqual({ spreadsheetId: 'abc123', gid: '0' });
    expect(
      parseSheetRef(
        'https://docs.google.com/spreadsheets/d/abc123/export?format=csv&gid=12'
      )
    ).toEqual({ spreadsheetId: 'abc123', gid: '12' });
  });

  it('accepts a bare spreadsheet id', () => {
    expect(parseSheetRef('1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789')).toEqual({
      spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      gid: '0',
    });
  });

  it('defaults a non-numeric gid to the first tab', () => {
    expect(
      parseSheetRef(
        'https://docs.google.com/spreadsheets/d/abc123/edit#gid=xyz'
      )
    ).toEqual({ spreadsheetId: 'abc123', gid: '0' });
  });

  it('rejects published-to-web links', () => {
    expect(
      parseSheetRef(
        'https://docs.google.com/spreadsheets/d/e/2PACX-1v/pub/pubhtml'
      )
    ).toBeNull();
  });

  it('rejects non-Google hosts, empty input and junk', () => {
    expect(
      parseSheetRef('https://example.com/spreadsheets/d/abc123/edit')
    ).toBeNull();
    expect(parseSheetRef('')).toBeNull();
    expect(parseSheetRef('   ')).toBeNull();
    expect(parseSheetRef('not a url')).toBeNull();
  });
});

describe('buildCsvExportUrl', () => {
  it('builds the per-tab CSV export URL', () => {
    expect(buildCsvExportUrl({ spreadsheetId: 'abc123', gid: '42' })).toBe(
      'https://docs.google.com/spreadsheets/d/abc123/export?format=csv&gid=42'
    );
  });
});
