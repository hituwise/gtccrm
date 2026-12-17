import { requireApiKey } from '@/lib/auth/api-context';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { addAccountFunds, getAccountWallet } from '@/lib/billing/wallet';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request);
    const body = (await request.json().catch(() => null)) as {
      amount_inr?: number | string;
      amount?: number | string;
      note?: string;
      reference?: string;
    } | null;

    const rawAmount = body?.amount_inr ?? body?.amount;
    const amount = Number(rawAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return fail(
        'bad_request',
        "'amount_inr' must be a positive number",
        400
      );
    }

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
    const note =
      typeof body?.note === 'string' && body.note.trim()
        ? body.note.trim()
        : 'API Wallet Top-up';

    const result = await addAccountFunds(ctx.supabase, {
      accountId: ctx.accountId,
      userId: auditUserId,
      amount,
      description: note,
      reference: typeof body?.reference === 'string' ? body.reference : undefined,
    });

    const wallet = await getAccountWallet(ctx.supabase, ctx.accountId);

    return ok({
      currency: wallet.currency || 'INR',
      credited: Math.round(amount * 100) / 100,
      balance: result.newBalance,
      note,
      updated_at: wallet.updated_at,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
