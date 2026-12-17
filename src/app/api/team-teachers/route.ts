import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

const VALID_DAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

function sanitizeDaySlots(
  raw: unknown,
): Record<string, string[]> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string[]> = {};
  for (const day of VALID_DAYS) {
    const val = (raw as Record<string, unknown>)[day];
    if (Array.isArray(val)) {
      const cleaned = val
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean);
      if (cleaned.length > 0) {
        out[day] = cleaned;
      }
    }
  }
  return out;
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('viewer');
    const { data, error } = await supabase
      .from('team_teachers')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: true });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ teachers: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      name?: string;
      program?: string;
      weekly_days?: string[];
      daily_slots?: string[];
      day_slots?: Record<string, string[]>;
      notes?: string | null;
    } | null;

    const name = body?.name?.trim();
    if (!name) {
      return NextResponse.json({ error: 'Teacher name is required' }, { status: 400 });
    }

    const rawProgram = body?.program?.trim();
    const program = rawProgram ? rawProgram.slice(0, 100) : 'GOC';
    const daySlots = sanitizeDaySlots(body?.day_slots);
    const derivedDays =
      daySlots && Object.keys(daySlots).length > 0
        ? Object.keys(daySlots)
        : Array.isArray(body?.weekly_days) && body.weekly_days.length > 0
          ? body.weekly_days
          : ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const derivedSlots =
      daySlots && Object.keys(daySlots).length > 0
        ? [...new Set(Object.values(daySlots).flat())]
        : Array.isArray(body?.daily_slots)
          ? body.daily_slots.map((s) => s.trim()).filter(Boolean)
          : ['10:00 AM', '4:00 PM', '6:00 PM'];

    const { data, error } = await supabase
      .from('team_teachers')
      .insert({
        account_id: accountId,
        name,
        program,
        weekly_days: derivedDays,
        daily_slots: derivedSlots,
        day_slots: daySlots ?? {},
        notes: body?.notes?.trim() || null,
      })
      .select('*')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ teacher: data }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      id?: string;
      name?: string;
      program?: string;
      is_active?: boolean;
      weekly_days?: string[];
      daily_slots?: string[];
      day_slots?: Record<string, string[]>;
      notes?: string | null;
    } | null;

    if (!body?.id) {
      return NextResponse.json({ error: 'Teacher id is required' }, { status: 400 });
    }

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof body.name === 'string' && body.name.trim()) {
      patch.name = body.name.trim();
    }
    if (typeof body.program === 'string' && body.program.trim()) {
      patch.program = body.program.trim().slice(0, 100);
    }
    if (typeof body.is_active === 'boolean') {
      patch.is_active = body.is_active;
    }
    if (body.day_slots !== undefined) {
      const sanitized = sanitizeDaySlots(body.day_slots) ?? {};
      patch.day_slots = sanitized;
      if (Object.keys(sanitized).length > 0) {
        patch.weekly_days = Object.keys(sanitized);
        patch.daily_slots = [...new Set(Object.values(sanitized).flat())];
      }
    }
    if (Array.isArray(body.weekly_days) && body.day_slots === undefined) {
      patch.weekly_days = body.weekly_days;
    }
    if (Array.isArray(body.daily_slots) && body.day_slots === undefined) {
      patch.daily_slots = body.daily_slots.map((s) => s.trim()).filter(Boolean);
    }
    if (body.notes !== undefined) {
      patch.notes = body.notes?.trim() || null;
    }

    const { data, error } = await supabase
      .from('team_teachers')
      .update(patch)
      .eq('id', body.id)
      .eq('account_id', accountId)
      .select('*')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ teacher: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const id = new URL(request.url).searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'Teacher id is required' }, { status: 400 });
    }

    const { error } = await supabase
      .from('team_teachers')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
