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

    return ok({
      account: { id: ctx.accountId, name },
      key: { id: ctx.keyId, scopes: ctx.scopes },
      wallet: {
        currency: wallet.currency || 'INR',
        balance: wallet.balance,
      },
      messaging_limit: messagingLimit,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
