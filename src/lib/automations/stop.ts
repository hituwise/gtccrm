import type { SupabaseClient } from '@supabase/supabase-js';
import type { AutomationTriggerType } from '@/types';

/**
 * Stop helpers shared by the WhatsApp webhook and the sheet sync.
 *
 * A nurture sequence lives in `automation_pending_executions` while it
 * waits between steps. Two events must end it early:
 *
 *   - the lead replies at all (hand the conversation to a human), and
 *   - the lead sends STOP (also suppress every future send).
 */

const ACTIVE_STATUSES = ['pending', 'running'] as const;

/** Persist an opt-out on the contact. No-op if already set. */
export async function markContactOptedOut(
  db: SupabaseClient,
  params: { accountId: string; contactId: string }
): Promise<void> {
  try {
    const { error } = await db
      .from('contacts')
      .update({ opted_out_at: new Date().toISOString() })
      .eq('id', params.contactId)
      .eq('account_id', params.accountId)
      .is('opted_out_at', null);
    if (error) {
      console.error('[opt-out] could not persist opt-out:', error);
    }
  } catch (err) {
    // Never let the stop path break inbound message processing.
    console.error('[opt-out] could not persist opt-out:', err);
  }
}

/**
 * Cancel queued automation waits for a contact.
 *
 * `onlyTriggerTypes` narrows the cancellation to sequences started by
 * those triggers — the webhook uses `['tag_added']` for "stop the drip
 * when the lead replies", so unrelated inbound-message automations keep
 * behaving as configured.
 */
export async function cancelPendingExecutionsForContact(
  db: SupabaseClient,
  params: {
    accountId: string;
    contactId: string;
    onlyTriggerTypes?: AutomationTriggerType[];
  }
): Promise<number> {
  try {
    const { data: pending, error } = await db
      .from('automation_pending_executions')
      .select('id, automation_id')
      .eq('account_id', params.accountId)
      .eq('contact_id', params.contactId)
      .in('status', [...ACTIVE_STATUSES]);

    if (error) {
      console.error('[stop] could not load pending executions:', error);
      return 0;
    }
    if (!pending || pending.length === 0) return 0;

    let ids = pending.map((row) => row.id as string);

    if (params.onlyTriggerTypes && params.onlyTriggerTypes.length > 0) {
      const automationIds = [
        ...new Set(pending.map((row) => row.automation_id as string)),
      ];
      const { data: automations, error: autoError } = await db
        .from('automations')
        .select('id, trigger_type')
        .in('id', automationIds);

      if (autoError) {
        console.error('[stop] could not load automations:', autoError);
        return 0;
      }

      const allowed = new Set(
        (automations ?? [])
          .filter((a) =>
            params.onlyTriggerTypes?.includes(
              a.trigger_type as AutomationTriggerType
            )
          )
          .map((a) => a.id as string)
      );
      ids = pending
        .filter((row) => allowed.has(row.automation_id as string))
        .map((row) => row.id as string);
    }

    if (ids.length === 0) return 0;

    const { error: cancelError } = await db
      .from('automation_pending_executions')
      .update({ status: 'cancelled' })
      .in('id', ids);

    if (cancelError) {
      console.error('[stop] could not cancel pending executions:', cancelError);
      return 0;
    }

    return ids.length;
  } catch (err) {
    console.error('[stop] could not cancel pending executions:', err);
    return 0;
  }
}
