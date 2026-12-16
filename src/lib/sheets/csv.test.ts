import { describe, expect, it } from 'vitest';

import { parseCsv } from './csv';

describe('parseCsv', () => {
  it('splits plain comma-separated rows', () => {
    expect(parseCsv('name,phone\nAda,+911111111111')).toEqual([
      ['name', 'phone'],
      ['Ada', '+911111111111'],
    ]);
  });

  it('handles CRLF line endings', () => {
    expect(parseCsv('a,b\r\nc,d\r\n')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('keeps quoted commas inside one cell', () => {
    expect(parseCsv('name,company\n"Ada, Inc.",Acme')).toEqual([
      ['name', 'company'],
      ['Ada, Inc.', 'Acme'],
    ]);
  });

  it('keeps quoted newlines inside one cell', () => {
    expect(parseCsv('name,note\nAda,"line one\nline two"')).toEqual([
      ['name', 'note'],
      ['Ada', 'line one\nline two'],
    ]);
  });

  it('unescapes doubled quotes', () => {
    expect(parseCsv('quote\n"she said ""hi"""')).toEqual([
      ['quote'],
      ['she said "hi"'],
    ]);
  });

  it('strips a UTF-8 BOM from the first header', () => {
    expect(parseCsv('\uFEFFname,phone\nAda,1')).toEqual([
      ['name', 'phone'],
      ['Ada', '1'],
    ]);
  });

  it('does not emit a trailing empty row', () => {
    expect(parseCsv('a\nb\n')).toEqual([['a'], ['b']]);
  });

  it('returns an empty matrix for empty input', () => {
    expect(parseCsv('')).toEqual([]);
  });

  it('keeps empty trailing cells on a row', () => {
    expect(parseCsv('a,b,c\n1,,')).toEqual([
      ['a', 'b', 'c'],
      ['1', '', ''],
    ]);
  });
});
