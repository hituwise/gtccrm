import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { syncSheetSource, type SyncSummary } from '@/lib/sheets/sync';
import type { SheetLeadSource } from '@/types';

// Hobby caps at 60s; Pro allows more. Keep the value valid on both.
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

function isDue(source: SheetLeadSource, now = Date.now()): boolean {
  if (!source.last_synced_at) return true;
  const last = new Date(source.last_synced_at).getTime();
  if (Number.isNaN(last)) return true;
  const intervalMs = Math.max(5, source.sync_interval_minutes ?? 15) * 60_000;
  return now - last >= intervalMs;
}

async function runSources(
  sources: SheetLeadSource[],
  triggeredBy: 'manual' | 'cron'
): Promise<{
  processed: number;
  results: Array<{ sourceId: string; name: string; summary: SyncSummary }>;
}> {
  const results: Array<{
    sourceId: string;
    name: string;
    summary: SyncSummary;
  }> = [];
  for (const source of sources) {
    const summary = await syncSheetSource(source, { triggeredBy });
    results.push({ sourceId: source.id, name: source.name, summary });
  }
  return { processed: results.length, results };
}

// ============================================================
// POST /api/sheets/sync — "Sync now" from the dashboard
//
// Body: { source_id?: string }. Without an id, syncs every active
// source for the caller's account (cap 3 per request so a slow sheet
// can't blow the function budget).
// ============================================================
export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `sheets-sync:${userId}`,
      RATE_LIMITS.sheetsSync
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      source_id?: string;
    } | null;

    const admin = supabaseAdmin();
    let query = admin
      .from('sheet_lead_sources')
      .select('*')
      .eq('account_id', accountId);

    if (body?.source_id) {
      // An explicit id can be a paused source — "Sync now" is a manual
      // override and should still work while auto-sync is off.
      query = query.eq('id', body.source_id);
    } else {
      query = query.eq('is_active', true);
    }

    const { data, error } = await query.order('created_at', {
      ascending: true,
    });
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const sources = ((data ?? []) as SheetLeadSource[]).slice(
      0,
      body?.source_id ? 1 : 3
    );
    if (sources.length === 0) {
      return NextResponse.json(
        { error: 'No active sheet sources to sync.' },
        { status: 404 }
      );
    }

    const result = await runSources(sources, 'manual');
    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}

// ============================================================
// GET /api/sheets/sync — cron entrypoint
//
// Hit by Vercel Cron (daily on Hobby) or an external pinger every few
// minutes. Only sources whose sync interval has elapsed run — append
// `?force=1` to skip that gate and sync every active source immediately
// (used by a faster pinger and by the "did it land?" check; still
// requires the cron secret).
// ============================================================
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

  const admin = supabaseAdmin();
  const { data, error } = await admin
    .from('sheet_lead_sources')
    .select('*')
    .eq('is_active', true)
    .order('last_synced_at', { ascending: true, nullsFirst: true })
    .limit(20);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const force = new URL(request.url).searchParams.get('force') === '1';
  const due = (
    force ? (data ?? []) : ((data ?? []) as SheetLeadSource[]).filter((s) => isDue(s))
  ).slice(0, 5) as SheetLeadSource[];
  if (due.length === 0) {
    return NextResponse.json({ processed: 0, results: [] });
  }

  const result = await runSources(due, 'cron');
  return NextResponse.json(result);
}
