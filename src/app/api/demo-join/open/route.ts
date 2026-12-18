import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { normalizeSheetPhone } from '@/lib/sheets/phone';
import {
  applyStageTags,
  upsertContactCustomFields,
  upsertStudentFromExternal,
} from '@/lib/students/sync';

export const dynamic = 'force-dynamic';

const DEFAULT_ZOOM_URL =
  'https://us06web.zoom.us/j/86712473625?pwd=u8YwcALrd9oyvyLlSwoS8apgNMcB3o.1';

/**
 * POST /api/demo-join/open
 *
 * Public endpoint for the open WhatsApp-group demo link (`/join-demo`).
 * Accepts only `childName` and `phone`, creates/updates the student in
 * LeadPilot under `Demo Joined`, and returns the live Zoom URL.
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      childName?: string;
      phone?: string;
      teacher?: string;
    } | null;

    const childName = body?.childName?.trim();
    const rawPhone = body?.phone?.trim();
    if (!childName || !rawPhone) {
      return NextResponse.json(
        { error: 'Please enter both Child Name and Phone Number.' },
        { status: 400 },
      );
    }

    const norm = normalizeSheetPhone(rawPhone, 'IN');
    if (!norm.phone) {
      return NextResponse.json(
        { error: norm.reason || 'Please enter a valid 10-digit WhatsApp/Phone number.' },
        { status: 400 },
      );
    }
    const e164Phone = norm.phone.startsWith('+') ? norm.phone : `+${norm.phone}`;

    const admin = supabaseAdmin();
    let accountId: string | null = null;
    const { data: cfg } = await admin
      .from('ai_configs')
      .select('account_id')
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();
    accountId = (cfg?.account_id as string) ?? null;

    if (!accountId) {
      const { data: acc } = await admin
        .from('accounts')
        .select('id')
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      accountId = (acc?.id as string) ?? null;
    }

    if (!accountId) {
      return NextResponse.json(
        { error: 'LeadPilot account not configured.' },
        { status: 500 },
      );
    }

    const todayIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
    }).format(new Date());

    const result = await upsertStudentFromExternal(admin, accountId, {
      phone: e164Phone,
      childName,
      parentName: childName,
      stage: 'Demo Joined',
      demoDate: todayIst,
      assignedTeacher: body?.teacher?.trim() || undefined,
      notes: 'Joined via Open Group Demo Link (/join-demo)',
    });

    await upsertContactCustomFields(admin, accountId, result.contactId, {
      'Demo Joined At': new Date().toISOString(),
      'ERP Status': 'Demo Joined',
    });

    await applyStageTags(admin, accountId, result.contactId, 'Demo Joined').catch(
      () => {},
    );

    return NextResponse.json({
      ok: true,
      contactId: result.contactId,
      dealId: result.dealId,
      zoomUrl: DEFAULT_ZOOM_URL,
    });
  } catch (err) {
    console.error('[demo-join/open] error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Could not join demo' },
      { status: 500 },
    );
  }
}
