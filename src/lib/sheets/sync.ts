import type { SupabaseClient } from '@supabase/supabase-js';

import type { SheetColumnMap, SheetLeadRun, SheetLeadSource } from '@/types';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { addContactTagAndDispatch } from '@/lib/contacts/tag-events';
import {
  assignImportedContactTags,
  resolveImportTagIds,
  type ContactTagAssignment,
} from '@/lib/contacts/resolve-import-tags';

import {
  detectColumnMap,
  mapSheetRow,
  resolveContactName,
  sliceTable,
} from './columns';
import { isBeforeLeadSince } from './dates';
import { fetchSheet, SheetFetchError } from './fetch';
import { normalizeSheetPhone } from './phone';

/**
 * Pull one sheet tab into contacts, store unmapped columns as custom
 * fields, and apply the source's nurture tag — which is what starts the
 * `tag_added` automation (the drip sequence).
 *
 * Design notes:
 *  - Service-role client: the cron has no user session, and both paths
 *    are already role-gated by the caller.
 *  - Contacts are matched on the DB's generated `phone_normalized`
 *    column, the same key the importer and webhook use.
 *  - The sheet outranks the WhatsApp profile label: when a contact
 *    already exists (it messaged us before its row was synced), the
 *    sheet's name replaces Meta's profile label. Email/company are only
 *    filled in, never overwritten. See `resolveContactName`.
 *  - The nurture tag is applied with `addContactTagAndDispatch`, so the
 *    existing automation engine runs the sequence. Re-syncs don't
 *    restart it: the tag is already there.
 */

const MAX_ROWS_PER_SYNC = 2000;
const ERROR_CAP = 25;
const CONTACT_CHUNK = 100;
const PHONE_CHUNK = 200;
const TAG_DISPATCH_BATCH = 8;

export interface SyncRowError {
  row: number;
  phone?: string;
  reason: string;
}

export interface SyncSummary {
  runId: string | null;
  status: 'success' | 'partial' | 'failed';
  rowsTotal: number;
  inserted: number;
  updated: number;
  skipped: number;
  invalid: number;
  enrolled: number;
  filtered: number;
  errors: SyncRowError[];
  error?: string;
}

interface Candidate {
  rowNumber: number;
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  tagNames: string[];
  extras: Record<string, string>;
}

interface ExistingContact {
  id: string;
  phone_normalized: string | null;
  name: string | null;
  email: string | null;
  company: string | null;
  opted_out_at: string | null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

function isUniqueViolation(err: unknown): boolean {
  return Boolean(
    err &&
    typeof err === 'object' &&
    (err as { code?: string }).code === '23505'
  );
}

/** Start (or reuse) a run row so the UI can show progress. */
async function startRun(
  admin: SupabaseClient,
  source: SheetLeadSource,
  triggeredBy: 'manual' | 'cron' | 'api'
): Promise<string | null> {
  const { data, error } = await admin
    .from('sheet_lead_runs')
    .insert({
      source_id: source.id,
      account_id: source.account_id,
      status: 'running',
      triggered_by: triggeredBy,
    })
    .select('id')
    .single();
  if (error) {
    console.error('[sheets] could not create run row:', error);
    return null;
  }
  return data.id as string;
}

async function finishRun(
  admin: SupabaseClient,
  source: SheetLeadSource,
  runId: string | null,
  summary: SyncSummary
): Promise<void> {
  const finishedAt = new Date().toISOString();
  const details = { errors: summary.errors };

  if (runId) {
    const { error } = await admin
      .from('sheet_lead_runs')
      .update({
        status: summary.status,
        rows_total: summary.rowsTotal,
        inserted: summary.inserted,
        updated: summary.updated,
        skipped: summary.skipped,
        invalid: summary.invalid,
        enrolled: summary.enrolled,
        filtered: summary.filtered,
        error: summary.error ?? null,
        details,
        finished_at: finishedAt,
      })
      .eq('id', runId);
    if (error) console.error('[sheets] could not finish run row:', error);
  }

  const { error: sourceError } = await admin
    .from('sheet_lead_sources')
    .update({
      last_synced_at: finishedAt,
      last_status: summary.status,
      last_error: summary.error ?? null,
    })
    .eq('id', source.id);
  if (sourceError)
    console.error('[sheets] could not update source status:', sourceError);
}

/**
 * Ensure every extra header exists as an account custom field and
 * return a normalised-name → field-id map.
 */
async function ensureCustomFields(
  admin: SupabaseClient,
  accountId: string,
  auditUserId: string,
  headers: string[]
): Promise<Map<string, string>> {
  const byKey = new Map<string, string>();
  if (headers.length === 0) return byKey;

  const { data: existing } = await admin
    .from('custom_fields')
    .select('id, field_name')
    .eq('account_id', accountId);

  for (const field of existing ?? []) {
    const key = String(field.field_name ?? '')
      .trim()
      .toLowerCase();
    if (key && !byKey.has(key)) byKey.set(key, field.id as string);
  }

  const missing = headers.filter((h) => !byKey.has(h.trim().toLowerCase()));
  if (missing.length > 0) {
    const { data: created, error } = await admin
      .from('custom_fields')
      .insert(
        missing.map((fieldName) => ({
          account_id: accountId,
          user_id: auditUserId,
          field_name: fieldName.trim().slice(0, 120),
          field_type: 'text',
        }))
      )
      .select('id, field_name');

    if (error) {
      console.error('[sheets] could not create custom fields:', error);
    } else {
      for (const field of created ?? []) {
        const key = String(field.field_name ?? '')
          .trim()
          .toLowerCase();
        if (key) byKey.set(key, field.id as string);
      }
    }
  }

  return byKey;
}

export async function syncSheetSource(
  source: SheetLeadSource,
  options: { triggeredBy?: 'manual' | 'cron' | 'api' } = {}
): Promise<SyncSummary> {
  const admin = supabaseAdmin();
  const triggeredBy = options.triggeredBy ?? 'manual';
  const runId = await startRun(admin, source, triggeredBy);

  const summary: SyncSummary = {
    runId,
    status: 'failed',
    rowsTotal: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
    invalid: 0,
    enrolled: 0,
    filtered: 0,
    errors: [],
  };

  try {
    const fetched = await fetchSheet({
      spreadsheetId: source.spreadsheet_id,
      gid: source.gid,
    });

    const table = sliceTable(fetched.rawRows, source.header_row ?? 1);
    if (table.headers.length === 0) {
      throw new SheetFetchError('empty', 'No header row found on that tab.');
    }

    const columnMap = (source.column_map ?? {}) as SheetColumnMap;
    if (!columnMap.phone || !table.headers.includes(columnMap.phone)) {
      throw new SheetFetchError(
        'bad_config',
        `The phone column "${columnMap.phone ?? ''}" is not present in the sheet header. Re-map this source.`
      );
    }
    if (columnMap.date && !table.headers.includes(columnMap.date)) {
      throw new SheetFetchError(
        'bad_config',
        `The lead-date column "${columnMap.date}" is not present in the sheet header. Re-map this source.`
      );
    }
    if (source.lead_since && !columnMap.date) {
      throw new SheetFetchError(
        'bad_config',
        `This source only imports leads from ${source.lead_since} onwards, but no lead-date column is mapped. Map one, or clear the cutoff.`
      );
    }

    // A header renamed in the spreadsheet would otherwise leave `name`
    // (or email/company) silently empty for every row: the mapping is
    // stored as a header *name*, and `mapSheetRow` returns '' when it is
    // not found. Fall back to the same auto-detection a new source uses.
    const detected = detectColumnMap(table.headers);
    for (const key of ['name', 'email', 'company'] as const) {
      const mapped = columnMap[key];
      if (mapped && !table.headers.includes(mapped) && detected[key]) {
        columnMap[key] = detected[key];
      }
    }

    const dataRows = table.rows.slice(0, MAX_ROWS_PER_SYNC);
    summary.rowsTotal = dataRows.length;

    const truncated = table.rows.length > dataRows.length;
    if (truncated) {
      // Cap is a serverless-timeout guard, not a data policy — say so
      // instead of silently importing a prefix of the sheet.
      summary.error = `Only the first ${MAX_ROWS_PER_SYNC} rows of ${table.rows.length} were processed. Split the sheet into tabs of ${MAX_ROWS_PER_SYNC} rows or fewer to import the rest.`;
    }

    // ---- 1. Parse + validate rows -------------------------------------
    const byPhone = new Map<string, Candidate>();

    dataRows.forEach((cells, idx) => {
      const mapped = mapSheetRow(
        cells,
        table.headers,
        columnMap,
        source.save_extra_fields !== false
      );
      const normalized = normalizeSheetPhone(
        mapped.phone,
        source.default_country
      );
      const rowNumber = (source.header_row ?? 1) + idx + 1;

      // Cutoff first: an old lead should not be counted as invalid or
      // as a duplicate, it is simply out of scope for this source.
      if (isBeforeLeadSince(mapped.date, source.lead_since)) {
        summary.filtered++;
        return;
      }

      if (!normalized.phone) {
        summary.invalid++;
        if (summary.errors.length < ERROR_CAP) {
          summary.errors.push({
            row: rowNumber,
            phone: mapped.phone || undefined,
            reason: normalized.reason ?? 'invalid phone',
          });
        }
        return;
      }

      // Case-insensitive lookup helper for extra columns (e.g. Parent Name, ERP Lead ID)
      const extraLower = new Map<string, string>();
      for (const [k, v] of Object.entries(mapped.extras)) {
        if (v && v.trim()) extraLower.set(k.trim().toLowerCase(), v.trim());
      }

      const resolvedName =
        mapped.name ||
        extraLower.get('parent name') ||
        extraLower.get('child name') ||
        undefined;

      const erpLeadId = extraLower.get('erp lead id');
      const erpStatus = extraLower.get('erp status');
      const erpLastEvent = extraLower.get('erp last event');
      const wpLeadId = extraLower.get('lead id');
      const landingPage = extraLower.get('landing page');
      const campaign = extraLower.get('campaign');

      const hasErpMarker = Boolean(
        erpLeadId ||
          erpStatus ||
          erpLastEvent ||
          (wpLeadId && /^L_/i.test(wpLeadId))
      );
      const hasAdMarker = Boolean(
        landingPage ||
          campaign ||
          (wpLeadId && !/^L_/i.test(wpLeadId))
      );

      const rowTags = [...mapped.tagNames];
      if (hasErpMarker && !rowTags.some((t) => t.toLowerCase() === 'erp form')) {
        rowTags.push('ERP Form');
      }
      if (hasAdMarker && !rowTags.some((t) => t.toLowerCase() === 'ad form')) {
        rowTags.push('Ad Form');
      }

      if (byPhone.has(normalized.phone)) {
        const prev = byPhone.get(normalized.phone)!;
        if (!prev.name && resolvedName) prev.name = resolvedName;
        for (const t of rowTags) {
          if (!prev.tagNames.some((x) => x.toLowerCase() === t.toLowerCase())) {
            prev.tagNames.push(t);
          }
        }
        summary.skipped++;
        return;
      }

      byPhone.set(normalized.phone, {
        rowNumber,
        phone: normalized.phone,
        name: resolvedName,
        email: mapped.email,
        company: mapped.company,
        tagNames: rowTags,
        extras: mapped.extras,
      });
    });

    const candidates = [...byPhone.values()];
    if (candidates.length === 0) {
      summary.status = summary.invalid > 0 || truncated ? 'partial' : 'success';
      await finishRun(admin, source, runId, summary);
      return summary;
    }

    const auditUserId =
      source.created_by ?? (await resolveAuditUserId(admin, source.account_id));
    if (!auditUserId) {
      throw new Error(
        'No audit user could be resolved for this account (set a WhatsApp config owner or account owner).'
      );
    }

    // ---- 2. Find existing contacts by normalised phone -----------------
    const existing = new Map<string, ExistingContact>();
    for (const phones of chunk([...byPhone.keys()], PHONE_CHUNK)) {
      const { data, error } = await admin
        .from('contacts')
        .select('id, phone_normalized, name, email, company, opted_out_at')
        .eq('account_id', source.account_id)
        .in('phone_normalized', phones);
      if (error) throw new Error(`Contact lookup failed: ${error.message}`);
      for (const row of (data ?? []) as ExistingContact[]) {
        if (row.phone_normalized) existing.set(row.phone_normalized, row);
      }
    }

    // ---- 3. Insert new contacts ---------------------------------------
    const contactIdByPhone = new Map<string, string>();
    for (const [phone, contact] of existing)
      contactIdByPhone.set(phone, contact.id);

    const toInsert = candidates.filter((c) => !existing.has(c.phone));
    for (const rows of chunk(toInsert, CONTACT_CHUNK)) {
      const payload = rows.map((c) => ({
        user_id: auditUserId,
        account_id: source.account_id,
        phone: c.phone,
        name: c.name ?? null,
        email: c.email ?? null,
        company: c.company ?? null,
      }));

      const { data, error } = await admin
        .from('contacts')
        .insert(payload)
        .select('id, phone_normalized');

      if (!error) {
        for (const row of data ?? []) {
          if (row.phone_normalized)
            contactIdByPhone.set(row.phone_normalized, row.id);
        }
        summary.inserted += data?.length ?? 0;
        continue;
      }

      // One bad row shouldn't sink the chunk; retry individually.
      for (let i = 0; i < rows.length; i++) {
        const single = await admin
          .from('contacts')
          .insert(payload[i])
          .select('id, phone_normalized')
          .single();
        if (!single.error && single.data) {
          if (single.data.phone_normalized) {
            contactIdByPhone.set(single.data.phone_normalized, single.data.id);
          }
          summary.inserted++;
        } else if (isUniqueViolation(single.error)) {
          // Raced with another writer — look it up next sync.
          summary.skipped++;
        } else {
          if (summary.errors.length < ERROR_CAP) {
            summary.errors.push({
              row: rows[i].rowNumber,
              phone: rows[i].phone,
              reason:
                (single.error as { message?: string } | null)?.message ??
                'insert failed',
            });
          }
        }
      }
    }

    // ---- 4. Fill blanks on existing contacts ---------------------------
    for (const contact of candidates) {
      const current = existing.get(contact.phone);
      if (!current) continue;
      summary.updated++;

      const patch: Record<string, string> = {};
      const nextName = resolveContactName(current.name, contact.name);
      if (nextName) patch.name = nextName;
      if (!current.email && contact.email) patch.email = contact.email;
      if (!current.company && contact.company) patch.company = contact.company;
      if (Object.keys(patch).length === 0) continue;

      const { error } = await admin
        .from('contacts')
        .update(patch)
        .eq('id', current.id)
        .eq('account_id', source.account_id);
      if (error && summary.errors.length < ERROR_CAP) {
        summary.errors.push({
          row: contact.rowNumber,
          phone: contact.phone,
          reason: `update failed: ${error.message}`,
        });
      }
    }

    // ---- 5. Extra columns → custom field values -----------------------
    if (source.save_extra_fields !== false) {
      const extraHeaders = new Set<string>();
      for (const c of candidates) {
        for (const key of Object.keys(c.extras)) extraHeaders.add(key);
      }

      if (extraHeaders.size > 0) {
        const fieldIdByKey = await ensureCustomFields(
          admin,
          source.account_id,
          auditUserId,
          [...extraHeaders]
        );

        const valueRows: {
          contact_id: string;
          custom_field_id: string;
          value: string;
        }[] = [];
        const touchedContactIds = new Set<string>();

        for (const c of candidates) {
          const contactId = contactIdByPhone.get(c.phone);
          if (!contactId) continue;
          let touched = false;
          for (const [header, value] of Object.entries(c.extras)) {
            const fieldId = fieldIdByKey.get(header.trim().toLowerCase());
            if (!fieldId) continue;
            valueRows.push({
              contact_id: contactId,
              custom_field_id: fieldId,
              value,
            });
            touched = true;
          }
          if (touched) touchedContactIds.add(contactId);
        }

        const fieldIds = [...new Set(valueRows.map((r) => r.custom_field_id))];

        // The sheet is the source of truth for the columns it carries:
        // clear the pairs we're about to rewrite, then insert.
        if (fieldIds.length > 0) {
          for (const ids of chunk([...touchedContactIds], CONTACT_CHUNK)) {
            const { error } = await admin
              .from('contact_custom_values')
              .delete()
              .in('contact_id', ids)
              .in('custom_field_id', fieldIds);
            if (error)
              console.error('[sheets] custom value clear failed:', error);
          }

          for (const rows of chunk(valueRows, 200)) {
            const { error } = await admin
              .from('contact_custom_values')
              .insert(rows);
            if (error)
              console.error('[sheets] custom value insert failed:', error);
          }
        }
      }
    }

    // ---- 6. Tags: sheet column (quiet) + nurture tag (dispatches) ------
    // Tag failures are logged, not fatal: contacts and extra fields are
    // already written by this point, and the next sync retries tags.
    const sheetTagNames = [...new Set(candidates.flatMap((c) => c.tagNames))];
    if (sheetTagNames.length > 0) {
      try {
        const { tagIdByKey } = await resolveImportTagIds(admin, {
          accountId: source.account_id,
          userId: auditUserId,
          tagNames: sheetTagNames,
          canCreateTags: true,
        });
        const assignments: ContactTagAssignment[] = [];
        for (const c of candidates) {
          const contactId = contactIdByPhone.get(c.phone);
          if (!contactId || c.tagNames.length === 0) continue;
          assignments.push({ contactId, tagNames: c.tagNames });
        }
        await assignImportedContactTags(admin, assignments, tagIdByKey);
      } catch (err) {
        console.error('[sheets] tag assignment failed:', err);
      }
    }

    if (source.tag_id) {
      const optedOutIds = new Set(
        [...existing.values()].filter((c) => c.opted_out_at).map((c) => c.id)
      );

      const targets = candidates
        .map((c) => contactIdByPhone.get(c.phone))
        .filter(
          (id): id is string => Boolean(id) && !optedOutIds.has(id as string)
        );

      for (const batch of chunk([...new Set(targets)], TAG_DISPATCH_BATCH)) {
        await Promise.allSettled(
          batch.map(async (contactId) => {
            try {
              const result = await addContactTagAndDispatch({
                db: admin,
                accountId: source.account_id,
                contactId,
                tagId: source.tag_id as string,
              });
              if (result.added) summary.enrolled++;
            } catch (err) {
              console.error(
                '[sheets] nurture tag dispatch failed:',
                contactId,
                err
              );
            }
          })
        );
      }
    }

    summary.status =
      summary.errors.length > 0 || truncated ? 'partial' : 'success';
    await finishRun(admin, source, runId, summary);
    return summary;
  } catch (err) {
    const message =
      err instanceof SheetFetchError
        ? err.message
        : err instanceof Error
          ? err.message
          : 'Sync failed';
    summary.status = 'failed';
    summary.error = message;
    console.error('[sheets] sync failed:', source.id, message);
    await finishRun(admin, source, runId, summary);
    return summary;
  }
}

/** Convenience for the cron: sync a set of sources sequentially. */
export async function syncDueSources(
  sources: SheetLeadSource[]
): Promise<Array<{ sourceId: string; summary: SyncSummary }>> {
  const results: Array<{ sourceId: string; summary: SyncSummary }> = [];
  for (const source of sources) {
    results.push({
      sourceId: source.id,
      summary: await syncSheetSource(source, { triggeredBy: 'cron' }),
    });
  }
  return results;
}

export type { SheetLeadRun };
