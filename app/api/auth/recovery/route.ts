import { NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/supabase/server';
import { supabaseConfigured } from '@/lib/supabase/env';
import { validateEmail } from '@/lib/auth/validation';
import { apiError, readJson, requestOrigin } from '@/lib/auth/route-helpers';

export const dynamic = 'force-dynamic';

/** POST /api/auth/recovery — письмо восстановления пароля. Ответ всегда нейтральный. */
export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const invalid = validateEmail(email);
  if (invalid) return apiError(400, invalid);

  const neutral = NextResponse.json(
    { ok: true, message: 'Если адрес зарегистрирован, мы отправили письмо со ссылкой для смены пароля.' },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
  if (!supabaseConfigured()) return neutral;
  const supabase = await createServerSupabase();
  if (!supabase) return neutral;
  try {
    const origin = requestOrigin(request);
    await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: origin ? `${origin}/auth/callback?next=${encodeURIComponent('/auth/reset')}` : undefined,
    });
  } catch {
    /* не раскрываем ошибки/лимиты */
  }
  return neutral;
}
