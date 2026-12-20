import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Keeps the Sales Pipeline `deals` table in sync with `contact_payment_plans`
 * so collected and pending amounts automatically reflect in both the
 * Pipeline board and the Dashboard.
 */
export async function syncContactDealWithPaymentPlan(
  supabase: SupabaseClient,
  accountId: string,
  contactId: string,
  userId: string,
): Promise<void> {
  try {
    const [{ data: plans }, { data: pipelines }, { data: contact }] =
      await Promise.all([
        supabase
          .from('contact_payment_plans')
          .select('program, plan_name, total_amount, paid_amount, status')
          .eq('account_id', accountId)
          .eq('contact_id', contactId)
          .neq('status', 'cancelled'),
        supabase
          .from('pipelines')
          .select('id, name')
          .eq('account_id', accountId)
          .order('created_at', { ascending: true }),
        supabase
          .from('contacts')
          .select('name, phone')
          .eq('id', contactId)
          .maybeSingle(),
      ]);

    const activePlans = plans ?? [];
    if (activePlans.length === 0 || !pipelines || pipelines.length === 0) return;

    const salesPipeline =
      pipelines.find((p) => p.name.toLowerCase() === 'sales pipeline') ??
      pipelines.find((p) => p.name.toLowerCase() !== 'students') ??
      pipelines[0];

    const { data: stages } = await supabase
      .from('pipeline_stages')
      .select('id, name, position')
      .eq('pipeline_id', salesPipeline.id)
      .order('position', { ascending: true });

    if (!stages || stages.length === 0) return;

    const totalAmount = activePlans.reduce(
      (sum, p) => sum + Number(p.total_amount ?? 0),
      0,
    );
    const paidAmount = activePlans.reduce(
      (sum, p) => sum + Number(p.paid_amount ?? 0),
      0,
    );
    const allPaid = totalAmount > 0 && paidAmount >= totalAmount;

    const wonStage =
      stages.find((s) => /won|enrolled|closed/i.test(s.name)) ??
      stages[stages.length - 1];
    const openStage =
      stages.find((s) => /proposal|negotiation|qualified/i.test(s.name)) ??
      stages[0];

    const { data: existingDeal } = await supabase
      .from('deals')
      .select('id, stage_id, status')
      .eq('account_id', accountId)
      .eq('pipeline_id', salesPipeline.id)
      .eq('contact_id', contactId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingDeal?.id) {
      await supabase
        .from('deals')
        .update({
          value: totalAmount,
          status: allPaid ? 'won' : 'open',
          stage_id: allPaid ? wonStage.id : existingDeal.stage_id,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existingDeal.id);
    } else {
      const latest = activePlans[0];
      const leadLabel = contact?.name || contact?.phone || 'Lead';
      await supabase.from('deals').insert({
        account_id: accountId,
        user_id: userId,
        pipeline_id: salesPipeline.id,
        stage_id: allPaid ? wonStage.id : openStage.id,
        contact_id: contactId,
        title: `${leadLabel} — ${latest.program} (${latest.plan_name})`,
        value: totalAmount,
        status: allPaid ? 'won' : 'open',
      });
    }
  } catch (err) {
    console.warn('[payment-plans] sales pipeline sync failed:', err);
  }
}
