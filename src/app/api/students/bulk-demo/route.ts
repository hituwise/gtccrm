import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  applyStageTags,
  ensureStudentsPipeline,
  syncStudentBookingToCalendar,
  upsertContactCustomFields,
} from '@/lib/students/sync';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { triggerIvrWebhook } from '@/lib/ivr/trigger-call';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      studentIds?: string[];
      demoDate?: string;
      demoTime?: string;
      assignedTeacher?: string;
      reminderMode?: 'none' | 'text' | 'goc_class_reminder_dbc' | 'goc_class_live';
    } | null;

    const studentIds = Array.isArray(body?.studentIds)
      ? body.studentIds.filter((id) => typeof id === 'string' && id.trim())
      : [];
    const demoDate = body?.demoDate?.trim() || '';
    const demoTime = body?.demoTime?.trim() || '';
    const assignedTeacher = body?.assignedTeacher?.trim() || '';
    const reminderMode = body?.reminderMode || 'goc_class_reminder_dbc';

    if (studentIds.length === 0 || !demoDate || !demoTime) {
      return NextResponse.json(
        { error: 'studentIds, demoDate, and demoTime are required' },
        { status: 400 }
      );
    }

    const { pipelineId, stages } = await ensureStudentsPipeline(
      ctx.supabase,
      ctx.accountId,
      ctx.userId
    );
    const bookedStage = stages.find((s) => s.name === 'Demo Booked');

    let updatedCount = 0;
    let sentCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    for (const dealId of studentIds) {
      const { data: deal } = await ctx.supabase
        .from('deals')
        .select('id, contact_id, title')
        .eq('id', dealId)
        .eq('account_id', ctx.accountId)
        .eq('pipeline_id', pipelineId)
        .maybeSingle();

      if (!deal?.contact_id) {
        failedCount++;
        continue;
      }

      const [{ data: contact }, { data: cvals }] = await Promise.all([
        ctx.supabase
          .from('contacts')
          .select('id, name, phone')
          .eq('id', deal.contact_id)
          .maybeSingle(),
        ctx.supabase
          .from('contact_custom_values')
          .select('value, custom_fields(field_name)')
          .eq('contact_id', deal.contact_id),
      ]);

      let existingToken = '';
      let childName = deal.title || contact?.name || 'Student';
      for (const row of (cvals ?? []) as Array<{
        value: string;
        custom_fields: { field_name?: string } | Array<{ field_name?: string }> | null;
      }>) {
        const cf = Array.isArray(row.custom_fields)
          ? row.custom_fields[0]
          : row.custom_fields;
        const fn = cf?.field_name?.trim().toLowerCase();
        if (fn === 'demo join token' && row.value) existingToken = row.value.trim();
        if (fn === 'child name' && row.value) childName = row.value.trim();
      }
      const joinToken = existingToken || randomBytes(6).toString('hex');

      if (bookedStage) {
        await ctx.supabase
          .from('deals')
          .update({
            stage_id: bookedStage.id,
            status: 'open',
            updated_at: new Date().toISOString(),
          })
          .eq('id', deal.id);
      }

      await upsertContactCustomFields(ctx.supabase, ctx.accountId, deal.contact_id, {
        'Demo Date': demoDate,
        'Demo Time': demoTime,
        'Assigned Teacher': assignedTeacher || undefined,
        'Demo Join Token': joinToken,
        'ERP Status': 'Demo Booked',
      });

      await applyStageTags(ctx.supabase, ctx.accountId, deal.contact_id, 'Demo Booked');

      try {
        await syncStudentBookingToCalendar({
          db: ctx.supabase,
          accountId: ctx.accountId,
          userId: ctx.userId,
          contactId: deal.contact_id,
          demoDate,
          demoTime,
          assignedTeacher: assignedTeacher || undefined,
          demoJoinToken: joinToken,
        });
      } catch (syncErr) {
        console.error('[bulk-demo] calendar sync error:', syncErr);
      }

      updatedCount++;

      if (reminderMode !== 'none') {
        const { data: conv } = await ctx.supabase
          .from('conversations')
          .select('id')
          .eq('account_id', ctx.accountId)
          .eq('contact_id', deal.contact_id)
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (!conv?.id) {
          failedCount++;
          errors.push(`${childName}: no WhatsApp conversation found`);
          continue;
        }

        const joinUrl = `https://leadpilot.mhitendra.in/d/${joinToken}`;
        try {
          if (reminderMode === 'text') {
            await sendMessageToConversation(ctx.supabase, ctx.accountId, {
              conversationId: conv.id,
              messageType: 'text',
              contentText: `🎉 *Demo Class Confirmed!*\n\nHi ${contact?.name || 'Parent'}, ${childName}'s Free 1-on-1 Abacus Demo Class is confirmed for *${demoDate} at ${demoTime} IST*${assignedTeacher ? ` with ${assignedTeacher}` : ''}.\n\n🔗 Your joining link (use at class time): ${joinUrl}\n\nSee you there! 😊`,
            });
          } else if (reminderMode === 'goc_class_reminder_dbc') {
            await sendMessageToConversation(ctx.supabase, ctx.accountId, {
              conversationId: conv.id,
              messageType: 'template',
              templateName: 'goc_class_reminder_dbc',
              templateLanguage: 'en_US',
              templateParams: [childName, demoDate, demoTime],
            });
          } else {
            await sendMessageToConversation(ctx.supabase, ctx.accountId, {
              conversationId: conv.id,
              messageType: 'template',
              templateName: 'goc_class_live',
              templateLanguage: 'en_US',
              templateParams: [childName, joinUrl, `${demoDate} ${demoTime}`.trim()],
            });
          }
          void triggerIvrWebhook(ctx.supabase, ctx.accountId, {
            event: reminderMode === 'goc_class_live' ? 'demo_live' : 'demo_confirmed',
            phone: contact?.phone,
            childName,
            parentName: contact?.name,
            demoDate,
            demoTime,
            teacherName: assignedTeacher,
            joinUrl,
          });
          sentCount++;
        } catch (sendErr) {
          failedCount++;
          errors.push(
            `${childName}: ${sendErr instanceof Error ? sendErr.message : 'send failed'}`
          );
        }
      }
    }

    return NextResponse.json({
      ok: true,
      updatedCount,
      sentCount,
      failedCount,
      errors: errors.slice(0, 10),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
