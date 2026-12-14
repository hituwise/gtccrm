import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
import {
  claimBroadcastDelivery,
  markBroadcastSending,
  planBroadcastResume,
  releaseBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/**
 * GET /api/broadcasts/cron
 *
 * Claims and delivers any `status = 'scheduled'` broadcasts whose
 * `scheduled_at <= now()`, so scheduled API/dashboard broadcasts run
 * in the cloud even when the user's PC is off.
 */
export async function GET(request: Request) {
  const expected =
    process.env.SHEETS_CRON_SECRET ||
    process.env.AUTOMATION_CRON_SECRET ||
    process.env.CRON_SECRET;

  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }

  const authHeader = request.headers.get('authorization') ?? '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const supplied = request.headers.get('x-cron-secret') || bearer;

  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = supabaseAdmin();
  const nowIso = new Date().toISOString();
  const { data: due, error } = await db
    .from('broadcasts')
    .select('id, account_id, name')
    .eq('status', 'scheduled')
    .lte('scheduled_at', nowIso)
    .order('scheduled_at', { ascending: true })
    .limit(20);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  if (!due || due.length === 0) {
    return NextResponse.json({ processed: 0, results: [] });
  }

  const results: Array<{ id: string; name: string; sent: number; error?: string }> =
    [];

  for (const b of due) {
    const claimed = await claimBroadcastDelivery(db, b.account_id, b.id);
    if (!claimed) continue;

    try {
      const resumed = await planBroadcastResume(db, b.account_id, b.id, 'pending');
      await markBroadcastSending(db, b.id);
      if (resumed.plan.planned.length > 0) {
        await deliverBroadcast(db, resumed.plan);
      }
      results.push({
        id: b.id,
        name: b.name,
        sent: resumed.plan.planned.length,
      });
    } catch (err) {
      results.push({
        id: b.id,
        name: b.name,
        sent: 0,
        error: err instanceof Error ? err.message : 'Unknown error',
      });
    } finally {
      await releaseBroadcastDelivery(db, b.id);
    }
  }

  return NextResponse.json({ processed: results.length, results });
}
