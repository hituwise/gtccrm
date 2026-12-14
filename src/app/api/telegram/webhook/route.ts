import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { ingestDocument, retrieveKnowledge } from '@/lib/ai/knowledge';
import { buildTenantAiSystemPrompt } from '@/lib/ai/tenant-prompt-builder';
import { sendTelegramMessage, sendTelegramTyping } from '@/lib/telegram/notify';
import { engineSendText } from '@/lib/flows/meta-send';
import { getPersistedConversationState } from '@/lib/ai/conversation-state';

interface TelegramMessage {
  message_id?: number;
  chat?: { id?: number | string };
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

/**
 * POST /api/telegram/webhook
 *
 * Handles:
 * 1. Inline button callbacks (`approve:<convId>` / `disapprove:<convId>`).
 * 2. Replies to Booking alerts (`[acc:...] [conv:...]`) -> crafts & sends
 *    a WhatsApp message to the lead (e.g. proposing an alternate time
 *    like `6:30`) without asking the team for credentials/email.
 * 3. Replies to AI Handoff alerts (or `kb: ...`) -> saves Q&A to KB.
 * 4. Direct messages -> admin assistant powered by LeadPilot OpenAI + KB.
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
    message?: TelegramMessage;
    callback_query?: TelegramCallbackQuery;
  } | null;

  // 1. Handle Approve / Disapprove inline button clicks
  if (update?.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat?.id ? String(cb.message.chat.id) : null;
    if (!isAllowedChat(chatId ?? undefined)) {
      return NextResponse.json({ ok: true });
    }

    const [action, conversationId] = (cb.data ?? '').split(':');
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
        if (action === 'approve') {
          const [{ data: contact }, state] = await Promise.all([
            db
              .from('contacts')
              .select('name')
              .eq('id', conv.contact_id)
              .maybeSingle(),
            getPersistedConversationState(db, conv.id).catch(() => null),
          ]);
          const leadName = contact?.name || 'there';
          const slot =
            state?.preferredDateText ||
            state?.preferredTimeText ||
            'your requested slot';
          const isGtc = state?.productKey === 'GTC';
          replyText = isGtc
            ? `Confirmed, ${leadName}! Your 1-on-1 GeniPlus Teachers Community (GTC) Discovery Call is approved for ${slot}. We will share your meeting link shortly before the session.`
            : `Confirmed, ${leadName}! Your free 1-on-1 GeniPlus Kids Online Abacus Demo is approved for ${slot}. We will share your Zoom link shortly before the session.`;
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

        await answerCallback(
          cb.id,
          action === 'approve' ? 'Approved!' : 'Requested alternate slot!'
        );
        if (chatId) {
          await sendTelegramMessage(
            action === 'approve'
              ? `✅ Approved & notified lead on WhatsApp (conv: ${conversationId}).`
              : `❌ Disapproved & asked lead for an alternate slot on WhatsApp (conv: ${conversationId}).`,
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
          .select('name, program, is_active, weekly_days, daily_slots')
          .eq('account_id', accountId)
          .order('created_at', { ascending: true });

        if (!teachers || teachers.length === 0) {
          await sendTelegramMessage('No teachers configured yet.', String(msg.chat.id));
        } else {
          const list = teachers
            .map(
              (t) =>
                `• ${t.name} [${t.program}] (${t.is_active ? 'Active' : 'Paused'})\n  Days: ${(t.weekly_days || []).map((d: string) => d.slice(0, 3)).join(', ')}\n  Slots: ${(t.daily_slots || []).join(', ')}`
            )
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
        const [rawName, rawSlots] = payload.split('|').map((s) => s.trim());
        if (!rawName || !rawSlots) {
          await sendTelegramMessage(
            'Usage: /teacher Pinal Ma\'am | 10:00 AM, 4:00 PM, 6:00 PM',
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
          .select('id, name')
          .eq('account_id', accountId)
          .ilike('name', rawName)
          .maybeSingle();

        if (existing?.id) {
          await db
            .from('team_teachers')
            .update({ daily_slots: slots, updated_at: new Date().toISOString() })
            .eq('id', existing.id);
          await sendTelegramMessage(
            `Updated ${existing.name} slots: ${slots.join(', ')}`,
            String(msg.chat.id)
          );
        } else {
          await db.from('team_teachers').insert({
            account_id: accountId,
            name: rawName,
            program: 'GOC',
            daily_slots: slots,
          });
          await sendTelegramMessage(
            `Added teacher ${rawName} with slots: ${slots.join(', ')}`,
            String(msg.chat.id)
          );
        }
        return NextResponse.json({ ok: true });
      }

      const knowledge = await retrieveKnowledge(
        db,
        accountId,
        aiConfig,
        msg.text,
        5
      );
      const { systemPrompt: basePrompt } = await buildTenantAiSystemPrompt(
        db,
        accountId,
        aiConfig.systemPrompt
      );
      const kbSection =
        knowledge.length > 0
          ? `\n\n[RELEVANT KNOWLEDGE BASE EXCERPTS]:\n${knowledge.join('\n---\n')}`
          : '';
      const telegramPrompt = `${basePrompt}${kbSection}\n\n[TELEGRAM ADMIN MODE — IMPORTANT]: You are speaking with Hitendra or his internal team on Telegram — NEVER treat them as a customer and NEVER ask them for email ID, password, kid's name, or parent name. Answer their question directly from the Knowledge Base, or if they want to propose a slot to a lead, remind them to reply directly to that lead's Telegram alert.`;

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

  // 4. Reply to handoff alert (or kb: ...) -> Save Q&A to Knowledge Base
  const questionMatch = replySource.match(/^Question:\s*(.+)$/m);
  const question = questionMatch?.[1]?.trim() || 'Customer inquiry';
  const answer = msg.text.trim();
  if (!answer) {
    return NextResponse.json({ ok: true });
  }

  try {
    const db = supabaseAdmin();
    const title = `Telegram KB: ${question.slice(0, 60)}`;
    const content = `Q: ${question}\nA: ${answer}`;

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
