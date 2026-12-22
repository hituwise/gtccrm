import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { sendTelegramMessage } from '@/lib/telegram/notify';

export const dynamic = 'force-dynamic';

function isAuthorized(request: Request): boolean {
  const expected = process.env.CRON_SECRET || process.env.AUTOMATION_CRON_SECRET;
  if (!expected) return true; // allow if no secret configured
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const url = new URL(request.url);
  const slotParam = url.searchParams.get('slot');

  const now = new Date();
  const istDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const istHour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      hour: 'numeric',
      hour12: false,
    }).format(now)
  );
  const istDayShort = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
  }).format(now);

  const isAfternoon = slotParam === 'afternoon' || (!slotParam && istHour >= 13);

  const db = supabaseAdmin();
  const { data: acc } = await db
    .from('accounts')
    .select('id')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (!acc?.id) {
    return NextResponse.json({ ok: true, skipped: 'no_account' });
  }

  // Check if today's group demo timing was already recorded
  const { data: existingLog } = await db
    .from('ai_action_logs')
    .select('id, details')
    .eq('account_id', acc.id)
    .eq('action', 'DAILY_GROUP_DEMO_SET')
    .contains('details', { istDate })
    .limit(1)
    .maybeSingle();

  let sent = false;
  if (!existingLog?.id) {
    const message = isAfternoon
      ? [
          `⏰ Afternoon Reminder (${istDayShort}, ${istDate}):`,
          `Today's Group Demo Class timing & teacher are still not set.`,
          ``,
          `Please reply to this message with today's timing and teacher (e.g. "5:00 PM with Pinal" or "4 PM Shruti, 6 PM Tejaswi") so LeadPilot AI shares the exact slot with parents.`,
          ``,
          `[LeadPilot Daily Demo Check-in: ${istDate}]`,
        ].join('\n')
      : [
          `🌅 Good morning Team! (${istDayShort}, ${istDate})`,
          `What is today's Group Demo Class timing, and which teacher will take it?`,
          ``,
          `Reply to this message with the timing & teacher (e.g. "5:00 PM with Pinal" or "4 PM Shruti, 6 PM Tejaswi") and I'll update today's schedule automatically.`,
          ``,
          `[LeadPilot Daily Demo Check-in: ${istDate}]`,
        ].join('\n');

    sent = await sendTelegramMessage(message);
  }

  // At 10:00 AM IST morning run, also send today's scheduled Follow-up reminders
  let followupsSent = 0;
  if (!isAfternoon) {
    try {
      const [{ data: cfFollowups }, { data: planFollowups }] = await Promise.all([
        db
          .from('contact_custom_values')
          .select('contact_id, custom_fields!inner(field_name)')
          .eq('value', istDate),
        db
          .from('contact_payment_plans')
          .select('contact_id, plan_name, total_amount, paid_amount')
          .eq('account_id', acc.id)
          .eq('next_followup_date', istDate)
          .neq('status', 'cancelled'),
      ]);

      const followupIds = new Set<string>();
      for (const r of (cfFollowups ?? []) as Array<{
        contact_id: string;
        custom_fields: { field_name?: string } | Array<{ field_name?: string }>;
      }>) {
        const cf = Array.isArray(r.custom_fields) ? r.custom_fields[0] : r.custom_fields;
        if (cf?.field_name?.toLowerCase() === 'next followup date' && r.contact_id) {
          followupIds.add(r.contact_id);
        }
      }
      for (const p of planFollowups ?? []) {
        if (p.contact_id) followupIds.add(p.contact_id);
      }

      if (followupIds.size > 0) {
        const ids = Array.from(followupIds);
        const [{ data: contacts }, { data: notes }] = await Promise.all([
          db.from('contacts').select('id, name, phone').in('id', ids),
          db
            .from('contact_notes')
            .select('contact_id, note_text, created_at')
            .in('contact_id', ids)
            .order('created_at', { ascending: false }),
        ]);

        const latestNoteByContact = new Map<string, string>();
        for (const n of notes ?? []) {
          if (!latestNoteByContact.has(n.contact_id) && n.note_text) {
            latestNoteByContact.set(n.contact_id, n.note_text.replace(/\s+/g, ' ').slice(0, 90));
          }
        }

        const lines = (contacts ?? []).map((c) => {
          const note = latestNoteByContact.get(c.id);
          return `• ${c.name || c.phone || 'Student'} (${c.phone || 'no phone'})${note ? `\n  Note: ${note}` : ''}`;
        });

        if (lines.length > 0) {
          await sendTelegramMessage(
            `📞 Follow-ups Due Today (${istDate}):\n${lines.join('\n')}`,
          );
          followupsSent = lines.length;
        }
      }

      // Also send persistent 24h+ post-demo follow-up list until Enrolled or Lost
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { data: pendingDecisions } = await db
        .from('deals')
        .select('title, notes, updated_at, contact_id, pipeline_stages!inner(name), contacts(name, phone, lead_score)')
        .eq('account_id', acc.id)
        .in('pipeline_stages.name', ['Demo Joined', 'Demo Done', 'Demo Not Joined'])
        .lte('updated_at', twentyFourHoursAgo)
        .order('updated_at', { ascending: false })
        .limit(20);

      if (pendingDecisions && pendingDecisions.length > 0) {
        const sorted = [...pendingDecisions].sort((a, b) => {
          const ca = Array.isArray(a.contacts) ? a.contacts[0] : a.contacts;
          const cb = Array.isArray(b.contacts) ? b.contacts[0] : b.contacts;
          return Number(cb?.lead_score ?? 0) - Number(ca?.lead_score ?? 0);
        });
        const decisionLines = sorted.map((d) => {
          const c = Array.isArray(d.contacts) ? d.contacts[0] : d.contacts;
          const st = Array.isArray(d.pipeline_stages) ? d.pipeline_stages[0] : d.pipeline_stages;
          const scoreStr = c?.lead_score ? `${c.lead_score}%` : '—';
          const remark = d.notes ? ` — ${d.notes.replace(/\s+/g, ' ').slice(0, 75)}` : '';
          return `• [${st?.name || 'Demo'} | ${scoreStr}] ${d.title || c?.name || 'Student'} (${c?.phone || 'no phone'})${remark}`;
        });
        await sendTelegramMessage(
          `🔥 Pending Enrollment Follow-ups (24h+ since demo, awaiting Enrolled/Lost):\n${decisionLines.join('\n')}`,
        );
      }
    } catch (fErr) {
      console.error('[daily-demo-checkin] followup alert error:', fErr);
    }
  }

  return NextResponse.json({
    ok: true,
    sent,
    followupsSent,
    slot: isAfternoon ? 'afternoon' : 'morning',
    istDate,
  });
}
