import { describe, expect, it } from 'vitest';

import { normalizeSheetPhone } from './phone';

describe('normalizeSheetPhone', () => {
  it('keeps a valid E.164 number as digits', () => {
    expect(normalizeSheetPhone('+91 98765 43210', 'IN')).toEqual({
      phone: '919876543210',
    });
  });

  it('completes a national number with the default country', () => {
    expect(normalizeSheetPhone('9876543210', 'IN')).toEqual({
      phone: '919876543210',
    });
    expect(normalizeSheetPhone('(415) 555-2671', 'US')).toEqual({
      phone: '14155552671',
    });
  });

  it('rewrites the 00 international prefix', () => {
    expect(normalizeSheetPhone('0044 20 7946 0958', 'GB')).toEqual({
      phone: '442079460958',
    });
  });

  it('promotes a country code written without a plus', () => {
    expect(normalizeSheetPhone('91 98765 43210', 'IN')).toEqual({
      phone: '919876543210',
    });
    expect(normalizeSheetPhone('919876543210', 'IN')).toEqual({
      phone: '919876543210',
    });
  });

  it('drops the leading apostrophe Excel leaves on text cells', () => {
    expect(normalizeSheetPhone("'919876543210", 'IN')).toEqual({
      phone: '919876543210',
    });
  });

  it('rejects numbers stored in scientific notation', () => {
    const result = normalizeSheetPhone('9.87654E+09', 'IN');
    expect(result.phone).toBeNull();
    expect(result.reason).toMatch(/scientific/i);
  });

  it('rejects empty cells', () => {
    const result = normalizeSheetPhone('   ', 'IN');
    expect(result.phone).toBeNull();
    expect(result.reason).toMatch(/empty/i);
  });

  it('rejects numbers that are invalid for the country', () => {
    expect(normalizeSheetPhone('12345', 'IN').phone).toBeNull();
  });

  it('falls back to international parsing when the country is unknown', () => {
    expect(normalizeSheetPhone('+14155552671', 'ZZ')).toEqual({
      phone: '14155552671',
    });
    expect(normalizeSheetPhone('5552671', 'ZZ').phone).toBeNull();
  });
});
