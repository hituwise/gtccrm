import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { ingestDocument, retrieveKnowledge } from '@/lib/ai/knowledge';
import { buildTenantAiSystemPrompt } from '@/lib/ai/tenant-prompt-builder';
import { sendTelegramMessage, sendTelegramTyping } from '@/lib/telegram/notify';

interface TelegramMessage {
  message_id?: number;
  chat?: { id?: number | string };
  text?: string;
  reply_to_message?: {
    text?: string;
  };
}

/**
 * POST /api/telegram/webhook
 *
 * Receives replies from the owner's Telegram chat. When replying to an
 * AI handoff notification containing `[acc:<uuid>]`, saves the Q&A into
 * `ai_knowledge_documents` and chunks it immediately so the AI learns.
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
  } | null;
  const msg = update?.message;
  if (!msg?.text || !msg.chat?.id) {
    return NextResponse.json({ ok: true });
  }

  const allowedChatId = process.env.TELEGRAM_CHAT_ID;
  if (allowedChatId && String(msg.chat.id) !== String(allowedChatId)) {
    return NextResponse.json({ ok: true });
  }

  const replySource = msg.reply_to_message?.text ?? '';
  const accMatch = replySource.match(/\[acc:([0-9a-f-]+)\]/i);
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
      const telegramPrompt = `${basePrompt}${kbSection}\n\n[TELEGRAM ADMIN CHAT]: You are chatting directly with the business owner/admin on Telegram. Answer questions using the Knowledge Base and GOC/GTC configuration, or help them test how you respond to customers.`;

      const result = await generateReply({
        config: aiConfig,
        systemPrompt: telegramPrompt,
        messages: [{ role: 'user', content: msg.text }],
      });

      await sendTelegramMessage(
        result.text || 'No response generated (AI triggered handoff).',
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

  const accountId = accMatch[1];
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
