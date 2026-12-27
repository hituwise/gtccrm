import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import {
  ensureStudentsPipeline,
  normalizeStageName,
  transferStudentMode,
  upsertStudentFromExternal,
} from '@/lib/students/sync';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/local-leads
 * Lists local (offline centre) leads for Hermes / Telegram integrations.
 */
export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:read');
    const url = new URL(request.url);
    const stageFilter = url.searchParams.get('stage')?.trim().toLowerCase() ?? '';
    const centreFilter = url.searchParams.get('centre')?.trim().toLowerCase() ?? '';
    const demoDateFilter = url.searchParams.get('demoDate')?.trim() ?? '';

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
    const { pipelineId, stages } = await ensureStudentsPipeline(
      ctx.supabase,
      ctx.accountId,
      auditUserId,
      'local'
    );

    const { data: deals, error } = await ctx.supabase
      .from('deals')
      .select(
        `
        id,
        title,
        stage_id,
        status,
        notes,
        created_at,
        updated_at,
        contact:contacts(
          id,
          name,
          phone,
          email,
          contact_custom_values(value, custom_fields(field_name))
        )
      `
      )
      .eq('account_id', ctx.accountId)
      .eq('pipeline_id', pipelineId)
      .order('updated_at', { ascending: false })
      .limit(200);

    if (error) {
      return fail('internal_error', error.message, 500);
    }

    const stageNameById = new Map(stages.map((s) => [s.id, s.name]));
    const leads = ((deals ?? []) as Array<Record<string, unknown>>)
      .map((deal) => {
        const contact = (
          Array.isArray(deal.contact) ? deal.contact[0] : deal.contact
        ) as Record<string, unknown> | null;

        const customMap: Record<string, string> = {};
        const rawCustom = (contact?.contact_custom_values ?? []) as Array<{
          value: string;
          custom_fields:
            | { field_name?: string }
            | Array<{ field_name?: string }>
            | null;
        }>;
        for (const cv of rawCustom) {
          const cf = Array.isArray(cv.custom_fields)
            ? cv.custom_fields[0]
            : cv.custom_fields;
          if (cf?.field_name && cv.value) {
            customMap[cf.field_name.trim().toLowerCase()] = cv.value;
          }
        }

        return {
          dealId: deal.id as string,
          contactId: (contact?.id as string) ?? null,
          stage: stageNameById.get(deal.stage_id as string) ?? 'New Lead',
          status: deal.status as string,
          parentName: (contact?.name as string) ?? '',
          childName: customMap['child name'] ?? (deal.title as string) ?? '',
          childAge: customMap['child age'] ?? '',
          phone: (contact?.phone as string) ?? '',
          email: (contact?.email as string) ?? '',
          city: customMap['city'] ?? '',
          centre:
            customMap['centre'] ??
            customMap['center'] ??
            customMap['preferred centre'] ??
            '',
          demoDate: customMap['demo date'] ?? '',
          demoTime: customMap['demo time'] ?? '',
          notes: (deal.notes as string) ?? '',
          createdAt: deal.created_at as string,
          updatedAt: deal.updated_at as string,
        };
      })
      .filter((item) => {
        if (stageFilter && item.stage.toLowerCase() !== stageFilter) return false;
        if (centreFilter && !item.centre.toLowerCase().includes(centreFilter)) return false;
        if (demoDateFilter && item.demoDate !== demoDateFilter) return false;
        return true;
      });

    return ok({ leads, count: leads.length });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

/**
 * POST /api/v1/local-leads
 * Create/update a local lead or transfer a deal between Local and Online.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:write');
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;

    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    if (
      body.action === 'transfer_to_online' ||
      body.action === 'transfer_to_local'
    ) {
      const dealId = typeof body.dealId === 'string' ? body.dealId.trim() : '';
      if (!dealId) {
        return fail('bad_request', "'dealId' is required for transfer", 400);
      }
      const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
      const targetMode =
        body.action === 'transfer_to_online' ? 'online' : 'local';
      const transferred = await transferStudentMode(
        ctx.supabase,
        ctx.accountId,
        auditUserId,
        dealId,
        targetMode
      );
      return ok(transferred);
    }

    const rawPhone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const dealIdInput = typeof body.dealId === 'string' ? body.dealId.trim() : '';

    let phone = rawPhone;
    if (!phone && dealIdInput) {
      const { data: dealRow } = await ctx.supabase
        .from('deals')
        .select('contact:contacts(phone)')
        .eq('id', dealIdInput)
        .eq('account_id', ctx.accountId)
        .maybeSingle();
      const c = Array.isArray(dealRow?.contact) ? dealRow.contact[0] : dealRow?.contact;
      phone = typeof (c as { phone?: string } | null)?.phone === 'string'
        ? (c as { phone: string }).phone.trim()
        : '';
    }

    if (!phone) {
      return fail('bad_request', "'phone' (or valid 'dealId') is required", 400);
    }

    // Normalize digits-only Indian/E.164 numbers so findOrCreateContact accepts them
    const digitsOnly = phone.replace(/\D/g, '');
    if (!phone.startsWith('+')) {
      if (digitsOnly.length === 10) {
        phone = `+91${digitsOnly}`;
      } else if (digitsOnly.length >= 11) {
        phone = `+${digitsOnly}`;
      }
    }

    const result = await upsertStudentFromExternal(ctx.supabase, ctx.accountId, {
      phone,
      parentName:
        typeof body.parentName === 'string' ? body.parentName : undefined,
      email: typeof body.email === 'string' ? body.email : undefined,
      childName:
        typeof body.childName === 'string' ? body.childName : undefined,
      childAge: typeof body.childAge === 'string' ? body.childAge : undefined,
      city: typeof body.city === 'string' ? body.city : undefined,
      centre: typeof body.centre === 'string' ? body.centre : undefined,
      preferredSchedule:
        typeof body.preferredSchedule === 'string'
          ? body.preferredSchedule
          : undefined,
      stage:
        typeof body.stage === 'string'
          ? normalizeStageName(body.stage)
          : 'New Lead',
      demoDate: typeof body.demoDate === 'string' ? body.demoDate : undefined,
      demoTime: typeof body.demoTime === 'string' ? body.demoTime : undefined,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      mode: 'local',
      dispatchStageTags: false,
    });

    return ok(result, result.created ? 201 : 200);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
