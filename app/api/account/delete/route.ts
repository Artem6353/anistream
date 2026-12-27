import { createServerSupabase } from '@/lib/supabase/server';
import { createAdminSupabase } from '@/lib/supabase/admin';
import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';

export const dynamic = 'force-dynamic';

const USER_TABLES = [
  'user_list_items',
  'user_progress',
  'user_lists',
  'user_library_items',
  'profile_lists',
  'profile_history',
  'profiles',
] as const;

/**
 * POST /api/account/delete — удаление собственного аккаунта.
 *
 * Требует повторной аутентификации: для email-аккаунта — текущий пароль,
 * плюс точное подтверждение ником и контрольной фразой. OAuth-аккаунт без
 * пароля подтверждает ником и фразой. Удаление выполняет service-role только
 * после всех проверок; в тестах реальные аккаунты не затрагиваются.
 */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');

  const confirmation = typeof body.confirmation === 'string' ? body.confirmation.trim() : '';
  const confirmUsername = typeof body.confirmUsername === 'string' ? body.confirmUsername.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (confirmation !== 'УДАЛИТЬ') {
    return apiError(400, 'Введите контрольную фразу УДАЛИТЬ', { fields: { confirmation: 'Введите УДАЛИТЬ' } });
  }

  const { supabase, user } = ctx;
  const { data: profileRow } = await supabase.from('profiles').select('username').maybeSingle();
  const username = ((profileRow as { username?: string | null } | null)?.username ?? '').toLowerCase();
  if (!username || confirmUsername !== username) {
    return apiError(400, 'Введите свой ник для подтверждения', { fields: { confirmUsername: 'Ник не совпадает' } });
  }

  const isEmailUser = (user.identities ?? []).some((identity) => identity.provider === 'email');
  if (isEmailUser) {
    if (!password) return apiError(400, 'Укажите текущий пароль', { fields: { password: 'Укажите пароль' } });
    try {
      const { error } = await supabase.auth.signInWithPassword({ email: user.email ?? '', password });
      if (error) return apiError(403, 'Неверный пароль', { fields: { password: 'Неверный пароль' } });
    } catch {
      return apiError(502, 'Нет связи с сервером авторизации');
    }
  }

  const admin = createAdminSupabase();
  if (!admin) return apiError(503, 'Удаление аккаунта не настроено на сервере (нет service-ключа)');

  const uid = user.id;
  try {
    // Сначала явно чистим пользовательские таблицы (не полагаемся только на каскады legacy-таблиц).
    for (const table of USER_TABLES) {
      await admin.from(table).delete().eq('user_id', uid);
    }
    const { error: deleteError } = await admin.auth.admin.deleteUser(uid);
    if (deleteError) return apiError(500, 'Не удалось удалить аккаунт. Попробуйте позже или обратитесь в поддержку');
  } catch {
    return apiError(500, 'Не удалось удалить аккаунт. Попробуйте позже');
  }

  // Локальная сессия больше не нужна: гасим cookies.
  const client = await createServerSupabase();
  if (client) {
    try {
      await client.auth.signOut();
    } catch {
      /* ignore */
    }
  }
  return apiOk({ deleted: true });
}
