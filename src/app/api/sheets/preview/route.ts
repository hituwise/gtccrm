import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  detectColumnMap,
  sliceTable,
  validateColumnMap,
} from '@/lib/sheets/columns';
import { fetchSheet, SheetFetchError } from '@/lib/sheets/fetch';
import { parseSheetRef } from '@/lib/sheets/url';

const PREVIEW_ROWS = 5;

/**
 * POST /api/sheets/preview
 *
 * Read a sheet's header + a few data rows so the mapping UI can show
 * real column names before anything is saved. Does not touch the DB.
 */
export async function POST(request: Request) {
  try {
    const { userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `sheets-preview:${userId}`,
      RATE_LIMITS.sheetsPreview
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      sheet_url?: string;
      gid?: string;
      header_row?: number;
    } | null;

    if (!body?.sheet_url) {
      return NextResponse.json(
        { error: 'sheet_url is required' },
        { status: 400 }
      );
    }

    const ref = parseSheetRef(body.sheet_url);
    if (!ref) {
      return NextResponse.json(
        {
          error:
            'That does not look like a Google Sheets link. Paste the normal browser URL (docs.google.com/spreadsheets/d/…).',
        },
        { status: 400 }
      );
    }

    const headerRow =
      Number.isInteger(body.header_row) && Number(body.header_row) > 0
        ? Number(body.header_row)
        : 1;

    const fetched = await fetchSheet({
      spreadsheetId: ref.spreadsheetId,
      gid: body.gid?.trim() || ref.gid,
    });

    const table = sliceTable(fetched.rawRows, headerRow);
    const suggested = detectColumnMap(table.headers);
    const issues = validateColumnMap(table.headers, suggested);

    return NextResponse.json({
      spreadsheetId: ref.spreadsheetId,
      gid: body.gid?.trim() || ref.gid,
      mode: fetched.mode,
      tabTitle: fetched.tabTitle ?? null,
      headers: table.headers,
      rows: table.rows.slice(0, PREVIEW_ROWS),
      totalRows: table.rows.length,
      suggested,
      // A missing phone column is a hint, not a hard failure here —
      // the user can map it manually.
      issues,
    });
  } catch (err) {
    if (err instanceof SheetFetchError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.code === 'not_shared' ? 403 : 400 }
      );
    }
    return toErrorResponse(err);
  }
}
