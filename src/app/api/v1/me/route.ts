import { requireApiKey } from '@/lib/auth/api-context';
import { getAccountName } from '@/lib/api-keys/store';
import { ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  getAccountWallet,
  getMessagingLimitSnapshot,
} from '@/lib/billing/wallet';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request);
    const [name, wallet, messagingLimit] = await Promise.all([
      getAccountName(ctx.accountId),
      getAccountWallet(ctx.supabase, ctx.accountId),
      getMessagingLimitSnapshot(ctx.supabase, ctx.accountId),
    ]);

    const threshold = wallet.low_balance_threshold ?? 100;
    return ok({
      account: { id: ctx.accountId, name },
      key: { id: ctx.keyId, scopes: ctx.scopes },
      wallet: {
        currency: wallet.currency || 'INR',
        balance: wallet.balance,
        low_balance_threshold: threshold,
        low_balance: wallet.balance <= threshold,
      },
      messaging_limit: messagingLimit,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
