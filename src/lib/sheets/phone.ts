import {
  getCountryCallingCode,
  parsePhoneNumberFromString,
} from 'libphonenumber-js/min';
import type { CountryCode } from 'libphonenumber-js';

/**
 * Turn a spreadsheet phone cell into the digits-only E.164 form the
 * rest of the app stores (`contacts.phone`), or explain why it can't.
 *
 * Spreadsheets are the wild west: numbers arrive as `98765 43210`,
 * `+91 98765 43210`, `0091...`, with an Excel text apostrophe, or as
 * `9.87654E+09` when someone left the column as "General". Everything
 * except the scientific-notation case can be recovered when the sheet
 * source has a default country.
 */

export interface NormalizedPhone {
  /** Digits only, e.g. `919876543210`; null when unusable. */
  phone: string | null;
  /** Human-readable reason when `phone` is null. */
  reason?: string;
}

const SCIENTIFIC = /^\d+(?:\.\d+)?e[+-]?\d+$/i;

function asCountryCode(value: string | undefined): CountryCode | undefined {
  const cc = value?.trim().toUpperCase();
  return cc && /^[A-Z]{2}$/.test(cc) ? (cc as CountryCode) : undefined;
}

export function normalizeSheetPhone(
  raw: string | null | undefined,
  defaultCountry: string
): NormalizedPhone {
  let value = (raw ?? '').trim();

  // Excel prefixes text cells with an apostrophe; Sheets' CSV export
  // usually leaves it in place when the cell was entered as text.
  if (value.startsWith("'")) value = value.slice(1).trim();

  if (!value) return { phone: null, reason: 'empty phone' };

  if (SCIENTIFIC.test(value)) {
    return {
      phone: null,
      reason:
        'number was stored in scientific notation (format the column as text)',
    };
  }

  // 00-prefixed international dialling.
  if (/^00\d[\d\s().-]*$/.test(value)) {
    value = `+${value.slice(2)}`;
  }

  const country = asCountryCode(defaultCountry);

  // Many lead sheets write the country code without a plus
  // (`91 98765 43210`). libphonenumber would read that as a national
  // number and reject it, so promote a digit-only value that starts
  // with the default country's calling code to international form.
  if (country && !value.startsWith('+')) {
    const digitsOnly = value.replace(/\D/g, '');
    if (/^\d+$/.test(digitsOnly)) {
      try {
        const callingCode = getCountryCallingCode(country);
        if (
          digitsOnly.startsWith(callingCode) &&
          digitsOnly.length > callingCode.length + 6
        ) {
          value = `+${digitsOnly}`;
        }
      } catch {
        // Unknown country — leave the value for national parsing.
      }
    }
  }

  const parsed = parsePhoneNumberFromString(value, country);
  if (!parsed || !parsed.isValid()) {
    return {
      phone: null,
      reason: country
        ? `not a valid ${country} or international number`
        : 'not a valid international number (add a + country code)',
    };
  }

  const digits = parsed.number.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) {
    return { phone: null, reason: 'number length is outside E.164 bounds' };
  }

  return { phone: digits };
}
