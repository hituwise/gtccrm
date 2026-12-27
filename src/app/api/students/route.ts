import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  ensureStudentsPipeline,
  ensureStudentForInterestTag,
  upsertStudentFromExternal,
  type StudentPipelineMode,
} from '@/lib/students/sync';

export const dynamic = 'force-dynamic';

function parseMode(raw: string | null | undefined): StudentPipelineMode {
  return raw === 'local' ? 'local' : 'online';
}

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const url = new URL(request.url);
    const mode = parseMode(url.searchParams.get('mode'));
    const { pipelineId, stages } = await ensureStudentsPipeline(
      ctx.supabase,
      ctx.accountId,
      ctx.userId,
      mode
    );

    const { data: deals, error } = await ctx.supabase
      .from('deals')
      .select(
        `
        id,
        title,
        stage_id,
        status,
        notes,
        assigned_to,
        created_at,
        updated_at,
        contact:contacts(
          id,
          name,
          phone,
          email,
          lead_score,
          conversations(id, updated_at, last_message_at),
          contact_tags(tags(id, name, color)),
          contact_custom_values(value, custom_fields(field_name))
        )
      `
      )
      .eq('account_id', ctx.accountId)
      .eq('pipeline_id', pipelineId)
      .order('updated_at', { ascending: false });

    const [{ data: teachers }, { data: staff }] = await Promise.all([
      ctx.supabase
        .from('team_teachers')
        .select('id, name, program')
        .eq('account_id', ctx.accountId)
        .eq('is_active', true)
        .order('name', { ascending: true }),
      ctx.supabase
        .from('profiles')
        .select('user_id, full_name')
        .eq('account_id', ctx.accountId)
        .order('full_name', { ascending: true }),
    ]);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const stageNameById = new Map(stages.map((s) => [s.id, s.name]));

    const students = ((deals ?? []) as Array<Record<string, unknown>>).map(
      (deal) => {
        const contact = (
          Array.isArray(deal.contact) ? deal.contact[0] : deal.contact
        ) as Record<string, unknown> | null;

        const customMap: Record<string, string> = {};
        const rawCustom = (contact?.contact_custom_values ?? []) as Array<{
          value: string;
          custom_fields:
            | { field_name?: string }
            | Array<{ field_name?: string }>
            | null;
        }>;
        for (const cv of rawCustom) {
          const cf = Array.isArray(cv.custom_fields)
            ? cv.custom_fields[0]
            : cv.custom_fields;
          if (cf?.field_name && cv.value) {
            customMap[cf.field_name.trim().toLowerCase()] = cv.value;
          }
        }

        const tags = ((contact?.contact_tags ?? []) as Array<{
          tags:
            | { id: string; name: string; color: string | null }
            | Array<{ id: string; name: string; color: string | null }>
            | null;
        }>)
          .map((ct) => (Array.isArray(ct.tags) ? ct.tags[0] : ct.tags))
          .filter(Boolean);

        const convs = ((contact?.conversations ?? []) as Array<{
          id: string;
          updated_at?: string;
          last_message_at?: string | null;
        }>).sort((a, b) =>
          (b.updated_at ?? '').localeCompare(a.updated_at ?? '')
        );

        return {
          id: deal.id,
          contactId: contact?.id ?? null,
          conversationId: convs[0]?.id ?? null,
          lastInboundAt: convs[0]?.last_message_at ?? null,
          assignedTo: (deal.assigned_to as string) ?? null,
          title: deal.title,
          stageId: deal.stage_id,
          stage: stageNameById.get(deal.stage_id as string) ?? 'New Lead',
          status: deal.status,
          notes: deal.notes ?? '',
          parentName: (contact?.name as string) ?? '',
          phone: (contact?.phone as string) ?? '',
          email: (contact?.email as string) ?? '',
          childName: customMap['child name'] ?? (deal.title as string) ?? '',
          childAge: customMap['child age'] ?? '',
          city: customMap['city'] ?? '',
          centre:
            customMap['centre'] ??
            customMap['center'] ??
            customMap['preferred centre'] ??
            '',
          preferredSchedule: customMap['preferred schedule'] ?? '',
          demoDate: customMap['demo date'] ?? '',
          demoTime: customMap['demo time'] ?? '',
          assignedTeacher: customMap['assigned teacher'] ?? '',
          demoZoomUrl: customMap['demo zoom url'] ?? '',
          demoJoinToken: customMap['demo join token'] ?? '',
          demoJoinedAt: customMap['demo joined at'] ?? '',
          demoJoinCount: customMap['demo join count'] ?? '',
          erpLeadId: customMap['erp lead id'] ?? '',
          erpStatus: customMap['erp status'] ?? '',
          nextFollowupDate: customMap['next followup date'] ?? '',
          leadScore: (contact?.lead_score as number | null) ?? null,
          tags,
          createdAt: deal.created_at,
          updatedAt: deal.updated_at,
        };
      }
    );

    return NextResponse.json({
      pipelineId,
      stages,
      students,
      teachers: teachers ?? [],
      staff: staff ?? [],
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const url = new URL(request.url);
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const mode = parseMode(
      (typeof body?.mode === 'string' ? body.mode : null) ??
        url.searchParams.get('mode')
    );

    if (body?.action === 'import_tags') {
      const targetTags =
        mode === 'local'
          ? ['local_lead', 'local_nurture']
          : ['ABACUS_KIDS_INTEREST', 'DEMO_REQUESTED', 'goc_nurture'];
      const { data: tagRows } = await ctx.supabase
        .from('tags')
        .select('id, name')
        .eq('account_id', ctx.accountId)
        .in('name', targetTags);

      let imported = 0;
      for (const tag of (tagRows ?? []) as Array<{ id: string; name: string }>) {
        const { data: ctRows } = await ctx.supabase
          .from('contact_tags')
          .select('contact_id')
          .eq('tag_id', tag.id);

        for (const row of (ctRows ?? []) as Array<{ contact_id: string }>) {
          await ensureStudentForInterestTag(
            ctx.supabase,
            ctx.accountId,
            row.contact_id,
            tag.name
          );
          imported++;
        }
      }
      return NextResponse.json({ ok: true, imported });
    }

    const phone = typeof body?.phone === 'string' ? body.phone.trim() : '';
    if (!phone) {
      return NextResponse.json({ error: 'phone is required' }, { status: 400 });
    }

    const result = await upsertStudentFromExternal(ctx.supabase, ctx.accountId, {
      phone,
      parentName:
        typeof body?.parentName === 'string' ? body.parentName : undefined,
      email: typeof body?.email === 'string' ? body.email : undefined,
      childName: typeof body?.childName === 'string' ? body.childName : undefined,
      childAge: typeof body?.childAge === 'string' ? body.childAge : undefined,
      city: typeof body?.city === 'string' ? body.city : undefined,
      centre: typeof body?.centre === 'string' ? body.centre : undefined,
      preferredSchedule:
        typeof body?.preferredSchedule === 'string'
          ? body.preferredSchedule
          : undefined,
      stage: typeof body?.stage === 'string' ? body.stage : 'New Lead',
      demoDate: typeof body?.demoDate === 'string' ? body.demoDate : undefined,
      demoTime: typeof body?.demoTime === 'string' ? body.demoTime : undefined,
      assignedTeacher:
        typeof body?.assignedTeacher === 'string'
          ? body.assignedTeacher
          : undefined,
      notes: typeof body?.notes === 'string' ? body.notes : undefined,
      mode,
    });

    return NextResponse.json({ ok: true, ...result }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
