import type { SupabaseClient } from '@supabase/supabase-js';

import {
  findOrCreateContact,
  resolveAuditUserId,
} from '@/lib/api/v1/contacts';
import { addContactTagAndDispatch } from '@/lib/contacts/tag-events';

export const STUDENT_STAGES = [
  { name: 'New Lead', color: '#6366f1' },
  { name: 'Demo Booked', color: '#3b82f6' },
  { name: 'Demo Joined', color: '#06b6d4' },
  { name: 'Demo Done', color: '#10b981' },
  { name: 'Demo Not Joined', color: '#f97316' },
  { name: 'Enrolled', color: '#22c55e' },
  { name: 'Lost', color: '#ef4444' },
] as const;

export type StudentStageName = (typeof STUDENT_STAGES)[number]['name'];

const STAGE_TAGS: Record<string, string[]> = {
  'New Lead': ['goc_nurture'],
  'Demo Booked': ['DEMO_BOOKED'],
  'Demo Joined': ['DEMO_ATTENDED'],
  'Demo Done': ['DEMO_ATTENDED', 'ENROLLMENT_INTEREST'],
  'Demo Not Joined': ['DEMO_NOT_JOINED', 'FOLLOW_UP_REQUIRED'],
  Enrolled: ['goc_enrolled'],
  Lost: ['COLD_LEAD'],
};

const STUDENT_AUTO_PULL_TAGS = new Set([
  'abacus_kids_interest',
  'demo_requested',
  'goc_nurture',
]);

export function normalizeStageName(raw?: string | null): StudentStageName {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'demo booked' || val === 'demo_booked') return 'Demo Booked';
  if (val === 'demo joined' || val === 'demo_joined') return 'Demo Joined';
  if (val === 'demo done' || val === 'demo_done') return 'Demo Done';
  if (val === 'demo not joined' || val === 'demo_not_joined') {
    return 'Demo Not Joined';
  }
  if (val === 'enrolled' || val === 'won') return 'Enrolled';
  if (val === 'lost' || val === 'unqualified') return 'Lost';
  return 'New Lead';
}

export async function ensureStudentsPipeline(
  db: SupabaseClient,
  accountId: string,
  userId: string
): Promise<{
  pipelineId: string;
  stages: Array<{ id: string; name: string; position: number; color: string | null }>;
}> {
  const { data: existing } = await db
    .from('pipelines')
    .select('id')
    .eq('account_id', accountId)
    .eq('name', 'Students')
    .limit(1)
    .maybeSingle();

  let pipelineId = existing?.id as string | undefined;

  if (!pipelineId) {
    const { data: created, error } = await db
      .from('pipelines')
      .insert({ account_id: accountId, user_id: userId, name: 'Students' })
      .select('id')
      .single();
    if (error || !created) {
      throw new Error(error?.message || 'Failed to create Students pipeline');
    }
    pipelineId = created.id as string;
  }

  const { data: stageRows } = await db
    .from('pipeline_stages')
    .select('id, name, position, color')
    .eq('pipeline_id', pipelineId)
    .order('position', { ascending: true });

  const existingStages = (stageRows ?? []) as Array<{
    id: string;
    name: string;
    position: number;
    color: string | null;
  }>;

  const byName = new Map(existingStages.map((s) => [s.name.toLowerCase(), s]));
  const missing = STUDENT_STAGES.map((st, idx) => ({ ...st, position: idx })).filter(
    (st) => !byName.has(st.name.toLowerCase())
  );

  if (missing.length > 0) {
    await db.from('pipeline_stages').insert(
      missing.map((st) => ({
        pipeline_id: pipelineId,
        name: st.name,
        position: st.position,
        color: st.color,
      }))
    );
    const { data: reloaded } = await db
      .from('pipeline_stages')
      .select('id, name, position, color')
      .eq('pipeline_id', pipelineId)
      .order('position', { ascending: true });
    return {
      pipelineId,
      stages: (reloaded ?? []) as Array<{
        id: string;
        name: string;
        position: number;
        color: string | null;
      }>,
    };
  }

  return { pipelineId, stages: existingStages };
}

export async function upsertContactCustomFields(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  fields: Record<string, string | undefined | null>
): Promise<void> {
  const entries = Object.entries(fields).filter(
    ([, val]) => typeof val === 'string' && val.trim().length > 0
  ) as Array<[string, string]>;
  if (entries.length === 0) return;

  const { data: defs } = await db
    .from('custom_fields')
    .select('id, field_name')
    .eq('account_id', accountId);

  const defByName = new Map<string, string>(
    ((defs ?? []) as Array<{ id: string; field_name: string }>).map((d) => [
      d.field_name.trim().toLowerCase(),
      d.id,
    ])
  );

  for (const [fieldName, value] of entries) {
    const fieldId = defByName.get(fieldName.trim().toLowerCase());
    if (!fieldId) continue;

    const { data: existingVal } = await db
      .from('contact_custom_values')
      .select('id')
      .eq('contact_id', contactId)
      .eq('custom_field_id', fieldId)
      .maybeSingle();

    if (existingVal?.id) {
      await db
        .from('contact_custom_values')
        .update({ value: value.trim() })
        .eq('id', existingVal.id);
    } else {
      await db.from('contact_custom_values').insert({
        contact_id: contactId,
        custom_field_id: fieldId,
        value: value.trim(),
      });
    }
  }
}

export async function applyStageTags(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  stageName: StudentStageName
): Promise<void> {
  const tagNames = STAGE_TAGS[stageName] ?? [];
  if (tagNames.length === 0) return;

  const { data: tags } = await db
    .from('tags')
    .select('id, name')
    .eq('account_id', accountId);

  const byLower = new Map<string, string>(
    ((tags ?? []) as Array<{ id: string; name: string }>).map((t) => [
      t.name.trim().toLowerCase(),
      t.id,
    ])
  );

  // Never send demo booking/nurture messages if contact is already goc_enrolled
  if (stageName !== 'Enrolled') {
    const enrolledTagId = byLower.get('goc_enrolled');
    if (enrolledTagId) {
      const { data: hasEnrolled } = await db
        .from('contact_tags')
        .select('id')
        .eq('contact_id', contactId)
        .eq('tag_id', enrolledTagId)
        .maybeSingle();
      if (hasEnrolled?.id) return;
    }
  }

  for (const tagName of tagNames) {
    const tagId = byLower.get(tagName.toLowerCase());
    if (!tagId) continue;
    await addContactTagAndDispatch({ db, accountId, contactId, tagId });
  }
}

export interface UpsertStudentInput {
  phone: string;
  parentName?: string;
  email?: string;
  childName?: string;
  childAge?: string;
  city?: string;
  preferredSchedule?: string;
  stage?: string;
  demoDate?: string;
  demoTime?: string;
  assignedTeacher?: string;
  erpLeadId?: string;
  notes?: string;
  dispatchStageTags?: boolean;
}

export async function upsertStudentFromExternal(
  db: SupabaseClient,
  accountId: string,
  input: UpsertStudentInput
): Promise<{ contactId: string; dealId: string; stage: StudentStageName; created: boolean }> {
  const auditUserId = await resolveAuditUserId(db, accountId);

  const { id: contactId } = await findOrCreateContact(db, accountId, auditUserId, {
    phone: input.phone,
    name: input.parentName,
    email: input.email,
  });

  const stageName = normalizeStageName(input.stage);
  const { pipelineId, stages } = await ensureStudentsPipeline(db, accountId, auditUserId);
  const targetStage = stages.find((s) => s.name === stageName) ?? stages[0];

  await upsertContactCustomFields(db, accountId, contactId, {
    'Child Name': input.childName,
    'Child Age': input.childAge,
    City: input.city,
    'Preferred Schedule': input.preferredSchedule,
    'Demo Date': input.demoDate,
    'Demo Time': input.demoTime,
    'Assigned Teacher': input.assignedTeacher,
    'ERP Lead ID': input.erpLeadId,
    'ERP Status': stageName,
  });

  const { data: existingDeal } = await db
    .from('deals')
    .select('id, title, notes')
    .eq('account_id', accountId)
    .eq('pipeline_id', pipelineId)
    .eq('contact_id', contactId)
    .limit(1)
    .maybeSingle();

  const displayTitle =
    input.childName?.trim() || input.parentName?.trim() || input.phone.trim();
  const dealStatus =
    stageName === 'Enrolled' ? 'won' : stageName === 'Lost' ? 'lost' : 'open';

  let dealId: string;
  let created = false;

  if (existingDeal?.id) {
    dealId = existingDeal.id as string;
    await db
      .from('deals')
      .update({
        stage_id: targetStage.id,
        status: dealStatus,
        title: input.childName?.trim() ? input.childName.trim() : existingDeal.title,
        notes: input.notes?.trim() ? input.notes.trim() : existingDeal.notes,
        updated_at: new Date().toISOString(),
      })
      .eq('id', dealId);
  } else {
    created = true;
    const { data: inserted, error } = await db
      .from('deals')
      .insert({
        account_id: accountId,
        user_id: auditUserId,
        pipeline_id: pipelineId,
        stage_id: targetStage.id,
        contact_id: contactId,
        title: displayTitle,
        value: 0,
        currency: 'INR',
        status: dealStatus,
        notes: input.notes?.trim() || null,
      })
      .select('id')
      .single();
    if (error || !inserted) {
      throw new Error(error?.message || 'Failed to create student deal');
    }
    dealId = inserted.id as string;
  }

  if (input.dispatchStageTags !== false) {
    await applyStageTags(db, accountId, contactId, stageName);
  }

  return { contactId, dealId, stage: stageName, created };
}

export async function ensureStudentForInterestTag(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  tagName: string
): Promise<void> {
  if (!STUDENT_AUTO_PULL_TAGS.has(tagName.trim().toLowerCase())) return;

  const auditUserId = await resolveAuditUserId(db, accountId);
  const { pipelineId, stages } = await ensureStudentsPipeline(db, accountId, auditUserId);

  const { data: existingDeal } = await db
    .from('deals')
    .select('id')
    .eq('account_id', accountId)
    .eq('pipeline_id', pipelineId)
    .eq('contact_id', contactId)
    .limit(1)
    .maybeSingle();

  if (existingDeal?.id) return;

  const { data: contact } = await db
    .from('contacts')
    .select('name, phone')
    .eq('id', contactId)
    .maybeSingle();

  const { data: customVals } = await db
    .from('contact_custom_values')
    .select('value, custom_fields(field_name)')
    .eq('contact_id', contactId);

  let childName = '';
  for (const row of (customVals ?? []) as Array<{
    value: string;
    custom_fields: { field_name?: string } | Array<{ field_name?: string }> | null;
  }>) {
    const cf = Array.isArray(row.custom_fields)
      ? row.custom_fields[0]
      : row.custom_fields;
    if (cf?.field_name?.toLowerCase() === 'child name' && row.value) {
      childName = row.value.trim();
      break;
    }
  }

  const firstStage = stages[0];
  if (!firstStage) return;

  await db.from('deals').insert({
    account_id: accountId,
    user_id: auditUserId,
    pipeline_id: pipelineId,
    stage_id: firstStage.id,
    contact_id: contactId,
    title: childName || (contact?.name as string) || (contact?.phone as string) || 'Student Lead',
    value: 0,
    currency: 'INR',
    status: 'open',
    notes: `Auto-added from WhatsApp tag: ${tagName}`,
  });
}
