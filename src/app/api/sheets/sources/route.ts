import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags';
import {
  mergeColumnMap,
  sliceTable,
  validateColumnMap,
  type ColumnMapPatch,
  type SheetTable,
} from '@/lib/sheets/columns';
import { fetchSheet, SheetFetchError } from '@/lib/sheets/fetch';
import { normalizeLeadSince } from '@/lib/sheets/dates';
import { parseSheetRef } from '@/lib/sheets/url';

/** Read a sheet once, returning the parsed table or a friendly error. */
async function loadTable(
  sheetUrl: string,
  gid: string,
  headerRow: number
): Promise<{
  table: SheetTable;
  spreadsheetId: string;
  gid: string;
  mode: string;
}> {
  const ref = parseSheetRef(sheetUrl);
  if (!ref) {
    throw new SheetFetchError(
      'not_found',
      'That does not look like a Google Sheets link. Paste the normal browser URL (docs.google.com/spreadsheets/d/…).'
    );
  }
  const fetched = await fetchSheet({ spreadsheetId: ref.spreadsheetId, gid });
  return {
    table: sliceTable(fetched.rawRows, headerRow),
    spreadsheetId: ref.spreadsheetId,
    gid,
    mode: fetched.mode,
  };
}

async function resolveNurtureTag(
  accountId: string,
  userId: string,
  tagName: string | null | undefined
): Promise<{ id: string | null; name?: string }> {
  const name = tagName?.trim();
  if (!name) return { id: null };

  const admin = supabaseAdmin();
  const { tagIdByKey } = await resolveImportTagIds(admin, {
    accountId,
    userId,
    tagNames: [name],
    canCreateTags: true,
  });
  const id = tagIdByKey.get(name.toLowerCase()) ?? null;
  return { id, name };
}

function toBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

// ============================================================
// GET /api/sheets/sources — list sources for the caller's account
// ============================================================
export async function GET() {
  try {
    const { accountId } = await requireRole('agent');
    const admin = supabaseAdmin();

    const { data: sources, error } = await admin
      .from('sheet_lead_sources')
      .select('*, tag:tags(id, name, color)')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const ids = (sources ?? []).map((s) => s.id as string);
    const latestBySource = new Map<string, unknown>();

    if (ids.length > 0) {
      const { data: runs } = await admin
        .from('sheet_lead_runs')
        .select('*')
        .in('source_id', ids)
        .order('started_at', { ascending: false })
        .limit(200);
      for (const run of runs ?? []) {
        const key = run.source_id as string;
        if (!latestBySource.has(key)) latestBySource.set(key, run);
      }
    }

    return NextResponse.json({
      sources: (sources ?? []).map((source) => ({
        ...source,
        last_run: latestBySource.get(source.id as string) ?? null,
      })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

// ============================================================
// POST /api/sheets/sources — create a source
// ============================================================
export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');

    const body = (await request.json().catch(() => null)) as {
      name?: string;
      sheet_url?: string;
      gid?: string;
      header_row?: number;
      column_map?: ColumnMapPatch;
      default_country?: string;
      tag_name?: string;
      save_extra_fields?: boolean;
      sync_interval_minutes?: number;
      is_active?: boolean;
      lead_since?: string | null;
    } | null;

    if (!body?.sheet_url?.trim()) {
      return NextResponse.json(
        { error: 'sheet_url is required' },
        { status: 400 }
      );
    }

    const sheetUrl = body.sheet_url.trim();
    const ref = parseSheetRef(sheetUrl);
    if (!ref) {
      return NextResponse.json(
        {
          error:
            'That does not look like a Google Sheets link. Paste the normal browser URL (docs.google.com/spreadsheets/d/…).',
        },
        { status: 400 }
      );
    }

    const gid = body.gid?.trim() || ref.gid;
    const headerRow =
      Number.isInteger(body.header_row) && Number(body.header_row) > 0
        ? Number(body.header_row)
        : 1;

    const { table } = await loadTable(sheetUrl, gid, headerRow);
    if (table.headers.length === 0) {
      return NextResponse.json(
        { error: 'No header row found on that tab.' },
        { status: 400 }
      );
    }

    const columnMap = mergeColumnMap(
      table.headers,
      null,
      body.column_map ?? null,
      { autoDetect: true }
    );
    const issues = validateColumnMap(table.headers, columnMap);
    if (issues.length > 0) {
      return NextResponse.json(
        { error: issues.join(' '), issues },
        { status: 400 }
      );
    }

    const leadSince = normalizeLeadSince(body.lead_since);
    if (!leadSince.ok) {
      return NextResponse.json({ error: leadSince.error }, { status: 400 });
    }
    if (leadSince.value && !columnMap.date) {
      return NextResponse.json(
        {
          error:
            'Choose which column holds the lead date to use a "leads from" cutoff.',
        },
        { status: 400 }
      );
    }

    const tag = await resolveNurtureTag(accountId, userId, body.tag_name);
    if (body.tag_name?.trim() && !tag.id) {
      return NextResponse.json(
        {
          error: `Could not create or find the tag "${body.tag_name.trim()}".`,
        },
        { status: 400 }
      );
    }

    const admin = supabaseAdmin();
    const { data: inserted, error } = await admin
      .from('sheet_lead_sources')
      .insert({
        account_id: accountId,
        created_by: userId,
        name: body.name?.trim() || 'Lead sheet',
        sheet_url: sheetUrl,
        spreadsheet_id: ref.spreadsheetId,
        gid,
        header_row: headerRow,
        column_map: columnMap,
        default_country: (body.default_country || 'IN').trim().toUpperCase(),
        tag_id: tag.id,
        save_extra_fields: toBool(body.save_extra_fields, true),
        sync_interval_minutes:
          Number.isInteger(body.sync_interval_minutes) &&
          Number(body.sync_interval_minutes) >= 5
            ? Number(body.sync_interval_minutes)
            : 15,
        lead_since: leadSince.value,
        is_active: toBool(body.is_active, true),
      })
      .select('*')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ source: inserted }, { status: 201 });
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
