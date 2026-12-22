import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  applyStageTags,
  ensureStudentsPipeline,
  upsertContactCustomFields,
} from '@/lib/students/sync';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { sendTelegramMessage } from '@/lib/telegram/notify';

export const dynamic = 'force-dynamic';

function isAuthorized(request: Request): boolean {
  const expected = process.env.CRON_SECRET || process.env.AUTOMATION_CRON_SECRET;
  if (!expected) return true;
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const headerSecret = request.headers.get('x-cron-secret')?.trim() || '';
  const token = bearer || headerSecret;
  if (!token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Runs every 15 minutes to detect confirmed Abacus demo bookings whose
 * scheduled start_time passed >= 1 hour ago without a /d/[token] click
 * or manual Demo Joined / Demo Done update.
 * Automatically moves them to "Demo Not Joined" and applies DEMO_NOT_JOINED.
 */
export async function GET(request: Request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = supabaseAdmin();
  const now = Date.now();
  const cutoffIso = new Date(now - 25 * 60 * 1000).toISOString();
  const twentyFourHoursAgoIso = new Date(now - 24 * 60 * 60 * 1000).toISOString();

  const { data: bookings, error } = await db
    .from('calendar_bookings')
    .select('id, account_id, contact_id, title, start_time, product_service_id')
    .eq('status', 'confirmed')
    .lte('start_time', cutoffIso)
    .gte('start_time', twentyFourHoursAgoIso);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const processed: string[] = [];

  for (const b of bookings ?? []) {
    if (!b.contact_id || !b.account_id) continue;
    const isKidsDemo =
      b.product_service_id === 'ABACUS_KIDS' ||
      /abacus|kids|demo/i.test(b.title || '');
    if (!isKidsDemo) continue;

    const auditUserId = await resolveAuditUserId(db, b.account_id);
    const { pipelineId, stages } = await ensureStudentsPipeline(
      db,
      b.account_id,
      auditUserId
    );
    const notJoinedStage = stages.find((s) => s.name === 'Demo Not Joined');
    if (!notJoinedStage) continue;

    const [{ data: deal }, { data: customVals }, { data: ctags }, { data: contact }] =
      await Promise.all([
        db
          .from('deals')
          .select('id, stage_id')
          .eq('account_id', b.account_id)
          .eq('pipeline_id', pipelineId)
          .eq('contact_id', b.contact_id)
          .limit(1)
          .maybeSingle(),
        db
          .from('contact_custom_values')
          .select('value, custom_fields(field_name)')
          .eq('contact_id', b.contact_id),
        db
          .from('contact_tags')
          .select('tags(name)')
          .eq('contact_id', b.contact_id),
        db
          .from('contacts')
          .select('name, phone')
          .eq('id', b.contact_id)
          .maybeSingle(),
      ]);

    // Check if student already joined or progressed past Demo Booked
    const currentStageName = deal?.stage_id
      ? stages.find((s) => s.id === deal.stage_id)?.name
      : null;
    if (
      currentStageName &&
      ['Demo Joined', 'Demo Done', 'Demo Not Joined', 'Enrolled', 'Lost'].includes(
        currentStageName
      )
    ) {
      continue;
    }

    let demoJoinedAt = '';
    for (const cv of (customVals ?? []) as Array<{
      value: string;
      custom_fields: { field_name?: string } | Array<{ field_name?: string }> | null;
    }>) {
      const cf = Array.isArray(cv.custom_fields) ? cv.custom_fields[0] : cv.custom_fields;
      if (cf?.field_name?.toLowerCase() === 'demo joined at' && cv.value) {
        demoJoinedAt = cv.value.trim();
        break;
      }
    }
    if (demoJoinedAt) continue;

    const tagNames = ((ctags ?? []) as Array<{
      tags?: { name?: string } | Array<{ name?: string }> | null;
    }>)
      .map((r) => (Array.isArray(r.tags) ? r.tags[0]?.name : r.tags?.name))
      .filter(Boolean) as string[];

    if (
      tagNames.some(
        (t) =>
          t.toLowerCase() === 'demo_not_joined' ||
          t.toLowerCase() === 'demo_attended' ||
          t.toLowerCase() === 'goc_enrolled'
      )
    ) {
      continue;
    }

    // Move to Demo Not Joined & apply DEMO_NOT_JOINED + FOLLOW_UP_REQUIRED tags
    if (deal?.id) {
      await db
        .from('deals')
        .update({ stage_id: notJoinedStage.id, updated_at: new Date().toISOString() })
        .eq('id', deal.id);
    }

    await upsertContactCustomFields(db, b.account_id, b.contact_id, {
      'ERP Status': 'Demo Not Joined',
    });
    await applyStageTags(db, b.account_id, b.contact_id, 'Demo Not Joined');

    const istTime = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(b.start_time));

    try {
      await db.from('contact_notes').insert({
        account_id: b.account_id,
        contact_id: b.contact_id,
        user_id: auditUserId,
        author_type: 'agent',
        note_text: `⏰ Auto-marked Demo Not Joined (no link click or attendance 25m after ${istTime} IST slot)`,
      });
    } catch {
      // best-effort
    }

    const label = contact?.name || contact?.phone || b.title || b.contact_id;
    await sendTelegramMessage(
      `❌ Auto-tagged Demo Not Joined (25m past slot):\n• ${label} (${contact?.phone || 'no phone'})\n• Scheduled: ${istTime} IST\nTags added: DEMO_NOT_JOINED, FOLLOW_UP_REQUIRED`,
    );
    processed.push(label);
  }

  // Also nudge teachers if a student DID join >= 60 mins ago but no Demo Done feedback has been logged yet
  const feedbackNudges: string[] = [];
  try {
    const sixtyMinsAgo = now - 60 * 60 * 1000;
    const { data: joinedDeals } = await db
      .from('deals')
      .select('id, account_id, contact_id, title, updated_at, pipeline_stages!inner(name)')
      .eq('pipeline_stages.name', 'Demo Joined')
      .gte('updated_at', twentyFourHoursAgoIso);

    for (const jd of joinedDeals ?? []) {
      if (!jd.contact_id || !jd.account_id) continue;
      if (new Date(jd.updated_at).getTime() > sixtyMinsAgo) continue;

      const [{ data: doneNote }, { data: prevNudge }, { data: c }] = await Promise.all([
        db
          .from('contact_notes')
          .select('id')
          .eq('contact_id', jd.contact_id)
          .ilike('note_text', '%Demo Completed%')
          .limit(1)
          .maybeSingle(),
        db
          .from('ai_action_logs')
          .select('id')
          .eq('account_id', jd.account_id)
          .eq('contact_id', jd.contact_id)
          .eq('action', 'DEMO_FEEDBACK_NUDGE_SENT')
          .gte('created_at', twentyFourHoursAgoIso)
          .limit(1)
          .maybeSingle(),
        db.from('contacts').select('name, phone').eq('id', jd.contact_id).maybeSingle(),
      ]);

      if (doneNote?.id || prevNudge?.id) continue;

      const studentLabel = jd.title || c?.name || c?.phone || 'Student';
      await sendTelegramMessage(
        `📝 Teacher Feedback Pending (joined 1h+ ago):\n• ${studentLabel} (${c?.phone || 'no phone'})\n\nReply to this message with:\n1. Who took the demo?\n2. Score out of 10 + parent review\n[LeadPilot Demo Feedback: ${jd.contact_id}] [acc:${jd.account_id}]`,
      );
      await db.from('ai_action_logs').insert({
        account_id: jd.account_id,
        contact_id: jd.contact_id,
        action: 'DEMO_FEEDBACK_NUDGE_SENT',
        source: 'cron',
        details: { studentLabel },
      });
      feedbackNudges.push(studentLabel);
    }
  } catch (nudgeErr) {
    console.error('[demo-no-show] feedback nudge error:', nudgeErr);
  }

  return NextResponse.json({
    ok: true,
    checked: bookings?.length ?? 0,
    markedNotJoined: processed.length,
    students: processed,
    feedbackNudgesSent: feedbackNudges.length,
    feedbackNudges,
  });
}
