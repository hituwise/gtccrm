import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags';
import {
  mergeColumnMap,
  sliceTable,
  validateColumnMap,
  type ColumnMapPatch,
} from '@/lib/sheets/columns';
import { fetchSheet, SheetFetchError } from '@/lib/sheets/fetch';
import { normalizeLeadSince } from '@/lib/sheets/dates';
import { parseSheetRef } from '@/lib/sheets/url';
import type { SheetColumnMap } from '@/types';

async function resolveNurtureTag(
  accountId: string,
  userId: string,
  tagName: string
): Promise<string | null> {
  const name = tagName.trim();
  if (!name) return null;
  const { tagIdByKey } = await resolveImportTagIds(supabaseAdmin(), {
    accountId,
    userId,
    tagNames: [name],
    canCreateTags: true,
  });
  return tagIdByKey.get(name.toLowerCase()) ?? null;
}

// ============================================================
// PATCH /api/sheets/sources/{id} — edit a source
// ============================================================
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { accountId, userId } = await requireRole('admin');
    const admin = supabaseAdmin();

    const { data: existing, error: loadError } = await admin
      .from('sheet_lead_sources')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (loadError) {
      return NextResponse.json({ error: loadError.message }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: 'Source not found' }, { status: 404 });
    }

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

    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const update: Record<string, unknown> = {};

    if (typeof body.name === 'string' && body.name.trim()) {
      update.name = body.name.trim();
    }
    if (typeof body.save_extra_fields === 'boolean') {
      update.save_extra_fields = body.save_extra_fields;
    }
    if (typeof body.is_active === 'boolean') {
      update.is_active = body.is_active;
    }
    if (
      typeof body.default_country === 'string' &&
      body.default_country.trim()
    ) {
      update.default_country = body.default_country.trim().toUpperCase();
    }
    if (
      Number.isInteger(body.sync_interval_minutes) &&
      Number(body.sync_interval_minutes) >= 5
    ) {
      update.sync_interval_minutes = Number(body.sync_interval_minutes);
    }

    let leadSince: string | null =
      (existing.lead_since as string | null) ?? null;
    if ('lead_since' in body) {
      const parsed = normalizeLeadSince(body.lead_since);
      if (!parsed.ok) {
        return NextResponse.json({ error: parsed.error }, { status: 400 });
      }
      leadSince = parsed.value;
      update.lead_since = parsed.value;
    }

    // Sheet location / mapping changes need a fresh read of the headers
    // so we never persist a mapping that no longer matches the sheet.
    const sheetUrl =
      typeof body.sheet_url === 'string' && body.sheet_url.trim()
        ? body.sheet_url.trim()
        : (existing.sheet_url as string);
    const gid =
      typeof body.gid === 'string' && /^\d+$/.test(body.gid.trim())
        ? body.gid.trim()
        : (existing.gid as string);
    const headerRow =
      Number.isInteger(body.header_row) && Number(body.header_row) > 0
        ? Number(body.header_row)
        : (existing.header_row as number);

    const needsHeaderRead =
      sheetUrl !== existing.sheet_url ||
      gid !== existing.gid ||
      headerRow !== existing.header_row ||
      Boolean(body.column_map);

    if (needsHeaderRead) {
      const ref = parseSheetRef(sheetUrl);
      if (!ref) {
        return NextResponse.json(
          { error: 'That does not look like a Google Sheets link.' },
          { status: 400 }
        );
      }

      const fetched = await fetchSheet({
        spreadsheetId: ref.spreadsheetId,
        gid,
      });
      const table = sliceTable(fetched.rawRows, headerRow);
      if (table.headers.length === 0) {
        return NextResponse.json(
          { error: 'No header row found on that tab.' },
          { status: 400 }
        );
      }

      const currentMap = (existing.column_map ?? {}) as SheetColumnMap;
      const nextMap = mergeColumnMap(
        table.headers,
        currentMap,
        body.column_map ?? null,
        {
          autoDetect: true,
        }
      );
      const issues = validateColumnMap(table.headers, nextMap);
      if (issues.length > 0) {
        return NextResponse.json(
          { error: issues.join(' '), issues },
          { status: 400 }
        );
      }

      update.sheet_url = sheetUrl;
      update.spreadsheet_id = ref.spreadsheetId;
      update.gid = gid;
      update.header_row = headerRow;
      update.column_map = nextMap;
    }

    // A cutoff without a date column would import everything, which is
    // the opposite of what the operator asked for — reject it.
    const effectiveMap =
      (update.column_map as SheetColumnMap | undefined) ??
      ((existing.column_map ?? {}) as SheetColumnMap);
    if (leadSince && !effectiveMap.date) {
      return NextResponse.json(
        {
          error:
            'Choose which column holds the lead date to use a "leads from" cutoff.',
        },
        { status: 400 }
      );
    }

    if (typeof body.tag_name === 'string') {
      const tagId = await resolveNurtureTag(accountId, userId, body.tag_name);
      if (body.tag_name.trim() && !tagId) {
        return NextResponse.json(
          {
            error: `Could not create or find the tag "${body.tag_name.trim()}".`,
          },
          { status: 400 }
        );
      }
      update.tag_id = tagId;
    }

    if (Object.keys(update).length === 0) {
      return NextResponse.json({ ok: true });
    }

    const { data: updated, error } = await admin
      .from('sheet_lead_sources')
      .update(update)
      .eq('id', id)
      .eq('account_id', accountId)
      .select('*')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ source: updated });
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

// ============================================================
// DELETE /api/sheets/sources/{id}
// ============================================================
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { accountId } = await requireRole('admin');

    const { error } = await supabaseAdmin()
      .from('sheet_lead_sources')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
