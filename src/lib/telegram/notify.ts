/**
 * Lightweight Telegram Bot notification helper for LeadPilot.
 *
 * No-ops cleanly when `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID` is not
 * configured, so existing environments without Telegram keep working.
 */

export async function sendTelegramMessage(
  text: string,
  chatId?: string
): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const targetChatId = chatId || process.env.TELEGRAM_CHAT_ID;
  if (!token || !targetChatId) return false;

  try {
    const res = await fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetChatId,
          text: text.slice(0, 4000),
          disable_web_page_preview: true,
        }),
      }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn('[telegram] sendMessage failed:', res.status, errText);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('[telegram] sendMessage error:', err);
    return false;
  }
}

export async function notifyTelegramHandoff(args: {
  accountId: string;
  conversationId: string;
  contactName?: string | null;
  phone?: string | null;
  lastUserMessage?: string | null;
  reason: string;
}): Promise<void> {
  const who = args.contactName || args.phone || 'Unknown contact';
  const lines = [
    `LeadPilot AI Handoff (${args.reason})`,
    `Contact: ${who}${args.phone ? ` (${args.phone})` : ''}`,
    args.lastUserMessage ? `Question: ${args.lastUserMessage}` : null,
    '',
    'Reply to this message to save the answer into the Knowledge Base.',
    `[acc:${args.accountId}] [conv:${args.conversationId}]`,
  ].filter((l): l is string => l !== null);

  await sendTelegramMessage(lines.join('\n'));
}
