// ============================================================
// POST /api/v1/webinars/sync — upsert a webinar + its attendee
// follow-up rows from Zoom / Systeme.io / gtc_crm.db, and
// find-or-create each attendee in LeadPilot `contacts` (no dupes).
// Scope: contacts:write
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { findOrCreateContact, resolveAuditUserId } from '@/lib/api/v1/contacts';

interface SyncWebinarInput {
  event_id?: string;
  title?: string;
  event_date?: string;
  start_ist?: string | null;
  end_ist?: string | null;
  duration_minutes?: number;
  zoom_meeting_id?: string | null;
  registrations_count?: number;
  attendance_count?: number;
  avg_minutes?: number;
}

interface SyncAttendeeInput {
  email?: string;
  name?: string;
  phone?: string;
  registered_at?: string | null;
  first_registered_at?: string | null;
  lead_age_days?: number | null;
  total_events_reg?: number;
  past_events_attended?: number;
  total_times_joined?: number;
  past_total_minutes?: number;
  watch_minutes?: number;
  watch_pct?: number;
  segment?: string;
  lead_score?: number;
  lifecycle_stage?: string;
  enrolled?: boolean;
  source?: string;
  remark?: string;
}

function toE164(raw: string | undefined): string | null {
  if (!raw) return null;
  let d = raw.replace(/\D/g, '');
  if (d.startsWith('0') && d.length === 11) d = d.slice(1);
  if (d.length === 10) return `+91${d}`;
  if (d.length >= 11 && d.length <= 15) return `+${d}`;
  return null;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:write');
    const body = (await request.json().catch(() => null)) as {
      webinar?: SyncWebinarInput;
      attendees?: SyncAttendeeInput[];
    } | null;

    const w = body?.webinar;
    if (!w || !w.event_id?.trim() || !w.event_date?.trim()) {
      return fail('bad_request', "'webinar.event_id' and 'webinar.event_date' are required", 400);
    }

    const eventId = w.event_id.trim();
    const { data: webinarRow, error: wErr } = await ctx.supabase
      .from('webinars')
      .upsert(
        {
          account_id: ctx.accountId,
          event_id: eventId,
          title: (w.title || eventId).trim(),
          event_date: w.event_date.trim(),
          start_ist: w.start_ist || null,
          end_ist: w.end_ist || null,
          duration_minutes: Number(w.duration_minutes ?? 90) || 90,
          zoom_meeting_id: w.zoom_meeting_id || null,
          registrations_count: Number(w.registrations_count ?? 0) || 0,
          attendance_count: Number(w.attendance_count ?? 0) || 0,
          avg_minutes: Number(w.avg_minutes ?? 0) || 0,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id,event_id' }
      )
      .select('id, event_id')
      .single();

    if (wErr || !webinarRow) {
      console.error('[api/v1/webinars/sync] webinar upsert error:', wErr);
      return fail('internal', 'Failed to upsert webinar', 500);
    }

    const attendees = Array.isArray(body?.attendees) ? body.attendees : [];
    if (attendees.length === 0) {
      return ok({ webinar_id: webinarRow.id, event_id: eventId, synced: 0, contacts_created: 0 });
    }

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
    let contactsCreated = 0;

    const payload = [];
    for (const a of attendees) {
      if (!a.email || !a.email.includes('@')) continue;
      const email = a.email.trim().toLowerCase();
      const name = (a.name ?? '').trim();
      const rawPhone = (a.phone ?? '').trim();
      const e164 = toE164(rawPhone);

      let contactId: string | null = null;
      if (e164) {
        try {
          const res = await findOrCreateContact(ctx.supabase, ctx.accountId, auditUserId, {
            phone: e164,
            name: name || email.split('@')[0],
            email,
          });
          contactId = res.id;
          if (res.created) contactsCreated++;
        } catch {
          // Invalid phone format; keep contactId null without failing the webinar sync
        }
      }

      payload.push({
        account_id: ctx.accountId,
        webinar_id: webinarRow.id,
        contact_id: contactId,
        email,
        name,
        phone: e164 ?? rawPhone,
        registered_at: a.registered_at || null,
        first_registered_at: a.first_registered_at || null,
        lead_age_days: typeof a.lead_age_days === 'number' ? a.lead_age_days : null,
        total_events_reg: Number(a.total_events_reg ?? 1) || 1,
        past_events_attended: Number(a.past_events_attended ?? 0) || 0,
        total_times_joined: Number(a.total_times_joined ?? 0) || 0,
        past_total_minutes: Number(a.past_total_minutes ?? 0) || 0,
        watch_minutes: Number(a.watch_minutes ?? 0) || 0,
        watch_pct: Number(a.watch_pct ?? 0) || 0,
        segment: (a.segment ?? 'registered').trim(),
        lead_score: Number(a.lead_score ?? 0) || 0,
        lifecycle_stage: (a.lifecycle_stage ?? 'REGISTERED').trim(),
        enrolled: Boolean(a.enrolled),
        source: (a.source ?? '').trim(),
        remark: (a.remark ?? '').trim(),
        updated_at: new Date().toISOString(),
      });
    }

    let synced = 0;
    for (let i = 0; i < payload.length; i += 200) {
      const chunk = payload.slice(i, i + 200);
      const { error: aErr } = await ctx.supabase
        .from('webinar_attendees')
        .upsert(chunk, { onConflict: 'account_id,webinar_id,email' });
      if (aErr) {
        console.error('[api/v1/webinars/sync] attendees upsert error:', aErr);
        return fail('internal', 'Failed to upsert webinar attendees', 500);
      }
      synced += chunk.length;
    }

    return ok({
      webinar_id: webinarRow.id,
      event_id: eventId,
      synced,
      contacts_created: contactsCreated,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
