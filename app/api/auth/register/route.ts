import { NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/supabase/server';
import { supabaseConfigured } from '@/lib/supabase/env';
import { humanizeAuthError, validateEmail, validatePassword, validateUsername } from '@/lib/auth/validation';
import { apiError, readJson, requestOrigin } from '@/lib/auth/route-helpers';

export const dynamic = 'force-dynamic';

/** Единый ответ регистрации: не раскрывает, занят ли email (анти-энумерация). */
function uniformResponse() {
  return NextResponse.json(
    {
      ok: true,
      requiresConfirmation: true,
      message: 'Если адрес ещё не зарегистрирован, мы отправили письмо для подтверждения. Проверьте почту.',
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}

/** POST /api/auth/register — регистрация email+пароль через серверный Supabase-клиент (SSR cookies). */
export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const nextRaw = typeof body.next === 'string' ? body.next : '/profile';
  const next = nextRaw.startsWith('/') && !nextRaw.startsWith('//') && !nextRaw.startsWith('/\\') ? nextRaw : '/profile';

  const fieldErrors: Record<string, string> = {};
  const emailError = validateEmail(email);
  const passwordError = validatePassword(password);
  const usernameError = validateUsername(username);
  if (emailError) fieldErrors.email = emailError;
  if (passwordError) fieldErrors.password = passwordError;
  if (usernameError) fieldErrors.username = usernameError;
  if (Object.keys(fieldErrors).length) return apiError(400, 'Проверьте поля формы', { fields: fieldErrors });

  if (!supabaseConfigured()) return apiError(503, 'Регистрация не настроена на сервере');
  const supabase = await createServerSupabase();
  if (!supabase) return apiError(503, 'Регистрация не настроена на сервере');

  const origin = requestOrigin(request);
  const emailRedirectTo = origin ? `${origin}/auth/callback?next=${encodeURIComponent(next)}` : undefined;

  try {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { username }, emailRedirectTo },
    });
    if (error) {
      const text = `${error.message} ${error.code ?? ''}`.toLowerCase();
      // Занятый email / уже существующий аккаунт — тот же нейтральный ответ.
      if (text.includes('already') || text.includes('exists')) return uniformResponse();
      if (text.includes('rate limit') || text.includes('too many')) {
        return apiError(429, 'Слишком много попыток. Подождите минуту и попробуйте снова');
      }
      if (text.includes('signups not allowed')) return apiError(403, 'Регистрация временно закрыта');
      // Ошибка триггера профиля (например, ник занят) приходит как database error.
      if (text.includes('database error') || text.includes('profiles_username')) {
        return apiError(409, 'Этот ник уже занят — выберите другой', { fields: { username: 'Ник занят' } });
      }
      return apiError(400, humanizeAuthError(error.message, error.code));
    }

    // Supabase не раскрывает существование аккаунта: пустой identities = email уже занят.
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) return uniformResponse();
    if (data.session) return NextResponse.json({ ok: true, requiresConfirmation: false }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
    return uniformResponse();
  } catch (error) {
    return apiError(502, humanizeAuthError(error instanceof Error ? error.message : String(error)));
  }
}
