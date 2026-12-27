import { NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/supabase/server';
import { supabaseConfigured } from '@/lib/supabase/env';
import { validateEmail } from '@/lib/auth/validation';
import { apiError, readJson } from '@/lib/auth/route-helpers';

export const dynamic = 'force-dynamic';

/**
 * POST /api/auth/login — вход email+пароль на сервере.
 * Любая ошибка учётных данных (нет пользователя, неверный пароль, email не
 * подтверждён) даёт один и тот же 401: форма не работает как оракул существования аккаунта.
 */
export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (validateEmail(email) || !password) return apiError(400, 'Укажите email и пароль');

  if (!supabaseConfigured()) return apiError(503, 'Вход не настроен на сервере');
  const supabase = await createServerSupabase();
  if (!supabase) return apiError(503, 'Вход не настроен на сервере');

  try {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error || !data.session) {
      const text = `${error?.message ?? ''} ${error?.code ?? ''}`.toLowerCase();
      if (text.includes('rate limit') || text.includes('too many')) {
        return apiError(429, 'Слишком много попыток. Подождите минуту и попробуйте снова');
      }
      return apiError(401, 'Неверный email или пароль');
    }
    return NextResponse.json({ ok: true }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return apiError(502, 'Нет связи с сервером авторизации. Проверьте интернет');
  }
}
