import { randomBytes } from 'node:crypto';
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
  'Demo Joined': [],
  'Demo Done': ['DEMO_ATTENDED', 'ENROLLMENT_INTEREST'],
  'Demo Not Joined': ['DEMO_NOT_JOINED', 'FOLLOW_UP_REQUIRED'],
  Enrolled: ['goc_enrolled'],
  Lost: ['COLD_LEAD'],
};

export type StudentPipelineMode = 'online' | 'local';

const LOCAL_AUTO_PULL_TAGS = new Set([
  'local_lead',
  'local_nurture',
]);

const STUDENT_AUTO_PULL_TAGS = new Set([
  'abacus_kids_interest',
  'demo_requested',
  'goc_nurture',
]);

function getPipelineNameForMode(mode: StudentPipelineMode = 'online'): string {
  return mode === 'local' ? 'Local' : 'Students';
}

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
  userId: string,
  mode: StudentPipelineMode = 'online'
): Promise<{
  pipelineId: string;
  stages: Array<{ id: string; name: string; position: number; color: string | null }>;
}> {
  const pipelineName = getPipelineNameForMode(mode);
  const { data: existing } = await db
    .from('pipelines')
    .select('id')
    .eq('account_id', accountId)
    .eq('name', pipelineName)
    .limit(1)
    .maybeSingle();

  let pipelineId = existing?.id as string | undefined;

  if (!pipelineId) {
    const { data: created, error } = await db
      .from('pipelines')
      .insert({ account_id: accountId, user_id: userId, name: pipelineName })
      .select('id')
      .single();
    if (error || !created) {
      throw new Error(error?.message || `Failed to create ${pipelineName} pipeline`);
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
    const lowerName = fieldName.trim().toLowerCase();
    let fieldId = defByName.get(lowerName);
    if (!fieldId && (lowerName === 'next followup date' || lowerName === 'centre')) {
      const { data: createdField } = await db
        .from('custom_fields')
        .insert({
          account_id: accountId,
          user_id: await resolveAuditUserId(db, accountId),
          field_name: fieldName.trim(),
          field_type: 'text',
        })
        .select('id')
        .single();
      if (createdField?.id) {
        fieldId = createdField.id;
        defByName.set(lowerName, fieldId);
      }
    }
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
  stageName: StudentStageName,
  mode: StudentPipelineMode = 'online'
): Promise<void> {
  if (mode === 'local') return;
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
    let tagId = byLower.get(tagName.toLowerCase());
    if (!tagId) {
      const { data: createdTag } = await db
        .from('tags')
        .insert({ account_id: accountId, name: tagName, color: '#10b981' })
        .select('id')
        .single();
      tagId = createdTag?.id as string | undefined;
      if (tagId) byLower.set(tagName.toLowerCase(), tagId);
    }
    if (!tagId) continue;
    await addContactTagAndDispatch({ db, accountId, contactId, tagId });
  }
}

/**
 * Moves a student's deal (in Students or Local pipeline, creating one in Students
 * if missing) to "Demo Done" and applies Demo Done stage tags (DEMO_ATTENDED,
 * ENROLLMENT_INTEREST).
 */
export async function moveStudentToDemoDone(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  opts?: { note?: string; displayName?: string }
): Promise<void> {
  const auditUserId = await resolveAuditUserId(db, accountId);
  const nowIso = new Date().toISOString();

  const [onlinePipe, localPipe] = await Promise.all([
    ensureStudentsPipeline(db, accountId, auditUserId, 'online'),
    ensureStudentsPipeline(db, accountId, auditUserId, 'local'),
  ]);

  const [{ data: onlineDeal }, { data: localDeal }] = await Promise.all([
    db
      .from('deals')
      .select('id, stage_id')
      .eq('account_id', accountId)
      .eq('pipeline_id', onlinePipe.pipelineId)
      .eq('contact_id', contactId)
      .limit(1)
      .maybeSingle(),
    db
      .from('deals')
      .select('id, stage_id')
      .eq('account_id', accountId)
      .eq('pipeline_id', localPipe.pipelineId)
      .eq('contact_id', contactId)
      .limit(1)
      .maybeSingle(),
  ]);

  const targetPipe = localDeal?.id && !onlineDeal?.id ? localPipe : onlinePipe;
  const targetDeal = localDeal?.id && !onlineDeal?.id ? localDeal : onlineDeal;
  const doneStage = targetPipe.stages.find((s) => s.name === 'Demo Done');

  if (targetDeal?.id && doneStage) {
    const curStage = targetPipe.stages.find((s) => s.id === targetDeal.stage_id)?.name;
    const patch: Record<string, unknown> = { updated_at: nowIso };
    if (
      !curStage ||
      ['New Lead', 'Demo Booked', 'Demo Joined', 'Demo Not Joined'].includes(curStage)
    ) {
      patch.stage_id = doneStage.id;
    }
    if (opts?.note) patch.notes = opts.note;
    await db.from('deals').update(patch).eq('id', targetDeal.id);
  } else if (!targetDeal?.id && doneStage) {
    let title = opts?.displayName?.trim() || '';
    if (!title) {
      const { data: c } = await db
        .from('contacts')
        .select('name, phone')
        .eq('id', contactId)
        .maybeSingle();
      title = c?.name || c?.phone || 'Student';
    }
    await db.from('deals').insert({
      account_id: accountId,
      user_id: auditUserId,
      pipeline_id: onlinePipe.pipelineId,
      stage_id: doneStage.id,
      contact_id: contactId,
      title,
      value: 0,
      currency: 'INR',
      status: 'open',
      notes: opts?.note || null,
    });
  }

  await applyStageTags(db, accountId, contactId, 'Demo Done', 'online');
}

export interface UpsertStudentInput {
  phone: string;
  parentName?: string;
  email?: string;
  childName?: string;
  childAge?: string;
  city?: string;
  centre?: string;
  preferredSchedule?: string;
  stage?: string;
  demoDate?: string;
  demoTime?: string;
  assignedTeacher?: string;
  erpLeadId?: string;
  notes?: string;
  dispatchStageTags?: boolean;
  mode?: StudentPipelineMode;
}

export async function upsertStudentFromExternal(
  db: SupabaseClient,
  accountId: string,
  input: UpsertStudentInput
): Promise<{ contactId: string; dealId: string; stage: StudentStageName; created: boolean }> {
  const auditUserId = await resolveAuditUserId(db, accountId);
  const mode: StudentPipelineMode = input.mode === 'local' ? 'local' : 'online';

  const { id: contactId } = await findOrCreateContact(db, accountId, auditUserId, {
    phone: input.phone,
    name: input.parentName,
    email: input.email,
  });

  const stageName = normalizeStageName(input.stage);
  const { pipelineId, stages } = await ensureStudentsPipeline(db, accountId, auditUserId, mode);
  const targetStage = stages.find((s) => s.name === stageName) ?? stages[0];

  await upsertContactCustomFields(db, accountId, contactId, {
    'Child Name': input.childName,
    'Child Age': input.childAge,
    City: input.city,
    Centre: input.centre,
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

  if (mode === 'local') {
    await ensureContactHasTag(db, accountId, contactId, 'local_lead');
  } else if (input.dispatchStageTags !== false) {
    await applyStageTags(db, accountId, contactId, stageName, mode);
  }

  return { contactId, dealId, stage: stageName, created };
}

export async function ensureContactHasTag(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  tagName: string
): Promise<void> {
  const { data: existingTag } = await db
    .from('tags')
    .select('id')
    .eq('account_id', accountId)
    .ilike('name', tagName)
    .limit(1)
    .maybeSingle();

  let tagId = existingTag?.id as string | undefined;
  if (!tagId) {
    const { data: createdTag } = await db
      .from('tags')
      .insert({ account_id: accountId, name: tagName, color: '#0ea5e9' })
      .select('id')
      .single();
    tagId = createdTag?.id as string | undefined;
  }
  if (!tagId) return;

  await db
    .from('contact_tags')
    .upsert({ contact_id: contactId, tag_id: tagId }, { onConflict: 'contact_id,tag_id' });
}

export async function transferStudentMode(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  dealId: string,
  targetMode: StudentPipelineMode
): Promise<{ dealId: string; pipelineId: string; stage: StudentStageName; mode: StudentPipelineMode }> {
  const { data: deal, error: dealErr } = await db
    .from('deals')
    .select('id, contact_id, pipeline_id, stage_id')
    .eq('id', dealId)
    .eq('account_id', accountId)
    .single();

  if (dealErr || !deal) {
    throw new Error('Lead not found');
  }

  let currentStageName: StudentStageName = 'New Lead';
  if (deal.stage_id) {
    const { data: currentStage } = await db
      .from('pipeline_stages')
      .select('name')
      .eq('id', deal.stage_id)
      .maybeSingle();
    if (currentStage?.name) {
      currentStageName = normalizeStageName(currentStage.name as string);
    }
  }

  const { pipelineId: targetPipelineId, stages: targetStages } =
    await ensureStudentsPipeline(db, accountId, userId, targetMode);
  const targetStage =
    targetStages.find((s) => s.name === currentStageName) ?? targetStages[0];
  if (!targetStage) {
    throw new Error('Target pipeline has no stages');
  }

  const { error: updateErr } = await db
    .from('deals')
    .update({
      pipeline_id: targetPipelineId,
      stage_id: targetStage.id,
      updated_at: new Date().toISOString(),
    })
    .eq('id', dealId)
    .eq('account_id', accountId);

  if (updateErr) {
    throw new Error(updateErr.message);
  }

  if (deal.contact_id) {
    const { data: allTags } = await db
      .from('tags')
      .select('id, name')
      .eq('account_id', accountId);

    const tagIdByLower = new Map<string, string>(
      ((allTags ?? []) as Array<{ id: string; name: string }>).map((t) => [
        t.name.trim().toLowerCase(),
        t.id,
      ])
    );

    if (targetMode === 'online') {
      const removeIds = ['local_lead', 'local_nurture']
        .map((n) => tagIdByLower.get(n))
        .filter((id): id is string => Boolean(id));
      if (removeIds.length > 0) {
        await db
          .from('contact_tags')
          .delete()
          .eq('contact_id', deal.contact_id)
          .in('tag_id', removeIds);
      }
      await ensureContactHasTag(db, accountId, deal.contact_id, 'goc_nurture');
    } else {
      const removeIds = ['goc_nurture']
        .map((n) => tagIdByLower.get(n))
        .filter((id): id is string => Boolean(id));
      if (removeIds.length > 0) {
        await db
          .from('contact_tags')
          .delete()
          .eq('contact_id', deal.contact_id)
          .in('tag_id', removeIds);
      }
      await ensureContactHasTag(db, accountId, deal.contact_id, 'local_lead');
    }
  }

  return {
    dealId,
    pipelineId: targetPipelineId,
    stage: normalizeStageName(targetStage.name),
    mode: targetMode,
  };
}

export async function ensureStudentForInterestTag(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  tagName: string
): Promise<void> {
  const lowerTag = tagName.trim().toLowerCase();
  const isLocalTag = LOCAL_AUTO_PULL_TAGS.has(lowerTag);
  const isOnlineTag = STUDENT_AUTO_PULL_TAGS.has(lowerTag);
  if (!isLocalTag && !isOnlineTag) return;

  const auditUserId = await resolveAuditUserId(db, accountId);

  if (isOnlineTag && !isLocalTag) {
    // Keep local leads isolated from the Online Students pipeline
    const { data: localPipe } = await db
      .from('pipelines')
      .select('id')
      .eq('account_id', accountId)
      .eq('name', 'Local')
      .limit(1)
      .maybeSingle();
    if (localPipe?.id) {
      const { data: localDeal } = await db
        .from('deals')
        .select('id')
        .eq('account_id', accountId)
        .eq('pipeline_id', localPipe.id)
        .eq('contact_id', contactId)
        .limit(1)
        .maybeSingle();
      if (localDeal?.id) return;
    }

    // Only auto-add to Students tab if the contact is actually about a child/kids demo
    // (keep GTC / webinar / general leads in Inbox & Webinars unless they ask about a child)
    const [{ data: cTags }, { data: cVals }, { data: conv }] = await Promise.all([
      db.from('contact_tags').select('tags(name)').eq('contact_id', contactId),
      db.from('contact_custom_values').select('value, custom_fields(field_name)').eq('contact_id', contactId),
      db
        .from('conversations')
        .select('id')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    const existingTagNames = ((cTags ?? []) as Array<{ tags: { name?: string } | Array<{ name?: string }> | null }>)
      .map((r) => (Array.isArray(r.tags) ? r.tags[0]?.name : r.tags?.name) ?? '')
      .map((n) => n.trim().toLowerCase());

    const isGtcOrWebinarLead = existingTagNames.some((n) =>
      /^(?:gtc_nurture|gtc_interest|gtc_webinar|gtc_membership_offer|gtc_enrollment_interest|gtc_1999_paid|gtc_full_paid|gtc_payment_verified)/.test(n)
    );

    const hasChildField = ((cVals ?? []) as Array<{ value?: string; custom_fields: { field_name?: string } | Array<{ field_name?: string }> | null }>).some(
      (r) => {
        const cf = Array.isArray(r.custom_fields) ? r.custom_fields[0] : r.custom_fields;
        const fn = cf?.field_name?.trim().toLowerCase();
        return (fn === 'child name' || fn === 'child age') && Boolean(r.value?.trim());
      }
    );

    let hasChildMessageIntent = false;
    let hasTeacherTrainingDemoOnly = false;
    if (!hasChildField && conv?.id) {
      const { data: recentMsgs } = await db
        .from('messages')
        .select('content_text')
        .eq('conversation_id', conv.id)
        .eq('sender_type', 'customer')
        .order('created_at', { ascending: false })
        .limit(5);
      const joined = (recentMsgs ?? []).map((m) => m.content_text || '').join(' ');
      hasChildMessageIntent = /\b(?:child|kid|kids|son|daughter|bacha|bachche|bachcha|bete|beti|yr|year|years|age|std|grade|goc|kids\s+demo|demo\s+for\s+my)\b/i.test(
        joined
      );
      hasTeacherTrainingDemoOnly =
        /\b(?:teacher\s*training|gtc|academy|trainer|demo\s*video)\b/i.test(joined) &&
        !hasChildMessageIntent;
    }

    if (hasTeacherTrainingDemoOnly) {
      return;
    }
    if (isGtcOrWebinarLead && !hasChildField && !hasChildMessageIntent) {
      return;
    }
    if (!hasChildField && !hasChildMessageIntent) {
      return;
    }
  }

  const mode: StudentPipelineMode = isLocalTag ? 'local' : 'online';
  const { pipelineId, stages } = await ensureStudentsPipeline(
    db,
    accountId,
    auditUserId,
    mode
  );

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

function formatIsoToDateAndTime(isoStr: string, timezone: string = 'Asia/Kolkata'): {
  demoDate: string;
  demoTime: string;
} {
  const d = new Date(isoStr);
  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d); // YYYY-MM-DD
  const timePart = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(d); // e.g. "5:00 PM"
  return { demoDate: dateParts, demoTime: timePart };
}

function parseDateAndTimeToIso(
  demoDate: string,
  demoTime: string
): { startTime: string; endTime: string } | null {
  const dateMatch = demoDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) return null;

  let hour = 11;
  let minute = 0;
  const ampm = demoTime.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  const mil = demoTime.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (ampm) {
    hour = parseInt(ampm[1], 10);
    minute = ampm[2] ? parseInt(ampm[2], 10) : 0;
    const mer = ampm[3].toLowerCase();
    if (mer === 'pm' && hour < 12) hour += 12;
    if (mer === 'am' && hour === 12) hour = 0;
  } else if (mil) {
    hour = parseInt(mil[1], 10);
    minute = parseInt(mil[2], 10);
  } else {
    return null;
  }

  const hStr = String(hour).padStart(2, '0');
  const mStr = String(minute).padStart(2, '0');
  const start = new Date(`${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T${hStr}:${mStr}:00+05:30`);
  if (isNaN(start.getTime())) return null;
  const end = new Date(start.getTime() + 45 * 60 * 1000);
  return { startTime: start.toISOString(), endTime: end.toISOString() };
}

/**
 * Syncs an AI/Calendar ABACUS_KIDS booking into the Students pipeline,
 * custom fields (Demo Date, Demo Time, Demo Join Token, Assigned Teacher),
 * and stage tags so Students tab and Inbox/Front-end stay 100% aligned.
 */
export async function syncCalendarBookingToStudent(args: {
  db: SupabaseClient;
  accountId: string;
  contactId: string;
  startTimeIso: string;
  timezone?: string;
  assignedTeacher?: string | null;
  childName?: string | null;
  childAge?: string | number | null;
  demoZoomUrl?: string | null;
}): Promise<void> {
  const {
    db,
    accountId,
    contactId,
    startTimeIso,
    timezone = 'Asia/Kolkata',
    assignedTeacher,
    childName,
    childAge,
    demoZoomUrl,
  } = args;

  const auditUserId = await resolveAuditUserId(db, accountId);
  const { pipelineId, stages } = await ensureStudentsPipeline(db, accountId, auditUserId);
  const demoBookedStage = stages.find((s) => s.name === 'Demo Booked') || stages[0];
  if (!demoBookedStage) return;

  const { demoDate, demoTime } = formatIsoToDateAndTime(startTimeIso, timezone);

  // Check if contact already has a Demo Join Token
  const { data: customVals } = await db
    .from('contact_custom_values')
    .select('value, custom_fields(field_name)')
    .eq('contact_id', contactId);

  let existingToken: string | undefined;
  let existingChildName: string | undefined;
  for (const row of (customVals ?? []) as Array<{
    value: string;
    custom_fields: { field_name?: string } | Array<{ field_name?: string }> | null;
  }>) {
    const cf = Array.isArray(row.custom_fields) ? row.custom_fields[0] : row.custom_fields;
    const fname = cf?.field_name?.trim().toLowerCase();
    if (fname === 'demo join token' && row.value) existingToken = row.value.trim();
    if (fname === 'child name' && row.value) existingChildName = row.value.trim();
  }

  const demoJoinToken = existingToken || randomBytes(6).toString('hex');

  const { data: existingDeal } = await db
    .from('deals')
    .select('id, stage_id')
    .eq('account_id', accountId)
    .eq('pipeline_id', pipelineId)
    .eq('contact_id', contactId)
    .limit(1)
    .maybeSingle();

  const { data: contact } = await db
    .from('contacts')
    .select('name, phone')
    .eq('id', contactId)
    .maybeSingle();

  if (existingDeal?.id) {
    const currentStage = stages.find((s) => s.id === existingDeal.stage_id)?.name;
    const shouldMoveToBooked =
      !currentStage ||
      currentStage === 'New Lead' ||
      currentStage === 'Demo Not Joined';
    await db
      .from('deals')
      .update({
        ...(shouldMoveToBooked ? { stage_id: demoBookedStage.id } : {}),
        ...(childName?.trim() ? { title: childName.trim() } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq('id', existingDeal.id);
  } else {
    await db.from('deals').insert({
      account_id: accountId,
      user_id: auditUserId,
      pipeline_id: pipelineId,
      stage_id: demoBookedStage.id,
      contact_id: contactId,
      title:
        childName?.trim() ||
        existingChildName ||
        (contact?.name as string) ||
        (contact?.phone as string) ||
        'Student Lead',
      value: 0,
      currency: 'INR',
      status: 'open',
      notes: `Synced from AI/Calendar booking (${demoDate} ${demoTime})`,
    });
  }

  await upsertContactCustomFields(db, accountId, contactId, {
    'Child Name': childName?.trim() || undefined,
    'Child Age': childAge != null ? String(childAge) : undefined,
    'Demo Date': demoDate,
    'Demo Time': demoTime,
    'Assigned Teacher': assignedTeacher?.trim() || undefined,
    'Demo Zoom URL': demoZoomUrl?.trim() || undefined,
    'Demo Join Token': demoJoinToken,
    'ERP Status': 'Demo Booked',
  });

  await applyStageTags(db, accountId, contactId, 'Demo Booked');
}

/**
 * Syncs a Students-tab demo booking or slot edit into calendar_bookings
 * and Inbox contact_notes so front-end, calendar, and Students tab stay aligned.
 */
export async function syncStudentBookingToCalendar(args: {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  contactId: string;
  demoDate: string;
  demoTime: string;
  assignedTeacher?: string | null;
  demoJoinToken?: string | null;
  demoZoomUrl?: string | null;
}): Promise<void> {
  const {
    db,
    accountId,
    userId,
    contactId,
    demoDate,
    demoTime,
    assignedTeacher,
    demoJoinToken,
    demoZoomUrl,
  } = args;

  const parsed = parseDateAndTimeToIso(demoDate, demoTime);
  if (!parsed) return;

  const { data: contact } = await db
    .from('contacts')
    .select('id, name, phone, email')
    .eq('id', contactId)
    .maybeSingle();

  const { data: conv } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const meetLink =
    demoZoomUrl?.trim() ||
    (demoJoinToken ? `https://leadpilot.mhitendra.in/d/${demoJoinToken}` : 'https://leadpilot.mhitendra.in/join-demo');

  const { data: existingBooking } = await db
    .from('calendar_bookings')
    .select('id, metadata')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .eq('status', 'confirmed')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const mergedMeta = {
    ...((existingBooking?.metadata as Record<string, unknown>) || {}),
    product_service_id: 'ABACUS_KIDS',
    meeting_mode: 'ZOOM',
    assigned_teacher: assignedTeacher || null,
    demo_join_token: demoJoinToken || null,
    synced_from_students_tab: true,
  };

  if (existingBooking?.id) {
    await db
      .from('calendar_bookings')
      .update({
        start_time: parsed.startTime,
        end_time: parsed.endTime,
        meet_link: meetLink,
        metadata: mergedMeta,
        updated_at: new Date().toISOString(),
      })
      .eq('id', existingBooking.id);
  } else {
    await db.from('calendar_bookings').insert({
      account_id: accountId,
      contact_id: contactId,
      conversation_id: conv?.id || null,
      created_by: userId,
      booked_by: 'agent',
      title: `${contact?.name || contact?.phone || 'Student'} - Abacus Demo`,
      description: `Synced from Students tab.\nTeacher: ${assignedTeacher || 'Team'}\nJoin: ${meetLink}`,
      attendee_email: contact?.email || null,
      attendee_name: contact?.name || null,
      attendee_phone: contact?.phone || null,
      start_time: parsed.startTime,
      end_time: parsed.endTime,
      timezone: 'Asia/Kolkata',
      meet_link: meetLink,
      status: 'confirmed',
      product_service_id: 'ABACUS_KIDS',
      meeting_mode: 'ZOOM',
      metadata: mergedMeta,
    });
  }

  // Sync a note into Inbox contact_notes so Main/Inbox tab reflects the Students booking
  try {
    await db.from('contact_notes').insert({
      account_id: accountId,
      contact_id: contactId,
      user_id: userId,
      author_type: 'agent',
      note_text: `📅 Demo Scheduled (Students Tab): ${demoDate} at ${demoTime}${assignedTeacher ? ` with ${assignedTeacher}` : ''}\n🔗 ${meetLink}`,
    });
  } catch {
    // best-effort
  }
}
