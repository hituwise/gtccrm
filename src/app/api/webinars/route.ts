import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { ensureContactHasTag } from '@/lib/students/sync';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';

function toE164(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let d = raw.replace(/\D/g, '');
  if (d.startsWith('0') && d.length === 11) d = d.slice(1);
  if (d.length === 10) return `+91${d}`;
  if (d.length >= 11 && d.length <= 15) return `+${d}`;
  return null;
}

async function attachConversationIds<T extends { contact_id?: string | null }>(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  rows: T[]
): Promise<Array<T & { conversation_id: string | null; tags: string[] }>> {
  const cids = Array.from(new Set(rows.map((r) => r.contact_id).filter(Boolean))) as string[];
  const convByContact = new Map<string, string>();
  const tagsByContact = new Map<string, string[]>();
  if (cids.length > 0) {
    const [{ data: convs }, { data: ctags }] = await Promise.all([
      supabase
        .from('conversations')
        .select('id, contact_id')
        .eq('account_id', accountId)
        .in('contact_id', cids),
      supabase
        .from('contact_tags')
        .select('contact_id, tags(name)')
        .in('contact_id', cids),
    ]);
    for (const c of convs ?? []) {
      if (c.contact_id && !convByContact.has(c.contact_id)) {
        convByContact.set(c.contact_id, c.id);
      }
    }
    for (const row of (ctags ?? []) as Array<{
      contact_id: string;
      tags: { name?: string } | Array<{ name?: string }> | null;
    }>) {
      const t = Array.isArray(row.tags) ? row.tags[0] : row.tags;
      if (row.contact_id && t?.name) {
        const list = tagsByContact.get(row.contact_id) ?? [];
        list.push(t.name);
        tagsByContact.set(row.contact_id, list);
      }
    }
  }
  return rows.map((r) => ({
    ...r,
    conversation_id: r.contact_id ? convByContact.get(r.contact_id) ?? null : null,
    tags: r.contact_id ? tagsByContact.get(r.contact_id) ?? [] : [],
  }));
}

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('viewer');
    const url = new URL(request.url);
    const view = url.searchParams.get('view') ?? 'latest';
    const kind = url.searchParams.get('kind') ?? 'zoom';
    const requestedEventId = url.searchParams.get('event_id');

    const { data: webinars, error: wErr } = await supabase
      .from('webinars')
      .select('*')
      .eq('account_id', accountId)
      .order('event_date', { ascending: false });

    if (wErr) {
      return NextResponse.json({ error: wErr.message }, { status: 500 });
    }

    const list = (webinars ?? []).filter((w) =>
      kind === 'evergreen'
        ? String(w.event_id || '').startsWith('EG-')
        : kind === 'all'
          ? true
          : !String(w.event_id || '').startsWith('EG-')
    );
    if (list.length === 0) {
      return NextResponse.json({ webinars: [], selectedWebinar: null, attendees: [] });
    }

    if (view === 'master') {
      const { data: allRows, error: aErr } = await supabase
        .from('webinar_attendees')
        .select('*, webinars(event_id, event_date, title)')
        .eq('account_id', accountId)
        .in('webinar_id', list.map((w) => w.id))
        .order('watch_minutes', { ascending: false })
        .order('lead_score', { ascending: false })
        .order('past_total_minutes', { ascending: false })
        .limit(1000);

      if (aErr) {
        return NextResponse.json({ error: aErr.message }, { status: 500 });
      }

      const byEmail = new Map<string, (typeof allRows)[number]>();
      for (const row of allRows ?? []) {
        const key = row.email.toLowerCase();
        const prev = byEmail.get(key);
        if (!prev) {
          byEmail.set(key, row);
        } else {
          const prevDate = (prev.webinars as { event_date?: string } | null)?.event_date ?? '';
          const curDate = (row.webinars as { event_date?: string } | null)?.event_date ?? '';
          if (curDate > prevDate || (curDate === prevDate && Number(row.watch_minutes) > Number(prev.watch_minutes))) {
            byEmail.set(key, row);
          }
        }
      }

      const masterRows = Array.from(byEmail.values()).sort(
        (a, b) =>
          Number(b.watch_minutes) - Number(a.watch_minutes) ||
          Number(b.lead_score) - Number(a.lead_score) ||
          Number(b.past_total_minutes) - Number(a.past_total_minutes)
      );

      return NextResponse.json({
        webinars: list,
        selectedWebinar: list[0],
        attendees: await attachConversationIds(supabase, accountId, masterRows),
      });
    }

    const selected =
      (requestedEventId ? list.find((w) => w.event_id === requestedEventId) : null) ?? list[0];

    const { data: attendees, error: aErr } = await supabase
      .from('webinar_attendees')
      .select('*')
      .eq('account_id', accountId)
      .eq('webinar_id', selected.id)
      .order('watch_minutes', { ascending: false })
      .order('lead_score', { ascending: false })
      .order('past_total_minutes', { ascending: false });

    if (aErr) {
      return NextResponse.json({ error: aErr.message }, { status: 500 });
    }

    return NextResponse.json({
      webinars: list,
      selectedWebinar: selected,
      attendees: await attachConversationIds(supabase, accountId, attendees ?? []),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as { attendee_id?: string } | null;
    if (!body?.attendee_id) {
      return NextResponse.json({ error: 'attendee_id is required' }, { status: 400 });
    }

    const { data: att, error: aErr } = await supabase
      .from('webinar_attendees')
      .select('id, phone, name, contact_id')
      .eq('id', body.attendee_id)
      .eq('account_id', accountId)
      .single();

    if (aErr || !att) {
      return NextResponse.json({ error: 'Attendee not found' }, { status: 404 });
    }

    const e164 = toE164(att.phone);
    if (!e164) {
      return NextResponse.json({ error: 'Attendee has no valid phone number' }, { status: 400 });
    }

    const resolved = await resolveConversationByPhone(supabase, accountId, e164, att.name || null);
    if (!att.contact_id) {
      await supabase
        .from('webinar_attendees')
        .update({ contact_id: resolved.contactId })
        .eq('id', att.id)
        .eq('account_id', accountId);
    }

    return NextResponse.json({
      conversation_id: resolved.conversationId,
      contact_id: resolved.contactId,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      id?: string;
      followup_status?: string;
      team_notes?: string;
      enrolled?: boolean;
      material_released?: boolean;
    } | null;

    if (!body?.id) {
      return NextResponse.json({ error: 'Attendee id is required' }, { status: 400 });
    }

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof body.followup_status === 'string') patch.followup_status = body.followup_status.trim();
    if (typeof body.team_notes === 'string') patch.team_notes = body.team_notes;
    if (typeof body.enrolled === 'boolean') patch.enrolled = body.enrolled;

    const { data, error } = await supabase
      .from('webinar_attendees')
      .update(patch)
      .eq('id', body.id)
      .eq('account_id', accountId)
      .select('*')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (typeof body.material_released === 'boolean') {
      let contactId = data.contact_id as string | null;
      if (!contactId && data.phone) {
        const e164 = toE164(data.phone as string);
        if (e164) {
          const resolved = await resolveConversationByPhone(supabase, accountId, e164, (data.name as string) || null);
          contactId = resolved.contactId;
          await supabase
            .from('webinar_attendees')
            .update({ contact_id: contactId })
            .eq('id', data.id);
        }
      }
      if (contactId) {
        if (body.material_released) {
          await ensureContactHasTag(supabase, accountId, contactId, 'MATERIAL_RELEASED');
        } else {
          const { data: matTag } = await supabase
            .from('tags')
            .select('id')
            .eq('account_id', accountId)
            .ilike('name', 'MATERIAL_RELEASED')
            .maybeSingle();
          if (matTag?.id) {
            await supabase
              .from('contact_tags')
              .delete()
              .eq('contact_id', contactId)
              .eq('tag_id', matTag.id);
          }
        }
      }
    }

    return NextResponse.json({ attendee: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}
