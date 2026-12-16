import { parseCsv } from './csv';
import { buildCsvExportUrl, hasSheetsServiceAccount } from './url';

/**
 * Read a Google Sheets tab into a raw cell matrix.
 *
 * Two transports, picked automatically:
 *
 *  1. **Service account** (`GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON` or
 *     `GOOGLE_SERVICE_ACCOUNT_JSON`) — works for private sheets that
 *     were shared with the service account's email. Uses the Sheets v4
 *     API through the `googleapis` dependency already in the repo.
 *  2. **Public CSV export** — zero setup, but the sheet must be shared
 *     as "Anyone with the link". This is the default for a
 *     single-tenant deployment.
 *
 * Both paths throw {@link SheetFetchError} with a message that can be
 * shown to the user verbatim.
 */

export type SheetFetchMode = 'service_account' | 'public_csv';

export interface FetchedSheet {
  rawRows: string[][];
  mode: SheetFetchMode;
  tabTitle?: string;
}

export class SheetFetchError extends Error {
  readonly code:
    'not_shared' | 'not_found' | 'empty' | 'auth' | 'network' | 'bad_config';

  constructor(code: SheetFetchError['code'], message: string) {
    super(message);
    this.name = 'SheetFetchError';
    this.code = code;
  }
}

interface FetchSheetInput {
  spreadsheetId: string;
  gid: string;
}

function parseServiceAccount(): Record<string, string> | null {
  const raw =
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON ||
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;

  const text = raw.trim().startsWith('{')
    ? raw
    : Buffer.from(raw, 'base64').toString('utf8');

  try {
    return JSON.parse(text) as Record<string, string>;
  } catch {
    throw new SheetFetchError(
      'bad_config',
      'GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON is not valid JSON (or base64-encoded JSON).'
    );
  }
}

async function fetchViaServiceAccount(
  input: FetchSheetInput
): Promise<FetchedSheet> {
  const key = parseServiceAccount();
  if (!key?.client_email || !key.private_key) {
    throw new SheetFetchError(
      'bad_config',
      'Service account JSON is missing client_email or private_key.'
    );
  }

  const { google } = await import('googleapis');
  const auth = new google.auth.JWT({
    email: key.client_email,
    key: key.private_key.replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });

  const sheets = google.sheets({ version: 'v4', auth });

  try {
    const meta = await sheets.spreadsheets.get({
      spreadsheetId: input.spreadsheetId,
      fields: 'sheets.properties(sheetId,title)',
    });

    const tabs = meta.data.sheets ?? [];
    const tab =
      tabs.find((s) => String(s.properties?.sheetId) === String(input.gid)) ??
      tabs[0];
    const title = tab?.properties?.title;
    if (!title) {
      throw new SheetFetchError(
        'not_found',
        'That tab was not found in the spreadsheet.'
      );
    }

    // A:ZZ covers every realistic lead sheet without asking for row counts.
    const range = `'${title.replace(/'/g, "''")}'!A:ZZ`;
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: input.spreadsheetId,
      range,
      valueRenderOption: 'FORMATTED_VALUE',
      dateTimeRenderOption: 'FORMATTED_STRING',
    });

    const rawRows = (res.data.values ?? []).map((row) =>
      (row ?? []).map((cell) => String(cell ?? ''))
    );

    if (rawRows.length === 0) {
      throw new SheetFetchError('empty', 'That tab is empty.');
    }

    return { rawRows, mode: 'service_account', tabTitle: title };
  } catch (err) {
    if (err instanceof SheetFetchError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/permission|forbidden|403/i.test(message)) {
      throw new SheetFetchError(
        'not_shared',
        `The service account cannot read this sheet. Share it with ${key.client_email}.`
      );
    }
    if (/not found|404/i.test(message)) {
      throw new SheetFetchError(
        'not_found',
        'Spreadsheet not found — check the URL.'
      );
    }
    throw new SheetFetchError(
      'network',
      `Could not read the sheet: ${message}`
    );
  }
}

async function fetchViaPublicCsv(
  input: FetchSheetInput
): Promise<FetchedSheet> {
  const url = buildCsvExportUrl(input);

  let res: Response;
  try {
    res = await fetch(url, {
      redirect: 'follow',
      cache: 'no-store',
      headers: {
        // Google serves the CSV export to ordinary clients; a plain UA
        // avoids the odd bot challenge.
        'user-agent':
          'Mozilla/5.0 (compatible; LeadPilotSheetSync/1.0; +https://wacrm.tech)',
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new SheetFetchError(
      'network',
      `Could not reach Google Sheets: ${message}`
    );
  }

  const finalUrl = res.url || url;
  if (finalUrl.includes('accounts.google.com')) {
    throw new SheetFetchError(
      'not_shared',
      'The sheet is private. Share it as "Anyone with the link" (Viewer), or configure a service account.'
    );
  }

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new SheetFetchError(
        'not_shared',
        'The sheet is private. Share it as "Anyone with the link" (Viewer), or configure a service account.'
      );
    }
    if (res.status === 404) {
      throw new SheetFetchError(
        'not_found',
        'Spreadsheet not found — check the URL.'
      );
    }
    throw new SheetFetchError(
      'network',
      `Google Sheets returned HTTP ${res.status}.`
    );
  }

  const text = await res.text();
  const trimmed = text.trimStart();
  if (trimmed.startsWith('<') || /^<!doctype html/i.test(trimmed)) {
    // A login/consent page came back instead of CSV.
    throw new SheetFetchError(
      'not_shared',
      'The sheet is private. Share it as "Anyone with the link" (Viewer), or configure a service account.'
    );
  }

  const rawRows = parseCsv(text);
  if (rawRows.length === 0) {
    throw new SheetFetchError('empty', 'That tab is empty.');
  }

  return { rawRows, mode: 'public_csv' };
}

export async function fetchSheet(
  input: FetchSheetInput
): Promise<FetchedSheet> {
  if (!input.spreadsheetId) {
    throw new SheetFetchError('not_found', 'Spreadsheet id is missing.');
  }
  return hasSheetsServiceAccount()
    ? fetchViaServiceAccount(input)
    : fetchViaPublicCsv(input);
}
