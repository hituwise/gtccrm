import { requireApiKey } from '@/lib/auth/api-context';
import { ok, toApiErrorResponse } from '@/lib/api/v1/respond';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request);
    const url = new URL(request.url);
    const limit = Math.min(
      100,
      Math.max(1, Number.parseInt(url.searchParams.get('limit') || '25', 10) || 25)
    );
    const offset = Math.max(
      0,
      Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0
    );

    const { data, count, error } = await ctx.supabase
      .from('account_billing_funds')
      .select('*', { count: 'exact' })
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      return ok({ transactions: [], total: 0, limit, offset });
    }

    return ok({
      transactions: data ?? [],
      total: count ?? (data?.length ?? 0),
      limit,
      offset,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
