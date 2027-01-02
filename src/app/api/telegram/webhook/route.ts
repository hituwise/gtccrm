import { after, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { ingestDocument, retrieveKnowledge } from '@/lib/ai/knowledge';
import { buildTenantAiSystemPrompt } from '@/lib/ai/tenant-prompt-builder';
import { sendTelegramMessage, sendTelegramTyping } from '@/lib/telegram/notify';
import { engineSendText } from '@/lib/flows/meta-send';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { getPersistedConversationState, persistConversationState } from '@/lib/ai/conversation-state';
import { executeBookAppointment } from '@/lib/ai/actions/calendar-actions';
import { formatDemoBookingConfirmation } from '@/lib/ai/actions/action-runner';
import { DEFAULT_PRODUCT_CONFIGS, type ProductKey, type TenantProductConfig } from '@/lib/ai/actions/types';
import { findActiveBookingForContact } from '@/lib/calendar/booking-coordinator';
import {
  applyStageTags,
  ensureContactHasTag,
  ensureStudentsPipeline,
  moveStudentToDemoDone,
  syncStudentBookingToCalendar,
  upsertContactCustomFields,
} from '@/lib/students/sync';
import { parseBookingSlot } from '@/lib/calendar/date-parser';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { syncContactDealWithPaymentPlan } from '@/lib/payments/sync-deal';
import { updateLeadTemperature } from '@/lib/ai/actions/tag-service';
import { triggerIvrWebhook } from '@/lib/ivr/trigger-call';

interface TelegramMessage {
  message_id?: number;
  chat?: { id?: number | string };
  from?: {
    id?: number;
    first_name?: string;
    last_name?: string;
    username?: string;
  };
  text?: string;
  reply_to_message?: {
    text?: string;
  };
}

interface TelegramCallbackQuery {
  id: string;
  data?: string;
  message?: {
    chat?: { id?: number | string };
    text?: string;
  };
}

async function answerCallback(callbackQueryId: string, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
  }).catch(() => {});
}

function isAllowedChat(chatId: string | number | undefined): boolean {
  if (!chatId) return false;
  const raw = process.env.TELEGRAM_CHAT_ID;
  if (!raw) return true;
  const allowed = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.length === 0 || allowed.includes(String(chatId));
}

const RECENT_UPDATE_TTL_MS = 10 * 60 * 1000;
const recentTelegramUpdateIds = new Map<number, number>();

function isDuplicateTelegramUpdate(updateId: number): boolean {
  const now = Date.now();
  for (const [id, ts] of recentTelegramUpdateIds.entries()) {
    if (now - ts > RECENT_UPDATE_TTL_MS) {
      recentTelegramUpdateIds.delete(id);
    }
  }
  if (recentTelegramUpdateIds.has(updateId)) {
    return true;
  }
  recentTelegramUpdateIds.set(updateId, now);
  return false;
}

/**
 * POST /api/telegram/webhook
 *
 * Immediately acknowledges Telegram with 200 OK and processes updates in `after()`
 * so slow WhatsApp/LLM operations never trigger Telegram webhook retries.
 */
export async function POST(request: Request) {
  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (expectedSecret) {
    const supplied = request.headers.get('x-telegram-bot-api-secret-token');
    if (supplied !== expectedSecret) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
  }

  const update = (await request.json().catch(() => null)) as {
    update_id?: number;
    message?: TelegramMessage;
    callback_query?: TelegramCallbackQuery;
  } | null;

  if (!update) {
    return NextResponse.json({ ok: true });
  }

  if (
    typeof update.update_id === 'number' &&
    isDuplicateTelegramUpdate(update.update_id)
  ) {
    return NextResponse.json({ ok: true, deduped: true });
  }

  after(async () => {
    try {
      await processTelegramUpdate(update);
    } catch (err) {
      console.error('[telegram/webhook] background processing error:', err);
    }
  });

  return NextResponse.json({ ok: true });
}

async function processTelegramUpdate(
  update: {
    update_id?: number;
    message?: TelegramMessage;
    callback_query?: TelegramCallbackQuery;
  } | null
) {

  // 1. Handle Approve / Disapprove inline button clicks
  if (update?.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat?.id ? String(cb.message.chat.id) : null;
    if (!isAllowedChat(chatId ?? undefined)) {
      return NextResponse.json({ ok: true });
    }

    const [action, conversationId] = (cb.data ?? '').split(':');
    if (
      (action === 'verify_gtc_1999' || action === 'verify_gtc_full') &&
      conversationId
    ) {
      try {
        const db = supabaseAdmin();
        const contactId = conversationId;
        const isFull = action === 'verify_gtc_full';
        const paidAmount = isFull ? 6499 : 1999;
        const { data: contact } = await db
          .from('contacts')
          .select('id, account_id, user_id, name, phone')
          .eq('id', contactId)
          .maybeSingle();

        if (!contact) {
          await answerCallback(cb.id, 'Contact not found.');
          return NextResponse.json({ ok: true });
        }

        const { data: acc } = await db
          .from('accounts')
          .select('owner_user_id')
          .eq('id', contact.account_id)
          .maybeSingle();
        const actorUserId = contact.user_id || acc?.owner_user_id;

        const { data: existingPlan } = await db
          .from('contact_payment_plans')
          .select('id')
          .eq('account_id', contact.account_id)
          .eq('contact_id', contact.id)
          .eq('program', 'GTC')
          .neq('status', 'cancelled')
          .limit(1)
          .maybeSingle();

        if (existingPlan?.id) {
          await db
            .from('contact_payment_plans')
            .update({
              plan_name: 'GTC Membership',
              total_amount: 6499,
              paid_amount: paidAmount,
              status: isFull ? 'paid' : 'partial',
              updated_at: new Date().toISOString(),
            })
            .eq('id', existingPlan.id);
        } else if (actorUserId) {
          await db.from('contact_payment_plans').insert({
            account_id: contact.account_id,
            contact_id: contact.id,
            user_id: actorUserId,
            program: 'GTC',
            plan_name: 'GTC Membership',
            total_amount: 6499,
            paid_amount: paidAmount,
            status: isFull ? 'paid' : 'partial',
          });
        }

        if (actorUserId) {
          await syncContactDealWithPaymentPlan(db, contact.account_id, contact.id, actorUserId);
        }

        await ensureContactHasTag(db, contact.account_id, contact.id, 'GTC_PAYMENT_VERIFIED');
        if (isFull) {
          await ensureContactHasTag(db, contact.account_id, contact.id, 'GTC_FULL_PAID');
        } else {
          await Promise.all([
            ensureContactHasTag(db, contact.account_id, contact.id, 'GTC_1999_PAID'),
            ensureContactHasTag(db, contact.account_id, contact.id, 'BALANCE_PENDING'),
          ]);
        }

        await db
          .from('webinar_attendees')
          .update({ enrolled: true, updated_at: new Date().toISOString() })
          .eq('account_id', contact.account_id)
          .eq('contact_id', contact.id);

        await answerCallback(cb.id, isFull ? 'Verified Full ₹6,499!' : 'Verified ₹1,999 Pass!');
        if (chatId) {
          await sendTelegramMessage(
            isFull
              ? `✅ Full GTC Payment Verified (₹6,499) for ${contact.name || contact.phone}\n🏷️ Tags: GTC_PAYMENT_VERIFIED, GTC_FULL_PAID\n📊 Deal & Dashboard revenue updated (₹0 pending).`
              : `✅ Initial GTC Payment Verified (₹1,999) for ${contact.name || contact.phone}\n🏷️ Tags: GTC_PAYMENT_VERIFIED, GTC_1999_PAID, BALANCE_PENDING\n📊 Deal & Dashboard updated (₹1,999 collected / ₹4,500 pending).`,
            chatId
          );
        }
      } catch (err) {
        console.error('[telegram/webhook] verify_gtc error:', err);
        await answerCallback(cb.id, 'Verification failed.');
      }
      return NextResponse.json({ ok: true });
    }

    if (
      (action === 'approve' || action === 'disapprove') &&
      conversationId
    ) {
      try {
        const db = supabaseAdmin();
        const { data: conv } = await db
          .from('conversations')
          .select('id, account_id, contact_id, user_id')
          .eq('id', conversationId)
          .maybeSingle();

        if (!conv) {
          await answerCallback(cb.id, 'Conversation not found.');
          return NextResponse.json({ ok: true });
        }

        const { data: acc } = await db
          .from('accounts')
          .select('owner_user_id')
          .eq('id', conv.account_id)
          .maybeSingle();
        const senderUserId = conv.user_id || acc?.owner_user_id;

        if (!senderUserId) {
          await answerCallback(cb.id, 'Account owner not found.');
          return NextResponse.json({ ok: true });
        }

        let replyText: string;
        let telegramStatusSuffix = '';
        if (action === 'approve') {
          const [{ data: contact }, state, aiConfig, activeBooking, { data: recentMsgs }, { data: cvals }] =
            await Promise.all([
              db
                .from('contacts')
                .select('name, email')
                .eq('id', conv.contact_id)
                .maybeSingle(),
              getPersistedConversationState(db, conv.id).catch(() => null),
              loadAiConfig(db, conv.account_id).catch(() => null),
              findActiveBookingForContact(db, conv.account_id, conv.contact_id).catch(() => null),
              db
                .from('messages')
                .select('sender_type, content_text')
                .eq('conversation_id', conv.id)
                .order('created_at', { ascending: false })
                .limit(10),
              db
                .from('contact_custom_values')
                .select('value, custom_fields(field_name)')
                .eq('contact_id', conv.contact_id),
            ]);
          const leadName = contact?.name || 'there';
          const effectiveEmail = contact?.email || state?.email || null;

          // Extract fallback slot from Telegram alert text, recent messages, or Student custom fields
          const alertText = cb.message?.text || '';
          const alertSlotMatch = alertText.match(/(?:Slot|Time|Requested)\s*:\s*(.+)/i);
          let cfDemoDate = '';
          let cfDemoTime = '';
          for (const row of (cvals ?? []) as Array<{
            value: string;
            custom_fields: { field_name?: string } | Array<{ field_name?: string }> | null;
          }>) {
            const cf = Array.isArray(row.custom_fields) ? row.custom_fields[0] : row.custom_fields;
            const fn = cf?.field_name?.trim().toLowerCase();
            if (fn === 'demo date' && row.value) cfDemoDate = row.value.trim();
            if (fn === 'demo time' && row.value) cfDemoTime = row.value.trim();
          }
          const msgTimeMatch = (recentMsgs ?? [])
            .map((m) =>
              (m.content_text || '').match(
                /\b(\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i
              )?.[1]
            )
            .find(Boolean);

          const slotText =
            state?.parsedStartTime ||
            (state?.preferredDateText && state?.preferredTimeText
              ? `${state.preferredDateText} at ${state.preferredTimeText}`
              : state?.preferredDateText || state?.preferredTimeText) ||
            (cfDemoDate && cfDemoTime ? `${cfDemoDate} at ${cfDemoTime}` : cfDemoTime || null) ||
            alertSlotMatch?.[1]?.trim() ||
            (msgTimeMatch ? `today at ${msgTimeMatch}` : null);
          const resolvedKey = (state?.productKey || 'ABACUS_KIDS') as ProductKey;
          const productConfigsMap = aiConfig?.productConfigs as
            | Record<string, TenantProductConfig>
            | undefined;
          const productConfig =
            productConfigsMap?.[resolvedKey] ||
            DEFAULT_PRODUCT_CONFIGS[resolvedKey] ||
            DEFAULT_PRODUCT_CONFIGS.ABACUS_KIDS;

          let bookedIsoStart: string | null = activeBooking?.start_time ?? null;
          let meetLink: string | null =
            activeBooking?.meet_link || productConfig?.meetingLink || null;

          if (!activeBooking && slotText) {
            const bookRes = await executeBookAppointment({
              db,
              accountId: conv.account_id,
              contactId: conv.contact_id,
              conversationId: conv.id,
              configOwnerUserId: senderUserId,
              productKey: resolvedKey,
              productConfig,
              preferredTimeText: slotText,
              email: effectiveEmail,
              customerName: leadName,
              parentName: leadName,
            }).catch((err) => ({
              action: 'book_appointment' as const,
              success: false,
              error: err instanceof Error ? err.message : 'Booking failed',
            }));

            if (bookRes.success && bookRes.startTime) {
              bookedIsoStart = bookRes.startTime;
              meetLink = bookRes.meetLink || productConfig?.meetingLink || meetLink;
              await persistConversationState(db, conv.account_id, conv.contact_id, conv.id, {
                state: 'BOOKED',
                productKey: resolvedKey,
                appointmentType: productConfig?.appointmentType,
                parsedStartTime: bookRes.startTime,
              }).catch(() => {});
              telegramStatusSuffix = '\n📅 Google Calendar event created.';
            } else {
              telegramStatusSuffix = `\n⚠️ Calendar event not created (${bookRes.error || 'missing slot/email'}).`;
            }
          } else if (activeBooking) {
            telegramStatusSuffix = '\n📅 Existing Google Calendar event confirmed.';
          } else {
            telegramStatusSuffix = '\n⚠️ No date/time slot saved on this thread to create a calendar event.';
          }

          if (!bookedIsoStart && !slotText) {
            await sendTelegramMessage(
              `⚠️ No date/time found for ${leadName} on this thread — please swipe-reply to this alert with the exact time (e.g. "4:00 PM today") so we send a complete confirmation with time.`,
              String(chatId)
            );
            return NextResponse.json({ ok: true });
          }

          if (bookedIsoStart) {
            const apptName =
              resolvedKey === 'ABACUS_KIDS'
                ? 'Abacus demo'
                : productConfig?.appointmentType || productConfig?.name || 'session';
            replyText = formatDemoBookingConfirmation({
              appointmentType: apptName,
              isoStartTime: bookedIsoStart,
              durationMinutes: productConfig?.durationMinutes || 30,
              timezone: productConfig?.timezone || 'Asia/Kolkata',
              meetLink,
              meetingMode: productConfig?.meetingMode || 'GOOGLE_MEET',
              parentName: leadName,
              email: effectiveEmail,
            });
          } else {
            const isGtc = resolvedKey === 'GTC';
            const linkLine =
              meetLink && meetLink.startsWith('http')
                ? `\n\n🔗 Join Link: ${meetLink}`
                : '';
            replyText = isGtc
              ? `Confirmed, ${leadName}! Your 1-on-1 GeniPlus Teachers Community (GTC) Discovery Call is approved for ${slotText || 'your requested slot'}.${linkLine}`
              : `Confirmed, ${leadName}! Your free 1-on-1 GeniPlus Kids Online Abacus Demo is approved for ${slotText || 'your requested slot'}.${linkLine}`;
          }
        } else {
          replyText =
            'Thank you for your patience! That time slot is currently unavailable. Could you please share another convenient day and time?';
        }

        await engineSendText({
          accountId: conv.account_id,
          userId: senderUserId,
          conversationId: conv.id,
          contactId: conv.contact_id,
          text: replyText,
          aiGenerated: false,
        });

        if (action === 'approve') {
          const { data: cPhone } = await db
            .from('contacts')
            .select('name, phone')
            .eq('id', conv.contact_id)
            .maybeSingle();
          void triggerIvrWebhook(db, conv.account_id, {
            event: 'demo_confirmed',
            phone: cPhone?.phone,
            parentName: cPhone?.name,
            childName: cPhone?.name,
          });
        }

        await answerCallback(
          cb.id,
          action === 'approve' ? 'Approved!' : 'Requested alternate slot!'
        );
        if (chatId) {
          await sendTelegramMessage(
            action === 'approve'
              ? `✅ Approved & notified lead on WhatsApp.${telegramStatusSuffix}\n[acc:${conv.account_id}] [conv:${conversationId}]`
              : `❌ Disapproved & asked lead for an alternate slot on WhatsApp.\n[acc:${conv.account_id}] [conv:${conversationId}]`,
            chatId
          );
        }
      } catch (err) {
        console.error('[telegram/webhook] callback error:', err);
        await answerCallback(cb.id, 'Failed to send WhatsApp update.');
      }
    }
    return NextResponse.json({ ok: true });
  }

  const msg = update?.message;
  if (!msg?.text || !msg.chat?.id) {
    return NextResponse.json({ ok: true });
  }

  console.log('[telegram/webhook] incoming chat:', String(msg.chat.id));

  if (/^\/chatid\b/i.test(msg.text.trim())) {
    await sendTelegramMessage(
      `Chat ID: \`${msg.chat.id}\``,
      String(msg.chat.id)
    );
    return NextResponse.json({ ok: true });
  }

  if (!isAllowedChat(msg.chat.id)) {
    return NextResponse.json({ ok: true });
  }

  // 2. Direct message to Telegram bot -> LeadPilot OpenAI + KB (Admin mode)
  const replySource = msg.reply_to_message?.text ?? '';
  const accMatch = replySource.match(/\[acc:([0-9a-f-]+)\]/i);
  const convMatch = replySource.match(/\[conv:([0-9a-f-]+)\]/i);
  if (!accMatch) {
    try {
      void sendTelegramTyping(String(msg.chat.id));
      const db = supabaseAdmin();
      let accountId = process.env.TELEGRAM_ACCOUNT_ID || null;
      if (!accountId) {
        const { data: cfg } = await db
          .from('ai_configs')
          .select('account_id')
          .eq('is_active', true)
          .limit(1)
          .maybeSingle();
        accountId = cfg?.account_id ?? null;
      }

      if (!accountId) {
        await sendTelegramMessage(
          'LeadPilot Bot is active, but no active AI config was found.',
          String(msg.chat.id)
        );
        return NextResponse.json({ ok: true });
      }

      const aiConfig = await loadAiConfig(db, accountId);
      if (!aiConfig) {
        await sendTelegramMessage(
          'LeadPilot AI config is not active or missing an API key.',
          String(msg.chat.id)
        );
        return NextResponse.json({ ok: true });
      }

      const trimmedText = msg.text.trim();
      if (/^\/teachers$/i.test(trimmedText)) {
        const { data: teachers } = await db
          .from('team_teachers')
          .select('name, program, is_active, weekly_days, daily_slots, day_slots')
          .eq('account_id', accountId)
          .order('created_at', { ascending: true });

        if (!teachers || teachers.length === 0) {
          await sendTelegramMessage('No teachers configured yet.', String(msg.chat.id));
        } else {
          const list = teachers
            .map((t) => {
              const ds =
                t.day_slots && typeof t.day_slots === 'object' && !Array.isArray(t.day_slots)
                  ? (t.day_slots as Record<string, string[]>)
                  : {};
              const dayEntries = Object.entries(ds);
              if (dayEntries.length > 0) {
                const dayLines = dayEntries
                  .map(([d, s]) => `    ${d.slice(0, 3)}: ${(s || []).join(', ')}`)
                  .join('\n');
                return `• ${t.name} [${t.program}] (${t.is_active ? 'Active' : 'Paused'})\n${dayLines}`;
              }
              return `• ${t.name} [${t.program}] (${t.is_active ? 'Active' : 'Paused'})\n  Days: ${(t.weekly_days || []).map((d: string) => d.slice(0, 3)).join(', ')}\n  Slots: ${(t.daily_slots || []).join(', ')}`;
            })
            .join('\n\n');
          await sendTelegramMessage(
            `Teachers & Demo Availability:\n\n${list}\n\nTo update slots: /teacher Name | 10:00 AM, 4:00 PM, 6:00 PM`,
            String(msg.chat.id)
          );
        }
        return NextResponse.json({ ok: true });
      }

      if (/^\/teacher\s+/i.test(trimmedText)) {
        const payload = trimmedText.replace(/^\/teacher\s+/i, '');
        const parts = payload.split('|').map((s) => s.trim());
        const rawName = parts[0];
        const hasProgram = parts.length >= 3;
        const rawProgram = hasProgram ? parts[1] : undefined;
        const rawSlots = hasProgram ? parts[2] : parts[1];
        if (!rawName || !rawSlots) {
          await sendTelegramMessage(
            'Usage: /teacher Pinal Ma\'am | GOC | 10:00 AM, 4:00 PM, 6:00 PM\n(or /teacher Name | 10:00 AM, 4:00 PM)',
            String(msg.chat.id)
          );
          return NextResponse.json({ ok: true });
        }
        const slots = rawSlots
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const { data: existing } = await db
          .from('team_teachers')
          .select('id, name, program')
          .eq('account_id', accountId)
          .ilike('name', rawName)
          .maybeSingle();

        if (existing?.id) {
          const updateData: Record<string, unknown> = {
            daily_slots: slots,
            updated_at: new Date().toISOString(),
          };
          if (rawProgram) updateData.program = rawProgram.slice(0, 100);
          await db
            .from('team_teachers')
            .update(updateData)
            .eq('id', existing.id);
          await sendTelegramMessage(
            `Updated ${existing.name}${rawProgram ? ` [${rawProgram}]` : ''} slots: ${slots.join(', ')}`,
            String(msg.chat.id)
          );
        } else {
          const prog = rawProgram ? rawProgram.slice(0, 100) : 'GOC';
          await db.from('team_teachers').insert({
            account_id: accountId,
            name: rawName,
            program: prog,
            daily_slots: slots,
          });
          await sendTelegramMessage(
            `Added teacher ${rawName} [${prog}] with slots: ${slots.join(', ')}`,
            String(msg.chat.id)
          );
        }
        return NextResponse.json({ ok: true });
      }

      if (/^\/(today|leads|bookings)$/i.test(trimmedText)) {
        const summary = await buildTodayLeadPilotSummary(db, accountId);
        await sendTelegramMessage(summary, String(msg.chat.id));
        return NextResponse.json({ ok: true });
      }

      // Daily Group Demo Check-in reply or direct group schedule update
      const replyToText = msg.reply_to_message?.text || '';
      const isReplyToDailyCheckin = replyToText.includes('[LeadPilot Daily Demo Check-in');
      const isDirectDailyDemoMsg =
        /\b(?:today(?:'s)?|aaj)\b/i.test(trimmedText) &&
        /\b(?:group\s*demo|demo\s*(?:class|time|timing|schedule))\b/i.test(trimmedText) &&
        !/\b(?:live\s*reminder|send\s*live)\b/i.test(trimmedText);

      if (isReplyToDailyCheckin || isDirectDailyDemoMsg) {
        try {
          void sendTelegramTyping(String(msg.chat.id));
          const now = new Date();
          const istDate = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(now);
          const istDayShort = new Intl.DateTimeFormat('en-US', {
            timeZone: 'Asia/Kolkata',
            weekday: 'short',
          }).format(now);

          const { data: allTeachers } = await db
            .from('team_teachers')
            .select('id, name, program, day_slots, daily_slots')
            .eq('account_id', accountId);

          const teacherNames = (allTeachers ?? []).map((t) => t.name).filter(Boolean);
          let entries: Array<{ teacherName: string; times: string[] }> = [];

          const aiConfig = await loadAiConfig(db, accountId).catch(() => null);
          if (aiConfig) {
            try {
              const parsed = await generateReply({
                config: aiConfig,
                systemPrompt:
                  `Extract today's group demo schedule from the team's Telegram message. ` +
                  `Known teachers: ${teacherNames.join(', ') || 'Team'}. ` +
                  `Note: 1:00-8:59 without AM/PM means PM (e.g. "5" or "5:00" -> "5:00 PM"). ` +
                  `Return ONLY valid JSON: {"entries": [{"teacherName": string, "times": ["5:00 PM"]}]}`,
                messages: [{ role: 'user', content: trimmedText }],
              });
              const m = parsed.text?.match(/\{[\s\S]*\}/);
              if (m) {
                const obj = JSON.parse(m[0]) as {
                  entries?: Array<{ teacherName?: string; times?: string[] }>;
                };
                entries = (obj.entries ?? [])
                  .filter((e) => Array.isArray(e.times) && e.times.length > 0)
                  .map((e) => ({
                    teacherName: (e.teacherName || teacherNames[0] || 'Team').trim(),
                    times: e.times!.map((t) => t.trim()).filter(Boolean),
                  }));
              }
            } catch {
              // fallback below
            }
          }

          // Regex fallback if AI didn't extract
          if (entries.length === 0) {
            const timesFound: string[] = [];
            const timeRegex = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/gi;
            let tm: RegExpExecArray | null;
            while ((tm = timeRegex.exec(trimmedText)) !== null) {
              let h = parseInt(tm[1], 10);
              const min = tm[2] ? tm[2] : '00';
              let mer = tm[3]?.toUpperCase();
              if (!mer && h >= 1 && h <= 8) mer = 'PM';
              if (!mer && h >= 9 && h <= 11) mer = 'AM';
              if (mer && h >= 1 && h <= 12) {
                timesFound.push(`${h}:${min} ${mer}`);
              }
            }
            const matchedTeacher =
              (allTeachers ?? []).find((t) =>
                trimmedText.toLowerCase().includes(t.name.toLowerCase().split(' ')[0])
              )?.name ||
              teacherNames[0] ||
              'Team';
            if (timesFound.length > 0) {
              entries = [{ teacherName: matchedTeacher, times: timesFound }];
            }
          }

          if (entries.length === 0) {
            await sendTelegramMessage(
              'Could not find a timing in your reply. Please include the time & teacher, e.g. "5:00 PM with Pinal".',
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }

          const updatedLines: string[] = [];
          for (const entry of entries) {
            const targetTeacher = (allTeachers ?? []).find((t) =>
              t.name.toLowerCase().includes(entry.teacherName.toLowerCase().split(' ')[0])
            );
            if (targetTeacher) {
              const currentDaySlots =
                targetTeacher.day_slots &&
                typeof targetTeacher.day_slots === 'object' &&
                !Array.isArray(targetTeacher.day_slots)
                  ? ({ ...(targetTeacher.day_slots as Record<string, string[]>) })
                  : {};
              currentDaySlots[istDayShort] = entry.times;
              await db
                .from('team_teachers')
                .update({ day_slots: currentDaySlots })
                .eq('id', targetTeacher.id);
              updatedLines.push(`• ${targetTeacher.name}: ${entry.times.join(', ')}`);
            } else {
              updatedLines.push(`• ${entry.teacherName}: ${entry.times.join(', ')}`);
            }
          }

          await db.from('ai_action_logs').insert({
            account_id: accountId,
            action: 'DAILY_GROUP_DEMO_SET',
            source: 'telegram',
            details: {
              istDate,
              istDayShort,
              entries,
              rawText: trimmedText,
            },
          });

          await sendTelegramMessage(
            `✅ Recorded Today's Group Demo (${istDayShort}, ${istDate}):\n${updatedLines.join('\n')}\n\nLeadPilot AI will now share these timings with parents.`,
            String(msg.chat.id)
          );
        } catch (err) {
          console.error('[telegram/webhook] daily demo check-in error:', err);
          await sendTelegramMessage(
            'Failed to record today\'s group demo timing.',
            String(msg.chat.id)
          );
        }
        return NextResponse.json({ ok: true });
      }

      // Time-slot live reminder trigger, e.g. "demo for 5:00 PM today send this live reminder"
      const liveTimeMatch =
        trimmedText.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i) ||
        trimmedText.match(/\b(\d{1,2}):(\d{2})\b/);
      if (
        liveTimeMatch &&
        /\b(?:live|reminder|goc_class_live|class live|demo live)\b/i.test(trimmedText) &&
        /\b(?:send|trigger|broadcast|live|reminder)\b/i.test(trimmedText)
      ) {
        try {
          void sendTelegramTyping(String(msg.chat.id));
          let hour = parseInt(liveTimeMatch[1], 10);
          const minute = liveTimeMatch[2] ? parseInt(liveTimeMatch[2], 10) : 0;
          const mer = liveTimeMatch[3]?.toLowerCase();
          if (mer === 'pm' && hour < 12) hour += 12;
          if (mer === 'am' && hour === 12) hour = 0;
          // If no AM/PM specified (e.g. "7:30", "5:00"), assume PM for 1:00-8:59 demo hours
          if (!mer && hour >= 1 && hour <= 8) hour += 12;

          const baseDate = new Date();
          if (/\b(?:tomorrow|kal)\b/i.test(trimmedText)) {
            baseDate.setUTCDate(baseDate.getUTCDate() + 1);
          }
          const istDateStr = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(baseDate);

          const hStr = String(hour).padStart(2, '0');
          const mStr = String(minute).padStart(2, '0');
          const targetStart = new Date(`${istDateStr}T${hStr}:${mStr}:00+05:30`);
          const windowStart = new Date(targetStart.getTime() - 25 * 60 * 1000).toISOString();
          const windowEnd = new Date(targetStart.getTime() + 25 * 60 * 1000).toISOString();
          const formattedTime = new Intl.DateTimeFormat('en-US', {
            timeZone: 'Asia/Kolkata',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          }).format(targetStart);

          // 1. Find matching calendar_bookings in that IST time window
          const { data: slotBookings } = await db
            .from('calendar_bookings')
            .select('contact_id, conversation_id, start_time, meet_link')
            .eq('account_id', accountId)
            .eq('status', 'confirmed')
            .gte('start_time', windowStart)
            .lte('start_time', windowEnd);

          const contactIds = new Set<string>();
          const convByContact = new Map<string, string>();
          for (const b of slotBookings ?? []) {
            if (b.contact_id) {
              contactIds.add(b.contact_id);
              if (b.conversation_id) convByContact.set(b.contact_id, b.conversation_id);
            }
          }

          // 2. Also check Students pipeline custom fields (Demo Date == istDateStr & Demo Time == formattedTime)
          const { data: dateVals } = await db
            .from('contact_custom_values')
            .select('contact_id, value, custom_fields!inner(field_name)')
            .eq('value', istDateStr);

          const dateMatchContacts = new Set<string>();
          for (const r of (dateVals ?? []) as Array<{
            contact_id: string;
            custom_fields: { field_name?: string } | Array<{ field_name?: string }>;
          }>) {
            const cf = Array.isArray(r.custom_fields) ? r.custom_fields[0] : r.custom_fields;
            if (cf?.field_name?.toLowerCase() === 'demo date') {
              dateMatchContacts.add(r.contact_id);
            }
          }

          if (dateMatchContacts.size > 0) {
            const { data: timeVals } = await db
              .from('contact_custom_values')
              .select('contact_id, value, custom_fields!inner(field_name)')
              .in('contact_id', Array.from(dateMatchContacts));

            const normTarget = formattedTime.replace(/\s+/g, '').toLowerCase();
            const norm24 = `${hStr}:${mStr}`;
            for (const r of (timeVals ?? []) as Array<{
              contact_id: string;
              value: string;
              custom_fields: { field_name?: string } | Array<{ field_name?: string }>;
            }>) {
              const cf = Array.isArray(r.custom_fields) ? r.custom_fields[0] : r.custom_fields;
              if (cf?.field_name?.toLowerCase() === 'demo time' && r.value) {
                const vNorm = r.value.replace(/\s+/g, '').toLowerCase();
                if (vNorm === normTarget || vNorm.startsWith(norm24)) {
                  contactIds.add(r.contact_id);
                }
              }
            }
          }

          if (contactIds.size === 0) {
            await sendTelegramMessage(
              `No confirmed demo students found for ${istDateStr} at ${formattedTime} IST.`,
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }

          const sentList: string[] = [];
          const skippedList: string[] = [];
          let ivrTriggeredCount = 0;

          for (const cid of contactIds) {
            const [{ data: contact }, { data: cvals }, { data: ctags }] = await Promise.all([
              db.from('contacts').select('id, name, phone').eq('id', cid).maybeSingle(),
              db
                .from('contact_custom_values')
                .select('value, custom_fields(field_name)')
                .eq('contact_id', cid),
              db
                .from('contact_tags')
                .select('tags(name)')
                .eq('contact_id', cid),
            ]);

            const tagNames = extractTagNames(ctags);
            if (tagNames.some((t) => t.toLowerCase() === 'goc_enrolled')) {
              skippedList.push(`${contact?.name || cid} (already enrolled)`);
              continue;
            }

            let childName = contact?.name || 'Student';
            let joinToken = '';
            for (const row of (cvals ?? []) as Array<{
              value: string;
              custom_fields: { field_name?: string } | Array<{ field_name?: string }> | null;
            }>) {
              const cf = Array.isArray(row.custom_fields) ? row.custom_fields[0] : row.custom_fields;
              const fname = cf?.field_name?.trim().toLowerCase();
              if (fname === 'child name' && row.value) childName = row.value.trim();
              if (fname === 'demo join token' && row.value) joinToken = row.value.trim();
            }

            let convId = convByContact.get(cid);
            if (!convId) {
              const { data: latestConv } = await db
                .from('conversations')
                .select('id')
                .eq('account_id', accountId)
                .eq('contact_id', cid)
                .order('updated_at', { ascending: false })
                .limit(1)
                .maybeSingle();
              convId = latestConv?.id;
            }
            if (!convId) {
              skippedList.push(`${childName} (no conversation)`);
              continue;
            }

            const joinUrl = joinToken
              ? `https://leadpilot.mhitendra.in/d/${joinToken}`
              : 'https://leadpilot.mhitendra.in/join-demo';

            const thirtyMinsAgoIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
            const { data: recentLive } = await db
              .from('messages')
              .select('id')
              .eq('conversation_id', convId)
              .eq('sender_type', 'agent')
              .eq('template_name', 'goc_class_live')
              .gte('created_at', thirtyMinsAgoIso)
              .limit(1)
              .maybeSingle();

            if (recentLive?.id) {
              skippedList.push(`${childName} (live reminder already sent <30m ago)`);
              continue;
            }

            try {
              await sendMessageToConversation(db, accountId, {
                conversationId: convId,
                messageType: 'template',
                templateName: 'goc_class_live',
                templateLanguage: 'en_US',
                templateParams: [childName, joinUrl, `${istDateStr} ${formattedTime}`],
              });
              const ivrRes = await triggerIvrWebhook(db, accountId, {
                event: 'demo_live',
                phone: contact?.phone,
                childName,
                parentName: contact?.name,
                demoDate: istDateStr,
                demoTime: formattedTime,
                joinUrl,
              });
              if (ivrRes.triggered) ivrTriggeredCount++;
              sentList.push(`• ${childName} (${contact?.phone || 'no phone'}) → ${joinUrl}`);
            } catch (sendErr) {
              const reason = sendErr instanceof Error ? sendErr.message : 'send failed';
              skippedList.push(`${childName} (${reason})`);
            }
          }

          const report = [
            `Live Reminder Dispatched (${istDateStr} ${formattedTime} IST) via goc_class_live:`,
            `Sent (${sentList.length})${ivrTriggeredCount > 0 ? ` | 📞 IVR Calls: ${ivrTriggeredCount}` : ''}:`,
            ...(sentList.length > 0 ? sentList : ['• None']),
            ...(skippedList.length > 0 ? ['', `Skipped (${skippedList.length}):`, ...skippedList.map((s) => `• ${s}`)] : []),
          ].join('\n');

          await sendTelegramMessage(report, String(msg.chat.id));
        } catch (err) {
          console.error('[telegram/webhook] live slot reminder error:', err);
          await sendTelegramMessage(
            'Failed to send live slot reminders.',
            String(msg.chat.id)
          );
        }
        return NextResponse.json({ ok: true });
      }

      // Teacher attendance log (single student): e.g. "Aarav joined demo at 6:00 pm with Pinal" or "joined demo: Aarav"
      if (
        /\b(?:joined\s+(?:the\s+)?demo|demo\s+joined)\b/i.test(trimmedText) &&
        !/\b(?:demo\s*2|day\s*2|both)\b/i.test(trimmedText)
      ) {
        try {
          void sendTelegramTyping(String(msg.chat.id));
          const teacherMatch = trimmedText.match(
            /\b(?:with|by|teacher)\s+([a-z][a-z\s]{1,25}?)(?=\s+(?:at|on|for|$)|$)/i
          );
          const teacherName = teacherMatch?.[1]?.trim() || null;

          let nameQuery = trimmedText
            .replace(/\b(?:joined\s+(?:the\s+)?demo|demo\s+joined)\b/gi, ' ')
            .replace(/\b(?:at|on|for)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/gi, ' ')
            .replace(/\b(?:with|by|teacher)\s+[a-z][a-z\s]{1,25}/gi, ' ')
            .replace(/[:\-–—]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

          if (!nameQuery || nameQuery.length < 2) {
            await sendTelegramMessage(
              'Please include the child or parent name, e.g. "Aarav joined demo at 6:00 pm with Pinal".',
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }

          const auditUserId = await resolveAuditUserId(db, accountId);
          const { pipelineId, stages } = await ensureStudentsPipeline(db, accountId, auditUserId);
          const joinedStage = stages.find((s) => s.name === 'Demo Joined');

          const { data: dealMatches } = await db
            .from('deals')
            .select('id, title, contact_id')
            .eq('account_id', accountId)
            .eq('pipeline_id', pipelineId)
            .ilike('title', `%${nameQuery}%`)
            .order('updated_at', { ascending: false })
            .limit(3);

          let targetContactId: string | null = dealMatches?.[0]?.contact_id ?? null;
          let targetDealId: string | null = dealMatches?.[0]?.id ?? null;
          let displayName: string = dealMatches?.[0]?.title || nameQuery;

          if (!targetContactId) {
            const { data: contactMatches } = await db
              .from('contacts')
              .select('id, name, phone')
              .eq('account_id', accountId)
              .or(`name.ilike.%${nameQuery}%,phone.ilike.%${nameQuery}%`)
              .order('updated_at', { ascending: false })
              .limit(3);
            if (contactMatches && contactMatches.length > 0) {
              targetContactId = contactMatches[0].id;
              displayName = contactMatches[0].name || contactMatches[0].phone || nameQuery;
              const { data: d } = await db
                .from('deals')
                .select('id')
                .eq('account_id', accountId)
                .eq('pipeline_id', pipelineId)
                .eq('contact_id', targetContactId)
                .limit(1)
                .maybeSingle();
              targetDealId = d?.id ?? null;
            }
          }

          if (!targetContactId) {
            await sendTelegramMessage(
              `Could not find a student/lead matching "${nameQuery}".`,
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }

          const nowIso = new Date().toISOString();
          if (targetDealId && joinedStage) {
            await db
              .from('deals')
              .update({ stage_id: joinedStage.id, updated_at: nowIso })
              .eq('id', targetDealId);
          }

          await upsertContactCustomFields(db, accountId, targetContactId, {
            'Demo Joined At': nowIso,
            'Assigned Teacher': teacherName || undefined,
            'ERP Status': 'Demo Joined',
          });
          await applyStageTags(db, accountId, targetContactId, 'Demo Joined');

          try {
            await db.from('contact_notes').insert({
              account_id: accountId,
              contact_id: targetContactId,
              user_id: auditUserId,
              author_type: 'agent',
              note_text: `✅ Demo Joined (logged via Telegram${teacherName ? ` — Teacher: ${teacherName}` : ''}): "${trimmedText}"`,
            });
          } catch {
            // best-effort
          }

          await sendTelegramMessage(
            `✅ Marked ${displayName} as Demo Joined${teacherName ? ` (Teacher: ${teacherName})` : ''}.\n\n🎓 After the demo finishes, reply to this message with:\n1. Who took this demo?\n2. Parent rating out of 10 (e.g. "Pinal, 8/10")\n[LeadPilot Demo Feedback: ${targetContactId}] [acc:${accountId}]`,
            String(msg.chat.id)
          );
        } catch (err) {
          console.error('[telegram/webhook] demo joined log error:', err);
          await sendTelegramMessage('Failed to record Demo Joined.', String(msg.chat.id));
        }
        return NextResponse.json({ ok: true });
      }

      // Demo completion & parent rating (out of 10) via swipe-reply to "[LeadPilot Demo Feedback: <contactId>]".
      // Free-text "demo done ..." messages fall through to the AI classifier below for accurate phone/name/teacher extraction.
      const feedbackTagMatch = (msg.reply_to_message?.text || '').match(
        /\[LeadPilot Demo Feedback:\s*([a-f0-9-]+)\]/i
      );
      if (feedbackTagMatch) {
        try {
          void sendTelegramTyping(String(msg.chat.id));
          const ratingMatch =
            trimmedText.match(/\b(10|[1-9])\s*(?:\/\s*10|out\s*of\s*10)\b/i) ||
            trimmedText.match(/\b(?:rating|score|scale)\s*[:\-]?\s*(10|[1-9])\b/i);
          const rating = ratingMatch ? parseInt(ratingMatch[1], 10) : null;

          const { data: allTeachers } = await db
            .from('team_teachers')
            .select('name')
            .eq('account_id', accountId);
          const teacherNames = (allTeachers ?? []).map((t) => t.name).filter(Boolean);
          const rawSenderName =
            [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').trim() ||
            msg.from?.username ||
            '';
          const senderMatchedTeacher = rawSenderName
            ? teacherNames.find((n) =>
                rawSenderName.toLowerCase().includes(n.toLowerCase().split(' ')[0]) ||
                n.toLowerCase().includes(rawSenderName.toLowerCase().split(' ')[0])
              ) || rawSenderName
            : null;
          const matchedTeacher =
            teacherNames.find((n) =>
              trimmedText.toLowerCase().includes(n.toLowerCase().split(' ')[0])
            ) ||
            trimmedText.match(/\b(?:by|with|teacher|taken\s+by)\s+([a-z][a-z\s]{1,20})/i)?.[1]?.trim() ||
            senderMatchedTeacher ||
            null;

          const auditUserId = await resolveAuditUserId(db, accountId);
          const { pipelineId, stages } = await ensureStudentsPipeline(db, accountId, auditUserId);
          const doneStage = stages.find((s) => s.name === 'Demo Done');

          let targetContactId: string | null = feedbackTagMatch?.[1] ?? null;
          let displayName = '';

          if (!targetContactId) {
            let nameQuery = trimmedText
              .replace(/\bdemo\s+(?:done|completed|finished|over)\b/gi, ' ')
              .replace(/\b(?:10|[1-9])\s*(?:\/\s*10|out\s*of\s*10)\b/gi, ' ')
              .replace(/\b(?:rating|score|scale)\s*[:\-]?\s*(?:10|[1-9])\b/gi, ' ')
              .replace(/\b(?:by|with|teacher|taken|for|of)\b/gi, ' ')
              .trim();
            if (matchedTeacher) {
              nameQuery = nameQuery.replace(new RegExp(matchedTeacher, 'gi'), ' ').trim();
            }
            nameQuery = nameQuery.replace(/[:\-–—.,]/g, ' ').replace(/\s+/g, ' ').trim();

            if (nameQuery.length >= 2) {
              const { data: dealHit } = await db
                .from('deals')
                .select('contact_id, title')
                .eq('account_id', accountId)
                .eq('pipeline_id', pipelineId)
                .ilike('title', `%${nameQuery}%`)
                .limit(1)
                .maybeSingle();
              if (dealHit?.contact_id) {
                targetContactId = dealHit.contact_id;
                displayName = dealHit.title;
              } else {
                const { data: contactHit } = await db
                  .from('contacts')
                  .select('id, name, phone')
                  .eq('account_id', accountId)
                  .or(`name.ilike.%${nameQuery}%,phone.ilike.%${nameQuery}%`)
                  .limit(1)
                  .maybeSingle();
                if (contactHit?.id) {
                  targetContactId = contactHit.id;
                  displayName = contactHit.name || contactHit.phone || nameQuery;
                }
              }
            }
          }

          if (!targetContactId) {
            await sendTelegramMessage(
              'Could not identify which student completed the demo. Reply to the Demo Joined card or write e.g. "demo done for Aarav by Pinal, 8/10".',
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }

          if (!displayName) {
            const { data: c } = await db
              .from('contacts')
              .select('name, phone')
              .eq('id', targetContactId)
              .maybeSingle();
            displayName = c?.name || c?.phone || targetContactId;
          }

          const dealNote = `${rating !== null ? `${rating * 10}% | ` : ''}${matchedTeacher ? `By ${matchedTeacher} | ` : ''}${trimmedText.slice(0, 160)}`;
          await upsertContactCustomFields(db, accountId, targetContactId, {
            'Assigned Teacher': matchedTeacher || undefined,
            'ERP Status': 'Demo Done',
          });
          await moveStudentToDemoDone(db, accountId, targetContactId, {
            note: dealNote,
            displayName,
          });

          if (rating !== null) {
            const temp = rating >= 7 ? 'hot' : rating >= 4 ? 'warm' : 'cold';
            await updateLeadTemperature({
              db,
              accountId,
              contactId: targetContactId,
              temperature: temp,
            });
          }

          try {
            const feedbackBody = `🎓 Demo Completed | Teacher: ${matchedTeacher || 'Not specified'} | Parent Rating: ${rating !== null ? `${rating}/10` : 'Not rated'}\nNote: "${trimmedText}"`;
            await db.from('contact_notes').insert({
              account_id: accountId,
              contact_id: targetContactId,
              user_id: auditUserId,
              author_type: 'agent',
              note_text: feedbackBody,
            });
          } catch {
            // best-effort
          }

          await sendTelegramMessage(
            `✅ Recorded Demo Done for ${displayName}\n👩‍🏫 Teacher: ${matchedTeacher || 'Not specified'}\n⭐ Parent Rating: ${rating !== null ? `${rating}/10` : 'Not rated'}\nStage updated to Demo Done.`,
            String(msg.chat.id)
          );
        } catch (err) {
          console.error('[telegram/webhook] demo feedback error:', err);
          await sendTelegramMessage('Failed to record demo completion feedback.', String(msg.chat.id));
        }
        return NextResponse.json({ ok: true });
      }

      // Payment & Plan logger: supports phone numbers, natural Hinglish/English,
      // plan adjustments (e.g. 4500 -> 9000), and payment collection.
      const phoneMatch = trimmedText.match(/(?:\+?91[\s-]?)?([6-9]\d{9})\b/);
      const phoneLast10 = phoneMatch?.[1] ?? null;
      const textWithoutPhone = trimmedText
        .replace(/(?:\+?91[\s-]?)?[6-9]\d{9}\b/g, ' ')
        .replace(/\b\d{10,13}\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      const amtMatch = textWithoutPhone.match(/(?:₹|rs\.?|inr)?\s*(\d{3,6})(?:\.\d{1,2})?/i);
      const looksLikeFeedbackScore =
        /\b(?:score|rating)\b/i.test(textWithoutPhone) ||
        /\b(?:10|[1-9])\s*\/\s*10\b/i.test(textWithoutPhone);
      const isPaymentOrPlanMsg =
        !looksLikeFeedbackScore &&
        /\b(?:paid|payment|received|fee|fees|collected|plan|package|finalize|allot)\b/i.test(
          textWithoutPhone
        ) &&
        !/\b(?:live|reminder)\b/i.test(textWithoutPhone);

      if (isPaymentOrPlanMsg && (amtMatch || phoneLast10)) {
        try {
          void sendTelegramTyping(String(msg.chat.id));

          // Use AI to parse natural Hinglish/English into structured plan/payment intent
          let searchName = '';
          let paidAmount = 0;
          let newPlanTotal = 0;
          let newPlanName: string | null = null;
          let paymentMode = /\bcash\b/i.test(textWithoutPhone) ? 'Cash' : 'UPI';

          const aiConfig = await loadAiConfig(db, accountId).catch(() => null);
          if (aiConfig) {
            try {
              const parsedRes = await generateReply({
                config: aiConfig,
                systemPrompt:
                  'Extract payment/plan update intent from a CRM team Telegram message (Hindi/Hinglish/English). ' +
                  'Return ONLY valid JSON with keys: ' +
                  '{"searchName": string|null, "paidAmount": number, "newPlanTotal": number, "newPlanName": string|null, "paymentMode": "UPI"|"Cash"}. ' +
                  'Rules: If the team says payment was NOT received yet and only the plan changed (e.g. "pehle 4500 tha, payment nahi aaya, ab 9000 personal plan diya"), set paidAmount=0 and newPlanTotal=9000. ' +
                  'If they say payment was received (e.g. "paid 5000" or "received 9000"), set paidAmount to that amount.',
                messages: [{ role: 'user', content: textWithoutPhone }],
              });
              const jsonMatch = parsedRes.text?.match(/\{[\s\S]*\}/);
              if (jsonMatch) {
                const parsed = JSON.parse(jsonMatch[0]) as {
                  searchName?: string | null;
                  paidAmount?: number;
                  newPlanTotal?: number;
                  newPlanName?: string | null;
                  paymentMode?: string;
                };
                searchName = (parsed.searchName || '').trim();
                paidAmount = Number(parsed.paidAmount || 0);
                newPlanTotal = Number(parsed.newPlanTotal || 0);
                newPlanName = parsed.newPlanName?.trim() || null;
                if (parsed.paymentMode === 'Cash') paymentMode = 'Cash';
              }
            } catch {
              // Fall back to regex below
            }
          }

          if (!searchName && !phoneLast10) {
            searchName = textWithoutPhone
              .replace(/(?:₹|rs\.?|inr)?\s*\d{3,6}(?:\.\d{1,2})?/gi, ' ')
              .replace(
                /\b(?:paid|payment|received|fee|fees|collected|from|by|for|rupees|upi|cash|plan|package|finalize|allot|contact|number|is|student|parents|ka|ki|ke|ko|ne|se|hai|tha|the|ab|mein|me|record|karo|bhai)\b/gi,
                ' '
              )
              .replace(/[:\-–—.,]/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
          }
          if (paidAmount <= 0 && newPlanTotal <= 0 && amtMatch) {
            paidAmount = Number(amtMatch[1]);
          }

          if (!phoneLast10 && (!searchName || searchName.length < 2)) {
            await sendTelegramMessage(
              'Please share the student/parent name or 10-digit phone number along with the plan/payment amount (e.g. "7756030719 plan 9000" or "Mamta paid 4500").',
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }

          const auditUserId = await resolveAuditUserId(db, accountId);
          const { pipelineId } = await ensureStudentsPipeline(db, accountId, auditUserId);

          type Candidate = { contactId: string; label: string; phone: string };
          const candidates = new Map<string, Candidate>();

          if (phoneLast10) {
            const { data: phoneHits } = await db
              .from('contacts')
              .select('id, name, phone')
              .eq('account_id', accountId)
              .ilike('phone', `%${phoneLast10}%`)
              .limit(5);
            for (const c of phoneHits ?? []) {
              candidates.set(c.id, {
                contactId: c.id,
                label: c.name || c.phone || phoneLast10,
                phone: c.phone || '',
              });
            }
          }

          if (candidates.size === 0 && searchName.length >= 2) {
            const [{ data: dealHits }, { data: contactHits }, { data: cfHits }] =
              await Promise.all([
                db
                  .from('deals')
                  .select('contact_id, title')
                  .eq('account_id', accountId)
                  .eq('pipeline_id', pipelineId)
                  .ilike('title', `%${searchName}%`)
                  .limit(5),
                db
                  .from('contacts')
                  .select('id, name, phone')
                  .eq('account_id', accountId)
                  .ilike('name', `%${searchName}%`)
                  .limit(5),
                db
                  .from('contact_custom_values')
                  .select('contact_id, value, custom_fields!inner(field_name)')
                  .ilike('value', `%${searchName}%`)
                  .limit(5),
              ]);

            const idsToLoad = new Set<string>();
            for (const d of dealHits ?? []) if (d.contact_id) idsToLoad.add(d.contact_id);
            for (const c of contactHits ?? []) idsToLoad.add(c.id);
            for (const cf of cfHits ?? []) if (cf.contact_id) idsToLoad.add(cf.contact_id);

            if (idsToLoad.size > 0) {
              const { data: loadedContacts } = await db
                .from('contacts')
                .select('id, name, phone')
                .eq('account_id', accountId)
                .in('id', Array.from(idsToLoad));
              const dealTitleByContact = new Map(
                (dealHits ?? []).map((d) => [d.contact_id, d.title])
              );
              for (const c of loadedContacts ?? []) {
                const childTitle = dealTitleByContact.get(c.id);
                candidates.set(c.id, {
                  contactId: c.id,
                  label: childTitle && childTitle !== c.name ? `${childTitle} (Parent: ${c.name || 'N/A'})` : c.name || c.phone || searchName,
                  phone: c.phone || '',
                });
              }
            }
          }

          if (candidates.size === 0) {
            await sendTelegramMessage(
              `Could not find any student/lead matching ${phoneLast10 || `"${searchName}"`}. Please share their 10-digit WhatsApp number.`,
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }

          // If multiple candidates matched a name (without an exact phone number), ask which one!
          if (candidates.size > 1 && !phoneLast10) {
            const list = Array.from(candidates.values())
              .slice(0, 5)
              .map((c, idx) => `${idx + 1}. ${c.label} (${c.phone || 'no phone'})`)
              .join('\n');
            await sendTelegramMessage(
              `Found multiple matches for "${searchName}". Please reply with their 10-digit phone number to confirm:\n${list}`,
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }

          const picked = Array.from(candidates.values())[0];
          const targetContactId = picked.contactId;
          const displayName = picked.label;

          const { data: existingPlan } = await db
            .from('contact_payment_plans')
            .select('*')
            .eq('account_id', accountId)
            .eq('contact_id', targetContactId)
            .neq('status', 'cancelled')
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

          let planId = existingPlan?.id as string | undefined;
          let totalAmount =
            newPlanTotal > 0
              ? newPlanTotal
              : Number(existingPlan?.total_amount ?? paidAmount);
          const newPaid = Number(existingPlan?.paid_amount ?? 0) + Math.max(0, paidAmount);
          if (newPaid > totalAmount) totalAmount = newPaid;
          const newStatus =
            totalAmount > 0 && newPaid >= totalAmount
              ? 'paid'
              : newPaid > 0
                ? 'partial'
                : 'pending';

          if (planId) {
            await db
              .from('contact_payment_plans')
              .update({
                ...(newPlanName ? { plan_name: newPlanName } : {}),
                total_amount: totalAmount,
                paid_amount: newPaid,
                status: newStatus,
                updated_at: new Date().toISOString(),
              })
              .eq('id', planId);
          } else {
            const { data: createdPlan } = await db
              .from('contact_payment_plans')
              .insert({
                account_id: accountId,
                contact_id: targetContactId,
                program: 'GOC',
                plan_name: newPlanName || 'Standard Plan',
                total_amount: totalAmount,
                paid_amount: newPaid,
                status: newStatus,
                created_by: auditUserId,
              })
              .select('id')
              .single();
            planId = createdPlan?.id;
          }

          if (planId && paidAmount > 0) {
            await db.from('contact_payment_transactions').insert({
              account_id: accountId,
              plan_id: planId,
              contact_id: targetContactId,
              amount: paidAmount,
              payment_mode: paymentMode,
              notes: `Recorded via Telegram: "${trimmedText}"`,
              recorded_by: auditUserId,
            });
          }

          await syncContactDealWithPaymentPlan(db, accountId, targetContactId, auditUserId);

          try {
            await db.from('contact_notes').insert({
              account_id: accountId,
              contact_id: targetContactId,
              user_id: auditUserId,
              author_type: 'agent',
              note_text:
                paidAmount > 0
                  ? `💰 Payment Received via Telegram: ₹${paidAmount} (Total Paid: ₹${newPaid} / ₹${totalAmount})`
                  : `📋 Plan Updated via Telegram: ₹${totalAmount}${newPlanName ? ` (${newPlanName})` : ''} (Paid: ₹${newPaid})`,
            });
          } catch {
            // best-effort
          }

          const balance = Math.max(0, totalAmount - newPaid);
          const summaryLine =
            paidAmount > 0
              ? `💰 Recorded ₹${paidAmount} for ${displayName} (${picked.phone})`
              : `📋 Updated Plan for ${displayName} (${picked.phone}) to ₹${totalAmount}${newPlanName ? ` (${newPlanName})` : ''}`;

          await sendTelegramMessage(
            `${summaryLine}\nPaid: ₹${newPaid} / ₹${totalAmount} | Balance: ₹${balance} (${newStatus})\nSynced to Package & Dashboard.`,
            String(msg.chat.id)
          );
        } catch (err) {
          console.error('[telegram/webhook] payment log error:', err);
          await sendTelegramMessage('Failed to record payment/plan update.', String(msg.chat.id));
        }
        return NextResponse.json({ ok: true });
      }

      // If team asks in group to share/send the booking template & Zoom link (without swipe-replying),
      // find the most recently updated conversation awaiting/having a booking and send it on WhatsApp.
      if (
        /\b(?:share|send)\b/i.test(trimmedText) &&
        /\b(?:link|zoom|template|booking)\b/i.test(trimmedText)
      ) {
        const { data: recentConv } = await db
          .from('conversations')
          .select('id, account_id, contact_id, user_id')
          .eq('account_id', accountId)
          .order('last_message_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (recentConv) {
          const [{ data: contact }, state, activeBooking, { data: acc }] =
            await Promise.all([
              db
                .from('contacts')
                .select('name, email')
                .eq('id', recentConv.contact_id)
                .maybeSingle(),
              getPersistedConversationState(db, recentConv.id).catch(() => null),
              findActiveBookingForContact(
                db,
                recentConv.account_id,
                recentConv.contact_id
              ).catch(() => null),
              db
                .from('accounts')
                .select('owner_user_id')
                .eq('id', recentConv.account_id)
                .maybeSingle(),
            ]);

          const resolvedKey = (state?.productKey || 'ABACUS_KIDS') as ProductKey;
          const productConfigsMap = aiConfig?.productConfigs as
            | Record<string, TenantProductConfig>
            | undefined;
          const productConfig =
            productConfigsMap?.[resolvedKey] ||
            DEFAULT_PRODUCT_CONFIGS[resolvedKey] ||
            DEFAULT_PRODUCT_CONFIGS.ABACUS_KIDS;
          const meetLink =
            activeBooking?.meet_link || productConfig?.meetingLink || null;
          const leadName = contact?.name || 'there';
          const senderUserId = recentConv.user_id || acc?.owner_user_id;

          if (senderUserId && meetLink) {
            const isoStart =
              activeBooking?.start_time || state?.parsedStartTime || null;
            const textToSend = isoStart
              ? formatDemoBookingConfirmation({
                  appointmentType:
                    resolvedKey === 'ABACUS_KIDS'
                      ? 'Abacus demo'
                      : productConfig?.appointmentType || 'session',
                  isoStartTime: isoStart,
                  durationMinutes: productConfig?.durationMinutes || 45,
                  timezone: productConfig?.timezone || 'Asia/Kolkata',
                  meetLink,
                  meetingMode: productConfig?.meetingMode || 'ZOOM',
                  parentName: leadName,
                  email: contact?.email || state?.email || null,
                })
              : `Hi ${leadName} 😊 Here is your confirmed ${productConfig?.name || 'Demo'} joining link:\n\n🔗 ${meetLink}\n\nSee you there! 🎉`;

            await engineSendText({
              accountId: recentConv.account_id,
              userId: senderUserId,
              conversationId: recentConv.id,
              contactId: recentConv.contact_id,
              text: textToSend,
              aiGenerated: false,
            });
            await sendTelegramMessage(
              `✅ Sent booking confirmation & link to ${leadName} on WhatsApp.\n🔗 ${meetLink}\n[acc:${recentConv.account_id}] [conv:${recentConv.id}]`,
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }
        }
      }

      const wantsLiveCrmData =
        /\b(?:today|aaj|lead|leads|booking|bookings|booked|slot|timing|time|schedule|inquiry|inquiries|pucha|aayi|kitni|kitne|kaun|demo|student|status)\b/i.test(
          trimmedText
        );

      // Deterministic fast-path for single-student demo feedback with phone + score/done:
      // e.g. "Avishka Tiwari (916386267772) -> done Hitendra's demo score 9/10"
      const directPhoneMatch = trimmedText.match(/(?:\+?91[\s-]?)?([6-9]\d{9})\b/);
      const directScoreMatch =
        trimmedText.match(/\b(10|[1-9])\s*(?:\/\s*10|out\s*of\s*10)\b/i) ||
        trimmedText.match(/\b(?:rating|score|scale)\s*[:\-]?\s*(10|[1-9])\b/i);
      const isDirectDemoDoneFeedback =
        Boolean(directPhoneMatch) &&
        !trimmedText.startsWith('/') &&
        !/\b(?:joined\s+(?:the\s+)?demo|demo\s+joined|demo\s*2|day\s*2|tomorrow|kal|payment|paid|rs\.?|₹)\b/i.test(
          trimmedText
        ) &&
        (Boolean(directScoreMatch) || /\bdemo\b/i.test(trimmedText) && /\bdone\b/i.test(trimmedText));

      if (isDirectDemoDoneFeedback && directPhoneMatch) {
        try {
          void sendTelegramTyping(String(msg.chat.id));
          const p10 = directPhoneMatch[1];
          const { data: pHits } = await db
            .from('contacts')
            .select('id, name, phone')
            .eq('account_id', accountId)
            .ilike('phone', `%${p10}%`)
            .limit(1);

          let targetContact = pHits?.[0] ?? null;
          if (!targetContact) {
            const nameBeforePhone = trimmedText
              .split(directPhoneMatch[0])[0]
              .replace(/[()→\-:,\d+]+$/g, '')
              .trim();
            if (nameBeforePhone.length >= 2) {
              const { data: created } = await db
                .from('contacts')
                .insert({
                  account_id: accountId,
                  name: nameBeforePhone,
                  phone: `+91${p10}`,
                })
                .select('id, name, phone')
                .single();
              targetContact = created ?? null;
            }
          }

          if (targetContact?.id) {
            const auditUserId = await resolveAuditUserId(db, accountId);
            const { data: activeTeachersList } = await db
              .from('team_teachers')
              .select('name')
              .eq('account_id', accountId);
            const teacherNames = (activeTeachersList ?? []).map((t) => t.name).filter(Boolean);
            const rawSender =
              [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').trim() ||
              msg.from?.username ||
              '';
            const senderTeacher = rawSender
              ? teacherNames.find(
                  (n) =>
                    rawSender.toLowerCase().includes(n.toLowerCase().split(' ')[0]) ||
                    n.toLowerCase().includes(rawSender.toLowerCase().split(' ')[0])
                ) || rawSender
              : null;
            const mentionedTeacher = teacherNames.find((n) =>
              trimmedText.toLowerCase().includes(n.toLowerCase().split(' ')[0])
            );
            const effectiveTeacher = mentionedTeacher || senderTeacher || null;
            const score = directScoreMatch ? parseInt(directScoreMatch[1], 10) : 7;
            const pct = score * 10;
            const temp = score >= 7 ? 'hot' : score >= 4 ? 'warm' : 'cold';
            const dealNote = `${pct}% ${temp.toUpperCase()} | ${
              effectiveTeacher ? `By ${effectiveTeacher} | ` : ''
            }${trimmedText}`.slice(0, 220);

            await upsertContactCustomFields(db, accountId, targetContact.id, {
              'Assigned Teacher': effectiveTeacher || undefined,
              'ERP Status': 'Demo Done',
            });
            await moveStudentToDemoDone(db, accountId, targetContact.id, {
              note: dealNote,
              displayName: targetContact.name || targetContact.phone || p10,
            });
            await updateLeadTemperature({
              db,
              accountId,
              contactId: targetContact.id,
              temperature: temp,
            });
            await db.from('contacts').update({ lead_score: pct }).eq('id', targetContact.id);
            await db
              .from('contact_notes')
              .insert({
                account_id: accountId,
                contact_id: targetContact.id,
                user_id: auditUserId,
                author_type: 'agent',
                note_text: `🎓 Demo Completed | Teacher: ${effectiveTeacher || 'Team'} | Parent Rating: ${score}/10 (${pct}%)\nFeedback: ${trimmedText}`,
              })
              .then(undefined, () => {});

            await sendTelegramMessage(
              `✅ Saved Teacher Feedback:\n• ${targetContact.name || p10} (${targetContact.phone || `+91${p10}`}): ${score}/10 (${pct}% ${temp.toUpperCase()})${
                effectiveTeacher ? ` [Teacher: ${effectiveTeacher}]` : ''
              }\nStage updated to Demo Done & tags applied (DEMO_ATTENDED, ENROLLMENT_INTEREST).`,
              String(msg.chat.id)
            );
            return NextResponse.json({ ok: true });
          }
        } catch (directFbErr) {
          console.error('[telegram/webhook] direct demo feedback error:', directFbErr);
        }
      }

      // Natural-language teacher feedback & multi-student attendance/Day-2 scheduler:
      // Catches messages like:
      // - "Duksha, kritika rahul Solanki 919958496810 ... both joined today and tomorrow 4:00 pm demo 2 with Hitendra"
      // - "Navya (919468057267) -> in 7th std... score 7/10"
      if (aiConfig && trimmedText.length > 8 && !trimmedText.startsWith('/')) {
        try {
          const { data: activeTeachersList } = await db
            .from('team_teachers')
            .select('name')
            .eq('account_id', accountId)
            .eq('is_active', true);
          const knownTeacherNames = (activeTeachersList ?? []).map((t) => t.name).filter(Boolean);

          const fbRes = await generateReply({
            config: aiConfig,
            systemPrompt:
              'Classify an internal team Telegram message for an Abacus academy CRM. ' +
              `Known active teachers: ${knownTeacherNames.join(', ') || 'Hitendra'}. ` +
              'Return ONLY valid JSON: ' +
              '{"intent": "attendance_and_schedule" | "student_feedback" | "general_question", ' +
              '"teacherName": string|null, "joinedToday": boolean, "nextDemoText": string|null, ' +
              '"entries": [{"childName": string|null, "parentName": string|null, "studentName": string|null, "phoneLast10": string|null, "teacherName": string|null, "score1to10": number|null, "summary": string|null}]}. ' +
              'CRITICAL RULES:\n' +
              '1. Use "attendance_and_schedule" when the team reports that 1+ students joined demo today / day 1 and/or schedules demo 2 / next slot (e.g. "tomorrow 4:00 pm").\n' +
              '2. Use "student_feedback" when sharing demo performance, parent interest, level recommendation, "done", or scores (e.g. "Avishka Tiwari (916386267772) -> done Hitendra\'s demo score 9/10").\n' +
              '3. When two names appear before a phone number (e.g. "Duksha, kritika rahul Solanki 919958496810"), the FIRST is childName and the SECOND is parentName.\n' +
              '4. Match any teacher name (even with minor typos like "Tejswi") to the closest name in Known active teachers. NEVER invent a teacherName if none is mentioned; set null.',
            messages: [{ role: 'user', content: trimmedText }],
          });
          const fbMatch = fbRes.text?.match(/\{[\s\S]*\}/);
          if (fbMatch) {
            const fbParsed = JSON.parse(fbMatch[0]) as {
              intent?: string;
              teacherName?: string | null;
              joinedToday?: boolean;
              nextDemoText?: string | null;
              entries?: Array<{
                childName?: string | null;
                parentName?: string | null;
                studentName?: string | null;
                phoneLast10?: string | null;
                teacherName?: string | null;
                score1to10?: number | null;
                summary?: string | null;
              }>;
              studentName?: string | null;
              phoneLast10?: string | null;
              score1to10?: number | null;
              summary?: string | null;
            };
            const fbEntries =
              Array.isArray(fbParsed.entries) && fbParsed.entries.length > 0
                ? fbParsed.entries
                : fbParsed.studentName || fbParsed.phoneLast10
                  ? [
                      {
                        childName: null,
                        parentName: null,
                        studentName: fbParsed.studentName,
                        phoneLast10: fbParsed.phoneLast10,
                        teacherName: fbParsed.teacherName,
                        score1to10: fbParsed.score1to10,
                        summary: fbParsed.summary,
                      },
                    ]
                  : [];

            // A. Multi-student Attendance + Day-2 Demo Scheduling
            if (fbParsed.intent === 'attendance_and_schedule' && fbEntries.length > 0) {
              const auditUserId = await resolveAuditUserId(db, accountId);
              const { pipelineId, stages } = await ensureStudentsPipeline(db, accountId, auditUserId);
              const joinedStage = stages.find((s) => s.name === 'Demo Joined');
              const rawSender =
                [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').trim() ||
                msg.from?.username ||
                '';
              const senderMatched = rawSender
                ? knownTeacherNames.find(
                    (n) =>
                      rawSender.toLowerCase().includes(n.toLowerCase().split(' ')[0]) ||
                      n.toLowerCase().includes(rawSender.toLowerCase().split(' ')[0])
                  ) || null
                : null;
              const explicitTeacher =
                fbParsed.teacherName?.trim() ||
                fbEntries.find((e) => e.teacherName)?.teacherName?.trim() ||
                senderMatched ||
                null;

              let nextDemoDate: string | null = null;
              let nextDemoTime: string | null = null;
              if (fbParsed.nextDemoText?.trim()) {
                const parsedNext = parseBookingSlot(
                  fbParsed.nextDemoText.trim(),
                  45,
                  new Date(),
                  'Asia/Kolkata'
                );
                const d = new Date(parsedNext.startTime);
                nextDemoDate = new Intl.DateTimeFormat('en-CA', {
                  timeZone: 'Asia/Kolkata',
                  year: 'numeric',
                  month: '2-digit',
                  day: '2-digit',
                }).format(d);
                nextDemoTime = new Intl.DateTimeFormat('en-US', {
                  timeZone: 'Asia/Kolkata',
                  hour: 'numeric',
                  minute: '2-digit',
                  hour12: true,
                }).format(d);
              }

              const outLines: string[] = [];
              const nowIso = new Date().toISOString();

              for (const ent of fbEntries) {
                const p10 = ent.phoneLast10?.replace(/\D/g, '').slice(-10) || '';
                const childQ = ent.childName?.trim() || '';
                const parentQ = ent.parentName?.trim() || ent.studentName?.trim() || '';

                let contactRow: { id: string; name: string | null; phone: string | null } | null = null;
                if (p10.length === 10) {
                  const { data: ph } = await db
                    .from('contacts')
                    .select('id, name, phone')
                    .eq('account_id', accountId)
                    .ilike('phone', `%${p10}%`)
                    .limit(1)
                    .maybeSingle();
                  contactRow = ph;
                }
                if (!contactRow && (childQ || parentQ)) {
                  const q = childQ || parentQ;
                  const { data: dh } = await db
                    .from('deals')
                    .select('contact_id')
                    .eq('account_id', accountId)
                    .eq('pipeline_id', pipelineId)
                    .ilike('title', `%${q}%`)
                    .limit(1)
                    .maybeSingle();
                  if (dh?.contact_id) {
                    const { data: ch } = await db
                      .from('contacts')
                      .select('id, name, phone')
                      .eq('id', dh.contact_id)
                      .maybeSingle();
                    contactRow = ch;
                  } else {
                    const { data: ch } = await db
                      .from('contacts')
                      .select('id, name, phone')
                      .eq('account_id', accountId)
                      .ilike('name', `%${q}%`)
                      .limit(1)
                      .maybeSingle();
                    contactRow = ch;
                  }
                }

                if (!contactRow) {
                  outLines.push(`⚠️ Not found: ${childQ || parentQ || p10}`);
                  continue;
                }

                const { data: existingDeal } = await db
                  .from('deals')
                  .select('id')
                  .eq('account_id', accountId)
                  .eq('pipeline_id', pipelineId)
                  .eq('contact_id', contactRow.id)
                  .limit(1)
                  .maybeSingle();

                if (existingDeal?.id) {
                  await db
                    .from('deals')
                    .update({
                      ...(joinedStage && fbParsed.joinedToday !== false ? { stage_id: joinedStage.id } : {}),
                      ...(childQ ? { title: childQ } : {}),
                      notes: `Joined Day 1${explicitTeacher ? ` with ${explicitTeacher}` : ''}${nextDemoDate ? ` | Demo 2: ${nextDemoDate} ${nextDemoTime}` : ''}`,
                      updated_at: nowIso,
                    })
                    .eq('id', existingDeal.id);
                }

                await upsertContactCustomFields(db, accountId, contactRow.id, {
                  'Child Name': childQ || undefined,
                  'Demo Joined At': fbParsed.joinedToday !== false ? nowIso : undefined,
                  'Assigned Teacher': explicitTeacher || undefined,
                  'Demo Date': nextDemoDate || undefined,
                  'Demo Time': nextDemoTime || undefined,
                  'ERP Status': 'Demo Joined',
                });

                if (fbParsed.joinedToday !== false) {
                  await applyStageTags(db, accountId, contactRow.id, 'Demo Joined');
                }

                if (nextDemoDate && nextDemoTime) {
                  await syncStudentBookingToCalendar({
                    db,
                    accountId,
                    userId: auditUserId,
                    contactId: contactRow.id,
                    demoDate: nextDemoDate,
                    demoTime: nextDemoTime,
                    assignedTeacher: explicitTeacher,
                  });
                }

                try {
                  await db.from('contact_notes').insert({
                    account_id: accountId,
                    contact_id: contactRow.id,
                    user_id: auditUserId,
                    author_type: 'agent',
                    note_text: `✅ Joined Day 1 Demo${explicitTeacher ? ` (Teacher: ${explicitTeacher})` : ''}${nextDemoDate ? ` | Day 2 scheduled: ${nextDemoDate} at ${nextDemoTime}` : ''}`,
                  });
                } catch {
                  // best-effort
                }

                outLines.push(
                  `• ${childQ || contactRow.name} (Parent: ${contactRow.name || parentQ}, ${contactRow.phone || p10})${explicitTeacher ? ` | Teacher: ${explicitTeacher}` : ''}${nextDemoDate ? ` | Demo 2: ${nextDemoDate} ${nextDemoTime}` : ''}`
                );
              }

              await sendTelegramMessage(
                `✅ Attendance & Schedule Saved:\n${outLines.join('\n')}`,
                String(msg.chat.id)
              );
              return NextResponse.json({ ok: true });
            }

            if (fbParsed.intent === 'student_feedback' && fbEntries.length > 0) {
              const auditUserId = await resolveAuditUserId(db, accountId);
              const { pipelineId, stages } = await ensureStudentsPipeline(db, accountId, auditUserId);
              const doneStage = stages.find((s) => s.name === 'Demo Done');

              const savedLines: string[] = [];
              const missingLines: string[] = [];
              const regexPhones10 = Array.from(
                trimmedText.matchAll(/(?:\+?91[\s-]?)?([6-9]\d{9})\b/g)
              ).map((m) => m[1]);

              for (let idx = 0; idx < fbEntries.length; idx++) {
                const fb = fbEntries[idx];
                if (!fb.studentName && !fb.phoneLast10 && !regexPhones10[idx]) continue;
                const score =
                  typeof fb.score1to10 === 'number' && fb.score1to10 >= 1 && fb.score1to10 <= 10
                    ? Math.round(fb.score1to10)
                    : 7;
                const pct = score * 10;

                type FbCandidate = { contactId: string; label: string; phone: string };
                const fbCandidates = new Map<string, FbCandidate>();
                const llmPhoneDigits = fb.phoneLast10?.replace(/\D/g, '') || '';
                const cleanPhone10 =
                  llmPhoneDigits.length >= 10
                    ? llmPhoneDigits.slice(-10)
                    : regexPhones10[idx] || (fbEntries.length === 1 ? regexPhones10[0] : null) || null;

                if (cleanPhone10 && cleanPhone10.length === 10) {
                  const { data: pHits } = await db
                    .from('contacts')
                    .select('id, name, phone')
                    .eq('account_id', accountId)
                    .ilike('phone', `%${cleanPhone10}%`)
                    .limit(5);
                  for (const c of pHits ?? []) {
                    fbCandidates.set(c.id, {
                      contactId: c.id,
                      label: c.name || c.phone || cleanPhone10,
                      phone: c.phone || '',
                    });
                  }
                }

                if (fbCandidates.size === 0 && fb.studentName && fb.studentName.trim().length >= 2) {
                  const q = fb.studentName.trim();
                  const [{ data: dHits }, { data: cHits }, { data: cfHits }] = await Promise.all([
                    db
                      .from('deals')
                      .select('contact_id, title')
                      .eq('account_id', accountId)
                      .eq('pipeline_id', pipelineId)
                      .ilike('title', `%${q}%`)
                      .limit(5),
                    db
                      .from('contacts')
                      .select('id, name, phone')
                      .eq('account_id', accountId)
                      .ilike('name', `%${q}%`)
                      .limit(5),
                    db
                      .from('contact_custom_values')
                      .select('contact_id, value')
                      .ilike('value', `%${q}%`)
                      .limit(5),
                  ]);
                  const ids = new Set<string>();
                  for (const d of dHits ?? []) if (d.contact_id) ids.add(d.contact_id);
                  for (const c of cHits ?? []) ids.add(c.id);
                  for (const cf of cfHits ?? []) if (cf.contact_id) ids.add(cf.contact_id);

                  if (ids.size > 0) {
                    const { data: loaded } = await db
                      .from('contacts')
                      .select('id, name, phone')
                      .eq('account_id', accountId)
                      .in('id', Array.from(ids));
                    const titleMap = new Map((dHits ?? []).map((d) => [d.contact_id, d.title]));
                    for (const c of loaded ?? []) {
                      const childTitle = titleMap.get(c.id);
                      fbCandidates.set(c.id, {
                        contactId: c.id,
                        label:
                          childTitle && childTitle !== c.name
                            ? `${childTitle} (Parent: ${c.name || 'N/A'})`
                            : c.name || c.phone || q,
                        phone: c.phone || '',
                      });
                    }
                  }
                }

                if (fbCandidates.size === 0) {
                  missingLines.push(
                    `• ${fb.studentName || cleanPhone10} (${score}/10 — not found, please share 10-digit WhatsApp number)`
                  );
                  continue;
                }

                if (fbCandidates.size > 1 && !cleanPhone10 && fbEntries.length === 1) {
                  const list = Array.from(fbCandidates.values())
                    .slice(0, 5)
                    .map((c, idx) => `${idx + 1}. ${c.label} (${c.phone || 'no phone'})`)
                    .join('\n');
                  await sendTelegramMessage(
                    `Found multiple students matching "${fb.studentName}". Reply with their 10-digit phone number to save this ${score}/10 feedback:\n${list}`,
                    String(msg.chat.id)
                  );
                  return NextResponse.json({ ok: true });
                }

                const picked = Array.from(fbCandidates.values())[0];
                const rawFbSender =
                  [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').trim() ||
                  msg.from?.username ||
                  '';
                const { data: fbTeachers } = await db
                  .from('team_teachers')
                  .select('name')
                  .eq('account_id', accountId);
                const fbTeacherNames = (fbTeachers ?? []).map((t) => t.name).filter(Boolean);
                const senderAsTeacher = rawFbSender
                  ? fbTeacherNames.find(
                      (n) =>
                        rawFbSender.toLowerCase().includes(n.toLowerCase().split(' ')[0]) ||
                        n.toLowerCase().includes(rawFbSender.toLowerCase().split(' ')[0])
                    ) || rawFbSender
                  : null;
                const effectiveTeacher = fb.teacherName?.trim() || senderAsTeacher || null;
                const temp = score >= 7 ? 'hot' : score >= 4 ? 'warm' : 'cold';
                const dealNote = `${pct}% ${temp.toUpperCase()} | ${effectiveTeacher ? `By ${effectiveTeacher} | ` : ''}${fb.summary || trimmedText}`.slice(0, 220);

                await upsertContactCustomFields(db, accountId, picked.contactId, {
                  'Assigned Teacher': effectiveTeacher || undefined,
                  'ERP Status': 'Demo Done',
                });
                await moveStudentToDemoDone(db, accountId, picked.contactId, {
                  note: dealNote,
                  displayName: picked.label,
                });
                await updateLeadTemperature({
                  db,
                  accountId,
                  contactId: picked.contactId,
                  temperature: temp,
                });
                await db.from('contacts').update({ lead_score: pct }).eq('id', picked.contactId);

                try {
                  const noteStr = `🎓 Demo Completed | Teacher: ${effectiveTeacher || 'Team'} | Parent Rating: ${score}/10 (${pct}%)\nFeedback: ${fb.summary || trimmedText}`;
                  await db.from('contact_notes').insert({
                    account_id: accountId,
                    contact_id: picked.contactId,
                    user_id: auditUserId,
                    author_type: 'agent',
                    note_text: noteStr,
                  });
                } catch {
                  // best-effort
                }

                savedLines.push(
                  `• ${picked.label} (${picked.phone || 'no phone'}): ${score}/10 (${pct}% ${temp.toUpperCase()})${effectiveTeacher ? ` [Teacher: ${effectiveTeacher}]` : ''} — ${fb.summary || 'Saved'}`
                );
              }

              const replyParts = [];
              if (savedLines.length > 0) {
                replyParts.push(`✅ Saved Teacher Feedback (${savedLines.length}):\n${savedLines.join('\n')}`);
              }
              if (missingLines.length > 0) {
                replyParts.push(`⚠️ Not Found (${missingLines.length}):\n${missingLines.join('\n')}`);
              }
              if (replyParts.length > 0) {
                await sendTelegramMessage(replyParts.join('\n\n'), String(msg.chat.id));
                return NextResponse.json({ ok: true });
              }
            }
          }
        } catch (fbErr) {
          console.error('[telegram/webhook] natural feedback detector error:', fbErr);
        }
      }

      const [knowledge, liveSummary] = await Promise.all([
        retrieveKnowledge(db, accountId, aiConfig, msg.text, 5),
        wantsLiveCrmData
          ? buildTodayLeadPilotSummary(db, accountId)
          : Promise.resolve(''),
      ]);
      const kbSection =
        knowledge.length > 0
          ? `\n\n[KNOWLEDGE BASE]:\n${knowledge.join('\n---\n')}`
          : '';
      const liveSection = liveSummary
        ? `\n\n[LIVE LEADPILOT DATA FOR TODAY (IST)]:\n${liveSummary}`
        : '';

      const telegramPrompt =
        `You are LeadPilot, the internal AI operations assistant for Hitendra and the GeniPlus team inside their private Telegram group.\n` +
        `CRITICAL RULES:\n` +
        `1. You are ONLY talking to the INTERNAL TEAM — NEVER treat the speaker as a parent, teacher-lead, or customer.\n` +
        `2. NEVER ask the team member to book a demo, NEVER ask for their name, child's name, email, or preferred slot.\n` +
        `3. NEVER pretend or claim that you logged attendance, booked a demo, updated a teacher, or recorded a payment — you are a Q&A assistant here. If the user wanted to log something and it reached you, ask them to include the student's name and 10-digit WhatsApp number.\n` +
        `4. NEVER invent a teacher name (only mention teachers actually present in [LIVE LEADPILOT DATA FOR TODAY (IST)]).\n` +
        `5. Answer concisely in clear English/Hinglish using the [KNOWLEDGE BASE] and [LIVE LEADPILOT DATA FOR TODAY (IST)].\n` +
        `${kbSection}${liveSection}`;

      const result = await generateReply({
        config: aiConfig,
        systemPrompt: telegramPrompt,
        messages: [{ role: 'user', content: msg.text }],
      });

      await sendTelegramMessage(
        result.text || 'Done.',
        String(msg.chat.id)
      );
    } catch (err) {
      console.error('[telegram/webhook] direct AI chat error:', err);
      await sendTelegramMessage(
        'Error reaching LeadPilot AI. Check Vercel logs for details.',
        String(msg.chat.id)
      );
    }
    return NextResponse.json({ ok: true });
  }

  // 3. Reply to Booking alert (or non-KB reply with [conv:...]) -> propose/message lead on WhatsApp
  const accountId = accMatch[1];
  const isBookingAlert =
    replySource.includes('LeadPilot Booking') && !/^kb:/i.test(msg.text.trim());
  if (isBookingAlert && convMatch) {
    try {
      void sendTelegramTyping(String(msg.chat.id));
      const db = supabaseAdmin();
      const conversationId = convMatch[1];
      const { data: conv } = await db
        .from('conversations')
        .select('id, account_id, contact_id, user_id')
        .eq('id', conversationId)
        .maybeSingle();

      if (!conv) {
        await sendTelegramMessage(
          'Conversation not found.',
          String(msg.chat.id)
        );
        return NextResponse.json({ ok: true });
      }

      const { data: acc } = await db
        .from('accounts')
        .select('owner_user_id')
        .eq('id', conv.account_id)
        .maybeSingle();
      const senderUserId = conv.user_id || acc?.owner_user_id;
      if (!senderUserId) {
        await sendTelegramMessage(
          'Account owner not found.',
          String(msg.chat.id)
        );
        return NextResponse.json({ ok: true });
      }

      const aiConfig = await loadAiConfig(db, accountId);
      let whatsappText = msg.text.trim();
      if (aiConfig) {
        const crafted = await generateReply({
          config: aiConfig,
          systemPrompt:
            'You are drafting a short, polite WhatsApp message to a lead on behalf of the GeniPlus team. ' +
            'The team member gave you a short note (for example "6:30" or "not available, try 6:30 PM"). ' +
            'Turn it into a clear, friendly WhatsApp message proposing that alternate slot and asking the lead to confirm if it works for them. ' +
            'Do NOT ask for email/password. Keep it to 1-2 sentences.',
          messages: [
            {
              role: 'user',
              content: `Booking alert context:\n${replySource}\n\nTeam instruction:\n${msg.text.trim()}`,
            },
          ],
        });
        if (crafted.text) whatsappText = crafted.text;
      }

      await engineSendText({
        accountId: conv.account_id,
        userId: senderUserId,
        conversationId: conv.id,
        contactId: conv.contact_id,
        text: whatsappText,
        aiGenerated: false,
      });

      await db
        .from('conversations')
        .update({ ai_autoreply_disabled: false })
        .eq('id', conv.id);

      await sendTelegramMessage(
        `Sent to lead on WhatsApp:\n"${whatsappText}"`,
        String(msg.chat.id)
      );
    } catch (err) {
      console.error('[telegram/webhook] team booking reply error:', err);
      await sendTelegramMessage(
        'Failed to send slot proposal to lead.',
        String(msg.chat.id)
      );
    }
    return NextResponse.json({ ok: true });
  }

  // 4. Reply to handoff alert (or kb: ...) -> Guard against one-off timings/dates polluting KB
  const questionMatch = replySource.match(/^Question:\s*(.+)$/m);
  const question = questionMatch?.[1]?.trim() || 'Customer inquiry';
  const answer = msg.text.trim();
  if (!answer) {
    return NextResponse.json({ ok: true });
  }

  const isExplicitKb = /^kb:/i.test(answer);
  const cleanAnswer = answer.replace(/^kb:\s*/i, '').trim();
  const looksLikeOneOffTiming =
    !isExplicitKb &&
    (/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(cleanAnswer) ||
      /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(cleanAnswer) ||
      /\b(?:today|tomorrow|aaj|kal|available|slot|book|reschedule)\b/i.test(cleanAnswer));

  if (looksLikeOneOffTiming) {
    try {
      const db = supabaseAdmin();
      if (convMatch) {
        const conversationId = convMatch[1];
        const { data: conv } = await db
          .from('conversations')
          .select('id, account_id, contact_id, user_id')
          .eq('id', conversationId)
          .maybeSingle();
        const { data: acc } = conv
          ? await db.from('accounts').select('owner_user_id').eq('id', conv.account_id).maybeSingle()
          : { data: null };
        const senderUserId = conv?.user_id || acc?.owner_user_id;
        if (conv && senderUserId) {
          await engineSendText({
            accountId: conv.account_id,
            userId: senderUserId,
            conversationId: conv.id,
            contactId: conv.contact_id,
            text: cleanAnswer,
            aiGenerated: false,
          });
          await db.from('conversations').update({ ai_autoreply_disabled: false }).eq('id', conv.id);
          await sendTelegramMessage(
            `📤 Sent timing/reply directly to lead on WhatsApp (NOT saved to Knowledge Base, since it's a one-off date/slot). Prefix with "kb:" if you ever want to save something permanently.`,
            String(msg.chat.id)
          );
          return NextResponse.json({ ok: true });
        }
      }
      await sendTelegramMessage(
        `ℹ️ Skipped saving "${cleanAnswer}" to Knowledge Base because it looks like a one-off date/timing. Prefix with "kb:" if you actually want this saved permanently.`,
        String(msg.chat.id)
      );
    } catch (err) {
      console.error('[telegram/webhook] one-off timing forward error:', err);
    }
    return NextResponse.json({ ok: true });
  }

  try {
    const db = supabaseAdmin();
    const title = `Telegram KB: ${question.slice(0, 60)}`;
    const content = `Q: ${question}\nA: ${cleanAnswer}`;

    const { data: doc, error: insertErr } = await db
      .from('ai_knowledge_documents')
      .insert({
        account_id: accountId,
        title,
        content,
      })
      .select('id')
      .single();

    if (insertErr || !doc?.id) {
      console.error('[telegram/webhook] KB insert failed:', insertErr);
      await sendTelegramMessage(
        'Failed to save to Knowledge Base.',
        String(msg.chat.id)
      );
      return NextResponse.json({ ok: true });
    }

    const aiConfig = await loadAiConfig(db, accountId);
    await ingestDocument(
      db,
      accountId,
      { embeddingsApiKey: aiConfig?.embeddingsApiKey ?? null },
      doc.id,
      content
    );

    await sendTelegramMessage(
      `Saved to Knowledge Base: "${title}"`,
      String(msg.chat.id)
    );
  } catch (err) {
    console.error('[telegram/webhook] error:', err);
  }

  return NextResponse.json({ ok: true });
}

function detectCohortTag(tagNames: string[], textHint?: string | null): string {
  const hay = `${tagNames.join(' ')} ${textHint ?? ''}`;
  if (/\b(?:gtc|gtcpw|gtc_nurture|teacher|masterclass)\b/i.test(hay)) return 'GTC';
  if (/\b(?:goc|goc_nurture|abacus_kids|abacus demo|kids|2-day|ad form|erp form)\b/i.test(hay)) return 'GOC';
  return tagNames[0] || 'General';
}

function extractTagNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const row of raw as Array<{ tags?: { name?: string } | Array<{ name?: string }> | null }>) {
    const t = Array.isArray(row.tags) ? row.tags[0] : row.tags;
    if (t?.name) out.push(t.name);
  }
  return out;
}

/**
 * Builds a concise live summary of today's (IST) leads, calendar bookings,
 * and inbound/timing inquiries for Telegram team queries (/today, /leads).
 */
async function buildTodayLeadPilotSummary(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
): Promise<string> {
  // Compute start of today in IST (UTC+5:30)
  const istNow = new Date(Date.now() + 330 * 60_000);
  const istDateStr = istNow.toISOString().slice(0, 10);
  const startOfTodayUtc = new Date(`${istDateStr}T00:00:00+05:30`).toISOString();

  const [{ data: newLeads }, { data: bookings }, { data: inboundMsgs }, { data: demoDoneNotes }] =
    await Promise.all([
    db
      .from('contacts')
      .select('name, phone, email, created_at, contact_tags(tags(name))')
      .eq('account_id', accountId)
      .gte('created_at', startOfTodayUtc)
      .order('created_at', { ascending: false })
      .limit(15),
    db
      .from('calendar_bookings')
      .select('title, start_time, status, created_at, contacts(contact_tags(tags(name)))')
      .eq('account_id', accountId)
      .or(`created_at.gte.${startOfTodayUtc},start_time.gte.${startOfTodayUtc}`)
      .order('start_time', { ascending: true })
      .limit(15),
    db
      .from('messages')
      .select('content_text, created_at, conversation_id, conversations!inner(account_id, contacts(name, phone, contact_tags(tags(name))))')
      .eq('conversations.account_id', accountId)
      .eq('sender_type', 'customer')
      .gte('created_at', startOfTodayUtc)
      .order('created_at', { ascending: false })
      .limit(20),
    db
      .from('contact_notes')
      .select('note_text, created_at, contacts(name, phone)')
      .eq('account_id', accountId)
      .ilike('note_text', '%Demo Completed%')
      .gte('created_at', startOfTodayUtc)
      .order('created_at', { ascending: false })
      .limit(15),
  ]);

  const fmtIstTime = (iso: string) =>
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(iso));

  const leadLines =
    newLeads && newLeads.length > 0
      ? newLeads.map((l) => {
          const cohort = detectCohortTag(extractTagNames(l.contact_tags));
          return `• [${cohort}] ${l.name || 'Unnamed'} (${l.phone || 'no phone'}) — ${fmtIstTime(l.created_at)}`;
        })
      : ['• None yet today'];

  const bookingLines =
    bookings && bookings.length > 0
      ? bookings.map((b) => {
          const contact = Array.isArray(b.contacts) ? b.contacts[0] : b.contacts;
          const cohort = detectCohortTag(extractTagNames(contact?.contact_tags), b.title);
          return `• [${cohort}] ${b.title || 'Session'} — ${fmtIstTime(b.start_time)} [${b.status}]`;
        })
      : ['• No bookings yet today'];

  // Deduplicate inbound messages per contact to show latest inquiry
  const seenConvs = new Set<string>();
  const inquiryLines: string[] = [];
  for (const m of inboundMsgs ?? []) {
    if (seenConvs.has(m.conversation_id)) continue;
    seenConvs.add(m.conversation_id);
    const conv = Array.isArray(m.conversations) ? m.conversations[0] : m.conversations;
    const contact = conv && (Array.isArray(conv.contacts) ? conv.contacts[0] : conv.contacts);
    const cohort = detectCohortTag(extractTagNames(contact?.contact_tags), m.content_text);
    const label = contact?.name || contact?.phone || 'Lead';
    const snippet = (m.content_text || '').replace(/\s+/g, ' ').slice(0, 70);
    inquiryLines.push(`• [${cohort}] ${label} (${fmtIstTime(m.created_at)}): "${snippet}"`);
    if (inquiryLines.length >= 10) break;
  }

  const demoDoneLines =
    demoDoneNotes && demoDoneNotes.length > 0
      ? demoDoneNotes.map((n) => {
          const contact = Array.isArray(n.contacts) ? n.contacts[0] : n.contacts;
          const label = contact?.name || contact?.phone || 'Student';
          const text = n.note_text || '';
          const ratingM = text.match(/Parent Rating:\s*(10|[1-9])\/10/i);
          const pct = ratingM ? `${parseInt(ratingM[1], 10) * 10}%` : 'N/A';
          const cleanBody = text.replace(/\s+/g, ' ').slice(0, 140);
          return `• ${label} (${pct} conversion): ${cleanBody}`;
        })
      : ['• No Demo Done feedback logged yet today'];

  return [
    `LeadPilot Today (${istDateStr} IST) — GOC: GeniPlus Online Classes | GTC: GeniPlus Teachers Community`,
    ``,
    `New Leads (${newLeads?.length ?? 0}):`,
    ...leadLines,
    ``,
    `Bookings (${bookings?.length ?? 0}):`,
    ...bookingLines,
    ``,
    `Today's Demo Done & Conversion Likelihood (${demoDoneNotes?.length ?? 0}):`,
    ...demoDoneLines,
    ``,
    `Recent Inquiries / Timing Messages:`,
    ...(inquiryLines.length > 0 ? inquiryLines : ['• No inbound messages yet today']),
  ].join('\n');
}
