import type { SheetColumnKey, SheetColumnMap } from '@/types';

/**
 * Header detection + row mapping for a sheet tab.
 *
 * Mappings are stored as *header names*, not column indexes, so
 * inserting a column in the spreadsheet doesn't silently shift data
 * into the wrong field. Duplicate headers resolve to the first one.
 */

export interface SheetTable {
  headers: string[];
  /** Data rows only (header row removed), padded to `headers.length`. */
  rows: string[][];
  headerRow: number;
}

export interface MappedSheetRow {
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  tagNames: string[];
  /** Raw value of the mapped date column, if any. */
  date?: string;
  /** Unmapped columns: header name → trimmed value. */
  extras: Record<string, string>;
}

const PHONE_ALIASES = new Set([
  'phone',
  'phoneno',
  'phonenumber',
  'phonenumbers',
  'phno',
  'mobile',
  'mobileno',
  'mobilenumber',
  'mob',
  'contact',
  'contactnumber',
  'contactno',
  'telephone',
  'telephoneno',
  'tel',
  'whatsapp',
  'whatsappno',
  'whatsappnumber',
  'whatsappmobile',
  'cell',
  'cellphone',
  'cellno',
]);

const NAME_ALIASES = new Set([
  'name',
  'fullname',
  'contactname',
  'contactperson',
  'firstname',
  'leadname',
  'customername',
  'studentname',
  'parentname',
  'kidname',
  'childname',
]);

const EMAIL_ALIASES = new Set([
  'email',
  'emailid',
  'emailaddress',
  'mail',
  'mailid',
]);

const COMPANY_ALIASES = new Set([
  'company',
  'companyname',
  'organization',
  'organisation',
  'business',
  'businessname',
  'school',
]);

const TAGS_ALIASES = new Set(['tags', 'tag', 'labels', 'label']);

/**
 * Date/timestamp headers. A bare "Date" is deliberately *not* matched:
 * lead sheets often carry a session/appointment date in that column,
 * which is not the day the lead arrived. Timestamps are the safe bet.
 */
const DATE_ALIASES = new Set([
  'timestamp',
  'timesubmitted',
  'submittedat',
  'submitted',
  'submissiondate',
  'createdat',
  'createdtime',
  'createdon',
  'datetime',
  'formsubmitted',
  'entrydate',
  'registrationdate',
]);

export const COLUMN_KEYS: SheetColumnKey[] = [
  'phone',
  'name',
  'email',
  'company',
  'tags',
  'date',
];

/** Lowercase, strip BOM/quotes/punctuation — the comparison key. */
export function normalizeHeader(raw: string): string {
  return (raw ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/["']/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function firstMatch(
  headers: string[],
  aliases: Set<string>
): string | undefined {
  for (const header of headers) {
    if (aliases.has(normalizeHeader(header))) return header;
  }
  return undefined;
}

/** Best-effort auto-mapping from header names. */
export function detectColumnMap(headers: string[]): SheetColumnMap {
  const map: SheetColumnMap = {};
  const phone = firstMatch(headers, PHONE_ALIASES);
  const name = firstMatch(headers, NAME_ALIASES);
  const email = firstMatch(headers, EMAIL_ALIASES);
  const company = firstMatch(headers, COMPANY_ALIASES);
  const tags = firstMatch(headers, TAGS_ALIASES);
  const date = firstMatch(headers, DATE_ALIASES);
  if (phone) map.phone = phone;
  if (name) map.name = name;
  if (email) map.email = email;
  if (company) map.company = company;
  if (tags) map.tags = tags;
  if (date) map.date = date;
  return map;
}

/**
 * Patch shape sent by the mapping UI: a header name maps a column, an
 * explicit `null` clears it ("don't save this column").
 */
export type ColumnMapPatch = Partial<Record<SheetColumnKey, string | null>>;

/**
 * Fold a user patch onto the saved mapping (optionally seeded by header
 * auto-detection for new sources). Null/empty values remove the key so
 * the stored JSONB never carries `null`.
 */
export function mergeColumnMap(
  headers: string[],
  saved: SheetColumnMap | null | undefined,
  patch: ColumnMapPatch | null | undefined,
  options: { autoDetect?: boolean } = {}
): SheetColumnMap {
  const next: SheetColumnMap = options.autoDetect
    ? { ...detectColumnMap(headers), ...(saved ?? {}) }
    : { ...(saved ?? {}) };

  if (!patch) return next;

  for (const key of COLUMN_KEYS) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (value == null || value.trim() === '') delete next[key];
    else next[key] = value;
  }

  return next;
}

/** Human-readable problems with a user-edited mapping. */
export function validateColumnMap(
  headers: string[],
  map: SheetColumnMap
): string[] {
  const issues: string[] = [];
  const present = new Set(headers.map((h) => h.trim()));

  if (!map.phone) {
    issues.push('Choose which column holds the phone number.');
  }

  for (const key of COLUMN_KEYS) {
    const header = map[key];
    if (header && !present.has(header)) {
      issues.push(
        `The column "${header}" (${key}) is not in the sheet header.`
      );
    }
  }

  return issues;
}

/**
 * Cut a raw cell matrix down to headers + data rows. Rows that are
 * entirely blank are dropped; shorter rows are padded so indexes line
 * up with `headers`.
 */
export function sliceTable(rawRows: string[][], headerRow: number): SheetTable {
  const headerIndex = Math.max(0, Math.floor(headerRow) - 1);
  const headerCells = rawRows[headerIndex] ?? [];

  // Drop trailing empty header cells (sheets export blank columns).
  let lastHeader = headerCells.length - 1;
  while (lastHeader >= 0 && !String(headerCells[lastHeader] ?? '').trim()) {
    lastHeader--;
  }
  const headers = headerCells
    .slice(0, lastHeader + 1)
    .map((h) => String(h ?? '').trim());

  if (headers.length === 0) {
    return { headers: [], rows: [], headerRow };
  }

  const rows: string[][] = [];
  for (let i = headerIndex + 1; i < rawRows.length; i++) {
    const raw = rawRows[i] ?? [];
    const cells = headers.map((_, idx) => String(raw[idx] ?? '').trim());
    if (cells.some((c) => c !== '')) rows.push(cells);
  }

  return { headers, rows, headerRow };
}

function splitTags(value: string): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const part of value.split(/[,;|]/)) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

const MAX_EXTRA_VALUE = 2000;

/**
 * Map one data row to contact fields. The phone is returned raw — the
 * caller normalizes it with the source's default country.
 */
export function mapSheetRow(
  cells: string[],
  headers: string[],
  map: SheetColumnMap,
  saveExtraFields: boolean
): MappedSheetRow {
  const index = new Map<string, number>();
  headers.forEach((header, idx) => {
    if (!index.has(header)) index.set(header, idx);
  });

  const read = (header: string | undefined): string => {
    if (!header) return '';
    const idx = index.get(header);
    if (idx == null) return '';
    return (cells[idx] ?? '').trim();
  };

  const mappedHeaders = new Set(
    COLUMN_KEYS.map((k) => map[k]).filter((h): h is string => Boolean(h))
  );

  const extras: Record<string, string> = {};
  if (saveExtraFields) {
    headers.forEach((header, idx) => {
      if (!header || mappedHeaders.has(header)) return;
      const value = (cells[idx] ?? '').trim();
      if (!value) return;
      extras[header] = value.slice(0, MAX_EXTRA_VALUE);
    });
  }

  const name = read(map.name);
  const email = read(map.email);
  const company = read(map.company);
  const date = read(map.date);

  return {
    phone: read(map.phone),
    name: name || undefined,
    email: email || undefined,
    company: company || undefined,
    tagNames: splitTags(read(map.tags)),
    date: date || undefined,
    extras,
  };
}

/**
 * Which name to store on a contact that already exists.
 *
 * The sheet is the source of truth for the leads it imports. A contact
 * that messaged us before its row was synced already has a `name` —
 * Meta's profile label ("Spreading The Light", "monika88678") or, when
 * the profile had no name, the phone number itself. Filling only blanks
 * left those rows showing the WhatsApp label forever, even though the
 * form had the real name.
 *
 * Returns the name to write, or `null` when nothing should change. A
 * blank incoming name never clears a stored one, and a case-only
 * difference is ignored so repeated syncs stay no-ops.
 */
export function resolveContactName(
  current: string | null | undefined,
  incoming: string | null | undefined
): string | null {
  const next = incoming?.trim();
  if (!next) return null;
  const previous = current?.trim();
  if (!previous) return next;
  if (previous.toLowerCase() === next.toLowerCase()) return null;

  // Never downgrade a more complete stored name: "Deepa" must not
  // replace "Deepa Bisht". Word-wise containment is enough — the
  // failure this guards against is a shorter form from the sheet.
  const previousTokens = new Set(
    previous.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  );
  const nextTokens = next.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (nextTokens.length > 0 && nextTokens.every((t) => previousTokens.has(t))) {
    return null;
  }

  return next;
}

