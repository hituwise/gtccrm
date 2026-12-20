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

  if (existingLog?.id) {
    return NextResponse.json({
      ok: true,
      skipped: 'already_set_today',
      istDate,
    });
  }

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

  const sent = await sendTelegramMessage(message);

  return NextResponse.json({
    ok: true,
    sent,
    slot: isAfternoon ? 'afternoon' : 'morning',
    istDate,
  });
}
