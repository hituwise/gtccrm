// ============================================================
// GET /api/v1/broadcasts/{id} — broadcast status + counts
// (scope: broadcasts:send).
//
// Poll this after POST /api/v1/broadcasts to watch the fan-out
// progress. `status` moves 'sending' → 'sent'; the delivered/read
// counts continue to climb as Meta delivery webhooks arrive.
// Account-scoped: a foreign id → 404.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;

    const { data, error } = await ctx.supabase
      .from('broadcasts')
      .select(
        'id, name, template_name, template_language, status, total_recipients, sent_count, delivered_count, read_count, replied_count, failed_count, created_at, updated_at'
      )
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();

    if (error) {
      console.error('[api/v1/broadcasts] read error:', error);
      return fail('internal', 'Failed to read broadcast', 500);
    }
    if (!data) return fail('not_found', 'Broadcast not found', 404);

    let errors: string[] = [];
    if ((data.failed_count ?? 0) > 0) {
      const { data: failedRows } = await ctx.supabase
        .from('broadcast_recipients')
        .select('error_message')
        .eq('broadcast_id', id)
        .eq('status', 'failed')
        .not('error_message', 'is', null)
        .limit(20);
      if (Array.isArray(failedRows)) {
        errors = Array.from(
          new Set(
            failedRows
              .map((r) => r.error_message)
              .filter((m): m is string => typeof m === 'string' && m.length > 0)
          )
        );
      }
    }

    return ok({ ...data, errors });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/**
 * PATCH /api/v1/broadcasts/{id}
 * Allows Hermes / API clients to reschedule (`scheduled_at`), rename (`name`),
 * or cancel/pause (`status: 'draft' | 'cancelled' | 'scheduled'`) a broadcast
 * that has not yet been sent.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as {
      name?: string;
      status?: 'draft' | 'scheduled' | 'cancelled';
      scheduled_at?: string | null;
    } | null;

    if (!body) {
      return fail('bad_request', 'Invalid JSON body', 400);
    }

    const { data: existing, error: fetchErr } = await ctx.supabase
      .from('broadcasts')
      .select('id, status, scheduled_at, name')
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();

    if (fetchErr) {
      return fail('internal', 'Failed to read broadcast', 500);
    }
    if (!existing) {
      return fail('not_found', 'Broadcast not found', 404);
    }
    if (existing.status === 'sent' || existing.status === 'sending') {
      return fail(
        'conflict',
        `Cannot modify broadcast with status '${existing.status}'`,
        409
      );
    }

    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (typeof body.name === 'string' && body.name.trim()) {
      updates.name = body.name.trim();
    }

    if (body.status === 'cancelled' || body.status === 'draft') {
      updates.status = 'draft';
      updates.scheduled_at = null;
    } else if (body.status === 'scheduled') {
      updates.status = 'scheduled';
    }

    if (body.scheduled_at !== undefined) {
      if (body.scheduled_at === null) {
        updates.scheduled_at = null;
        if (!body.status) updates.status = 'draft';
      } else {
        const dt = new Date(body.scheduled_at);
        if (isNaN(dt.getTime())) {
          return fail('bad_request', 'Invalid scheduled_at ISO timestamp', 400);
        }
        updates.scheduled_at = dt.toISOString();
        if (!body.status) updates.status = 'scheduled';
      }
    }

    const { data: updated, error: updErr } = await ctx.supabase
      .from('broadcasts')
      .update(updates)
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .select(
        'id, name, template_name, template_language, status, scheduled_at, total_recipients, updated_at'
      )
      .single();

    if (updErr) {
      return fail('internal', updErr.message || 'Failed to update broadcast', 500);
    }

    return ok(updated);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/**
 * DELETE /api/v1/broadcasts/{id}
 * Allows Hermes / API clients to cancel and delete a scheduled or draft broadcast.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;

    const { data: existing, error: fetchErr } = await ctx.supabase
      .from('broadcasts')
      .select('id, status')
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();

    if (fetchErr) {
      return fail('internal', 'Failed to read broadcast', 500);
    }
    if (!existing) {
      return fail('not_found', 'Broadcast not found', 404);
    }
    if (existing.status === 'sent' || existing.status === 'sending') {
      return fail(
        'conflict',
        `Cannot delete broadcast with status '${existing.status}'`,
        409
      );
    }

    await ctx.supabase
      .from('broadcast_recipients')
      .delete()
      .eq('broadcast_id', id);

    const { error: delErr } = await ctx.supabase
      .from('broadcasts')
      .delete()
      .eq('id', id)
      .eq('account_id', ctx.accountId);

    if (delErr) {
      return fail('internal', delErr.message || 'Failed to delete broadcast', 500);
    }

    return ok({ id, deleted: true });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
