import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  applyStageTags,
  ensureContactHasTag,
  ensureStudentsPipeline,
  upsertContactCustomFields,
} from '@/lib/students/sync';

export const dynamic = 'force-dynamic';

const DEFAULT_ZOOM_URL =
  'https://us06web.zoom.us/j/86712473625?pwd=u8YwcALrd9oyvyLlSwoS8apgNMcB3o.1';

async function findStudentByToken(token: string) {
  const admin = supabaseAdmin();
  const { data: tokenRows } = await admin
    .from('contact_custom_values')
    .select('contact_id, custom_fields!inner(field_name)')
    .eq('value', token)
    .limit(5);

  const match = ((tokenRows ?? []) as Array<{
    contact_id: string;
    custom_fields:
      | { field_name?: string }
      | Array<{ field_name?: string }>
      | null;
  }>).find((r) => {
    const cf = Array.isArray(r.custom_fields)
      ? r.custom_fields[0]
      : r.custom_fields;
    return cf?.field_name?.toLowerCase() === 'demo join token';
  });

  if (!match?.contact_id) return null;

  const { data: contact } = await admin
    .from('contacts')
    .select(
      'id, account_id, user_id, name, contact_custom_values(value, custom_fields(field_name))'
    )
    .eq('id', match.contact_id)
    .maybeSingle();

  if (!contact) return null;

  const customMap: Record<string, string> = {};
  for (const cv of (contact.contact_custom_values ?? []) as Array<{
    value: string;
    custom_fields:
      | { field_name?: string }
      | Array<{ field_name?: string }>
      | null;
  }>) {
    const cf = Array.isArray(cv.custom_fields)
      ? cv.custom_fields[0]
      : cv.custom_fields;
    if (cf?.field_name && cv.value) {
      customMap[cf.field_name.trim().toLowerCase()] = cv.value;
    }
  }

  return { admin, contact, customMap };
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  const found = await findStudentByToken(token);
  if (!found) {
    return NextResponse.json(
      { error: 'Demo link not found or expired' },
      { status: 404 }
    );
  }

  return NextResponse.json({
    childName: found.customMap['child name'] || found.contact.name || 'Student',
    parentName: found.contact.name || '',
    demoDate: found.customMap['demo date'] || '',
    demoTime: found.customMap['demo time'] || '',
    assignedTeacher: found.customMap['assigned teacher'] || '',
  });
}

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  const found = await findStudentByToken(token);
  if (!found) {
    return NextResponse.json(
      { error: 'Demo link not found or expired' },
      { status: 404 }
    );
  }

  const { admin, contact, customMap } = found;
  const prevCount = Number.parseInt(customMap['demo join count'] || '0', 10);
  const nextCount = Number.isNaN(prevCount) ? 1 : prevCount + 1;
  const joinedAt = new Date().toISOString();

  await upsertContactCustomFields(admin, contact.account_id, contact.id, {
    'Demo Joined At': joinedAt,
    'Demo Join Count': String(nextCount),
    'ERP Status': 'Demo Joined',
  });

  const { pipelineId, stages } = await ensureStudentsPipeline(
    admin,
    contact.account_id,
    contact.user_id
  );
  const joinedStage = stages.find((s) => s.name === 'Demo Joined');
  if (joinedStage) {
    const { data: deal } = await admin
      .from('deals')
      .select('id, stage_id')
      .eq('account_id', contact.account_id)
      .eq('pipeline_id', pipelineId)
      .eq('contact_id', contact.id)
      .limit(1)
      .maybeSingle();

    const currentStage = stages.find((s) => s.id === deal?.stage_id)?.name;
    if (
      deal?.id &&
      (!currentStage ||
        currentStage === 'New Lead' ||
        currentStage === 'Demo Booked' ||
        currentStage === 'Demo Not Joined')
    ) {
      await admin
        .from('deals')
        .update({ stage_id: joinedStage.id, updated_at: joinedAt })
        .eq('id', deal.id);
    }
  }

  await Promise.all([
    ensureContactHasTag(admin, contact.account_id, contact.id, 'kids'),
    ensureContactHasTag(admin, contact.account_id, contact.id, 'joined_demo'),
    applyStageTags(admin, contact.account_id, contact.id, 'Demo Joined'),
  ]);

  return NextResponse.json({
    ok: true,
    zoomUrl: customMap['demo zoom url'] || DEFAULT_ZOOM_URL,
  });
}
