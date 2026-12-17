import { requireApiKey } from '@/lib/auth/api-context';
import { ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { getAccountWallet } from '@/lib/billing/wallet';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request);
    const wallet = await getAccountWallet(ctx.supabase, ctx.accountId);
    return ok({
      currency: wallet.currency || 'INR',
      balance: wallet.balance,
      updated_at: wallet.updated_at,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
