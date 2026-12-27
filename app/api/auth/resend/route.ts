import { NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/supabase/server';
import { supabaseConfigured } from '@/lib/supabase/env';
import { validateEmail } from '@/lib/auth/validation';
import { apiError, readJson, requestOrigin } from '@/lib/auth/route-helpers';

export const dynamic = 'force-dynamic';

/** POST /api/auth/resend — повторное письмо подтверждения. Ответ всегда нейтральный. */
export async function POST(request: Request) {
  const body = await readJson(request);
  const email = body && typeof body.email === 'string' ? body.email.trim() : '';
  if (!body) return apiError(400, 'Некорректный запрос');
  // Формат проверяем только для явной подсказки; на существование адреса ответ не зависит.
  const invalid = validateEmail(email);
  if (invalid) return apiError(400, invalid);

  const neutral = NextResponse.json(
    { ok: true, message: 'Если адрес зарегистрирован и ждёт подтверждения, письмо отправлено повторно.' },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
  if (!supabaseConfigured()) return neutral;
  const supabase = await createServerSupabase();
  if (!supabase) return neutral;
  try {
    const origin = requestOrigin(request);
    await supabase.auth.resend({
      type: 'signup',
      email,
      options: { emailRedirectTo: origin ? `${origin}/auth/callback?next=${encodeURIComponent('/profile')}` : undefined },
    });
  } catch {
    /* сеть/лимит Supabase — не раскрываем, отвечаем нейтрально */
  }
  return neutral;
}
