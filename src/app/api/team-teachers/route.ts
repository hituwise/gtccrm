import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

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
      program?: 'GOC' | 'GTC' | 'BOTH';
      weekly_days?: string[];
      daily_slots?: string[];
      notes?: string | null;
    } | null;

    const name = body?.name?.trim();
    if (!name) {
      return NextResponse.json({ error: 'Teacher name is required' }, { status: 400 });
    }

    const program =
      body?.program && ['GOC', 'GTC', 'BOTH'].includes(body.program)
        ? body.program
        : 'GOC';

    const { data, error } = await supabase
      .from('team_teachers')
      .insert({
        account_id: accountId,
        name,
        program,
        weekly_days: Array.isArray(body?.weekly_days) && body.weekly_days.length > 0
          ? body.weekly_days
          : ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
        daily_slots: Array.isArray(body?.daily_slots)
          ? body.daily_slots.map((s) => s.trim()).filter(Boolean)
          : ['10:00 AM', '4:00 PM', '6:00 PM'],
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
      program?: 'GOC' | 'GTC' | 'BOTH';
      is_active?: boolean;
      weekly_days?: string[];
      daily_slots?: string[];
      notes?: string | null;
    } | null;

    if (!body?.id) {
      return NextResponse.json({ error: 'Teacher id is required' }, { status: 400 });
    }

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof body.name === 'string' && body.name.trim()) {
      patch.name = body.name.trim();
    }
    if (body.program && ['GOC', 'GTC', 'BOTH'].includes(body.program)) {
      patch.program = body.program;
    }
    if (typeof body.is_active === 'boolean') {
      patch.is_active = body.is_active;
    }
    if (Array.isArray(body.weekly_days)) {
      patch.weekly_days = body.weekly_days;
    }
    if (Array.isArray(body.daily_slots)) {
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
