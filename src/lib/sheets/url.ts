/**
 * Google Sheets URL helpers.
 *
 * Users paste the URL straight from the browser's address bar, so this
 * accepts the shapes Google actually produces:
 *
 *   https://docs.google.com/spreadsheets/d/<id>/edit#gid=123
 *   https://docs.google.com/spreadsheets/d/<id>/edit?gid=123#gid=123
 *   https://docs.google.com/spreadsheets/d/<id>/export?format=csv&gid=123
 *   https://sheets.google.com/spreadsheets/d/<id>/edit
 *   <raw-id>
 *
 * "Published to web" links (`/spreadsheets/d/e/<pub-id>/...`) are a
 * different id namespace and cannot be read as CSV per tab, so they are
 * rejected with a clear error instead of failing later mid-sync.
 */

export interface ParsedSheetRef {
  spreadsheetId: string;
  /** Tab id as a string; `'0'` (first tab) when the URL has none. */
  gid: string;
}

const RAW_ID = /^[A-Za-z0-9_-]{20,}$/;

function normalizeGid(value: string | null | undefined): string {
  if (!value) return '0';
  const digits = value.trim();
  return /^\d+$/.test(digits) ? digits : '0';
}

/**
 * Parse a pasted sheet URL (or bare spreadsheet id). Returns null when
 * the input is not something we can read.
 */
export function parseSheetRef(raw: string): ParsedSheetRef | null {
  const input = raw?.trim();
  if (!input) return null;

  // A bare spreadsheet id — handy for API callers.
  if (RAW_ID.test(input) && !input.includes('/') && !input.includes('.')) {
    return { spreadsheetId: input, gid: '0' };
  }

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (host !== 'docs.google.com' && host !== 'sheets.google.com') {
    return null;
  }

  const match = url.pathname.match(/\/spreadsheets\/d\/([^/]+)/);
  if (!match) return null;

  const id = match[1];
  // `/d/e/<published-id>` — different id namespace, not readable via
  // the per-tab CSV export.
  if (id === 'e') return null;

  const hash = url.hash.startsWith('#') ? url.hash.slice(1) : '';
  const hashParams = new URLSearchParams(hash);
  const gid =
    url.searchParams.get('gid') ??
    hashParams.get('gid') ??
    url.searchParams.get('sheet');

  return { spreadsheetId: id, gid: normalizeGid(gid) };
}

/** The public CSV export URL for a tab. Requires link sharing. */
export function buildCsvExportUrl(ref: ParsedSheetRef): string {
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(
    ref.spreadsheetId
  )}/export?format=csv&gid=${encodeURIComponent(ref.gid)}`;
}

/**
 * True when the deployment has service-account credentials for the
 * Sheets API. Without them we fall back to the public CSV export, which
 * needs the sheet to be shared as "Anyone with the link".
 */
export function hasSheetsServiceAccount(): boolean {
  return Boolean(
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON ||
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON
  );
}
