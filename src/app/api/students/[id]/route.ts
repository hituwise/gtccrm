import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  applyStageTags,
  ensureStudentsPipeline,
  normalizeStageName,
  syncStudentBookingToCalendar,
  upsertContactCustomFields,
  type StudentPipelineMode,
} from '@/lib/students/sync';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('agent');
    const { id: dealId } = await params;
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;

    const { data: deal, error: dealErr } = await ctx.supabase
      .from('deals')
      .select('id, contact_id, pipeline_id, stage_id')
      .eq('id', dealId)
      .eq('account_id', ctx.accountId)
      .single();

    if (dealErr || !deal) {
      return NextResponse.json({ error: 'Student not found' }, { status: 404 });
    }

    const { data: pipelineRow } = deal.pipeline_id
      ? await ctx.supabase
          .from('pipelines')
          .select('name')
          .eq('id', deal.pipeline_id)
          .maybeSingle()
      : { data: null };

    const mode: StudentPipelineMode =
      String(pipelineRow?.name ?? '').trim().toLowerCase() === 'local'
        ? 'local'
        : 'online';

    const { stages } = await ensureStudentsPipeline(
      ctx.supabase,
      ctx.accountId,
      ctx.userId,
      mode
    );

    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    let stageName = stages.find((s) => s.id === deal.stage_id)?.name;
    let stageChanged = false;

    if (typeof body?.stage === 'string' && body.stage.trim()) {
      const normalized = normalizeStageName(body.stage);
      const targetStage = stages.find((s) => s.name === normalized);
      if (targetStage) {
        stageChanged = targetStage.id !== deal.stage_id;
        updates.stage_id = targetStage.id;
        updates.status =
          normalized === 'Enrolled'
            ? 'won'
            : normalized === 'Lost'
              ? 'lost'
              : 'open';
        stageName = normalized;
      }
    }

    if (typeof body?.childName === 'string' && body.childName.trim()) {
      updates.title = body.childName.trim();
    }
    if (typeof body?.notes === 'string') {
      updates.notes = body.notes.trim() || null;
    }
    if ('assignedTo' in (body ?? {})) {
      updates.assigned_to =
        typeof body?.assignedTo === 'string' && body.assignedTo.trim()
          ? body.assignedTo.trim()
          : null;
    }

    let generatedToken: string | undefined;
    if (body?.bookDemo === true) {
      generatedToken =
        typeof body?.demoJoinToken === 'string' && body.demoJoinToken.trim()
          ? body.demoJoinToken.trim()
          : randomBytes(6).toString('hex');
    }

    const { error: updateErr } = await ctx.supabase
      .from('deals')
      .update(updates)
      .eq('id', dealId)
      .eq('account_id', ctx.accountId);

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    if (deal.contact_id) {
      if (typeof body?.parentName === 'string' && body.parentName.trim()) {
        await ctx.supabase
          .from('contacts')
          .update({ name: body.parentName.trim() })
          .eq('id', deal.contact_id)
          .eq('account_id', ctx.accountId);
      }

      await upsertContactCustomFields(ctx.supabase, ctx.accountId, deal.contact_id, {
        'Child Name':
          typeof body?.childName === 'string' ? body.childName : undefined,
        'Child Age':
          typeof body?.childAge === 'string' ? body.childAge : undefined,
        City: typeof body?.city === 'string' ? body.city : undefined,
        Centre: typeof body?.centre === 'string' ? body.centre : undefined,
        'Preferred Schedule':
          typeof body?.preferredSchedule === 'string'
            ? body.preferredSchedule
            : undefined,
        'Demo Date':
          typeof body?.demoDate === 'string' ? body.demoDate : undefined,
        'Demo Time':
          typeof body?.demoTime === 'string' ? body.demoTime : undefined,
        'Assigned Teacher':
          typeof body?.assignedTeacher === 'string'
            ? body.assignedTeacher
            : undefined,
        'Demo Zoom URL':
          typeof body?.demoZoomUrl === 'string' ? body.demoZoomUrl : undefined,
        'Demo Join Token': generatedToken,
        'ERP Status': stageName,
        'Next Followup Date':
          typeof body?.nextFollowupDate === 'string'
            ? body.nextFollowupDate
            : undefined,
      });

      if (stageChanged && stageName) {
        await applyStageTags(
          ctx.supabase,
          ctx.accountId,
          deal.contact_id,
          normalizeStageName(stageName),
          mode
        );
      }

      if (
        mode === 'online' &&
        typeof body?.demoDate === 'string' &&
        body.demoDate.trim() &&
        typeof body?.demoTime === 'string' &&
        body.demoTime.trim()
      ) {
        try {
          await syncStudentBookingToCalendar({
            db: ctx.supabase,
            accountId: ctx.accountId,
            userId: ctx.userId,
            contactId: deal.contact_id,
            demoDate: body.demoDate.trim(),
            demoTime: body.demoTime.trim(),
            assignedTeacher:
              typeof body?.assignedTeacher === 'string'
                ? body.assignedTeacher.trim()
                : undefined,
            demoJoinToken: generatedToken,
            demoZoomUrl:
              typeof body?.demoZoomUrl === 'string'
                ? body.demoZoomUrl.trim()
                : undefined,
          });
        } catch (syncErr) {
          console.error('[students/[id]] calendar sync error:', syncErr);
        }
      }
    }

    return NextResponse.json({
      ok: true,
      stage: stageName,
      demoJoinToken: generatedToken,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
