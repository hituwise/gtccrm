import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { normalizeSheetPhone } from '@/lib/sheets/phone';
import { upsertStudentFromExternal } from '@/lib/students/sync';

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

    const rawPhone = typeof body.phone === 'string' ? body.phone.trim() : '';
    if (!rawPhone) {
      return fail('bad_request', "'phone' is required", 400);
    }
    const norm = normalizeSheetPhone(rawPhone, 'IN');
    if (!norm.phone) {
      return fail('bad_request', norm.reason || 'Invalid phone number', 400);
    }
    const phone = norm.phone.startsWith('+') ? norm.phone : `+${norm.phone}`;

    const result = await upsertStudentFromExternal(ctx.supabase, ctx.accountId, {
      phone,
      parentName:
        typeof body.parentName === 'string' ? body.parentName : undefined,
      email: typeof body.email === 'string' ? body.email : undefined,
      childName:
        typeof body.childName === 'string' ? body.childName : undefined,
      childAge: typeof body.childAge === 'string' ? body.childAge : undefined,
      city: typeof body.city === 'string' ? body.city : undefined,
      preferredSchedule:
        typeof body.preferredSchedule === 'string'
          ? body.preferredSchedule
          : undefined,
      stage: typeof body.stage === 'string' ? body.stage : 'New Lead',
      demoDate: typeof body.demoDate === 'string' ? body.demoDate : undefined,
      demoTime: typeof body.demoTime === 'string' ? body.demoTime : undefined,
      assignedTeacher:
        typeof body.assignedTeacher === 'string'
          ? body.assignedTeacher
          : undefined,
      erpLeadId:
        typeof body.erpLeadId === 'string' ? body.erpLeadId : undefined,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      dispatchStageTags: body.dispatchStageTags !== false,
    });

    return ok(result, result.created ? 201 : 200);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
