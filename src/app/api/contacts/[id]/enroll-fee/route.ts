import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { addContactTagIfAbsent, removeContactTag } from '@/lib/contacts/tag-write';
import { upsertContactCustomFields } from '@/lib/students/sync';

const CLEANUP_TAG_NAMES = new Set([
  'gtc_nurture',
  'gtc_interest',
  'gtc_499_lead',
  'gtc_checkout',
  'gtc pw',
  'gtcpw',
  'gtc-lead',
  'gtc-leads',
  'goc_nurture',
  'goc nurture',
  'abacus_kids_interest',
  'demo_requested',
  'follow_up_required',
  'cold_lead',
  'warm_lead',
  'interested',
]);

async function readFeeSummary(
  db: Awaited<ReturnType<typeof requireRole>>['supabase'],
  contactId: string
) {
  const { data: vals } = await db
    .from('contact_custom_values')
    .select('value, custom_fields(field_name)')
    .eq('contact_id', contactId);

  let offerPrice = 0;
  let feePaid = 0;
  let feePending = 0;

  for (const row of (vals ?? []) as Array<{
    value: string;
    custom_fields:
      | { field_name?: string }
      | Array<{ field_name?: string }>
      | null;
  }>) {
    const cf = Array.isArray(row.custom_fields)
      ? row.custom_fields[0]
      : row.custom_fields;
    const name = cf?.field_name?.trim().toLowerCase();
    const num = Number.parseFloat(row.value || '0') || 0;
    if (name === 'offer price') offerPrice = num;
    if (name === 'fee paid') feePaid = num;
    if (name === 'fee pending') feePending = num;
  }

  return { offerPrice, feePaid, feePending };
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('viewer');
    const { id: contactId } = await params;
    const summary = await readFeeSummary(ctx.supabase, contactId);
    return NextResponse.json(summary);
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('agent');
    const { id: contactId } = await params;
    const body = (await request.json().catch(() => null)) as {
      course?: string;
      offerPrice?: number | string;
      amountReceived?: number | string;
      note?: string;
    } | null;

    const course = body?.course === 'GOC' ? 'GOC' : 'GTC';
    const current = await readFeeSummary(ctx.supabase, contactId);

    const parsedOffer = Number.parseFloat(String(body?.offerPrice ?? ''));
    const offerPrice =
      !Number.isNaN(parsedOffer) && parsedOffer > 0
        ? parsedOffer
        : current.offerPrice;

    const amountReceived = Math.max(
      0,
      Number.parseFloat(String(body?.amountReceived ?? '0')) || 0
    );

    const totalPaid = current.feePaid + amountReceived;
    const feePending = Math.max(0, offerPrice - totalPaid);

    await upsertContactCustomFields(ctx.supabase, ctx.accountId, contactId, {
      'Offer Price': String(offerPrice),
      'Fee Paid': String(totalPaid),
      'Fee Pending': String(feePending),
    });

    const { data: allTags } = await ctx.supabase
      .from('tags')
      .select('id, name')
      .eq('account_id', ctx.accountId);

    const tagByLower = new Map<string, string>(
      ((allTags ?? []) as Array<{ id: string; name: string }>).map((t) => [
        t.name.trim().toLowerCase(),
        t.id,
      ])
    );

    // 1. Remove old nurture/interest tags
    for (const [lowerName, tagId] of tagByLower.entries()) {
      if (CLEANUP_TAG_NAMES.has(lowerName)) {
        await removeContactTag(ctx.supabase, {
          accountId: ctx.accountId,
          contactId,
          tagId,
        }).catch(() => undefined);
      }
    }

    // 2. Add enrolled tag (gtc_enrolled or goc_enrolled) + payment status tags
    const enrolledTag = course === 'GOC' ? 'goc_enrolled' : 'gtc_enrolled';
    const enrolledTagId = tagByLower.get(enrolledTag);
    if (enrolledTagId) {
      await addContactTagIfAbsent(ctx.supabase, {
        accountId: ctx.accountId,
        contactId,
        tagId: enrolledTagId,
      });
    }

    const bookingTagId = tagByLower.get('booking_amount_received');
    const pendingTagId = tagByLower.get('pending_amount');
    const fullPaidTagId = tagByLower.get('full_fee_paid');

    if (feePending > 0) {
      if (bookingTagId && totalPaid > 0) {
        await addContactTagIfAbsent(ctx.supabase, {
          accountId: ctx.accountId,
          contactId,
          tagId: bookingTagId,
        });
      }
      if (pendingTagId) {
        await addContactTagIfAbsent(ctx.supabase, {
          accountId: ctx.accountId,
          contactId,
          tagId: pendingTagId,
        });
      }
    } else if (offerPrice > 0) {
      if (pendingTagId) {
        await removeContactTag(ctx.supabase, {
          accountId: ctx.accountId,
          contactId,
          tagId: pendingTagId,
        }).catch(() => undefined);
      }
      if (fullPaidTagId) {
        await addContactTagIfAbsent(ctx.supabase, {
          accountId: ctx.accountId,
          contactId,
          tagId: fullPaidTagId,
        });
      }
    }

    // 3. Log payment note
    const noteText = `[${course} Enrollment & Fee] Offer: ₹${offerPrice} | Received Now: ₹${amountReceived} | Total Paid: ₹${totalPaid} | Pending: ₹${feePending}${
      body?.note?.trim() ? ` | Note: ${body.note.trim()}` : ''
    }`;

    await ctx.supabase.from('contact_notes').insert({
      account_id: ctx.accountId,
      user_id: ctx.userId,
      contact_id: contactId,
      content: noteText,
    });

    return NextResponse.json({
      ok: true,
      offerPrice,
      feePaid: totalPaid,
      feePending,
      enrolledTag,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
