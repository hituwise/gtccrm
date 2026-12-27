import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  transferStudentMode,
  type StudentPipelineMode,
} from '@/lib/students/sync';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('agent');
    const { id: dealId } = await params;
    const body = (await request.json().catch(() => null)) as {
      targetMode?: string;
    } | null;

    const targetMode: StudentPipelineMode =
      body?.targetMode === 'online' ? 'online' : 'local';

    const result = await transferStudentMode(
      ctx.supabase,
      ctx.accountId,
      ctx.userId,
      dealId,
      targetMode
    );

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return toErrorResponse(err);
  }
}
