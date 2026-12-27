import type { SupabaseClient } from '@supabase/supabase-js';
import { getPersistedConversationState } from '@/lib/ai/conversation-state';

/**
 * Lightweight Telegram Bot notification helper for LeadPilot.
 *
 * No-ops cleanly when `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID` is not
 * configured, so existing environments without Telegram keep working.
 */

export async function sendTelegramMessage(
  text: string,
  chatId?: string,
  replyMarkup?: Record<string, unknown>
): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const rawChatIds = chatId || process.env.TELEGRAM_CHAT_ID;
  if (!token || !rawChatIds) return false;
  const targetChatIds = rawChatIds
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (targetChatIds.length === 0) return false;

  let anyOk = false;
  for (const targetChatId of targetChatIds) {
    try {
      const payload: Record<string, unknown> = {
        chat_id: targetChatId,
        text: text.slice(0, 4000),
        disable_web_page_preview: true,
      };
      if (replyMarkup) {
        payload.reply_markup = replyMarkup;
      }
      const res = await fetch(
        `https://api.telegram.org/bot${token}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn('[telegram] sendMessage failed:', res.status, errText);
      } else {
        anyOk = true;
      }
    } catch (err) {
      console.warn('[telegram] sendMessage error:', err);
    }
  }
  return anyOk;
}

export async function sendTelegramTyping(chatId?: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const targetChatId = chatId || process.env.TELEGRAM_CHAT_ID;
  if (!token || !targetChatId) return;

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: targetChatId, action: 'typing' }),
    });
  } catch {
    // best-effort cosmetic indicator
  }
}

function resolveCohortBadge(args: {
  productKey?: string | null;
  appointmentType?: string | null;
  tagNames?: string[];
  titleOrText?: string | null;
}): 'GOC' | 'GTC' | null {
  const haystack = [
    args.productKey,
    args.appointmentType,
    args.titleOrText,
    ...(args.tagNames ?? []),
  ]
    .filter(Boolean)
    .join(' ');
  if (/\b(?:gtc|gtcpw|gtc_nurture|teacher|masterclass)\b/i.test(haystack)) {
    return 'GTC';
  }
  if (/\b(?:goc|goc_nurture|abacus_kids|abacus demo|kids|2-day)\b/i.test(haystack)) {
    return 'GOC';
  }
  return null;
}

function formatCohortDetail(cohort: 'GOC' | 'GTC' | null): string | null {
  if (cohort === 'GTC') return 'GTC (GeniPlus Teachers Community)';
  if (cohort === 'GOC') return 'GOC (GeniPlus Online Classes)';
  return null;
}

async function fetchLeadContext(
  db: SupabaseClient | undefined,
  contactId: string | undefined,
  conversationId: string
): Promise<{
  name: string | null;
  phone: string | null;
  email: string | null;
  productKey: string | null;
  appointmentType: string | null;
  preferredDateText: string | null;
  tagNames: string[];
}> {
  if (!db) {
    return {
      name: null,
      phone: null,
      email: null,
      productKey: null,
      appointmentType: null,
      preferredDateText: null,
      tagNames: [],
    };
  }
  try {
    const [{ data: contact }, { data: tagRows }, state] = await Promise.all([
      contactId
        ? db
            .from('contacts')
            .select('name, phone, email')
            .eq('id', contactId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      contactId
        ? db
            .from('contact_tags')
            .select('tags(name)')
            .eq('contact_id', contactId)
        : Promise.resolve({ data: [] }),
      getPersistedConversationState(db, conversationId).catch(() => null),
    ]);
    const tagNames: string[] = [];
    for (const row of (tagRows ?? []) as Array<{ tags?: { name?: string } | Array<{ name?: string }> | null }>) {
      const t = Array.isArray(row.tags) ? row.tags[0] : row.tags;
      if (t?.name) tagNames.push(t.name);
    }
    return {
      name: contact?.name ?? null,
      phone: contact?.phone ?? null,
      email: contact?.email || state?.email || null,
      productKey: state?.productKey ?? null,
      appointmentType: state?.appointmentType ?? null,
      preferredDateText:
        state?.preferredDateText || state?.preferredTimeText || null,
      tagNames,
    };
  } catch {
    return {
      name: null,
      phone: null,
      email: null,
      productKey: null,
      appointmentType: null,
      preferredDateText: null,
      tagNames: [],
    };
  }
}

async function sendLocalTelegramOrHermes(text: string, payload: Record<string, unknown>): Promise<void> {
  const hermesUrl = process.env.HERMES_LOCAL_WEBHOOK_URL;
  if (hermesUrl) {
    try {
      await fetch(hermesUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, text }),
      });
    } catch (err) {
      console.warn('[telegram] HERMES_LOCAL_WEBHOOK_URL failed:', err);
    }
  }

  const localToken = process.env.LOCAL_TELEGRAM_BOT_TOKEN;
  const localChatIds = process.env.LOCAL_TELEGRAM_CHAT_ID;
  if (!localToken || !localChatIds) return;

  for (const chatId of localChatIds.split(',').map((s) => s.trim()).filter(Boolean)) {
    try {
      await fetch(`https://api.telegram.org/bot${localToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: text.slice(0, 4000),
          disable_web_page_preview: true,
        }),
      });
    } catch (err) {
      console.warn('[telegram] local sendMessage error:', err);
    }
  }
}

function isLocalLeadTags(tagNames: string[]): boolean {
  return tagNames.some((t) => {
    const lower = t.trim().toLowerCase();
    return lower === 'local_lead' || lower === 'local_nurture';
  });
}

export async function notifyTelegramHandoff(args: {
  db?: SupabaseClient;
  accountId: string;
  conversationId: string;
  contactId?: string;
  contactName?: string | null;
  phone?: string | null;
  lastUserMessage?: string | null;
  reason: string;
}): Promise<void> {
  const ctx = await fetchLeadContext(
    args.db,
    args.contactId,
    args.conversationId
  );
  if (isLocalLeadTags(ctx.tagNames)) {
    const name = args.contactName || ctx.name || 'Lead';
    const phone = args.phone || ctx.phone;
    const msg = [
      `[LOCAL] LeadPilot Handoff (${args.reason})`,
      `Lead: ${name}${phone ? ` (${phone})` : ''}`,
      args.lastUserMessage ? `Message: ${args.lastUserMessage}` : null,
      `[acc:${args.accountId}] [conv:${args.conversationId}]`,
    ]
      .filter(Boolean)
      .join('\n');
    await sendLocalTelegramOrHermes(msg, {
      event: 'local_handoff',
      accountId: args.accountId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      name,
      phone,
      reason: args.reason,
      lastUserMessage: args.lastUserMessage ?? null,
    });
    return;
  }
  const name = args.contactName || ctx.name || 'Lead';
  const phone = args.phone || ctx.phone;
  const cohort = resolveCohortBadge({
    productKey: ctx.productKey,
    appointmentType: ctx.appointmentType,
    tagNames: ctx.tagNames,
    titleOrText: args.lastUserMessage,
  });
  const cohortLabel = formatCohortDetail(cohort);
  const program =
    cohortLabel ||
    (ctx.productKey
      ? `${ctx.productKey}${ctx.appointmentType ? ` — ${ctx.appointmentType}` : ''}`
      : null);
  const tagBadge = cohort ? `[${cohort}] ` : '';

  const lines = [
    `${tagBadge}LeadPilot AI Handoff (${args.reason})`,
    `Lead: ${name}${phone ? ` (${phone})` : ''}`,
    ctx.email ? `Email: ${ctx.email}` : null,
    program ? `Program: ${program}` : null,
    ctx.preferredDateText
      ? `Requested Slot: ${ctx.preferredDateText}${cohort ? ` [${cohort}]` : ''}`
      : null,
    args.lastUserMessage ? `Question: ${args.lastUserMessage}` : null,
    '',
    'Reply to this message to save the answer into the Knowledge Base.',
    `[acc:${args.accountId}] [conv:${args.conversationId}]`,
  ].filter((l): l is string => l !== null);

  await sendTelegramMessage(lines.join('\n'));
}

export async function notifyTelegramBooking(args: {
  db?: SupabaseClient;
  accountId: string;
  conversationId: string;
  contactId?: string;
  status: 'confirmed' | 'pending_approval';
  lastUserMessage?: string | null;
  aiReply?: string | null;
  calendarAction?: string | null;
  slotText?: string | null;
}): Promise<void> {
  const ctx = await fetchLeadContext(
    args.db,
    args.contactId,
    args.conversationId
  );
  if (isLocalLeadTags(ctx.tagNames)) {
    return;
  }
  const name = ctx.name || 'Lead';
  const cohort = resolveCohortBadge({
    productKey: ctx.productKey,
    appointmentType: ctx.appointmentType,
    tagNames: ctx.tagNames,
    titleOrText: `${args.lastUserMessage ?? ''} ${args.aiReply ?? ''}`,
  });
  const cohortLabel = formatCohortDetail(cohort);
  const program =
    cohortLabel ||
    (ctx.productKey
      ? `${ctx.productKey}${ctx.appointmentType ? ` — ${ctx.appointmentType}` : ''}`
      : null);
  const slot = args.slotText || ctx.preferredDateText;
  const tagBadge = cohort ? `[${cohort}] ` : '';

  const header =
    args.status === 'confirmed'
      ? `${tagBadge}LeadPilot Booking Confirmed`
      : `${tagBadge}LeadPilot Booking Approval Needed`;

  const lines = [
    header,
    `Lead: ${name}${ctx.phone ? ` (${ctx.phone})` : ''}`,
    ctx.email ? `Email: ${ctx.email}` : null,
    program ? `Program: ${program}` : null,
    slot ? `Slot: ${slot}${cohort ? ` [${cohort}]` : ''}` : null,
    args.calendarAction ? `Action: ${args.calendarAction}` : null,
    args.lastUserMessage ? `Customer: ${args.lastUserMessage}` : null,
    args.aiReply ? `AI Reply: ${args.aiReply}` : null,
    `[acc:${args.accountId}] [conv:${args.conversationId}]`,
  ].filter((l): l is string => l !== null);

  const replyMarkup =
    args.status === 'pending_approval'
      ? {
          inline_keyboard: [
            [
              {
                text: '✅ Approve',
                callback_data: `approve:${args.conversationId}`,
              },
              {
                text: '❌ Disapprove',
                callback_data: `disapprove:${args.conversationId}`,
              },
            ],
          ],
        }
      : undefined;

  await sendTelegramMessage(lines.join('\n'), undefined, replyMarkup);
}
