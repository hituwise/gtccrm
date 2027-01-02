import type { SupabaseClient } from '@supabase/supabase-js';

export type IvrCallEvent = 'demo_confirmed' | 'demo_live';

export interface TriggerIvrCallInput {
  event: IvrCallEvent;
  phone?: string | null;
  childName?: string | null;
  parentName?: string | null;
  demoDate?: string | null;
  demoTime?: string | null;
  teacherName?: string | null;
  joinUrl?: string | null;
}

/**
 * Fires an outbound IVR webhook call (non-fatal, 5s timeout) when a demo is
 * confirmed or a live class reminder is dispatched. Reads webhook URLs from
 * `ai_configs.business_profile` (`ivrConfirmWebhookUrl`, `ivrLiveWebhookUrl`,
 * `ivrAuthHeader`) with optional env fallbacks.
 */
export async function triggerIvrWebhook(
  db: SupabaseClient,
  accountId: string,
  input: TriggerIvrCallInput
): Promise<{ triggered: boolean; reason?: string }> {
  const rawPhone = (input.phone || '').trim();
  const digits = rawPhone.replace(/\D/g, '');
  if (digits.length < 10) {
    return { triggered: false, reason: 'invalid_phone' };
  }
  const phone10 = digits.slice(-10);

  try {
    const { data: cfg } = await db
      .from('ai_configs')
      .select('business_profile')
      .eq('account_id', accountId)
      .maybeSingle();

    const bp = (cfg?.business_profile ?? {}) as Record<string, string>;
    const webhookUrl =
      input.event === 'demo_live'
        ? bp.ivrLiveWebhookUrl?.trim() || process.env.IVR_LIVE_WEBHOOK_URL?.trim()
        : bp.ivrConfirmWebhookUrl?.trim() || process.env.IVR_CONFIRM_WEBHOOK_URL?.trim();

    if (!webhookUrl || !/^https?:\/\//i.test(webhookUrl)) {
      return { triggered: false, reason: 'webhook_not_configured' };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const authHeader = bp.ivrAuthHeader?.trim() || process.env.IVR_WEBHOOK_AUTH_HEADER?.trim();
    if (authHeader) {
      headers['Authorization'] = authHeader;
    }

    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        event: input.event,
        phone: rawPhone.startsWith('+') ? rawPhone : `+91${phone10}`,
        phone10,
        childName: input.childName || input.parentName || 'Student',
        parentName: input.parentName || input.childName || 'Parent',
        demoDate: input.demoDate || '',
        demoTime: input.demoTime || '',
        teacherName: input.teacherName || '',
        joinUrl: input.joinUrl || 'https://leadpilot.mhitendra.in/join-demo',
        triggeredAt: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      console.warn(`[ivr] webhook ${input.event} returned HTTP ${res.status}`);
      return { triggered: false, reason: `http_${res.status}` };
    }
    return { triggered: true };
  } catch (err) {
    console.warn(`[ivr] webhook ${input.event} error:`, err);
    return {
      triggered: false,
      reason: err instanceof Error ? err.message : 'fetch_failed',
    };
  }
}
