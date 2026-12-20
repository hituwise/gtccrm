import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { syncContactDealWithPaymentPlan } from '@/lib/payments/sync-deal';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('viewer');
    const url = new URL(request.url);
    const contactId = url.searchParams.get('contact_id');
    if (!contactId) {
      return NextResponse.json({ error: 'contact_id is required' }, { status: 400 });
    }

    const [{ data: plans, error: pErr }, { data: transactions, error: tErr }] =
      await Promise.all([
        supabase
          .from('contact_payment_plans')
          .select('*')
          .eq('account_id', accountId)
          .eq('contact_id', contactId)
          .order('created_at', { ascending: false }),
        supabase
          .from('contact_payment_transactions')
          .select('*')
          .eq('account_id', accountId)
          .eq('contact_id', contactId)
          .order('paid_at', { ascending: false }),
      ]);

    if (pErr) return NextResponse.json({ error: pErr.message }, { status: 500 });
    if (tErr) return NextResponse.json({ error: tErr.message }, { status: 500 });

    return NextResponse.json({
      plans: plans ?? [],
      transactions: transactions ?? [],
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      contact_id?: string;
      program?: string;
      plan_name?: string;
      total_amount?: number;
      paid_amount?: number;
      payment_mode?: string;
      due_date?: string | null;
      next_followup_date?: string | null;
      notes?: string | null;
    } | null;

    const contactId = body?.contact_id?.trim();
    const totalAmount = Number(body?.total_amount ?? 0);
    const initialPaid = Math.max(0, Number(body?.paid_amount ?? 0));

    if (!contactId || !Number.isFinite(totalAmount) || totalAmount <= 0) {
      return NextResponse.json(
        { error: 'contact_id and positive total_amount are required' },
        { status: 400 },
      );
    }

    const status =
      initialPaid >= totalAmount
        ? 'paid'
        : initialPaid > 0
          ? 'partial'
          : 'pending';

    const { data: plan, error } = await supabase
      .from('contact_payment_plans')
      .insert({
        account_id: accountId,
        contact_id: contactId,
        program: body?.program?.trim() || 'GOC',
        plan_name: body?.plan_name?.trim() || 'Standard Plan',
        total_amount: totalAmount,
        paid_amount: initialPaid,
        due_date: body?.due_date || null,
        next_followup_date: body?.next_followup_date || null,
        status,
        notes: body?.notes?.trim() || null,
        created_by: userId,
      })
      .select('*')
      .single();

    if (error || !plan) {
      return NextResponse.json(
        { error: error?.message || 'Failed to create payment plan' },
        { status: 500 },
      );
    }

    if (initialPaid > 0) {
      await supabase.from('contact_payment_transactions').insert({
        account_id: accountId,
        plan_id: plan.id,
        contact_id: contactId,
        amount: initialPaid,
        payment_mode: body?.payment_mode?.trim() || 'UPI',
        notes: 'Initial payment',
        recorded_by: userId,
      });
    }

    await syncContactDealWithPaymentPlan(supabase, accountId, contactId, userId);

    return NextResponse.json({ plan }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      plan_id?: string;
      collect_amount?: number;
      payment_mode?: string;
      reference?: string | null;
      tx_notes?: string | null;
      status?: 'pending' | 'partial' | 'paid' | 'overdue' | 'cancelled';
      due_date?: string | null;
      next_followup_date?: string | null;
      total_amount?: number;
      plan_name?: string;
      notes?: string | null;
    } | null;

    if (!body?.plan_id) {
      return NextResponse.json({ error: 'plan_id is required' }, { status: 400 });
    }

    const { data: existing, error: fetchErr } = await supabase
      .from('contact_payment_plans')
      .select('*')
      .eq('id', body.plan_id)
      .eq('account_id', accountId)
      .single();

    if (fetchErr || !existing) {
      return NextResponse.json({ error: 'Payment plan not found' }, { status: 404 });
    }

    const collectAmount = Number(body.collect_amount ?? 0);
    if (collectAmount > 0) {
      const { error: txErr } = await supabase
        .from('contact_payment_transactions')
        .insert({
          account_id: accountId,
          plan_id: existing.id,
          contact_id: existing.contact_id,
          amount: collectAmount,
          payment_mode: body.payment_mode?.trim() || 'UPI',
          reference: body.reference?.trim() || null,
          notes: body.tx_notes?.trim() || null,
          recorded_by: userId,
        });
      if (txErr) {
        return NextResponse.json({ error: txErr.message }, { status: 500 });
      }
    }

    const newTotal =
      body.total_amount !== undefined && Number(body.total_amount) > 0
        ? Number(body.total_amount)
        : Number(existing.total_amount);
    const newPaid = Number(existing.paid_amount) + (collectAmount > 0 ? collectAmount : 0);

    const computedStatus =
      body.status ??
      (newPaid >= newTotal
        ? 'paid'
        : newPaid > 0
          ? 'partial'
          : existing.status);

    const patch: Record<string, unknown> = {
      paid_amount: newPaid,
      total_amount: newTotal,
      status: computedStatus,
      updated_at: new Date().toISOString(),
    };
    if (body.plan_name !== undefined) patch.plan_name = body.plan_name.trim() || existing.plan_name;
    if (body.due_date !== undefined) patch.due_date = body.due_date || null;
    if (body.next_followup_date !== undefined) patch.next_followup_date = body.next_followup_date || null;
    if (body.notes !== undefined) patch.notes = body.notes?.trim() || null;

    const { data: updated, error: upErr } = await supabase
      .from('contact_payment_plans')
      .update(patch)
      .eq('id', existing.id)
      .eq('account_id', accountId)
      .select('*')
      .single();

    if (upErr) {
      return NextResponse.json({ error: upErr.message }, { status: 500 });
    }

    await syncContactDealWithPaymentPlan(
      supabase,
      accountId,
      existing.contact_id as string,
      userId,
    );

    return NextResponse.json({ plan: updated });
  } catch (err) {
    return toErrorResponse(err);
  }
}

// Sales pipeline sync helper moved to @/lib/payments/sync-deal
